// Triad Realms server: accounts, saved heroes and multiplayer. No packages needed.
const http=require("http"),fs=require("fs"),path=require("path"),crypto=require("crypto"),zlib=require("zlib"),{promisify}=require("util");
const scrypt=promisify(crypto.scrypt);

const PORT=process.env.PORT||3000;
const URL_=process.env.UPSTASH_REDIS_REST_URL,TOKEN=process.env.UPSTASH_REDIS_REST_TOKEN;
const MAX_PLAYERS=Number(process.env.MAX_PLAYERS)||40;
const MONTH=30*86400,TEN_MIN=600000;
const page=fs.readFileSync(path.join(__dirname,"index.html")),pageGz=zlib.gzipSync(page);

if(process.env.RENDER&&!(URL_&&TOKEN)){
  console.error("Add UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in Render's Environment settings.");
  process.exit(1);
}

/* ---------- storage: Upstash online, data.json at home ---------- */
const FILE=path.join(__dirname,"data.json");
let local={};try{local=JSON.parse(fs.readFileSync(FILE))}catch(e){if(e.code!=="ENOENT")throw e}
async function db(...cmd){
  if(URL_&&TOKEN){
    const r=await fetch(URL_,{method:"POST",headers:{authorization:"Bearer "+TOKEN},body:JSON.stringify(cmd),signal:AbortSignal.timeout(8000)});
    const j=await r.json();
    if(!r.ok||j.error)throw new Error("database: "+(j.error||r.status));
    return j.result;
  }
  const[op,key,a,...rest]=cmd;
  if(op==="GET")return local[key]??null;
  if(op==="MGET")return cmd.slice(1).map(k=>local[k]??null);
  if(op==="SRANDMEMBER")return(local[key]||[]).slice().sort(()=>Math.random()-.5).slice(0,a);
  if(op==="SET"){if(rest.includes("NX")&&key in local)return null;local[key]=a}
  if(op==="DEL")delete local[key];
  if(op==="SADD")local[key]=[...new Set([...(local[key]||[]),a])];
  if(op==="SREM")local[key]=(local[key]||[]).filter(x=>x!==a);
  fs.writeFileSync(FILE,JSON.stringify(local));
  return"OK";
}

/* ---------- game rules: read from index.html so client and server always agree ---------- */
const html=page.toString(),cut_=(a,b)=>{const i=html.indexOf(a),j=html.indexOf(b,i);if(i<0||j<0)throw new Error("index.html is missing game rules");return html.slice(i,j)};
const G=new Function(cut_("const STATS=","let P=null")+cut_("const need=","function allRivals").replace(/function reward[^\n]*/,"")+
  ";return{RACE,CAVE,GEMS,PETS,STORY,DAILY,STATS,CLS,ZONES,HOMES,GEAR,SLOTS,BAG,clean,newHero,fighter,monster,hit,rollItem,itemName,sellPrice,need,fneed,FISH}")();

/* ---------- saves are batched; one queue stops a delete and a save from crossing ---------- */
const pending=new Map();
let queue=Promise.resolve();
const inTurn=job=>{const run=queue.then(job);queue=run.catch(()=>{});return run};
const flush=()=>inTurn(async()=>{
  for(const[user,hero] of pending){
    try{
      await db("SET","hero:"+user,hero);await db("SADD","heroes",user);
      if(pending.get(user)===hero)pending.delete(user);
    }catch(e){console.error(e.message)}
  }
});
setInterval(flush,10000);
["SIGTERM","SIGINT"].forEach(s=>process.on(s,()=>flush().finally(()=>process.exit(0))));

/* ---------- accounts and sessions ---------- */
const sessions=new Map(); // hashed sid -> {user, recheck time}
const hash=s=>crypto.createHash("sha256").update(s).digest("hex");
const cookie=req=>(/(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie||"")||[])[1];
async function who(req){
  const sid=cookie(req);if(!sid)return null;
  const k=hash(sid);let s=sessions.get(k);
  if(!s||s.until<Date.now()){
    const user=await db("GET","session:"+k);
    if(!user){sessions.delete(k);return null}
    s={user,until:Date.now()+TEN_MIN};sessions.set(k,s);
  }
  return s.user;
}
const tries=new Map();setInterval(()=>tries.clear(),TEN_MIN);
const count=key=>{const n=(tries.get(key)||0)+1;tries.set(key,n);return n};

