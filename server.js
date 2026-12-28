// PixelLink server: accounts, cloud saves and single-world sign-in. No packages needed.
// Not included yet: buy/sell exchange, casings, leaderboards.
const http=require("http"),fs=require("fs"),path=require("path"),crypto=require("crypto"),zlib=require("zlib"),{promisify}=require("util");
const scrypt=promisify(crypto.scrypt);

const PORT=process.env.PORT||3000;
const URL_=process.env.UPSTASH_REDIS_REST_URL,TOKEN=process.env.UPSTASH_REDIS_REST_TOKEN;
const MAX_SAVE=900000,MONTH=30*86400,TEN_MIN=600000;

if(process.env.RENDER&&!(URL_&&TOKEN)){console.error("Add the two Upstash values in Render's Environment settings.");process.exit(1)}

// The game is served pointing back at this server, whatever address it has.
const html=fs.readFileSync(path.join(__dirname,"index.html"),"utf8")
  .replace(/window\.KIRUMON_SERVER='[^']*'/,"window.KIRUMON_SERVER=location.origin");
const page=Buffer.from(html),pageGz=zlib.gzipSync(page);

/* storage: Upstash online, data.json at home */
const FILE=path.join(__dirname,"data.json");
let local={};try{local=JSON.parse(fs.readFileSync(FILE))}catch(e){if(e.code!=="ENOENT")throw e}
async function db(...cmd){
  if(URL_&&TOKEN){
    const r=await fetch(URL_,{method:"POST",headers:{authorization:"Bearer "+TOKEN},body:JSON.stringify(cmd),signal:AbortSignal.timeout(8000)});
    const j=await r.json();
    if(!r.ok||j.error)throw new Error("database: "+(j.error||r.status));
    return j.result;
  }
  const[op,key,val,...rest]=cmd;
  if(op==="GET")return local[key]??null;
  if(op==="SET"){if(rest.includes("NX")&&key in local)return null;local[key]=val}
  if(op==="DEL")delete local[key];
  if(op==="MSET")for(let i=1;i<cmd.length;i+=2)local[cmd[i]]=cmd[i+1];
  if(op==="INCR"){local[key]=(local[key]||0)+1;fs.writeFileSync(FILE,JSON.stringify(local));return local[key]}
  fs.writeFileSync(FILE,JSON.stringify(local));
  return "OK";
}

const hash=s=>crypto.createHash("sha256").update(s).digest("hex");
const tries=new Map();setInterval(()=>tries.clear(),TEN_MIN);
const count=k=>{const n=(tries.get(k)||0)+1;tries.set(k,n);return n};
const seen=new Map(); // player id -> last request time
const online=()=>{const t=Date.now()-60000;for(const[k,v]of seen)if(v<t)seen.delete(k);return seen.size};

const reply=(res,code,obj={})=>{res.writeHead(code,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(obj))};
const readBody=req=>new Promise((ok,no)=>{
  let size=0;const parts=[];
  req.on("data",c=>{size+=c.length;if(size>MAX_SAVE+1000){no(new Error("too big"));return req.destroy()}parts.push(c)});
  req.on("end",()=>{try{ok(JSON.parse(Buffer.concat(parts).toString()||"{}")||{})}catch(e){no(e)}});
  req.on("error",no);
});
const bearer=req=>(/^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization||"")||[])[1];

