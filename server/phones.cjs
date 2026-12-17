'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {randomBytes,createHash}=require('node:crypto')
const {fail}=require('../services/helpers.cjs')
const token=()=>randomBytes(24).toString('hex')
const hash=value=>createHash('sha256').update(value).digest('hex')
const year=365*86400000

function qr(url){
 const {QRCodeWriter,BarcodeFormat}=require('@zxing/library')
 const bits=new QRCodeWriter().encode(url,BarcodeFormat.QR_CODE,0,0,new Map())
 const size=bits.getWidth()
 let d=''
 for(let y=0;y<size;y++)for(let x=0;x<size;x++)if(bits.get(x,y))d+='M'+x+' '+y+'h1v1h-1z'
 const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+size+' '+size+'" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path d="'+d+'"/></svg>'
 return 'data:image/svg+xml;base64,'+Buffer.from(svg).toString('base64')
}
module.exports=function phones(dir,origin,now=Date.now){
 const file=path.join(dir,'seller-devices.json')
 const pending=new Map()
 let records=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):[]
 function save(next){
   fs.writeFileSync(file+'.tmp',JSON.stringify(next),{mode:0o600})
   fs.renameSync(file+'.tmp',file)
   records=next
 }
 function lookup(secret){
   if(!/^[a-f0-9]{48}$/.test(secret||''))return
   const digest=hash(secret)
   return records.find(r=>r.hash===digest&&r.expires>now())
 }
 return {
   origin,
   status(id){
     const r=records.find(r=>r.id===id&&r.expires>now())
     return r?{linked:r.linked,lastSeen:r.lastSeen}:null
   },
   invite(id,username){
     if(!origin)fail('INVALID_INPUT','شغّل خدمة هاتف البائع أولًا')
     const pin=token(),issued=now(),expires=issued+600000
     const url=origin+'/pair#pair='+pin
     const image=qr(url)
     pending.set(id,{id,username,hash:hash(pin),expires})
     return {image,username,expires,origin,issued}
   },
   redeem(pin){
     if(!/^[a-f0-9]{48}$/.test(pin||''))return
     const digest=hash(pin)
     const p=[...pending.values()].find(p=>p.hash===digest&&p.expires>now())
     if(!p)return
     const secret=token(),time=now()
     save([...records.filter(r=>r.id!==p.id),{...p,hash:hash(secret),linked:time,lastSeen:time,expires:time+year}])
     pending.delete(p.id)
     return secret
   },
   lookup,
   seen(secret){
     const r=lookup(secret)
     if(r&&now()-r.lastSeen>=60000)save(records.map(row=>row===r?{...r,lastSeen:now()}:row))
   },
   revoke(id){
     pending.delete(id)
     save(records.filter(r=>r.id!==id))
   },
   reset(){pending.clear();save([])}
 }
}