const reply=(res,code,obj)=>{res.writeHead(code,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(obj||{}))};
const readBody=req=>new Promise((ok,no)=>{
  let size=0;const parts=[];
  req.on("data",c=>{size+=c.length;if(size>16384){no(new Error("too big"));return req.destroy()}parts.push(c)});
  req.on("end",()=>{try{ok(JSON.parse(Buffer.concat(parts).toString()||"{}")||{})}catch(e){no(e)}});
  req.on("error",no);
});

async function account(req,res,url){
  const secure=req.headers["x-forwarded-proto"]==="https"?"; Secure":"";
  if(url==="/logout"){
    const sid=cookie(req);
    if(sid){sessions.delete(hash(sid));await db("DEL","session:"+hash(sid))}
    res.setHeader("set-cookie","sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"+secure);
    return reply(res,200);
  }
  const ip=String(req.headers["x-forwarded-for"]||req.socket.remoteAddress).split(",")[0].trim();
  if(count("ip:"+ip)>30)return reply(res,429,{error:"Too many tries. Wait 10 minutes."});
  const body=await readBody(req),user=String(body.username||"").trim().toLowerCase(),pass=String(body.password||"");
  if(!/^[a-z0-9_]{3,16}$/.test(user))return reply(res,400,{error:"Username: 3 to 16 letters, numbers or _."});
  if(pass.length<8||pass.length>100)return reply(res,400,{error:"Password: 8 to 100 characters."});

  if(url==="/register"){
    const salt=crypto.randomBytes(16).toString("hex"),key=(await scrypt(pass,salt,64)).toString("hex");
    if(await db("SET","user:"+user,salt+":"+key,"NX")!=="OK")return reply(res,409,{error:"That username is taken."});
  }else{
    // counted before the slow password check, so parallel guesses can't slip past
    if(count("try:"+user)>10)return reply(res,429,{error:"Too many tries. Wait 10 minutes."});
    const saved=await db("GET","user:"+user),[salt,key]=(saved||"00:"+"0".repeat(128)).split(":");
    const match=crypto.timingSafeEqual(await scrypt(pass,salt,64),Buffer.from(key,"hex"));
    if(!saved||!match)return reply(res,401,{error:"Wrong username or password."});
    tries.delete("try:"+user);
  }
  const sid=crypto.randomBytes(32).toString("hex");
  await db("SET","session:"+hash(sid),user,"EX",MONTH);
  res.setHeader("set-cookie",`sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${MONTH}${secure}`);
  reply(res,200,{username:user});
}

async function heroes(req,res,url){
  const user=await who(req);if(!user)return reply(res,401,{error:"Log in again."});
  if(url==="/hero"&&req.method==="GET"){
    const h=pending.get(user)??await db("GET","hero:"+user);
    return reply(res,200,{username:user,hero:h?JSON.parse(h):null});
  }
  if(url==="/players"&&req.method==="GET"){
    const names=(await db("SRANDMEMBER","heroes",30))||[];
    const values=names.length?await db("MGET",...names.map(n=>"hero:"+n)):[];
    return reply(res,200,{players:names.map((id,i)=>values[i]&&{id,hero:JSON.parse(values[i])}).filter(Boolean)});
  }
  reply(res,404);
}

/* ---------- heroes: only the server changes them ---------- */
const cache=new Map();
const heroOf=user=>{
  if(!cache.has(user))cache.set(user,(async()=>{const h=pending.get(user)??await db("GET","hero:"+user);return{hero:h?G.clean(JSON.parse(h)):null}})().catch(e=>{cache.delete(user);throw e}));
  return cache.get(user);
};
const players=new Map(); // token -> connected player
const find=user=>[...players.values()].find(p=>p.user===user);
function changed(user,h){pending.set(user,JSON.stringify(h));const p=find(user);if(p)p.dirty=true}

