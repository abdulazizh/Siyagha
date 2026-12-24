import {it,expect} from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import vm from 'node:vm'
const network = require('../server/shop-network.cjs')
import https from 'node:https'
import web from '../server/http.cjs'

it('links a visible phone once, removes the fragment and redirects to login',async()=>{
  const html=fs.readFileSync('server/pair.html','utf8')
  const calls=[],events={},pin='a'.repeat(48)
  const document={visibilityState:'hidden',querySelector:()=>({}),addEventListener:(k,v)=>{events[k]=v}}
  const location={hash:'#pair='+pin,replace:v=>calls.push(v)}
  const history={replaceState:(_,__,url)=>calls.push(url)}
  const fetch=async(url,options)=>{
    calls.push([url,options.headers['X-Pair']])
    return {json:async()=>({ok:true})}
  }
  await vm.runInNewContext(html.split('<script>')[1].split('</script>')[0],{document,location,history,fetch,URLSearchParams})
  expect(calls).toHaveLength(0)
  document.visibilityState='visible'
  await events.visibilitychange()
  await events.visibilitychange()
  expect(calls).toEqual(['/pair',['/api/auth:session',pin],'/'])
})

it.runIf(process.platform==='win32')('detects private LAN, renews TLS on DHCP change, remembers approval and stops on untrusted Wi-Fi',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'shop-lan-'))
  fs.mkdirSync(path.join(root,'security'))
  try{
    let wifi={id:'shop',host:'192.168.0.181',private:true}
    let service
    const create=()=>network.controller(root,async files=>{service=files},async()=>[wifi])
    const manager=create()
    await manager.refresh()
    expect(service.host).toBe(wifi.host)
    const first=manager.publicCA()
    const cert=service.cert
    wifi={...wifi,host:'192.168.0.182'}
    await manager.refresh()
    expect(service.host).toBe(wifi.host)
    expect(service.cert).not.toBe(cert)
    expect(manager.publicCA()).toBe(first)
    await manager.refresh()
    const second=service.cert
    wifi={id:'other',host:'192.168.0.182',private:false}
    await manager.refresh()
    expect(service).toBeNull()
    await manager.refresh('trust',wifi.id)
    expect(service.cert).toBe(second)
    const restarted=create()
    expect((await restarted.refresh()).host).toBe(wifi.host)
    await restarted.refresh('disable')
    expect(service).toBeNull()
    expect((await create().refresh()).enabled).toBe(false)
  }finally{fs.rmSync(root,{recursive:true,force:true})}
},60000)

it.runIf(process.platform==='win32')('serves automatic HTTPS with the advertised IP and requires a valid invitation',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'shop-https-'))
  const original=network.controller, listen=https.Server.prototype.listen
  const host='192.168.0.177'
  let service, manager
  try{
    // Bind only to loopback during this test, keeping TLS validation for the IP.
    https.Server.prototype.listen=function(port,address,ready){return listen.call(this,0,'127.0.0.1',ready)}
    network.controller=(dir,change)=>manager=original(dir,change,async()=>[{id:'shop',host,private:true}])
    service=await web.launch({rootDir:root,port:0,autoPhone:true,license:{allowed:()=>true}})
    expect(new URL(service.phoneUrl).hostname).toBe(host)
    const request=(url,options={})=>new Promise((resolve,reject)=>{
      const req=https.request(service.phoneUrl+url,{
        createConnection:undefined,agent:false,hostname:'127.0.0.1',
        ca:Buffer.from(manager.publicCA(),'base64'),
        checkServerIdentity:(_,cert)=>require('node:tls').checkServerIdentity(host,cert),
        headers:{host:new URL(service.phoneUrl).host,origin:new URL(service.phoneUrl).origin,'content-type':'application/json'},
        ...options
      },res=>{res.resume();resolve(res.statusCode)})
      req.on('error',reject)
      req.end()
    })
    expect(await request('pair')).toBe(200)
    expect(await request('api/auth:session',{method:'POST'})).toBe(403)
    await manager.refresh('disable')
    expect(service.phoneUrl).toBeUndefined()
  }finally{
    https.Server.prototype.listen=listen
    network.controller=original
    await service?.close()
    fs.rmSync(root,{recursive:true,force:true})
  }
},60000)