async function account(req,res,url){
  const ip=String(req.headers["x-forwarded-for"]||req.socket.remoteAddress).split(",").pop().trim();
  if(count("ip:"+ip)>30)return reply(res,429,{err:"Too many tries. Wait 10 minutes."});
  const b=await readBody(req),email=String(b.email||"").trim().toLowerCase(),pass=String(b.password||"");
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>100)return reply(res,400,{err:"Enter a valid email."});
  if(pass.length<8||pass.length>100)return reply(res,400,{err:"Password: 8 to 100 characters."});
  const key="account:"+email;let acc;
  if(url==="/register"){
    const name=String(b.name||"").replace(/[^\w ]/g,"").trim().slice(0,12);
    if(name.length<2)return reply(res,400,{err:"Pick a name."});
    const salt=crypto.randomBytes(16).toString("hex");
    acc={id:crypto.randomUUID(),name,salt,key:(await scrypt(pass,salt,64)).toString("hex"),tos:b.tos};
    if(await db("SET",key,JSON.stringify(acc),"NX")!=="OK")return reply(res,409,{err:"That email already has an account."});
  }else{
    if(count("try:"+email)>10)return reply(res,429,{err:"Too many tries. Wait 10 minutes."});
    acc=JSON.parse(await db("GET",key)||"null");
    const got=await scrypt(pass,acc?.salt||"00",64);
    if(!acc||!crypto.timingSafeEqual(got,Buffer.from(acc.key,"hex")))return reply(res,401,{err:"Wrong email or password."});
    tries.delete("try:"+email);
  }
  if(!acc.uid){acc.uid=await db("INCR","nextuid");await db("SET",key,JSON.stringify(acc))}
  await db("SET","user:"+acc.uid,JSON.stringify({id:acc.id,name:acc.name}));
  // friends are added by name; the first account to use a name keeps it
  await db("SET","name:"+acc.name.toLowerCase(),String(acc.uid),"NX");
  const token=crypto.randomBytes(32).toString("hex");
  await db("SET","session:"+hash(token),JSON.stringify({id:acc.id,uid:acc.uid,name:acc.name}),"EX",MONTH);
  // one device at a time: the newest sign-in wins
  await db("SET","current:"+acc.id,hash(token));
  reply(res,200,{token,name:acc.name});
}

async function who(req){
  const t=bearer(req);if(!t)return null;
  const u=JSON.parse(await db("GET","session:"+hash(t))||"null");
  if(!u?.uid||await db("GET","current:"+u.id)!==hash(t))return null;
  seen.set(u.id,Date.now());return u;
}

/* chat: kept in memory, shared by everyone */
const chat=[],said=new Map();let chatId=Date.now();
function chatOp(b,u){
  if(b.op==="chatSend"){
    const t=String(b.text||"").trim().slice(0,120),now=Date.now();
    if(now-(said.get(u.uid)||0)<1500)return{ok:false,err:"Slow down a little."};
    if(t){said.set(u.uid,now);chat.push({id:++chatId,uid:u.uid,name:u.name,t,at:now,w:1});if(chat.length>100)chat.shift()}
  }
  return{ok:true,me:u.uid,msgs:chat.filter(m=>m.id>(Number(b.since)||0)),typing:[],online:online(),counts:[online()]};
}