function action(h,a,v){
  if(a==="body")h.body=(h.body+1)%2;
  else if(a==="hair")h.hair=(h.hair+1)%6;
  else if(a==="stat"){if(h.points&&G.STATS.includes(v)){h.points--;h.stats[v]++}}
  else if(a==="buy"&&v==="potion"){if(h.gold>=25&&h.potions<99){h.gold-=25;h.potions++}}
  else if(a==="buy"&&Object.hasOwn(G.GEAR,v)){const c=G.GEAR[v].c*(h.gear[v]+1)**2;if(h.gold>=c&&h.gear[v]<10){h.gold-=c;h.gear[v]++}}
  else if(a==="wear"){const i=Number.isInteger(v)&&h.bag[v];if(!i||(i.s==="weapon"&&i.c!==h.cls))return;const old=h.eq[i.s];h.eq[i.s]=i;old?h.bag.splice(v,1,old):h.bag.splice(v,1);return"Equipped "+G.itemName(i)+"."}
  else if(a==="unequip"){const i=Object.hasOwn(h.eq,v)&&h.eq[v];if(!i)return;if(h.bag.length>=G.BAG)return"Your bag is full.";delete h.eq[v];h.bag.push(i)}
  else if(a==="sell"){const i=Number.isInteger(v)&&h.bag[v];if(i){h.gold+=G.sellPrice(i);h.bag.splice(v,1)}}
}

async function act(req,res){
  const user=await who(req);if(!user)return reply(res,401,{error:"Log in again."});
  const{a,v,name}=await readBody(req),box=await heroOf(user),p=find(user);
  let note;
  if(a==="create"){
    if(!box.hero&&Object.hasOwn(G.CLS,v)){box.hero=G.newHero(String(name||"Hero"),v);changed(user,box.hero);if(p)spawn(p)}
  }else if(a==="reset"){
    if(p)forfeit(p,"quit");
    box.hero=null;pending.delete(user);
    if(p)leaveParty(p);
    const M=await loadMarket();M.list=M.list.filter(l=>l.user!==user);delete M.owed[user];await saveMarket(M);
    await inTurn(async()=>{await db("DEL","hero:"+user);await db("SREM","heroes",user)});
    return reply(res,200);
  }else if(!box.hero)return reply(res,400,{error:"Create a hero first."});
  else if(a==="potion"){
    const h=box.hero,max=G.fighter(h).max;
    if(p&&!p.fallen&&h.potions&&p.hp<max){h.potions--;p.hp=Math.min(max,p.hp+Math.round(max*.5));changed(user,h)}
  }else{note=action(box.hero,a,v)||await overhaul(box.hero,p,user,a,v);if(a!=="view")changed(user,box.hero)}
  reply(res,200,{hero:box.hero,msg:note,x:await extras(p,user)});
}

