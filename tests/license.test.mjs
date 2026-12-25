import {test,expect} from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import manager from '../server/license-manager.cjs'
import gate from '../server/gate.cjs'
import web from '../server/http.cjs'

test('Lifetime activation, restart, offline limit and revocation',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'sg-license-'))
 let now=Date.now(),reply={success:true,expires_at:null}
 const create=()=>new manager.LicenseManager({directory,identity:'test',now:()=>now,
  safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},
  fetchImpl:async(url,options)=>{
   expect(JSON.parse(options.body).product_id).toBe('siyagha-web')
   if(!reply)throw Error('offline')
   return Response.json(reply)
  }})
 try{
  expect((await create().activate('TEST')).valid).toBe(true)
  now+=365*86400000
  reply={valid:true,expires_at:null}
  expect((await create().validate()).valid).toBe(true)
  reply=null
  expect((await create().validate()).offline).toBe(true)
  now+=7*86400000
  expect((await create().validate()).valid).toBe(false)
  reply={valid:false}
  expect((await create().validate()).valid).toBe(false)
  expect(fs.existsSync(path.join(directory,'license.dat'))).toBe(false)
  reply={success:true}
  expect((await create().activate('TEST')).valid).toBe(false)
 }finally{fs.rmSync(directory,{recursive:true,force:true})}
})

test('Async safeStorage and installer pending key must validate online',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'sg-license-async-'))
 let fetchCalls=0,reply={valid:false,error:'License not found'}
 const storage={
  isAsyncEncryptionAvailable:async()=>true,
  encryptStringAsync:async text=>Buffer.from('enc:'+text,'utf8'),
  decryptStringAsync:async buffer=>{
   const text=buffer.toString('utf8')
   if(!text.startsWith('enc:'))throw Error('not encrypted')
   return {result:text.slice(4)}
  }
 }
 const create=()=>new manager.LicenseManager({directory,identity:'test',safeStorage:storage,
  fetchImpl:async(url,options)=>{
   fetchCalls++
   expect(url).toMatch(/\/functions\/v1\/validate$/)
   expect(JSON.parse(options.body).key).toBe('KEY-01')
   return Response.json(reply)
  }})
 try{
  const installed=create()
  expect((await installed.adoptPending('key-01')).valid).toBe(false)
  expect(fetchCalls).toBe(1)
  expect(fs.existsSync(path.join(directory,'license.dat'))).toBe(false)
  reply={valid:true,expires_at:null,customer:'Shop',tier:'pro',devices_used:1,max_devices:1}
  expect((await installed.adoptPending('key-01')).valid).toBe(true)
  expect(fetchCalls).toBe(2)
  expect(fs.readFileSync(path.join(directory,'license.dat'),'utf8').startsWith('enc:')).toBe(true)
  const app=create()
  expect((await app.validate()).valid).toBe(true)
  expect(fetchCalls).toBe(3)
 }finally{fs.rmSync(directory,{recursive:true,force:true})}
})

test('locked server blocks APIs until local activation',async()=>{
 const server=http.createServer()
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 const origin='http://127.0.0.1:'+server.address().port
 const license=gate('',{
  async validate(){return this.status={valid:false}},
  async activate(key){return this.status={valid:key==='test',offlineUntil:Date.now()+60000}}
 })
 server.on('request',web.handler({}, {origin,license}))
 const post=url=>fetch(origin+url,{method:'POST',headers:{origin,'content-type':'application/json'},body:'{"key":"test"}'})
 try{
  expect((await post('/api/auth:session')).status).toBe(402)
  expect(await (await fetch(origin)).text()).toContain('كود التفعيل')
  expect((await (await post('/activate')).json()).valid).toBe(true)
  expect((await fetch(origin)).status).toBe(200)
 }finally{server.close()}
})