/* friends */
let turn=Promise.resolve();
const inTurn=job=>{const run=turn.then(job);turn=run.catch(()=>{});return run};
const get=async(k,d)=>JSON.parse(await db("GET",k)||"null")??d;
const social=n=>get("social:"+n,{friends:[],incoming:[]});
const put=(n,v)=>db("SET","social:"+n,JSON.stringify(v));
const MAX_FRIENDS=50;
async function friends(req,res,url,u){
  if(url==="/social/boards")return reply(res,200,await boards(u));
  if(url==="/social/profile")return profile(res,u,Number(new URL(req.url,"http://x").searchParams.get("id")));
  if(url==="/social/friends"){
    const me=await social(u.uid);online();
    const list=ids=>Promise.all(ids.map(async id=>{const x=await get("user:"+id);return{id,name:x.name,cl:"?",online:seen.has(x.id)}}));
    const f=await list(me.friends);
    return reply(res,200,{me:u.uid,max:MAX_FRIENDS,friends:f,incoming:await list(me.incoming),online:f.filter(x=>x.online).length});
  }
  if(req.method!=="POST"||!["/social/add","/social/accept","/social/remove"].includes(url))return reply(res,404,{err:"Not available yet."});
  const b=await readBody(req);
  return inTurn(async()=>{
    const id=Number(b.id)||Number(await db("GET","name:"+String(b.name||"").trim().toLowerCase()));
    if(!id||id===u.uid||!await get("user:"+id))return reply(res,404,{err:"No player by that name."});
    const me=await social(u.uid),them=await social(id),drop=(a,x)=>a.filter(y=>y!==x);
    let state="sent";
    if(url==="/social/remove"){
      me.friends=drop(me.friends,id);me.incoming=drop(me.incoming,id);them.friends=drop(them.friends,u.uid);them.incoming=drop(them.incoming,u.uid);
    }else if(me.friends.includes(id))state="friend";
    else if(me.incoming.includes(id)){
      if(me.friends.length>=MAX_FRIENDS||them.friends.length>=MAX_FRIENDS)return reply(res,409,{err:"Friend list is full."});
      me.incoming=drop(me.incoming,id);them.incoming=drop(them.incoming,u.uid);me.friends.push(id);them.friends.push(u.uid);state="friend";
    }else if(url==="/social/accept")return reply(res,404,{err:"That request has gone."});
    else if(!them.incoming.includes(u.uid)){
      if(them.incoming.length>=30)return reply(res,409,{err:"Their request list is full."});
      them.incoming.push(u.uid);
    }
    await put(u.uid,me);await put(id,them);reply(res,200,{ok:true,state});
  });
}

/* shared world: players in the same area see each other */
const world=new Map(); // uid -> latest position
function worldTick(b,u){
  const now=Date.now(),pos=b.pos;
  if(pos&&typeof pos==="object"&&JSON.stringify(pos).length<3000)world.set(u.uid,{id:u.uid,name:u.name,pos,at:now});
  for(const[k,v]of world)if(now-v.at>15000)world.delete(k);
  const near=[...world.values()].filter(v=>v.id!==u.uid&&v.pos.r===pos?.r).slice(0,30).map(({id,name,pos})=>({id,name,pos}));
  return{ok:true,counts:[online()],near,honor:{}};
}

/* profiles and leaderboards, worked out from each cloud save */
const count_=v=>Array.isArray(v)?v.length:0;
function stats(save){
  const all=[...(save.party||[]),...(save.box||[])],m=save.party?.[0];
  return{look:save.look,badge:save.badge,pt:Math.floor(save.pt||0),dex:Object.keys(save.caught||{}).length,
    owned:count_(all),shiny:all.filter(x=>x?.shiny).length,team:m?[[m.id,m.lv||m.blv||1,!!m.shiny]]:[]};
}
const BOARDS=[["dex","BUDDYDEX"],["owned","BUDDIES OWNED"],["shiny","PRECIOUS"]];
const rank=(id,name,save)=>inTurn(async()=>{
  const all=await get("ranks",{}),{dex,owned,shiny}=stats(save);
  all[id]={name,dex,owned,shiny};await db("SET","ranks",JSON.stringify(all));
});
async function boards(u){
  const all=Object.entries(await get("ranks",{}));
  return{me:u.uid,boards:BOARDS.map(([k,t])=>({k,t,rows:all.map(([id,r])=>({id:Number(id),name:r.name,v:r[k],on:world.has(Number(id))})).sort((a,b)=>b.v-a.v).slice(0,10)}))};
}
async function profile(res,u,id){
  const x=id&&await get("user:"+id);
  if(!x)return reply(res,404,{err:"No player by that name."});
  const me=await social(u.uid),them=await social(id),stored=await get("save:"+x.id,{}),pos=world.get(id)?.pos;
  const rel=id===u.uid?"me":me.friends.includes(id)?"friend":me.incoming.includes(id)?"incoming":them.incoming.includes(u.uid)?"sent":"none";
  online();
  reply(res,200,{rel,p:{...stats(stored.save||{}),name:x.name,cl:"?",online:seen.has(x.id),lastSeen:stored.ts,gear:pos?.g,sk:pos?.sk}});
}