/* ---------- the shared world ---------- */
const dist=(a,b)=>Math.hypot(a.x-b.x,a.z-b.z);
const mobs=[];
G.ZONES.forEach((z,zi)=>z.m.forEach((d,i)=>{
  const f=G.monster(zi,i),area=zi>3,x=area?d[4]:zi<4?G.HOMES[zi*3+i].x:z.m.length>1?(i-1)*3.4:0,pz=area?d[5]:zi<4?G.HOMES[zi*3+i].z:-zi*11-(i===1||z.boss?2.8:.8);
  mobs.push({f,zi,x,z:pz,home:{x,z:pz},hp:f.max,dead:0,rest:0,wp:null,cd:1,foe:null,by:new Set(),hits:0,swings:0,
    aggro:area?f.name==="Marsh Spider"||d[0]==="Bandit Chief":i===1&&!z.boss,range:/Dragon/.test(f.name)?5:f.cls==="melee"||z.boss?2.2:4.5});
}));
const allowed=(h,m)=>h.level>=G.ZONES[m.zi].lv-1;
/* ---------- motorcycle races: two riders, one lap, the server decides ---------- */
const tell=(p,data)=>{if(players.has(p.token))write(p,event({type:"msg",topic:"race",data}))};
const byPeer=id=>[...players.values()].find(p=>p.peer===id);
const free=p=>p&&p.box.hero&&!p.fallen&&!p.race;
function startRace(a,b){
  const s=G.RACE.gates[0],go=Date.now()+4000;
  [[a,b,-.8],[b,a,.8]].forEach(([p,foe,lane])=>{
    Object.assign(p,{x:s.x-s.dx*1.8-s.dz*lane,z:s.z-s.dz*1.8+s.dx*lane,ry:Math.atan2(s.dx,s.dz),mounted:true,fishing:false,target:-1,asked:null,race:{foe,go,gate:1}});
  });
}
// winner and loser hear different things; with no winner the race is simply called off
function endRace(p,winner,quitter){
  const r=p.race;if(!r)return;
  const time=winner&&!quitter?(Date.now()-r.go)/1000:0;
  for(const q of[p,r.foe]){
    q.race=null;
    const text=!winner?"Race called off.":quitter?(q===winner?"You win: "+quitter.name+" "+quitter.why+".":"Race over."):q===winner?"You win the race!":winner.box.hero.name+" wins the race.";
    tell(q,{type:"result",text,time});
  }
}
function forfeit(p,why){
  const r=p.race;if(r)endRace(p,r.foe,{name:p.box.hero?p.box.hero.name:"your opponent",why});
}
function raceMessage(p,d){
  if(d.type==="quit")return forfeit(p,"quit");
  const q=byPeer(d.to);
  if(!q||q===p||!p.box.hero)return;
  if(d.type==="invite"){
    if(!free(p))return;
    if(!free(q))return tell(p,{type:"note",text:"They can't race right now."});
    p.asked={to:q.peer,until:Date.now()+20000};
    tell(q,{type:"invite",from:p.peer,name:p.box.hero.name});
    tell(p,{type:"note",text:"Challenge sent to "+q.box.hero.name+"."});
  }else if(q.asked&&q.asked.to===p.peer&&q.asked.until>Date.now()){
    if(d.type==="accept"&&free(p)&&free(q))startRace(q,p);
    else{q.asked=null;tell(q,{type:"note",text:p.box.hero.name+" can't race right now."})}
  }else if(d.type==="accept")tell(p,{type:"note",text:"That challenge has expired."});
}
// checkpoints count only in order, measured along the ground just covered
function passGates(p,fromX,fromZ){
  const r=p.race,gates=G.RACE.gates,dx=p.x-fromX,dz=p.z-fromZ,len=dx*dx+dz*dz;
  while(r.gate<=gates.length){
    const g=gates[r.gate%gates.length],t=len?Math.max(0,Math.min(1,((g.x-fromX)*dx+(g.z-fromZ)*dz)/len)):0;
    if(Math.hypot(fromX+dx*t-g.x,fromZ+dz*t-g.z)>G.RACE.reach)return;
    r.gate++;
  }
  endRace(p,p);
}
const raceState=p=>{const r=p.race;if(!r)return;const left=(r.go-Date.now())/1000;
  return{left:Math.max(0,Math.round(left*100)/100),t:Math.max(0,-Math.round(left*10)/10),gate:r.gate,total:G.RACE.gates.length,foeGate:r.foe.race?r.foe.race.gate:0}};
function spawn(p){Object.assign(p,{x:0,z:12,target:-1,fishing:false,mounted:false,hp:p.box.hero?G.fighter(p.box.hero).max:1,dirty:true})}
const calm=m=>{m.foe=null;m.hp=m.f.max;m.by.clear()};

