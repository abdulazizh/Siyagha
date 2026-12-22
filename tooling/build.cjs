const {build,Platform,Arch}=require('electron-builder')
const path=require('node:path')
const fs=require('node:fs')
const dist=path.dirname(require('electron'))
const version=fs.readFileSync(path.join(dist,'version'),'utf8').trim()
if(version!==require('electron/package.json').version)throw Error('Unexpected test runtime')
process.env.CSC_IDENTITY_AUTO_DISCOVERY='false'
const targets=(process.env.SIYAGHA_BUILD_TARGETS||'nsis').split(',').map(t=>t.trim()).filter(Boolean)
build({
 projectDir:path.resolve(__dirname,'..'),publish:'never',
 targets:Platform.WINDOWS.createTarget(targets,Arch.x64),
 config:{
   appId:'iq.siyagha.proof',productName:'Siyagha P0',
   directories:{output:'release'},
   electronLanguages:['en-US','ar'],
   extraResources:[{from:'node_modules/@fontsource/noto-sans-arabic/LICENSE',to:'Noto-Arabic-LICENSE.txt'}],
   electronVersion:version,
   electronDist:dist,
   asar:true,asarUnpack:['**/*.node'],npmRebuild:false,
   files:['electron/**/*','infrastructure/**/*','core/**/*','services/**/*','database/**/*','out/**/*','package.json'],
   icon:path.resolve(__dirname,'../out/icon-512.png'),
   artifactName:'Siyagha-P0-Setup-x64.exe',
   win:{signAndEditExecutable:false},
   nsis:{oneClick:false,perMachine:false,allowToChangeInstallationDirectory:true,runAfterFinish:false,createDesktopShortcut:false}
 }
}).then(files=>console.log(files)).catch(e=>{console.error(e);process.exitCode=1})
