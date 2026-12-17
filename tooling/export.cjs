const {PNG}=require('pngjs')
const fs=require('node:fs')
const path=require('node:path')
const crypto=require('node:crypto')
const root=path.join(__dirname,'../out')
for(const width of [192,512]){
 const icon=new PNG({width,height:width})
 for(let y=0;y<width;y++)for(let x=0;x<width;x++){
   const dx=x/width-.5,dy=y/width-.5
   const d=Math.abs(dx)+Math.abs(dy)
   const gold=(d>.305&&d<.38)||(d<.2&&Math.abs(dx)>.04)
   icon.data.set(gold?[212,177,115,255]:[20,46,51,255],(y*width+x)*4)
 }
 fs.writeFileSync(path.join(root,'icon-'+width+'.png'),PNG.sync.write(icon))
}
const files=['/','/manifest.webmanifest','/icon-192.png','/icon-512.png']
for(const name of fs.readdirSync(path.join(root,'_next/static'),{recursive:true})){
 if(/\.(js|css|woff2)$/.test(name))files.push('/_next/static/'+name.replaceAll('\\','/'))
}
const hash=crypto.createHash('sha256').update(JSON.stringify(files)).update(fs.readFileSync(path.join(root,'index.html'))).digest('hex').slice(0,16)
fs.writeFileSync(path.join(root,'sw.js'),"const cacheName='siyagha-p0-"+hash+"', files="+JSON.stringify(files)+";\n"+fs.readFileSync(path.join(__dirname,'worker.js')))
console.log('Static shell:',files.length,'files',hash)