/* ---------- quests, rewards, market, parties and guilds ---------- */
const today=()=>Math.floor(Date.now()/864e5);
function newDay(h){if(h.day!==today()){h.day=today();h.dp=[0,0,0];h.dc=0}}
function grant(h,xp,gold){
  h.xp+=xp;h.gold+=gold;let up=false;
  while(h.level<60&&h.xp>=G.need(h.level)){h.xp-=G.need(h.level);h.level++;h.points+=3;up=true}
  return up;
}
function progress(h,name,boss){
  newDay(h);const q=G.STORY[h.qs];if(q&&q[0]===name&&h.qp<q[1])h.qp++;
  h.dp[0]++;if(boss)h.dp[1]++;if(/Dragon/.test(name))h.dp[2]++;
}
let market=null;
const loadMarket=()=>market||(market=db("GET","market").then(t=>t?JSON.parse(t):{next:1,list:[],owed:{}}).catch(e=>{market=null;throw e}));
const saveMarket=async M=>{await inTurn(()=>db("SET","market",JSON.stringify(M)));await flush()};
async function overhaul(h,p,user,a,v){
  const M=await loadMarket(),int=Number.isInteger;let note,dirty=false;newDay(h);
  const other=()=>p&&[...players.values()].find(q=>q!==p&&q.box.hero&&String(q.peer)===String(v));
  if(a==="story"){const q=G.STORY[h.qs];if(q&&h.qp>=q[1]){const n=h.qs+1;grant(h,n*150,n*100);h.gems[n%3]=Math.min(99,h.gems[n%3]+1);h.qs=n;h.qp=0;note="Quest complete: +"+n*150+" XP, +"+n*100+" gold and a "+G.GEMS[n%3][0]+"."}}
  else if(a==="daily"){const i=Number(v),d=G.DAILY[i];if(d&&h.dp[i]>=d[1]&&!(h.dc>>i&1)){h.dc|=1<<i;grant(h,100+h.level*20,100+h.level*10);note="Daily task reward collected."}}
  else if(a==="deposit"||a==="withdraw"){const i=Number(v),from=a==="deposit"?h.bag:h.bank,to=a==="deposit"?h.bank:h.bag;if(int(i)&&from[i]){if(to.length>=(to===h.bank?60:G.BAG))return"No room.";to.push(...from.splice(i,1))}}
  else if(a==="list"){const{i,price}=v||{};if(int(i)&&h.bag[i]&&int(price)&&price>0&&price<=1e6){if(M.list.length>=200||M.list.filter(l=>l.user===user).length>=8)return"Market listing limit reached.";M.list.push({id:M.next++,user,name:h.name,price,item:h.bag.splice(i,1)[0]});dirty=true}}
  else if(a==="unlist"||a==="buyl"){const n=M.list.findIndex(l=>l.id===Number(v)),l=M.list[n];if(!l)return"That listing has gone.";
    if((a==="unlist")!==(l.user===user))return;
    if(h.bag.length>=G.BAG)return"Your bag is full.";
    if(a==="buyl"){if(h.gold<l.price)return"Not enough gold.";h.gold-=l.price;M.owed[l.user]=(M.owed[l.user]||0)+Math.floor(l.price*.95);note="Bought!"}
    M.list.splice(n,1);h.bag.push(l.item);dirty=true}
  else if(a==="collect"){if(M.owed[user]){h.gold+=M.owed[user];delete M.owed[user];dirty=true}}
  else if(a==="petbuy"){const i=Number(v),q=G.PETS[i];if(q&&!(h.pets>>i&1)&&h.gold>=q[4]){h.gold-=q[4];h.pets|=1<<i;h.pet=i+1}}
  else if(a==="pet"){const n=Number(v);if(n===0||(G.PETS[n-1]&&h.pets>>(n-1)&1))h.pet=n}
  else if(a==="gem"){const[k,g]=Array.isArray(v)?v:[],i=Number(g),it=Object.hasOwn(h.eq,k)&&h.eq[k];if(it&&it.r>=2&&h.gems[i]>0){h.gems[i]--;it.g=i+1}}
  else if(a==="gcreate"){const n=String(v||"").replace(/[^\w ]/g,"").trim().slice(0,16);if(n&&!h.guild&&h.gold>=500){if([...players.values()].some(q=>q.box.hero&&q.box.hero.guild.toLowerCase()===n.toLowerCase()))return"That name is taken.";h.gold-=500;h.guild=n}}
  else if(a==="gleave")h.guild="";
  else if(a==="ginvite"){const q=other();if(q&&h.guild){q.ginv=h.guild;q.note=h.name+" invited you to a guild. Open Menu, then Social.";note="Invite sent."}}
  else if(a==="gjoin"){if(p&&p.ginv&&!h.guild){h.guild=p.ginv;p.ginv=null}}
  else if(a==="pinv"){const q=other();if(q){q.pinv=p;q.note=h.name+" invited you to a party. Open Menu, then Social.";note="Invite sent."}}
  else if(a==="pjoin"){const f=p&&p.pinv;if(f&&players.has(f.token)){const set=f.party||new Set([f]);if(set.size>=4)return"That party is full.";leaveParty(p);set.add(p);set.forEach(q=>q.party=set);p.pinv=null}}
  else if(a==="pleave"&&p)leaveParty(p);
  if(dirty){changed(user,h);await saveMarket(M)}
  return note;
}
function leaveParty(p){const set=p.party;if(!set)return;set.delete(p);p.party=null;if(set.size<2)set.forEach(q=>q.party=null)}
async function extras(p,user){
  const M=await loadMarket();
  const live=[...players.values()].filter(q=>q.box.hero);
  return{market:M.list.map(l=>({id:l.id,name:l.name,price:l.price,item:l.item,mine:l.user===user})),owed:M.owed[user]||0,
    online:live.filter(q=>q!==p).map(q=>({peer:q.peer,name:q.box.hero.name,level:q.box.hero.level})),
    party:p&&p.party?[...p.party].filter(q=>players.has(q.token)&&q.box.hero).map(q=>q.box.hero.name):null,
    pinv:p&&p.pinv&&p.pinv.box.hero?p.pinv.box.hero.name:"",ginv:p&&p.ginv||""};
}

