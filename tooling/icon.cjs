// Generates build/icon.ico (multi-size, PNG-in-ICO) and build/icon.png (256x256)
// from the app logo out/icon-512.png produced by `npm run build` (tooling/export.cjs).
const {PNG}=require('pngjs')
const fs=require('node:fs')
const path=require('node:path')

const source=path.join(__dirname,'../out/icon-512.png')
if(!fs.existsSync(source)){
  console.error('out/icon-512.png missing. Run "npm run build" first to export the app shell and icons.')
  process.exit(1)
}
const src=PNG.sync.read(fs.readFileSync(source))
const sizes=[16,24,32,48,64,128,256]

// Box (area-average) downscale; the logo is fully opaque so plain averaging is safe.
function resize(target){
  const out=new PNG({width:target,height:target})
  const scale=src.width/target
  for(let y=0;y<target;y++){
    const y0=y*scale,y1=(y+1)*scale
    for(let x=0;x<target;x++){
      const x0=x*scale,x1=(x+1)*scale
      let r=0,g=0,b=0,a=0,wsum=0
      for(let yy=Math.floor(y0);yy<Math.min(src.height,Math.ceil(y1));yy++){
        const wy=Math.min(y1,yy+1)-Math.max(y0,yy)
        if(wy<=0)continue
        for(let xx=Math.floor(x0);xx<Math.min(src.width,Math.ceil(x1));xx++){
          const wx=Math.min(x1,xx+1)-Math.max(x0,xx)
          if(wx<=0)continue
          const w=wx*wy,i=(yy*src.width+xx)*4
          r+=src.data[i]*w;g+=src.data[i+1]*w;b+=src.data[i+2]*w;a+=src.data[i+3]*w
          wsum+=w
        }
      }
      const o=(y*target+x)*4
      out.data[o]=Math.round(r/wsum)
      out.data[o+1]=Math.round(g/wsum)
      out.data[o+2]=Math.round(b/wsum)
      out.data[o+3]=Math.round(a/wsum)
    }
  }
  return out
}

const images=sizes.map(resize)
const blobs=images.map(img=>PNG.sync.write(img))
const dir=Buffer.alloc(6)
dir.writeUInt16LE(0,0) // reserved
dir.writeUInt16LE(1,2) // type: icon
dir.writeUInt16LE(blobs.length,4)
let offset=6+blobs.length*16
const entries=blobs.map((blob,i)=>{
  const s=sizes[i]
  const e=Buffer.alloc(16)
  e.writeUInt8(s>=256?0:s,0) // width (0 means 256)
  e.writeUInt8(s>=256?0:s,1) // height (0 means 256)
  e.writeUInt8(0,2) // palette colors
  e.writeUInt8(0,3) // reserved
  e.writeUInt16LE(1,4) // color planes
  e.writeUInt16LE(32,6) // bits per pixel
  e.writeUInt32LE(blob.length,8)
  e.writeUInt32LE(offset,12)
  offset+=blob.length
  return e
})
const ico=Buffer.concat([dir,...entries,...blobs])

const buildDir=path.join(__dirname,'../build')
fs.mkdirSync(buildDir,{recursive:true})
fs.writeFileSync(path.join(buildDir,'icon.ico'),ico)
fs.writeFileSync(path.join(buildDir,'icon.png'),PNG.sync.write(images[images.length-1]))
console.log('Icon:',sizes.join('/')+' → build/icon.ico ('+ico.length+' bytes) + build/icon.png (256x256)')
