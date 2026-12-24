const {build,Platform,Arch}=require('electron-builder')
const path=require('node:path')
const fs=require('node:fs')
const dist=path.resolve(__dirname,'runtime37')
const version=fs.readFileSync(path.join(dist,'version'),'utf8').trim()
process.env.CSC_IDENTITY_AUTO_DISCOVERY='false'
build({
 projectDir:path.resolve(__dirname,'..'),publish:'never',
 targets:Platform.WINDOWS.createTarget(['nsis'],Arch.x64),
 config:{
   appId:'iq.siyagha.desktop',productName:'Siyagha',
   directories:{output:'release'},
   extraMetadata:{main:'electron/main.cjs'},
   electronLanguages:['en-US','ar'],
   extraResources:[{from:'node_modules/@fontsource/noto-sans-arabic/LICENSE',to:'Noto-Arabic-LICENSE.txt'}],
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
   win:{signAndEditExecutable:false},
   nsis:{oneClick:false,perMachine:false,allowToChangeInstallationDirectory:true,runAfterFinish:false,createDesktopShortcut:'always',createStartMenuShortcut:true,shortcutName:'Siyagha'}
 }
}).then(files=>console.log(files)).catch(e=>{console.error(e);process.exitCode=1})
