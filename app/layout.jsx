import '@fontsource/noto-sans-arabic/arabic-400.css'
import '@fontsource/noto-sans-arabic/arabic-700.css'
import '@fontsource/noto-sans-arabic/arabic-600.css'
import './style.css'
import './sales-v07.css'
import './mobile-pwa.css'
export const metadata={manifest:'/manifest.webmanifest',title:'صياغة | نظام إدارة الصياغة',icons:{icon:[{url:'/favicon.svg',type:'image/svg+xml'},{url:'/icon-192.png',sizes:'192x192',type:'image/png'},{url:'/icon-512.png',sizes:'512x512',type:'image/png'}],apple:'/icon-192.png'}}
export const viewport={themeColor:'#14213D'}
export default function RootLayout({children}){return <html dir="rtl" lang="ar"><body>{children}</body></html>}