/* parties: co-op, raids, trades and duels. Members pass game messages through the server. */
const rooms=new Map(),invites=new Map(); // uid -> room, uid -> invite
function exit(id){
  const r=rooms.get(id);if(!r)return;
  rooms.delete(id);r.team.delete(id);
  if(r.trade){for(const k of r.team.keys())rooms.delete(k);r.team.clear()}
  else if(r.host===id){r.host=r.team.keys().next().value;r.phase="World"}
}
setInterval(()=>{const t=Date.now()-45000;for(const[id,r]of rooms)if(r.team.get(id)?.at<t)exit(id)},5000);
function newRoom(u,district,extra){
  const r={code:crypto.randomBytes(4).toString("hex"),host:u.uid,district,phase:"World",seq:0,i:0,no:[],veins:[],team:new Map(),...extra};
  enter(r,u);return r;
}
function enter(r,u){
  rooms.set(u.uid,r);
  r.team.set(u.uid,{id:u.uid,name:u.name,lv:"?",landed:true,seq:0,ready:false,inbox:[],at:Date.now()});
}
const view=r=>r&&{...r,ore:undefined,veins:[...r.ore||[]].filter(([,t])=>t>Date.now()).map(([k,t])=>[k,t-Date.now()]),team:[...r.team.values()].map(({inbox,at,...m})=>m)};
async function party(b,u){
  const op=String(b.op),id=u.uid;let r=rooms.get(id),err;
  let me=r?.team.get(id);if(me){me.at=Date.now();if(b.pos&&JSON.stringify(b.pos).length<3000)me.pos=b.pos}
  const host=r&&r.host===id;
  const invite=(to,room,extra)=>invites.set(to,{code:room.code,district:room.district,name:u.name,at:Date.now(),room,...extra});
  if(op==="host"){if(!r)r=newRoom(u,Number(b.district)||1)}
  else if(op==="join"){
    const v=invites.get(id);
    if(!v||v.code!==b.code||!v.room.team.size||v.room.team.size>=6)err="That invite has ended.";
    else{exit(id);r=v.room;enter(r,u);invites.delete(id)}
  }else if(op==="invite"){
    const to=Number(b.friend);
    if(!r||r.trade)err="Create a party first.";else if(!(await social(id)).friends.includes(to))err="You can only invite friends.";else invite(to,r);
  }else if(op==="tradeAsk"){
    const to=Number(b.to),duel=b.kind==="duel";
    if(r)err="Leave your party first.";
    else if(!world.has(to)||rooms.has(to))err="That player is busy or gone.";
    else{r=newRoom(u,1,{trade:true,duel});invite(to,r,{trade:true,duel})}
  }else if(op==="tradeNo"){const v=invites.get(id);if(v){v.room.no.push(id);invites.delete(id)}}
  else if(op==="leave"){exit(id);r=null}
  else if(r&&op==="relay"){
    for(const m of(Array.isArray(b.msgs)?b.msgs:[b]).slice(0,8)){
      const to=r.team.get(Number(m.to));
      if(to&&typeof m.m==="string"&&m.m.length<20000&&to.inbox.length<50)to.inbox.push({f:id,m:m.m});
    }
  }else if(r&&op==="select"&&host){r.i=Number(b.i)||0;r.phase="Ready";r.team.forEach(m=>m.ready=false)}
  else if(r&&op==="ready"){me.ready=b.role!==undefined;if(me.ready)me.role=Number(b.role)||0}
  else if(r&&op==="start"&&host){if(r.phase==="Ready"&&r.team.size>1&&[...r.team.values()].every(m=>m.ready))r.phase="Fight";else err="Everyone must be ready."}
  else if(r&&op==="result"&&host&&r.phase==="Fight")r.phase=b.win?"Won":"Lost";
  else if(r&&["cancel","return","abort"].includes(op)&&(host||op==="return")){r.phase="World";r.team.forEach(m=>m.ready=false)}
  // a vein one member empties is empty for the whole party
  if(r&&op==="ore"&&me.pos){r.ore||=new Map();r.ore.set(me.pos.r+Number(b.x)+","+Number(b.y),Date.now()+Math.min(600,Number(b.seconds)||0)*1000)}
  me=r?.team.get(id);
  const msgs=me&&["poll","sync","resume"].includes(op)?me.inbox.splice(0):[];
  return{ok:!err,err,id,room:view(r),msgs};
}

