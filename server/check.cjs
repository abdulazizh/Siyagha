'use strict'
const {launch}=require('./http.cjs')
const fs=require('node:fs')
const path=require('node:path')
const assert=require('node:assert/strict')
const os=require('node:os')
const {asset}=require('../infrastructure/static.cjs')
async function check(){
 const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),'siyagha-selftest-'))
 let service
 try{
  service=await launch({rootDir,port:0,license:{allowed:()=>true}})
  const origin=new URL(service.url).origin
  const files=JSON.parse(asset(new URL('/sw.js',origin)).data.toString().match(/files=(\[.*\]);/)[1])
  for(const file of files)assert(asset(new URL(file,origin)),file)
  assert(!files.some(n=>n.startsWith('/api')))
  assert(fs.existsSync(path.join(rootDir,'data','siyagha.db')))
  console.log('Windows DPAPI, SQLCipher, HTTP listener, shell files:',files.length)
  if(!process.argv.includes('--listen-only')){
   const home=await fetch(service.url)
   assert.equal(home.status,200)
   assert((await home.text()).includes('dir="rtl"'))
   const request=await fetch(service.url+'api/auth:session',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'})
   assert.equal((await request.json()).data.setupRequired,true)
   assert(request.headers.get('set-cookie').includes('HttpOnly'))
   console.log('Loopback HTTP and first setup OK')
  }
 } finally {
  await service?.close()
  fs.rmSync(rootDir,{recursive:true,force:true})
 }
}
check().catch(e=>{console.error(e);process.exitCode=1})
