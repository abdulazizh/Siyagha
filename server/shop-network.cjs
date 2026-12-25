'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { X509Certificate, createPrivateKey, createHash } = require('node:crypto')
const run = require('node:util').promisify(require('node:child_process').execFile)

// Windows identifies a network profile independently of the PC's DHCP address.
async function networks() {
  const script = `
    $ErrorActionPreference='Stop'
    $routes=Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object {$_.RouteMetric+$_.InterfaceMetric}
    $profiles=Get-NetConnectionProfile
    foreach($route in $routes){
      $profile=$profiles | Where-Object InterfaceIndex -eq $route.InterfaceIndex | Select-Object -First 1
      if(!$profile){continue}
      foreach($ip in Get-NetIPAddress -InterfaceIndex $profile.InterfaceIndex -AddressFamily IPv4 -AddressState Preferred -ErrorAction SilentlyContinue){
        if(!$ip.SkipAsSource){Write-Output ($profile.InstanceID+' '+$ip.IPAddress+' '+$profile.NetworkCategory)}
      }
    }`
  const {stdout} = await run('powershell.exe', ['-NoProfile','-NonInteractive','-Command',script],
    {windowsHide:true,timeout:12000})
  return stdout.trim().split(/\r?\n/).flatMap(line=>{
    const [profile,host,category]=line.split(' ')
    if(!/^\{[\da-f-]{36}\}$/i.test(profile)||!require('node:net').isIPv4(host)||
       !/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host))return []
    return [{id:createHash('sha256').update(profile.toLowerCase()).digest('hex'),host,private:category==='Private'||category==='DomainAuthenticated'}]
  })
}

function credentials(dir,host) {
  const cert=path.join(dir,'phone-cert.pem'),key=path.join(dir,'phone-key.pem')
  const ca=path.join(dir,'Siyagha-CA.crt')
  try {
    const leaf=new X509Certificate(fs.readFileSync(cert))
    const issuer=new X509Certificate(fs.readFileSync(ca))
    for(const c of [leaf,issuer]){
      if(Date.parse(c.validFrom)>Date.now()||Date.parse(c.validTo)<Date.now()+86400000)return
    }
    if(leaf.checkIP(host)&&issuer.ca&&leaf.verify(issuer.publicKey)&&leaf.checkPrivateKey(createPrivateKey(fs.readFileSync(key))))
      return {host,cert,key,ca}
  }catch{ return undefined }
}

async function certificate(security,host) {
  for(const dir of fs.readdirSync(security,{withFileTypes:true})){
    if(!dir.isDirectory()||!(/^(android-v2|phone-auto-.*)$/.test(dir.name)))continue
    const found=credentials(path.join(security,dir.name),host)
    if(found)return found
  }
  const dir=fs.mkdtempSync(path.join(security,'phone-auto-'))
  const env={...process.env}; if(process.versions && process.versions.electron) env.ELECTRON_RUN_AS_NODE='1'
  await run(process.execPath,[require.resolve('../tooling/phone-cert.cjs'),host,dir,'--auto'],{windowsHide:true,timeout:30000,env})
  const result=credentials(dir,host)
  if(!result)throw Error('Invalid seller certificate')
  return result
}

function controller(rootDir, switchPhone, detect=networks, issue=certificate) {
  const security=path.join(rootDir,'security')
  const config=path.join(security,'shop-network.json')
  let settings={}
  try{if(fs.existsSync(config))settings=JSON.parse(fs.readFileSync(config,'utf8'))}
  catch{settings={disabled:true}}
  function select(list){
    if(settings.disabled)return
    return list.find(n=>n.id===settings.id)||list.find(n=>n.private&&n.id!==settings.excluded)
  }
  let active=null, candidates=[], error=null, queue=Promise.resolve()
  function status(){
    return {enabled:!settings.disabled,host:active?.host,choices:candidates,error}
  }
  async function update(action,id){
    error=null
    try{
      if(action==='disable'){
        settings={disabled:true}
        fs.writeFileSync(config,JSON.stringify(settings),{mode:0o600})
        await switchPhone(null)
        active=null
      }
      candidates=await detect()
      if(action==='trust'){
        if(!candidates.some(n=>n.id===id))throw Error('Network changed')
        fs.writeFileSync(config,JSON.stringify({id}),{mode:0o600})
        settings={id}
      }
      const next=select(candidates)
      if(active && (!next||next.host!==active.host||next.id!==active.id||!credentials(active.certDir,active.host))){
        await switchPhone(null)
        active=null
      }
      if(next&&!active){
        const files=await issue(security,next.host)
        const current=select(await detect())
        if(current?.id!==next.id||current.host!==next.host)throw Error('Network changed')
        await switchPhone(files)
        active={id:next.id,host:next.host,certDir:path.dirname(files.cert),ca:files.ca}
      }
    }catch(e){
      await switchPhone(null)
      active=null
      error='????? ????? ???? ??????. ????? ?? ?????? ???????? ??????? 8443.' + (e && e.message ? ' ('+e.message+')' : '')
      console.error('Seller service:',e.code||e.message)
    }
    return status()
  }
  return {
    status,
    refresh(action,id){
      const run = () => {
        const work = update(action,id)
        const timeout = new Promise((_,reject)=>setTimeout(()=>reject(new Error('Seller network operation timed out')),45000))
        return Promise.race([work, timeout]).catch(async (e)=>{
          await switchPhone(null).catch(()=>{})
          active=null
          error='تعذّر تشغيل خدمة الهاتف. تحقّق من الشبكة والشهادة والمنفذ 8443.' + (e && e.message ? ' ('+e.message+')' : '')
          return status()
        })
      }
      queue = queue.then(run, run)
      return queue
    },
    publicCA(){return active?fs.readFileSync(active.ca).toString('base64'):null},
    idle(){return queue.catch(()=>{})},
  }
}
module.exports={controller,networks,certificate,credentials}