function kill(m){
  const L=m.f.lv,boss=G.ZONES[m.zi].boss,xp=18+L*9+(boss?200:0),gold=8+L*4+(boss?150:0);
  // party members standing nearby share the kill
  const share=new Set(m.by);for(const p of m.by)if(p.party)p.party.forEach(q=>share.add(q));
  for(const p of share){
    const h=p.box.hero;if(!h||!players.has(p.token)||dist(p,m)>15)continue;
    const bonus=h.guild?1.05:1,gx=Math.round(xp*bonus),gg=Math.round(gold*bonus),up=grant(h,gx,gg);
    progress(h,m.f.name,boss);
    let loot="";
    if(boss||Math.random()<.45){const i=G.rollItem(h.cls,L,boss);
      if(h.bag.length<G.BAG){h.bag.push(i);loot=" Dropped: "+G.itemName(i)+"!"}else{h.gold+=G.sellPrice(i);loot=" Bag full, loot sold."}}
    if(boss||Math.random()<.08){const g=Math.floor(Math.random()*3);h.gems[g]=Math.min(99,h.gems[g]+1);loot+=" Found a "+G.GEMS[g][0]+"."}
    p.note="+"+gx+" XP, +"+gg+" gold."+loot+(up?" Level up!":"");changed(p.user,h);
  }
  calm(m);m.dead=8;m.x=m.home.x;m.z=m.home.z;m.wp=null;
}

