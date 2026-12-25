const fs=require('node:fs')
const path=require('node:path')
const {fixture,grams,mg}=require('../core/gold.cjs')
const root=path.join(__dirname,'../out')
function lookup(code){
 const r=fixture.find(x=>x.code===code)
 return r?{code,k:r.k,weight:grams(mg(r.gross)-mg(r.other))}:null
}
const mime={'.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document','.html':'text/html; charset=utf-8','.css':'text/css','.woff2':'font/woff2','.js':'text/javascript','.png':'image/png','.svg':'image/svg+xml','.ico':'image/x-icon','.webmanifest':'application/manifest+json','.txt':'text/plain'}
function asset(url){
 let name
 try {name=decodeURIComponent(url.pathname)}catch{return null}
 if(name==='/')name='/index.html'
 if(!/^\/[a-zA-Z0-9_./-]+$/.test(name)||name.includes('..')||!mime[path.extname(name)])return null
 const file=path.join(root,name)
 if(!fs.existsSync(file)||!fs.statSync(file).isFile())return null
 return {type:mime[path.extname(file)],data:fs.readFileSync(file)}
}
const policy="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
module.exports={lookup,asset,policy}
