// PixelLink server: accounts, cloud saves and single-world sign-in. No packages needed.
// Not included yet: co-op, trading, battles, chat, friends, auction house, casings, leaderboards.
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
  const token=crypto.randomBytes(32).toString("hex");
  await db("SET","session:"+hash(token),JSON.stringify({id:acc.id,name:acc.name}),"EX",MONTH);
  // one device at a time: the newest sign-in wins
  await db("SET","current:"+acc.id,hash(token));
  reply(res,200,{token,name:acc.name});
}

async function who(req){
  const t=bearer(req);if(!t)return null;
  const u=JSON.parse(await db("GET","session:"+hash(t))||"null");
  if(!u||await db("GET","current:"+u.id)!==hash(t))return null;
  seen.set(u.id,Date.now());return u;
}

const saving=new Map(); // one save at a time per player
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
  if(url==="/tos")return reply(res,200,{ok:true});
  if(url==="/me/offline"){seen.delete(u.id);return reply(res,200,{ok:true})}
  if(url==="/link"&&m==="POST"){
    const b=await readBody(req);
    if(b.op==="worldCounts")return reply(res,200,{ok:true,counts:[online()]});
    return reply(res,200,{ok:false,err:"Co-op is not available yet."});
  }
  reply(res,404,{err:"Not available yet."});
}
http.createServer((req,res)=>handle(req,res).catch(e=>{
  console.error(e.message);
  if(!res.headersSent)reply(res,500,{err:"Server problem. Try again shortly."});
})).listen(PORT,()=>console.log("PixelLink server on port "+PORT+(URL_?"":" (saving to data.json)")));