function tick(dt){
  const live=[...players.values()].filter(p=>p.box.hero);
  for(const p of live)if(p.race&&Date.now()-p.race.go>300000)endRace(p,null);
  for(const p of live){
    const h=p.box.hero,f=G.fighter(h);
    p.cd-=dt;p.hp=Math.min(p.hp,f.max);
    if(p.fallen){p.fallen=Math.max(0,p.fallen-dt);if(!p.fallen)spawn(p);continue}
    const m=mobs[p.target];
    if(m&&!p.mounted&&!m.dead&&allowed(h,m)&&dist(p,m)<=(h.cls==="melee"?2:5)+(/Dragon/.test(m.f.name)?3:0)+.6){
      if(!m.foe){m.foe=p;m.cd=1}
      if(p.cd<=0){const r=G.hit(f,m.f);p.cd=f.every;p.swing++;m.hits++;m.hp-=r.dmg;m.by.add(p);if(m.hp<=0)kill(m)}
    }
    if(!mobs.some(m=>m.foe===p))p.hp=Math.min(f.max,p.hp+f.max*(dist(p,{x:0,z:20})<2.5?.25:.03)*dt);
    if(p.fishing&&dist(p,{x:0,z:36})<8){
      if((p.fishTime-=dt)<=0){
        p.fishTime=4+Math.random()*3.5;
        const open=G.FISH.filter(x=>h.flv>=x[1]),[name,,xp,gold]=open[Math.floor(Math.random()**.7*open.length)];
        if(Math.random()>Math.min(.95,.65+h.flv*.01))p.note="It got away!";
        else{h.fish++;h.gold+=gold;h.fxp+=xp;while(h.flv<50&&h.fxp>=G.fneed(h.flv)){h.fxp-=G.fneed(h.flv);h.flv++}p.note="You caught a "+name+"! +"+gold+" gold";changed(p.user,h)}
      }
    }else p.fishTime=5;
  }
  for(const m of mobs){
    if(m.dead){m.dead=Math.max(0,m.dead-dt);continue}
    m.cd-=dt;
    if(!m.foe&&m.aggro){const p=live.find(p=>!p.fallen&&!p.race&&allowed(p.box.hero,m)&&dist(p,m)<3.6);if(p){m.foe=p;m.cd=1}}
    let p=m.foe;
    if(p&&(!players.has(p.token)||!p.box.hero||p.fallen||p.race||dist(p,m.home)>9)){
      p=m.foe=[...m.by].find(q=>players.has(q.token)&&q.box.hero&&!q.fallen&&!q.race&&dist(q,m.home)<=9)||null;
      if(!p)calm(m);
    }
    // Monsters with their own area stroll around their area between fights
    if(!p&&m.zi<4&&(m.rest-=dt)<=0){const a=Math.random()*7,r=1+Math.random()*4.5;m.wp={x:m.home.x+Math.cos(a)*r,z:m.home.z+Math.sin(a)*r};m.rest=4+Math.random()*4}
    const stroll=!p&&m.wp&&dist(m,m.home)<=6,to=p||(stroll?m.wp:m.home),d=dist(m,to),gap=p?m.range:.1;
    if(d>gap){const s=Math.min(d,(p?2.6:stroll?1.2:3)*dt);m.x+=(to.x-m.x)/d*s;m.z+=(to.z-m.z)/d*s}
    if(p&&dist(p,m)<=m.range+.3&&m.cd<=0){
      const h=p.box.hero;m.cd=m.f.every;m.swings++;p.hp-=G.hit(m.f,G.fighter(h)).dmg;
      if(p.hp<=0){const lost=Math.floor(h.gold*.1);h.gold-=lost;p.hp=0;p.fallen=2;p.target=-1;p.note="You fell and dropped "+lost+" gold.";changed(p.user,h)}
    }
  }
}

/* ---------- live play ---------- */
const write=(p,text)=>{if(p.res.writableLength<1e6)p.res.write(text)}; // skip stalled connections
const event=o=>"data: "+JSON.stringify(o)+"\n\n";
const all=o=>{const text=event(o);players.forEach(p=>write(p,text))};
const r2=v=>Math.round(v*100)/100;
let last=Date.now();
setInterval(()=>{
  const now=Date.now(),dt=Math.min(.5,(now-last)/1000);last=now;
  if(!players.size)return;
  tick(dt);
  const list=mobs.map(m=>[r2(m.x),r2(m.z),m.hp,r2(m.dead),m.hits,m.swings,m.foe?m.foe.peer:0]);
  const peers=[...players.values()].map(p=>{
    const h=p.box.hero;
    return{peer:p.peer,presence:h?{x:r2(p.x),z:r2(p.z),ry:p.ry,hp:Math.ceil(p.hp),swing:p.swing,fishing:p.fishing,mounted:p.mounted,target:p.target,p:{...h,bag:[],bank:[]}}:{}};
  });
  for(const p of players.values()){
    write(p,event({type:"state",peers}));
    write(p,event({type:"msg",topic:"world",data:{mobs:list,hero:p.dirty?p.box.hero:undefined,
      you:{peer:p.peer,x:r2(p.x),z:r2(p.z),hp:p.hp,swing:p.swing,fallen:p.fallen>0,msg:p.note,race:raceState(p)}}}));
    p.dirty=false;p.note=undefined;
  }
},150);
setInterval(()=>players.forEach(p=>{p.sent=p.chats=0;write(p,": ping\n\n")}),10000);

