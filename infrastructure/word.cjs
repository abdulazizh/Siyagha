const JSZip=require('jszip')
const {DOMParser,XMLSerializer}=require('@xmldom/xmldom')
const {fail}=require('../core/errors.cjs')
const W='http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]))
const xml=s=>new DOMParser().parseFromString(s,'application/xml')
async function open(bytes){
 if(bytes.length>1572864)fail('INVALID_INPUT','الحد الأقصى لقالب Word هو 1.5 ميغابايت')
 try{
  const z=await JSZip.loadAsync(bytes)
  const files=Object.values(z.files)
  if(files.length>500||files.reduce((n,f)=>n+(f._data?.uncompressedSize||0),0)>24*1024*1024)throw Error()
  if(files.some(f=>/vbaProject|activeX|embeddings\/|altChunk/i.test(f.name)))throw Error()
  for(const f of files.filter(f=>/\.rels$|\.xml$/i.test(f.name))){
   const s=await f.async('string')
   if(/<!DOCTYPE|<!ENTITY|macroEnabled/i.test(s))throw Error()
   if(f.name.endsWith('.rels')&&Array.from(xml(s).getElementsByTagName('Relationship')).some(r=>r.getAttribute('TargetMode')==='External'&&!r.getAttribute('Type')?.endsWith('/hyperlink')))throw Error()
  }
  const doc=xml(await z.file('word/document.xml').async('string'))
  if(!doc.getElementsByTagNameNS(W,'body').length)throw Error()
  return z
 }catch{fail('INVALID_INPUT','تعذّرت قراءة قالب DOCX. استخدم مستنداً عادياً بصور مضمنة.')}
}
async function render(bytes,report,shop,date,logo){
 const zip=await open(bytes)
 const columns=report.columns
 const matrix=[columns.map(c=>c.label),...report.rows.map(row=>columns.map(c=>row[c.key]))]
 const table='<w:tbl xmlns:w="'+W+'"><w:tblPr><w:bidiVisual/></w:tblPr>'+matrix.map(row=>'<w:tr>'+row.map(c=>'<w:tc><w:p><w:pPr><w:bidi/></w:pPr><w:r><w:t>'+esc(c)+'</w:t></w:r></w:p></w:tc>').join('')+'</w:tr>').join('')+'</w:tbl>'
 for(const key of Object.keys(zip.files).filter(n=>/^word\/(document|footer\d+|header\d+)\.xml$/.test(n))){
  const doc=xml(await zip.file(key).async('string'))
  const body=doc.getElementsByTagNameNS(W,'body')[0]
  let inserted=false
  for(const p of Array.from(doc.getElementsByTagNameNS(W,'p'))){
   const runs=Array.from(p.getElementsByTagNameNS(W,'t'))
   const text=runs.map(r=>r.textContent).join('')
   if(body&&text.trim()==='{{data}}'&&p.parentNode===body){
    body.replaceChild(doc.importNode(xml(table).documentElement,true),p);inserted=true;continue
   }
   if(!text.includes('{{'))continue
   const fields={shop,title:report.title,date,logo:''}
   let pos=0
   const indices=runs.map(r=>{const n=pos;pos+=r.textContent.length;return n})
   for(const m of [...text.matchAll(/\{\{(shop|title|date|logo)\}\}/g)].reverse()){
    const start=m.index,end=start+m[0].length
    runs.forEach((r,i)=>{
     const s=indices[i],value=r.textContent
     if(s>=end||s+value.length<=start)return
     r.textContent=value.slice(0,Math.max(0,start-s))+(s<=start?fields[m[1]]:'')+value.slice(Math.max(0,end-s))
    })
    if(m[1]==='logo'&&logo)await addLogo(zip,key,doc,p,logo)
   }
  }
  if(body&&!inserted)body.insertBefore(doc.importNode(xml(table).documentElement,true),body.getElementsByTagNameNS(W,'sectPr')[0]||null)
  zip.file(key,new XMLSerializer().serializeToString(doc))
 }
 return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'})
}
async function addLogo(zip,key,doc,p,data){
 const m=/^data:image\/(png|jpeg);base64,([A-Za-z0-9+\/=]+)$/.exec(data)
 if(!m)return
 const ext=m[1],name='siyagha-logo.'+ext
 const rid='r'+require('node:crypto').randomBytes(8).toString('hex')
 const relKey='word/_rels/'+key.split('/').pop()+'.rels'
 const rel=xml(zip.file(relKey)?await zip.file(relKey).async('string'):'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>')
 const r=rel.createElementNS(rel.documentElement.namespaceURI,'Relationship')
 for(const [k,v] of Object.entries({Id:rid,Target:'media/'+name,Type:'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'}))r.setAttribute(k,v)
 rel.documentElement.appendChild(r)
 const types=xml(await zip.file('[Content_Types].xml').async('string'))
 if(!Array.from(types.getElementsByTagName('Default')).some(n=>n.getAttribute('Extension')===ext)){
  const n=types.createElementNS(types.documentElement.namespaceURI,'Default');n.setAttribute('Extension',ext);n.setAttribute('ContentType','image/'+ext);types.documentElement.appendChild(n)
 }
 const serializer=new XMLSerializer()
 zip.file(relKey,serializer.serializeToString(rel));zip.file('[Content_Types].xml',serializer.serializeToString(types))
 zip.file('word/media/'+name,Buffer.from(m[2],'base64'))
 const drawing='<w:r xmlns:w="'+W+'" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:pict><v:rect style="width:48pt;height:36pt" stroked="f"><v:imagedata r:id="'+rid+'"/></v:rect></w:pict></w:r>'
 p.appendChild(doc.importNode(xml(drawing).documentElement,true))
}
module.exports={open,render,addLogo}
