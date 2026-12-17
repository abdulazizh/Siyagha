const {LicenseManager}=require('./license-manager.cjs')
const {dpapi}=require('./runtime.cjs')
module.exports=function gate(rootDir,manager=new LicenseManager({
  directory:require('node:path').join(rootDir,'security'),
  safeStorage:{
    isEncryptionAvailable:()=>process.platform==='win32',
    encryptString:text=>dpapi(Buffer.from(text),'Protect'),
    decryptString:data=>dpapi(data,'Unprotect').toString()
  }
})){
  let until=0, checked=0, pending
  function remember(status){
    checked=Date.now()
    until=status.valid?Math.min(checked+3600000,status.offlineUntil+1):checked+15000
    return status
  }
  return {
    async allowed(){
      if(Date.now()>=checked && Date.now()<until)return manager.status.valid
      pending??=manager.validate().then(remember).finally(()=>{pending=null})
      return (await pending).valid
    },
    activate:key=>manager.activate(key).then(remember)
  }
}
