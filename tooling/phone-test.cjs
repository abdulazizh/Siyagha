const forge=require('node-forge')
const https=require('node:https')
const assert=require('node:assert/strict')
const {launch}=require('../infrastructure/phone.cjs')
const {asset}=require('../infrastructure/static.cjs')
const {pki}=forge
async function test(){
 const host='127.0.0.1'
 const keys=pki.rsa.generateKeyPair(2048)
 const c=pki.createCertificate()
 c.serialNumber='01'; c.publicKey=keys.publicKey
 c.validity.notBefore=new Date(Date.now()-60000)
 c.validity.notAfter=new Date(Date.now()+600000)
 c.setSubject([{name:'commonName',value:'local-test'}])
 c.setIssuer(c.subject.attributes)
 c.setExtensions([{name:'subjectAltName',altNames:[{type:7,ip:host}]}])
 c.sign(keys.privateKey,forge.md.sha256.create())
 const cert=pki.certificateToPem(c)
 const {server,origin,pin}=await launch({host,cert,key:pki.privateKeyToPem(keys.privateKey)})
 function request(path,body,cookie){
  const headers={origin,'content-type':'application/json'}
  if(cookie)headers.cookie=cookie
  return new Promise((resolve,reject)=>{
   const req=https.request(origin+path,{ca:cert,headers,method:body?'POST':'GET'},res=>{
    const chunks=[]
    res.on('data',data=>chunks.push(data))
    res.on('end',()=>resolve({status:res.statusCode,data:Buffer.concat(chunks).toString(),cookie:res.headers['set-cookie']?.[0].split(';')[0]}))
   })
   req.on('error',reject)
   req.end(body?JSON.stringify(body):undefined)
  })
 }
 try{
   const index=await request('/')
   assert.equal(index.status,200)
   assert(index.data.includes('dir="rtl"'))
   const manifest=JSON.parse((await request('/manifest.webmanifest')).data)
   assert.equal(manifest.display,'standalone')
   const worker=(await request('/sw.js')).data
   const files=JSON.parse(worker.match(/files=(\[.*\]);/)[1])
   for(const file of files)assert(asset(new URL(file,origin)),file)
   assert(!files.includes('/item')&&!files.includes('/session'))
   assert.equal((await request('/item?code=GL000125')).status,401)
   assert.equal((await request('/pair',{pin:'wrong'})).status,403)
   const {cookie}=await request('/pair',{pin})
   assert(cookie)
   assert.equal((await request('/pair',{pin})).status,403)
   const response=await request('/item?code=GL000125',null,cookie)
   assert.deepEqual(JSON.parse(response.data),{code:'GL000125',k:21,weight:'1.004'})
   assert.equal((await request('/sales',{sell:true},cookie)).status,405)
   assert.equal((await request('/package.json')).status,404)
   console.log(JSON.stringify({TLS:'trusted test certificate / loopback only',staticFiles:files.length,paired:true,reuseRejected:true,lookup:true,writeBlocked:true}))
 }finally{server.close();server.closeAllConnections()}
}
test().catch(e=>{console.error(e);process.exitCode=1})
