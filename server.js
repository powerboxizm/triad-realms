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

/* ---------- hero validation: every value is forced into the game's legal range ---------- */
const CLASSES=["melee","archer","mage"],STATS=["str","dex","def","blk","int"],GEAR=["weapon","armor","shield"];
const SLOTS=["helm","cape","amulet","gloves","chest","ring","weapon","belt","offhand","legs","boots"];
const int=(v,lo,hi)=>Math.min(hi,Math.max(lo,Math.floor(Number(v)||0)));
const item=i=>{
  if(!i||!SLOTS.includes(i.s))return null;
  const o={s:i.s,r:int(i.r,0,4),l:int(i.l,1,60)};
  if(o.s==="weapon"){if(!CLASSES.includes(i.c))return null;o.c=i.c}
  return o;
};
const RANGES={level:[1,60],xp:[0,1e7],gold:[0,1e7],points:[0,300],potions:[0,99],wins:[0,1e6],losses:[0,1e6],rating:[0,9999],body:[0,1],hair:[0,5],flv:[1,50],fxp:[0,1e7],fish:[0,1e7]};
function cleanHero(p){
  if(!p||!CLASSES.includes(p.cls))return null;
  const o={name:String(p.name||"Hero").slice(0,18),cls:p.cls,stats:{},gear:{},eq:{}};
  for(const[k,[lo,hi]] of Object.entries(RANGES))o[k]=int(p[k],lo,hi);
  STATS.forEach(s=>o.stats[s]=int(p.stats?.[s],1,300));
  GEAR.forEach(g=>o.gear[g]=int(p.gear?.[g],0,10));
  SLOTS.forEach(s=>{const i=item(p.eq?.[s]);if(i&&i.s===s&&(s!=="weapon"||i.c===o.cls))o.eq[s]=i});
  o.bag=(Array.isArray(p.bag)?p.bag:[]).slice(0,30).map(item).filter(Boolean);
  return o;
}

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
  if(url==="/hero"&&req.method==="PUT"){
    const h=cleanHero(await readBody(req));
    if(!h)return reply(res,400,{error:"Bad hero data."});
    pending.set(user,JSON.stringify(h));return reply(res,200);
  }
  if(url==="/hero"&&req.method==="DELETE"){
    pending.delete(user);
    await inTurn(async()=>{await db("DEL","hero:"+user);await db("SREM","heroes",user)});
    return reply(res,200);
  }
  if(url==="/players"&&req.method==="GET"){
    const names=(await db("SRANDMEMBER","heroes",30))||[];
    const values=names.length?await db("MGET",...names.map(n=>"hero:"+n)):[];
    return reply(res,200,{players:names.map((id,i)=>values[i]&&{id,hero:JSON.parse(values[i])}).filter(Boolean)});
  }
  reply(res,404);
}

/* ---------- live play ---------- */
const players=new Map(); // token -> {user, peer, res, presence, sent, chats}
let dirty=false;
const write=(p,text)=>{if(p.res.writableLength<1e6)p.res.write(text)}; // skip stalled connections
const event=o=>"data: "+JSON.stringify(o)+"\n\n";
const all=o=>{const text=event(o);players.forEach(p=>write(p,text))};
setInterval(()=>{
  if(!dirty)return;dirty=false;
  all({type:"state",peers:[...players.values()].map(p=>({peer:p.peer,presence:p.presence}))});
},150);
setInterval(()=>players.forEach(p=>{p.sent=p.chats=0;write(p,": ping\n\n")}),10000);

const num=(v,lo,hi)=>Math.min(hi,Math.max(lo,Number(v)||0));
function cleanPresence(d){
  const hero=cleanHero(d?.p);if(!hero)return{};
  delete hero.bag;
  return{x:num(d.x,-35,35),z:num(d.z,-61,44),ry:num(d.ry,-7,7),hp:int(d.hp,0,1e6),swing:int(d.swing,0,1e9),fishing:!!d.fishing,p:hero};
}

async function events(req,res){
  const user=await who(req);if(!user)return reply(res,401);
  if(players.size>=MAX_PLAYERS)return reply(res,503,{error:"The realm is full."});
  res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache","x-accel-buffering":"no"});
  const token=crypto.randomUUID(),p={user,peer:crypto.randomBytes(8).toString("hex"),res,presence:{},sent:0,chats:0};
  players.set(token,p);write(p,event({type:"welcome",peer:p.peer,token}));dirty=true;
  req.on("close",()=>{players.delete(token);dirty=true});
}

async function send(req,res){
  const m=await readBody(req),p=players.get(m.token);
  if(!p||p.user!==await who(req)||++p.sent>300)return reply(res,403);
  if(m.presence){p.presence=cleanPresence(m.presence);dirty=true}
  else if(m.topic==="chat"){
    if(++p.chats>8)return reply(res,429);
    all({type:"msg",topic:"chat",peer:p.peer,data:{text:String(m.data?.text||"").slice(0,80)}});
  }else if(m.topic==="duel")all({type:"msg",topic:"duel",peer:p.peer,data:m.data});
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
  reply(res,404);
}
http.createServer((req,res)=>handle(req,res).catch(e=>{
  console.error(e.message);
  if(!res.headersSent)reply(res,500,{error:"Server problem. Try again shortly."});
})).listen(PORT,()=>console.log("Triad Realms on port "+PORT+(URL_?"":" (saving to data.json)")));