const num=(v,lo,hi)=>Math.min(hi,Math.max(lo,Number(v)||0));
function input(p,d){
  if(!p.box.hero||p.fallen)return;
  // movement is capped at walking speed, so nobody can teleport
  const now=Date.now();if(p.race){d.mounted=true;d.target=-1;d.fishing=false;
    if(now<p.race.go){p.moved=now;return}}
  const fast=!!d.mounted,fromX=p.x,fromZ=p.z;p.budget=Math.min(fast?16:8,p.budget+(fast?12:6)*(now-p.moved)/1000);p.moved=now;
  const x=num(d.x,-35,215),z=num(d.z,-61,44);
  // the cave: jump between the two sides only from next to a doorway
  const inside=p.x>150,C=G.CAVE;
  if((x>150)!==inside){
    if(!p.mounted&&!p.race&&dist(p,inside?C.exit:C.mouth)<6){const to=inside?C.out:C.in;Object.assign(p,{x:to.x,z:to.z,target:-1,fishing:false})}
    return;
  }
  const far=Math.hypot(x-p.x,z-p.z),k=Math.min(1,p.budget/(far||1));p.budget-=far*k;
  p.x+=(x-p.x)*k;p.z+=(z-p.z)*k;p.ry=num(d.ry,-7,7);
  p.target=Number.isInteger(d.target)?d.target:-1;p.fishing=!!d.fishing;p.mounted=!!d.mounted;
  if(p.race)passGates(p,fromX,fromZ);
}

async function events(req,res){
  const user=await who(req);if(!user)return reply(res,401);
  const box=await heroOf(user);
  const old=find(user);
  if(old){forfeit(old,"left");write(old,event({type:"kick"}));old.res.end();leaveParty(old);players.delete(old.token)} // a stale or second window gives way
  if(players.size>=MAX_PLAYERS)return reply(res,503,{error:"The realm is full."});
  res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache","x-accel-buffering":"no"});
  const p={user,box,token:crypto.randomUUID(),peer:crypto.randomBytes(8).toString("hex"),res,sent:0,chats:0,cd:1,swing:0,fallen:0,ry:0,moved:Date.now(),budget:8};
  spawn(p);players.set(p.token,p);write(p,event({type:"welcome",peer:p.peer,token:p.token}));
  req.on("close",()=>{forfeit(p,"left");leaveParty(p);players.delete(p.token)});
}

async function send(req,res){
  const m=await readBody(req),p=players.get(m.token);
  if(!p||p.user!==await who(req)||++p.sent>400)return reply(res,403);
  if(m.presence)input(p,m.presence);
  else if(m.topic==="race")raceMessage(p,m.data||{});
  else if(m.topic==="chat"){
    if(++p.chats>8)return reply(res,429);
    all({type:"msg",topic:"chat",peer:p.peer,data:{text:String(m.data?.text||"").slice(0,80)}});
  }
  res.writeHead(204);res.end();
}

/* ---------- routing ---------- */
async function handle(req,res){
  const url=req.url.split("?")[0],method=req.method;
  if(method==="GET"&&url==="/"){
    const gz=/\bgzip\b/.test(req.headers["accept-encoding"]||"");
    res.writeHead(200,{"content-type":"text/html; charset=utf-8",vary:"accept-encoding",...(gz&&{"content-encoding":"gzip"})});
    return res.end(gz?pageGz:page);
  }
  if(method==="GET"&&url==="/health")return reply(res,200,{ok:true,online:players.size});
  // other websites can't act for a logged-in player
  const origin=req.headers.origin;
  if(method!=="GET"&&origin&&origin.split("//")[1]!==req.headers.host)return reply(res,403);
  if(method==="POST"&&["/register","/login","/logout"].includes(url))return account(req,res,url);
  if(url==="/hero"||url==="/players")return heroes(req,res,url);
  if(method==="GET"&&url==="/events")return events(req,res);
  if(method==="POST"&&url==="/send")return send(req,res);
  if(method==="POST"&&url==="/act")return act(req,res);
  reply(res,404);
}
http.createServer((req,res)=>handle(req,res).catch(e=>{
  console.error(e.message);
  if(!res.headersSent)reply(res,500,{error:"Server problem. Try again shortly."});
})).listen(PORT,()=>console.log("Triad Realms on port "+PORT+(URL_?"":" (saving to data.json)")));
