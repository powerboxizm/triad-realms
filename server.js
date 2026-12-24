// Triad Realms multiplayer server. No packages needed: run "node server.js".
const http=require("http"),fs=require("fs"),path=require("path"),crypto=require("crypto");
const PORT=process.env.PORT||3000,page=fs.readFileSync(path.join(__dirname,"index.html"));
const players=new Map(); // token -> {peer,res,presence,count}
let dirty=false;
const write=(p,o)=>p.res.write("data: "+JSON.stringify(o)+"\n\n");
const all=o=>players.forEach(p=>write(p,o));
setInterval(()=>{if(!dirty)return;dirty=false;all({type:"state",peers:[...players.values()].map(p=>({peer:p.peer,presence:p.presence}))})},100);
setInterval(()=>players.forEach(p=>{p.count=0;p.res.write(": ping\n\n")}),10000);
http.createServer((req,res)=>{
 const url=req.url.split("?")[0];
 if(req.method==="GET"&&url==="/"){res.writeHead(200,{"content-type":"text/html; charset=utf-8"});return res.end(page)}
 if(req.method==="GET"&&url==="/events"){
  if(players.size>=40){res.writeHead(503);return res.end()}
  res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache","x-accel-buffering":"no"});
  const token=crypto.randomUUID(),p={peer:crypto.randomBytes(8).toString("hex"),res,presence:{},count:0};
  players.set(token,p);write(p,{type:"welcome",peer:p.peer,token});dirty=true;
  return req.on("close",()=>{players.delete(token);dirty=true});
 }
 if(req.method==="POST"&&url==="/send"){
  let body="";req.on("data",c=>{body+=c;if(body.length>4096)req.destroy()});
  return req.on("end",()=>{
   let m;try{m=JSON.parse(body)}catch(e){}
   const p=m&&players.get(m.token);
   if(!p||++p.count>300){res.writeHead(403);return res.end()}
   if(m.presence&&typeof m.presence==="object"){p.presence=m.presence;dirty=true}
   else if(m.topic==="chat"||m.topic==="duel")all({type:"msg",topic:m.topic,data:m.data,peer:p.peer});
   res.writeHead(204);res.end();
  });
 }
 res.writeHead(404);res.end();
}).listen(PORT,()=>console.log("Triad Realms on port "+PORT));
