'use strict'
const driver=require('@journeyapps/sqlcipher')
const {drizzle}=require('drizzle-orm/sqlite-proxy')
const {sql}=require('drizzle-orm')
const {randomBytes,createCipheriv,createDecipheriv}=require('node:crypto')
const fs=require('node:fs')
const path=require('node:path')
const assert=require('node:assert/strict')
const raw=k=>{assert(Buffer.isBuffer(k)&&k.length===32);return '"x\''+k.toString('hex')+'\'"'}
const call=(db,m,...args)=>new Promise((resolve,reject)=>db[m](...args,(e,r)=>e?reject(e):resolve(r)))
const exec=(db,s)=>call(db,'exec',s)
const all=(db,s,args=[])=>call(db,'all',s,args)
const close=db=>call(db,'close')
const scalar=async(db,s)=>Object.values((await all(db,s))[0])[0]
async function open(file,key,create=false){
  const mode=driver.OPEN_READWRITE | (create?driver.OPEN_CREATE:0)
  const db=await new Promise((resolve,reject)=>{
    const handle=new driver.Database(file,mode,e=>e?reject(e):resolve(handle))
  })
  try {
    await exec(db,'PRAGMA key = '+raw(key))
    const cipher=await scalar(db,'PRAGMA cipher_version')
    assert.match(cipher,/^\d+\./)
    await scalar(db,'SELECT count(*) FROM sqlite_master')
    await exec(db,'PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000')
    return {db,cipher}
  }catch(e){await close(db);throw e}
}
function orm(db){
  // SQLCipher's JS driver returns numbers as doubles. Bind large integers as
  // decimal text and read them via CAST(... AS TEXT), then convert to BigInt.
  return drizzle(async(query,params,method)=>{
    const result=await all(db,query,params)
    const rows=result.map(row=>Object.values(row))
    return {rows:method==='get'?rows[0]:rows}
  })
}
async function check(db){
  assert.equal(await scalar(db,'PRAGMA integrity_check'),'ok')
  assert.deepEqual(await all(db,'PRAGMA foreign_key_check'),[])
  assert.deepEqual(await all(db,'PRAGMA cipher_integrity_check'),[])
}
async function snapshot(db,target,recovery){
  assert(!fs.existsSync(target))
  const key=randomBytes(32),iv=randomBytes(12)
  const wrapping=createCipheriv('aes-256-gcm',recovery,iv)
  const wrapped=Buffer.concat([wrapping.update(key),wrapping.final()])
  const dest=target.replaceAll("'","''")
  await exec(db,"ATTACH DATABASE '"+dest+"' AS snapshot KEY "+raw(key))
  try { await all(db,"SELECT sqlcipher_export('snapshot')") }
  finally {await exec(db,'DETACH DATABASE snapshot')}
  const bytes=fs.readFileSync(target)
  assert(bytes.length>1024&&!bytes.includes(Buffer.from('GL000125')))
  fs.writeFileSync(target+'.wrap',Buffer.concat([iv,wrapping.getAuthTag(),wrapped]),{flag:'wx'})
}
function unwrap(file,recovery){
  const bytes=fs.readFileSync(file+'.wrap')
  assert.equal(bytes.length,60)
  const decrypt=createDecipheriv('aes-256-gcm',recovery,bytes.subarray(0,12))
  decrypt.setAuthTag(bytes.subarray(12,28))
  return Buffer.concat([decrypt.update(bytes.subarray(28)),decrypt.final()])
}
async function simulateInterruption(file,key){
  const {db}=await open(file,key)
  await exec(db,"BEGIN IMMEDIATE; DELETE FROM items; INSERT INTO items VALUES ('UNCOMMITTED',24,123);")
  process.exit(73)
}
async function prove(folder,rows,interrupt,localProtection){
  const file=path.join(folder,'source.db'),target=path.join(folder,'copy.db')
  const key=randomBytes(32),recovery=randomBytes(32)
  const local=localProtection?await localProtection.encryptStringAsync(key.toString('hex')):null
  const localKey=async()=>local?Buffer.from((await localProtection.decryptStringAsync(local)).result,'hex'):key
  const {db,cipher}=await open(file,await localKey(),true)
  const huge='9007199254740993'
  try{
    assert.equal(await scalar(db,'PRAGMA journal_mode=WAL'),'wal')
    await exec(db,'CREATE TABLE items(code TEXT PRIMARY KEY,k INTEGER CHECK(k IN(21,24)),net INTEGER CHECK(net>0)); CREATE TABLE precise(amount INTEGER); BEGIN IMMEDIATE;')
    const q=orm(db)
    for(const r of rows)await q.run(sql`INSERT INTO items VALUES (${r.code},${r.k},${r.net.toString()})`)
    await q.run(sql`INSERT INTO precise VALUES (${huge})`)
    await exec(db,'COMMIT')
    const result=await q.all(sql`SELECT CAST(amount AS TEXT) FROM precise`)
    assert.equal(BigInt(result[0][0]),BigInt(huge))
    assert(fs.statSync(file+'-wal').size>0)
    await snapshot(db,target,recovery)
    await check(db)
  }finally{await close(db)}
  if(interrupt) await interrupt(file,key)
  const source=await open(file,await localKey())
  try{
    await check(source.db)
    assert.equal(await scalar(source.db,'SELECT COUNT(*) FROM items'),rows.length)
    assert.equal(await scalar(source.db,"SELECT COUNT(*) FROM items WHERE code='UNCOMMITTED'"),0)
  }finally{await close(source.db)}
  assert.throws(()=>unwrap(target,randomBytes(32)))
  await assert.rejects(open(target,randomBytes(32)),/NOTADB|encrypted|not a database/i)
  const moved=path.join(folder,'restore')
  fs.mkdirSync(moved)
  const restored=path.join(moved,'restored.db')
  fs.copyFileSync(target,restored)
  fs.copyFileSync(target+'.wrap',restored+'.wrap')
  const backupKey=unwrap(restored,recovery)
  const copy=await open(restored,backupKey)
  try{
    await check(copy.db)
    const actual=await all(copy.db,'SELECT code,k,CAST(net AS TEXT) AS net FROM items ORDER BY rowid')
    assert.deepEqual(actual,rows.map(({code,k,net})=>({code,k,net:String(net)})))
    assert.equal(await scalar(copy.db,'SELECT CAST(amount AS TEXT) FROM precise'),huge)
  }finally{await close(copy.db)}
  const damaged=fs.readFileSync(target)
  damaged[80]^=1
  const bad=path.join(folder,'bad.db')
  fs.writeFileSync(bad,damaged)
  await assert.rejects(open(bad,backupKey),/NOTADB|encrypted|not a database/i)
  return {cipher,wal:true,drizzle:true,integer:huge,wrongKeyRejected:true,tamperRejected:true,restored:rows.length,interrupted:!!interrupt,windowsProtection:!!local}
}
module.exports={prove,simulateInterruption}
