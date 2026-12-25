const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { brandFile, pngBuffer } = require('./brand.cjs')
const root = path.join(__dirname, '../out')

// Brand icons are rendered from the vector brand assets instead of placeholder squares.
for (const width of [192, 512]) {
  fs.writeFileSync(path.join(root, 'icon-' + width + '.png'), pngBuffer(brandFile('icon-512.svg'), width, width))
}
const brandFavicon = brandFile('favicon.svg')
if (fs.existsSync(brandFavicon)) fs.copyFileSync(brandFavicon, path.join(root, 'favicon.svg'))

const files = ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/favicon.svg']
for (const name of fs.readdirSync(path.join(root, '_next/static'), { recursive: true })) {
  if (/\.(js|css|woff2)$/.test(name)) files.push('/_next/static/' + name.replaceAll('\\', '/'))
}
const hash = crypto.createHash('sha256').update(JSON.stringify(files)).update(fs.readFileSync(path.join(root, 'index.html'))).digest('hex').slice(0, 16)
fs.writeFileSync(path.join(root, 'sw.js'), "const cacheName='siyagha-p0-" + hash + "', files=" + JSON.stringify(files) + ";\n" + fs.readFileSync(path.join(__dirname, 'worker.js')))
console.log('Static shell:', files.length, 'files', hash)
