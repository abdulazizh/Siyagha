self.addEventListener('install',e=>e.waitUntil(caches.open(cacheName).then(c=>c.addAll(files))))
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k.startsWith('siyagha-p0-')&&k!==cacheName).map(k=>caches.delete(k))))))
self.addEventListener('fetch',e=>{
 const url=new URL(e.request.url)
 if(url.origin!==self.location.origin||e.request.method!=='GET'||!files.includes(url.pathname)||url.search)return
 e.respondWith(caches.open(cacheName).then(async c=>(await c.match(e.request))||fetch(e.request)))
})
