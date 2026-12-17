'use strict'
const https=require('node:https')
const {randomBytes}=require('node:crypto')
const {asset,lookup,policy}=require('./static.cjs')
const {isIPv4}=require('node:net')
function launch({host,port=0,cert,key}){
 if(!isIPv4(host)||!/^(127\.0\.0\.1$|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host))throw Error('Private IPv4 only')
 const pin=randomBytes(8).toString('hex')
 const session=randomBytes(32).toString('hex')
 let used=false,expires=0
 const server=https.createServer({cert,key,minVersion:'TLSv1.2'},async(req,res)=>{
   const origin='https://'+host+':'+server.address().port
   function send(status,data,type='application/json'){
     res.writeHead(status,{'Content-Type':type,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Content-Security-Policy':policy,'Permissions-Policy':'camera=(self), microphone=()'})
     res.end(Buffer.isBuffer(data)?data:JSON.stringify(data))
   }
   try{
     if(req.headers.host!==origin.slice(8)||(req.headers.origin&&req.headers.origin!==origin))return send(403,null)
     const url=new URL(req.url,origin)
     if(url.origin!==origin)return send(403,null)
     if(req.method==='POST'&&url.pathname==='/pair'){
       if(used||req.headers.origin!==origin||req.headers['content-type']!=='application/json')return send(403,null)
       let body=''
       for await(const chunk of req){body+=chunk;if(body.length>256)return send(413,null)}
       if(used||JSON.parse(body).pin!==pin)return send(403,null)
       used=true;expires=Date.now()+600000
       res.setHeader('Set-Cookie','__Host-demo='+session+'; Path=/; Secure; HttpOnly; SameSite=Strict')
       return send(200,true)
     }
     if(req.method!=='GET')return send(405,null)
     if(['/session','/item'].includes(url.pathname)){
       if(!used||Date.now()>=expires||req.headers.cookie!=='__Host-demo='+session)return send(401,null)
       expires=Date.now()+600000
       return send(200,url.pathname==='/session'?true:lookup(url.searchParams.get('code')))
     }
     const file=asset(url)
     return file?send(200,file.data,file.type):send(404,null)
   }catch{send(400,null)}
 })
 return new Promise((resolve,reject)=>{
   server.once('error',reject)
   server.listen(port,host,()=>resolve({server,pin,origin:'https://'+host+':'+server.address().port}))
 })
}
module.exports={launch}
if(require.main===module){
 const fs=require('node:fs')
 const [host,crt,pem]=process.argv.slice(2)
 if(!host||!crt||!pem)throw Error('Supply private IPv4, trusted certificate and matching private key')
 launch({host,port:8443,cert:fs.readFileSync(crt),key:fs.readFileSync(pem)}).then(({origin,pin})=>{
   console.log('Siyagha P0 | '+origin+' | '+pin+' | Ctrl+C to stop')
 })
}