const saving=new Map(); // one save at a time per player
/* auction house: buddy listings. The market and the save are written together. */
const SLOTS=6,SELL_FOR=48*3600000;
async function auction(req,res,u){
  if(req.method!=="POST")return reply(res,405);
  const b=await readBody(req),fail=err=>reply(res,200,{ok:false,err});
  return inTurn(async()=>{
    const M=await get("market",{next:1,list:[],owed:{}}),now=Date.now(),id=u.uid;
    const mine=()=>M.list.filter(l=>l.uid===id);
    const show=l=>({id:l.id,seller:l.seller,kind:l.kind,mon:l.mon,price:l.price,exp:l.exp,mine:l.uid===id,gone:l.exp<now});
    if(b.op==="browse")return reply(res,200,{ok:true,slots:SLOTS,list:M.list.filter(l=>l.exp>=now).map(show),mine:mine().map(show),
      sold:M.owed[id]||0,back:mine().filter(l=>l.exp<now).length,geWait:0,ge:[]});
    if(!["list","buy","cancel","collect"].includes(b.op))return fail("The buy and sell exchange is not open yet.");
    if(saving.has(u.id))return fail("Your game is still saving. Try again.");
    saving.set(u.id,true);
    try{
      const old=await get("save:"+u.id,{ts:0}),S=b.save;
      if(!S||S.owner!==u.id||Number(b.base||0)!==old.ts||!Array.isArray(S.box))return fail("Your save is out of date. Restart the game.");
      const d={money:0,inv:{},bank:{},boxRm:-1,boxAdd:[]};
      const give=m=>{S.box.push(m);d.boxAdd.push(m);(S.seen||={})[m.id]=1;(S.caught||={})[m.id]=1};
      const pay=n=>{S.money=Math.max(0,(S.money|0)+n);d.money+=n};
      const l=M.list.find(x=>x.id===b.id),remove=x=>M.list.splice(M.list.indexOf(x),1);
      if(b.op==="list"){
        const{ix,price}=b;
        if(b.kind!=="bud"||!Number.isInteger(ix)||!S.box[ix])return fail("Pick a buddy from your box.");
        if(!Number.isInteger(price)||price<1||price>1e8)return fail("Choose a price from 1 to 100,000,000.");
        if(mine().length>=SLOTS||M.list.length>=500)return fail("No free listing slots.");
        M.list.push({id:M.next++,uid:id,seller:u.name,kind:"bud",mon:S.box.splice(ix,1)[0],price,exp:now+SELL_FOR});d.boxRm=ix;
      }else if(b.op==="buy"){
        if(!l||l.exp<now)return fail("That listing has gone.");
        if(l.uid===id||l.price!==b.price)return fail("You can't buy that listing.");
        if((S.money|0)<l.price)return fail("Not enough money.");
        pay(-l.price);give(l.mon);remove(l);M.owed[l.uid]=(M.owed[l.uid]||0)+l.price;
      }else if(b.op==="cancel"){
        if(!l||l.uid!==id)return fail("That listing has gone.");
        give(l.mon);remove(l);
      }else{
        pay(M.owed[id]||0);delete M.owed[id];
        for(const x of mine().filter(x=>x.exp<now)){give(x.mon);remove(x)}
      }
      const ts=Math.max(Date.now(),old.ts+1);
      await db("MSET","market",JSON.stringify(M),"save:"+u.id,JSON.stringify({ts,save:S}));
      reply(res,200,{ok:true,ts,d});
    }finally{saving.delete(u.id)}
  });
}
async function save(req,res,u){
  const stored=async()=>JSON.parse(await db("GET","save:"+u.id)||"null")||{ts:0,save:null};
  if(req.method==="GET")return reply(res,200,{ok:true,owner:u.id,account:u.name,wipe:0,...await stored()});
  if(req.method!=="PUT")return reply(res,405);
  const b=await readBody(req);
  if(!b.save||typeof b.save!=="object"||b.save.owner!==u.id)return reply(res,400,{err:"bad save"});
  if(saving.has(u.id))return reply(res,429,{err:"saving too fast"});
  saving.set(u.id,true);
  try{
    const old=await stored();
    if(Number(b.base||0)!==old.ts)return reply(res,409,{err:"save is out of date"});
    const ts=Math.max(Date.now(),old.ts+1);
    await db("SET","save:"+u.id,JSON.stringify({ts,save:b.save}));
    await rank(u.uid,u.name,b.save);
    reply(res,200,{ok:true,ts});
  }finally{saving.delete(u.id)}
}

