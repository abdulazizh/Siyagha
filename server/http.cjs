'use strict'
const http=require('node:http')
const https=require('node:https')
const fs=require('node:fs')
const {isIPv4}=require('node:net')
const {asset,policy}=require('../infrastructure/static.cjs')
const {createRuntime}=require('./runtime.cjs')
const local='127.0.0.1'
function handler(runtime,{origin,mobile=false,license}){
 const cookie=mobile?'__Host-sg-mobile':'sg-browser'
 const mobileSessions=new Map()
 return async (req,res)=>{
   const headers={'X-Content-Type-Options':'nosniff','Cache-Control':'no-store',
     'Content-Security-Policy':policy+"; frame-src 'self' blob:",'Referrer-Policy':'no-referrer',
     'Permissions-Policy':'camera=(self), microphone=()','Cross-Origin-Resource-Policy':'same-origin'}
   function send(code,data,type='application/json; charset=utf-8'){
     res.writeHead(code,{...headers,'Content-Type':type})
     res.end(Buffer.isBuffer(data)?data:JSON.stringify(data))
   }
   try{
     const url=new URL(req.url,origin)
     if(req.headers.host!==new URL(origin).host||url.origin!==origin||
        (req.headers.origin&&req.headers.origin!==origin))return send(403,null)
     if(license && !(await license.allowed())){
       if(req.method==='GET' && url.pathname==='/'){
         const page=mobile?Buffer.from('<html lang="ar" dir="rtl">فعّل نظام الصياغ من حاسوب المحل ثم حدّث الصفحة.</html>'):fs.readFileSync(require.resolve('./activate.html'))
         return send(402,page,'text/html; charset=utf-8')
       }
       if(!mobile && req.method==='POST' && url.pathname==='/activate' &&
          req.headers.origin===origin && req.headers['content-type']==='application/json'){
         let body=''
         for await(const chunk of req){body+=chunk;if(body.length>1024)return send(413,null)}
         const {valid,reason}=await license.activate(JSON.parse(body).key)
         return send(200,{valid,reason})
       }
       return send(402,{ok:false,error:{code:'LICENSE',message:'يلزم تفعيل نظام الصياغ على حاسوب المحل'}})
     }
     if(req.method==='GET'){
       if(mobile && url.pathname==='/pair')return send(200,fs.readFileSync(require.resolve('./pair.html')),'text/html; charset=utf-8')
       const f=asset(url)
       return f?send(200,f.data,f.type):send(404,null)
     }
     if(req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||
        !/^\/api\/[a-z-]+:[a-z-]+$/.test(url.pathname))return send(403,null)
     const name=url.pathname.slice(5)
     let id=(req.headers.cookie||'').split(/;\s*/).find(x=>x.startsWith(cookie+'='))?.slice(cookie.length+1)
     let device=null
     if(mobile){
       const pin=req.headers['x-pair']
       device=pin?(name==='auth:session'&&runtime.phones.redeem(pin)):id
       if(!runtime.phones.lookup(device)){
         mobileSessions.delete(id)
         return send(403,{ok:false,error:{code:'PAIR',message:'انتهى الرمز أو أُلغي الربط. اطلب رمزًا جديدًا من المالك.'}})
       }
       id=mobileSessions.get(device)
     }
     const fresh=!runtime.valid(id,device)
     if(fresh){
       if(name!=='auth:session')return send(401,{ok:false,error:{code:'AUTH_REQUIRED',message:'أعد تسجيل الدخول'}})
       id=runtime.issue(mobile,device)
       if(mobile)mobileSessions.set(device,id)
       headers['Set-Cookie']=cookie+'='+(device||id)+'; Path=/; HttpOnly; SameSite=Strict'+(mobile?'; Secure; Max-Age=31536000':'')
     }
     const max=mobile?256*1024:name==='backup:pick-file'?48*1024*1024:name==='receiving:pick-import'?8*1024*1024:3*1024*1024
     let length=0
     const chunks=[]
     for await(const chunk of req){
       length+=chunk.length
       if(length>max)return send(413,{ok:false,error:{code:'INVALID_INPUT',message:'حجم الملف أكبر من الحد المسموح'}})
       chunks.push(chunk)
     }
     const data=JSON.parse(Buffer.concat(chunks).toString('utf8'))
     return send(200,await runtime.invoke(id,name,data))
    }catch(e){ console.error('[http] request error', req.method, req.url, e && e.stack || e); send(400,{ok:false,error:{code:'INVALID_INPUT',message:'تعذّرت قراءة الطلب'}})}
 }
}
function startListener(server,host,port){
 return new Promise((resolve,reject)=>{
  server.once('error',reject)
  server.listen(port,host,()=>resolve(server.address().port))
 })
}
async function launch({rootDir,port=47831,phone,autoPhone=false,license=require('./gate.cjs')(rootDir)}){
 const servers=[]
 let runtime
 let ready=false, seller, network, monitor
 const mount=async(server,host,requested,mobile=false)=>{
   let serve
   server.on('request',(req,res)=>{if(!ready){res.writeHead(503);res.end();return}return serve(req,res)})
   const bound=await startListener(server,host,requested)
   servers.push(server)
   const origin=(mobile?'https://':'http://')+(mobile&&phone?.domain||host)+':'+bound
   return {server,origin,url:origin+'/',init:()=>{serve=handler(runtime,{origin,mobile,license})}}
 }
 async function switchPhone(options){
   if(seller){
     const old=seller.server
     seller=null
     runtime.phones.setOrigin(undefined)
     servers.splice(servers.indexOf(old),1)
     const closed=new Promise(resolve=>old.close(resolve))
     old.closeAllConnections()
     await closed
   }
   if(!options)return
   const {host,cert,key}=options
   if(!isIPv4(host)||!/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host))throw Error('Private IPv4 only')
   seller=await mount(https.createServer({cert:fs.readFileSync(cert),key:fs.readFileSync(key),minVersion:'TLSv1.2'}),host,8443,true)
   runtime.phones.setOrigin(seller.origin)
   seller.init()
 }
 async function close(){
   ready=false
   clearInterval(monitor)
   await network?.idle()
   for(const server of servers){server.close();server.closeAllConnections()}
   if(runtime)await runtime.close()
 }
 try{
   const desktop=await mount(http.createServer(),local,port)
   runtime=await createRuntime(rootDir)
   if(phone)await switchPhone(phone)
   else if(autoPhone){
     network=require('./shop-network.cjs').controller(rootDir,switchPhone)
     runtime.phones.network=network
     await network.refresh()
     monitor=setInterval(()=>{if(network.status().enabled)network.refresh()},20000)
     monitor.unref()
   }
   desktop.init();ready=true
   return {url:desktop.url,get phoneUrl(){return seller?.url},close}
 }catch(e){await close();throw e}
}
module.exports={handler,launch}
