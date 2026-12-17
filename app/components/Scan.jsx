'use client'
import {useEffect,useRef,useState} from 'react'

// Continuous camera reader: the camera stays open for the next piece and every
// new code fires onCode immediately, while repeated frames of the same code are
// ignored. resetToken clears that memory — the caller bumps it when the cart
// changes so a piece that was removed can be scanned again (MOB-01/MOB-02).
export default function Scan({onCode,disabled,resetToken=0}){
 const video=useRef(null)
 const [active,setActive]=useState(false)
 const [error,setError]=useState('')
 const action=useRef(onCode)
 const last=useRef(null)
 action.current=onCode
 useEffect(()=>{last.current=null},[resetToken])
 useEffect(()=>{
  if(!active)return
  let stopped=false,controls
  const element=video.current
  async function run(){
    try{
      const {BrowserMultiFormatReader}=await import('@zxing/browser')
      if(stopped)return
      controls=await new BrowserMultiFormatReader().decodeFromConstraints(
        {audio:false,video:{facingMode:{ideal:'environment'}}},element,
        (result)=>{
          if(!result||stopped)return
          const text=result.getText()
          if(!text||text===last.current)return
          last.current=text
          action.current(text)
        })
    }catch{
      if(!stopped){setActive(false);setError('تعذّر فتح الكاميرا. تحقق من إذن الكاميرا أو اكتب الباركود.')}
    }
  }
  run()
  return ()=>{stopped=true;controls?.stop();element?.srcObject?.getTracks().forEach(t=>t.stop())}
 },[active])
 useEffect(()=>{if(disabled)setActive(false)},[disabled])
 return <div style={{marginTop:8}}>
  <button type="button" className="btn btn-secondary" disabled={disabled} onClick={()=>{setError('');setActive(v=>!v)}}>{active?'إيقاف الكاميرا':'مسح بالكاميرا'}</button>
  {active&&<video ref={video} autoPlay playsInline muted style={{width:'100%',maxHeight:290,marginTop:8}}/>}
  {error&&<div role="alert">{error}</div>}
 </div>
}