async function handle(req,res){
  const url=req.url.split("?")[0],m=req.method;
  // the Android app calls from another origin; sign-in uses a token, not cookies
  res.setHeader("access-control-allow-origin","*");
  res.setHeader("access-control-allow-headers","authorization,content-type,x-build,x-device,x-game");
  res.setHeader("access-control-allow-methods","GET,POST,PUT,OPTIONS");
  if(m==="OPTIONS"){res.writeHead(204);return res.end()}
  if(m==="GET"&&url==="/"){
    const gz=/\bgzip\b/.test(req.headers["accept-encoding"]||"");
    res.writeHead(200,{"content-type":"text/html; charset=utf-8",vary:"accept-encoding",...(gz&&{"content-encoding":"gzip"})});
    return res.end(gz?pageGz:page);
  }
  if(url==="/health")return reply(res,200,{ok:true,online:online()});
  if(url==="/game/online")return reply(res,200,{online:online()});
  if(url==="/game/notice")return reply(res,200,{});
  if(url==="/game/manifest")return reply(res,200,{build:0}); // no over-the-air updates
  if(m==="POST"&&(url==="/register"||url==="/login"))return account(req,res,url);
  const u=await who(req);
  if(!u)return reply(res,401,{err:"Log in again."});
  if(url==="/save")return save(req,res,u);
  if(url==="/raid/invites"){
    const v=invites.get(u.uid);
    if(!v||!v.room.team.size||Date.now()-v.at>60000)return reply(res,200,{ok:true});
    const{room,at,...info}=v;return reply(res,200,{ok:true,...info});
  }
  if(url.startsWith("/social/"))return friends(req,res,url,u);
  if(url==="/ah")return auction(req,res,u);
  if(url==="/tos")return reply(res,200,{ok:true});
  if(url==="/me/offline"){world.delete(u.uid);seen.delete(u.id);return reply(res,200,{ok:true})}
  if(url==="/link"&&m==="POST"){
    const b=await readBody(req);
    if(b.op==="worldCounts")return reply(res,200,{ok:true,counts:[online()]});
    if(b.op==="worldTick")return reply(res,200,worldTick(b,u));
    if(String(b.op).startsWith("chat"))return reply(res,200,chatOp(b,u));
    return reply(res,200,await party(b,u));
  }
  reply(res,404,{err:"Not available yet."});
}
http.createServer((req,res)=>handle(req,res).catch(e=>{
  console.error(e.message);
  if(!res.headersSent)reply(res,500,{err:"Server problem. Try again shortly."});
})).listen(PORT,()=>console.log("PixelLink server on port "+PORT+(URL_?"":" (saving to data.json)")));
