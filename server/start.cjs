'use strict'
const path=require('node:path')
const {launch}=require('./http.cjs')
const {execFile}=require('node:child_process')
async function start(){
 const rootDir=path.join(process.env.LOCALAPPDATA||require('node:os').homedir(),'Siyagha-Web-Dev')
 const i=process.argv.indexOf('--phone')
 const [host,cert,key]=process.argv.slice(i+1,i+4)
 const domain=process.env.SIYAGHA_PHONE_DOMAIN?.toLowerCase()
 if(domain && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain))throw Error('Invalid phone domain')
 const autoPhone=process.platform==='win32'&&!process.argv.includes('--desktop-only')
 const service=await launch({rootDir,autoPhone,phone:i>0?{host,cert,key,domain}:undefined})
 console.log('\nSiyagha Web | '+service.url+'\nData: '+rootDir+'\nPress Ctrl+C to back up and stop.\n')
 if(service.phoneUrl)console.log('Seller service: '+service.phoneUrl+' | Issue QR codes in Users')
 if(process.argv.includes('--open'))execFile(path.join(process.env.SystemRoot,'System32','rundll32.exe'),['url.dll,FileProtocolHandler',service.url],{windowsHide:true},err=>{if(err)console.log('Open '+service.url)})
 let closing=false
 const stop=async()=>{
   if(closing)return
   closing=true
   try{await service.close();console.log('Stopped.')}
   catch(e){console.error('Backup or shutdown failed:',e.message);process.exitCode=1}
 }
 process.on('SIGINT',stop);process.on('SIGTERM',stop);process.on('SIGBREAK',stop)
}
start().catch(e=>{console.error(e.code==='EADDRINUSE'?'The port is busy. Check whether Siyagha is running.':e.message);process.exitCode=1})
