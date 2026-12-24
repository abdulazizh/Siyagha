const {build,Platform,Arch}=require('electron-builder')
const path=require('node:path')
const fs=require('node:fs')
require('./icon.cjs')
const runtime37=path.join(__dirname,'runtime37')
const useRuntime37=fs.existsSync(path.join(runtime37,'version'))
const dist=useRuntime37?runtime37:path.dirname(require('electron'))
const version=fs.readFileSync(path.join(dist,'version'),'utf8').trim().replace(/^v/,'')
if(!useRuntime37&&version!==require('electron/package.json').version)throw Error('Unexpected test runtime')
process.env.CSC_IDENTITY_AUTO_DISCOVERY='false'
const targets=(process.env.SIYAGHA_BUILD_TARGETS||'nsis').split(',').map(t=>t.trim()).filter(Boolean)
build({
 projectDir:path.resolve(__dirname,'..'),publish:'never',
 targets:Platform.WINDOWS.createTarget(targets,Arch.x64),
 config:{
   appId:'iq.siyagha.desktop',productName:'Siyagha',
   directories:{output:'release',buildResources:'build'},
   extraMetadata:{main:'electron/main.cjs'},
   electronLanguages:['en-US','ar'],
   extraResources:[
     {from:'build/icon.png',to:'icon.png'},
     {from:'node_modules/@fontsource/noto-sans-arabic/LICENSE',to:'Noto-Arabic-LICENSE.txt'}
   ],
   electronVersion:version,
   electronDist:dist,
   asar:true,asarUnpack:['**/*.node'],npmRebuild:false,
   files:[
     'electron/**/*',
     'core/**/*',
     'database/**/*',
     'services/**/*',
     'infrastructure/**/*',
     'out/**/*',
     'package.json'
   ],
   artifactName:'Siyagha-Desktop-Setup-x64.exe',
   win:{icon:'build/icon.ico',signAndEditExecutable:true},
   nsis:{oneClick:false,perMachine:false,allowToChangeInstallationDirectory:true,runAfterFinish:false,createDesktopShortcut:'always',createStartMenuShortcut:true,shortcutName:'Siyagha',installerIcon:'build/icon.ico',uninstallerIcon:'build/icon.ico',installerHeaderIcon:'build/icon.ico'}
 }
}).then(files=>console.log(files)).catch(e=>{console.error(e);process.exitCode=1})
