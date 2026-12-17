const {prove,simulateInterruption}=require('../infrastructure/cipher.cjs')
const {sample}=require('../infrastructure/files.cjs')
const fs=require('node:fs')
const path=require('node:path')
const os=require('node:os')
const {spawnSync}=require('node:child_process')
const assert=require('node:assert/strict')
async function main(){
 if(process.argv[2]==='interrupt'){
   await simulateInterruption(process.argv[3],fs.readFileSync(0))
   return
 }
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'siyagha-p0-'))
 try{
   const {rows,debt}=await sample(dir)
   const result=await prove(dir,rows,(file,key)=>{
     const child=spawnSync(process.execPath,[__filename,'interrupt',file],{input:key,windowsHide:true,timeout:20000})
     assert.equal(child.status,73,child.stderr?.toString()||'interruption failed')
   })
   console.log(JSON.stringify({debt,...result}))
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
}
main().catch(e=>{console.error(e);process.exitCode=1})
