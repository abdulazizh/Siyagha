import channels from './channels.json'

async function choose(ext){
 const input=document.createElement('input')
 input.type='file'
 input.accept=ext
 const file=await new Promise(resolve=>{
   input.onchange=()=>resolve(input.files?.[0])
   input.oncancel=()=>resolve(null)
   input.click()
 })
 if(!file)return null
 if(file.size>(ext==='.xlsx'?5:32)*1024*1024)throw Error('حجم الملف أكبر من الحد المسموح')
 const base64=await new Promise((resolve,reject)=>{
   const reader=new FileReader()
   reader.onload=()=>resolve(String(reader.result).split(',')[1])
   reader.onerror=()=>reject(Error('تعذّرت قراءة الملف'))
   reader.readAsDataURL(file)
 })
 return {name:file.name,base64}
}
function print(html){
 const frame=document.createElement('iframe')
 frame.setAttribute('sandbox','allow-same-origin allow-modals')
 frame.style.cssText='position:fixed;left:-11000px;width:900px;height:900px;border:0'
 frame.onload=async()=>{
   await frame.contentDocument.fonts.ready
   frame.contentWindow.print()
   setTimeout(()=>frame.remove(),60000)
 }
 frame.srcdoc=html
 document.body.appendChild(frame)
}
async function invoke(channel,input={}){
 if(channel==='backup:pick-file'||channel==='receiving:pick-import'){
   input=await choose(channel==='backup:pick-file'?'.sgbak':'.xlsx')
   if(!input)return {ok:true,data:{canceled:true}}
 }
 const headers={'Content-Type':'application/json'}
 const pin=new URLSearchParams(location.hash.slice(1)).get('pair')
 if(pin&&channel==='auth:session')headers['X-Pair']=pin
 let result
 try{
  const response=await fetch('/api/'+channel,{method:'POST',credentials:'same-origin',cache:'no-store',headers,body:JSON.stringify(input)})
  result=await response.json()
  if(response.status===402)location.replace('/?activate=1'+location.hash)
  if(pin&&result?.ok)history.replaceState(null,'',location.pathname)
 }catch{
   return {ok:false,error:{code:'OFFLINE',message:channel==='sales:post'?'تعذّر تأكيد البيع. تحقّق من سجل المبيعات قبل إعادة المحاولة.':'تعذّر الاتصال بحاسوب المحل. تحقق من تشغيل الخدمة.',retryable:true}}
 }
 const data=result?.data
 if(data?.download){
   const blob=new Blob([Uint8Array.from(atob(data.download),x=>x.charCodeAt(0))])
   const link=document.createElement('a')
   link.href=URL.createObjectURL(blob);link.download=data.filePath;link.click()
   setTimeout(()=>URL.revokeObjectURL(link.href),30000)
 }
 if(data?.printHtml)print(data.printHtml)
 return result
}
export const browser=Object.fromEntries(Object.entries(channels).map(([group,methods])=>[
 group,Object.fromEntries(Object.entries(methods).map(([fn,name])=>[fn,input=>invoke(name,input)]))
]))
