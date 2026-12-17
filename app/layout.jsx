import '@fontsource/noto-sans-arabic/arabic-400.css'
import '@fontsource/noto-sans-arabic/arabic-700.css'
import '@fontsource/noto-sans-arabic/arabic-600.css'
import './style.css'
import './sales-v07.css'
import './mobile-pwa.css'
export const metadata={manifest:'/manifest.webmanifest',title:'صياغة | نظام إدارة الصياغة'}
export const viewport={themeColor:'#142E33'}
export default function RootLayout({children}){return <html dir="rtl" lang="ar"><body>{children}</body></html>}
