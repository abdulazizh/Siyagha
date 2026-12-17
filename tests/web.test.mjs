import {it,expect} from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomUUID} from 'node:crypto'
import runtime from '../server/runtime.cjs'
import web from '../server/http.cjs'
import {Readable} from 'node:stream'
import channels from '../app/lib/channels.json'

function client(rt,phone=false){
 const origin=phone?'https://192.168.0.99:8443':'http://127.0.0.1:47831'
 const handle=web.handler(rt,{origin,mobile:phone,pin:phone?'one-time-code':undefined})
 let cookie=''
 return async(name,input={},custom={})=>{
   const req=Readable.from([Buffer.from(JSON.stringify(input))])
   req.method='POST';req.url='/api/'+name
   req.headers={host:new URL(origin).host,origin,cookie,'content-type':'application/json',...custom}
   let status,body
   await handle(req,{writeHead(n,headers){
     status=n
     if(headers['Set-Cookie'])cookie=headers['Set-Cookie'].split(';')[0]
   },end(bytes){body=JSON.parse(bytes)}})
   return {status,...body}
 }
}
it('maps browser commands to registered operations',()=>{
 const source=fs.readFileSync('server/runtime.cjs','utf8')
 const mapped=Object.values(channels).flatMap(Object.values).sort()
 const registered=Array.from(source.matchAll(/^channel\('([^']+)'/gm),m=>m[1]).sort()
 expect(registered).toEqual(mapped)
 expect(mapped.length).toBeGreaterThanOrEqual(96)
})
it('local web: isolated authentication, encrypted restart, seller lookup, sale, replay and backup',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sg-browser-'))
 let rt
 const password='local-testing-example-448'
 const login={username:'owner',password}
 try{
   rt=await runtime.createRuntime(dir)
   const local=client(rt), visitor=client(rt), seller=client(rt,true)
   async function ok(call,op,body,extra){
     const res=await call(op,body,extra)
     expect(res.ok,op+' '+JSON.stringify(res.error)).toBe(true)
     return res.data
   }
   expect((await local('auth:session',{},{origin:'https://unrelated.test'})).status).toBe(403)
   expect((await ok(local,'auth:session')).setupRequired).toBe(true)
   await ok(local,'auth:setup',{...login,shopName:'اختبار الويب',displayName:'المالك'})
   await ok(visitor,'auth:session')
   expect((await visitor('reports:dashboard')).error.code).toBe('AUTH_REQUIRED')
   await ok(local,'reports:dashboard')
   await ok(local,'access:create-user',{username:'sale',displayName:'بائع',password,roleIds:['role_seller']})
   const supplier=await ok(local,'suppliers:save',{name:'مورد تجريبي'})
   const cat=(await ok(local,'settings:catalog')).categories[0].id
   const draft=await ok(local,'receiving:create',{supplierId:supplier.id,dealType:'GOLD'})
   for(const code of ['000043','000044']){
     await ok(local,'receiving:add-line',{id:draft.id,categoryId:cat,karat:21,grossText:'1.004',otherText:'0',externalBarcode:code})
   }
   await ok(local,'receiving:post',{id:draft.id,key:randomUUID()})
   const excel=await ok(local,'reports:export',{type:'inventory',format:'xlsx'})
   expect(Buffer.from(excel.download,'base64').subarray(0,2).toString()).toBe('PK')
   const preview=await ok(local,'receiving:pick-import',{name:'items.xlsx',base64:excel.download})
   expect(preview.canceled).toBe(false)
   expect((await ok(local,'reports:export',{type:'inventory',format:'pdf'})).printHtml).toContain('rtl')
   const piece=await ok(local,'barcode:resolve',{barcode:'000043'})
   const batch=await ok(local,'labels:print-batch',{itemIds:[piece.itemId]})
   const label=await ok(local,'labels:print',{batchId:batch.batchId})
   expect(label.printHtml).toContain('<svg')
   expect(label.printed).toBe(false)
   expect((await seller('auth:session')).status).toBe(403)
   await ok(seller,'auth:session',{}, {'x-pair':'one-time-code'})
   expect((await seller('auth:session',{}, {cookie:'','x-pair':'one-time-code'})).status).toBe(403)
   await ok(seller,'auth:login',{username:'sale',password})
   expect((await seller('reports:dashboard')).error.code).toBe('FORBIDDEN')
   expect((await seller('inventory:list')).error.code).toBe('FORBIDDEN')
   const lines=[]
   for(const barcode of ['000043','000044']){
     const item=await ok(seller,'barcode:resolve',{barcode})
     expect(item.netMg).toBe(1004)
     lines.push({itemId:item.itemId,version:item.version,finalIqd:300000})
   }
   const post={lines,key:randomUUID()}
   const sale=await ok(seller,'sales:post',post)
   expect(sale.totalIqd).toBe(600000)
   expect((await ok(seller,'sales:post',post)).number).toBe(sale.number)
   expect((await local('sales:post',{lines,key:randomUUID()})).ok).toBe(false)
   await ok(local,'auth:lock')
   expect((await local('reports:dashboard')).error.code).toBe('AUTH_REQUIRED')
   await ok(local,'auth:unlock',{password})
   await rt.close();rt=null
   expect(fs.readFileSync(path.join(dir,'data','siyagha.db')).includes(Buffer.from('SQLite format'))).toBe(false)
   expect(fs.readdirSync(path.join(dir,'backups','local')).some(f=>f.endsWith('.sgbak'))).toBe(true)
   rt=await runtime.createRuntime(dir)
   const again=client(rt)
   expect((await ok(again,'auth:session')).setupRequired).toBe(false)
   expect((await ok(again,'auth:login',login)).authenticated).toBe(true)
   expect((await ok(again,'sales:list')).length).toBe(1)
   const {secret}=await ok(again,'backup:reveal-secret',{reauthPassword:password})
   const folder=path.join(dir,'backups','local')
   const name=fs.readdirSync(folder).find(n=>n.endsWith('.sgbak'))
   const base64=fs.readFileSync(path.join(folder,name)).toString('base64')
   const {token}=await ok(again,'backup:pick-file',{name,base64})
   const info={token,secret,reauthPassword:password}
   await ok(again,'backup:restore-preview',info)
   expect((await ok(again,'backup:restore',{...info,confirmText:'استعادة'})).restored).toBe(true)
   expect((await again('reports:dashboard')).status).toBe(401)
   expect((await ok(again,'auth:session')).authenticated).toBe(false)
   await ok(again,'auth:login',login)
   expect((await ok(again,'sales:list')).length).toBe(1)
 }finally{
   if(rt)await rt.close()
   fs.rmSync(dir,{recursive:true,force:true})
 }
},45000)
