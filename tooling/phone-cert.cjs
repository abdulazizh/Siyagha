// Generates a TLS certificate with the shop computer private IPv4
// as an IP SubjectAltName, for the seller phone service (S-09, P0 experience).
// The certificate must be installed on the Android phone as a trusted
// credential; renew it from this script when it expires.
//
//   node tooling/phone-cert.cjs 192.168.1.50 [outDir]
//
// Writes phone-cert.pem and phone-key.pem, then prints the matching start
// command. Keep the key on the shop computer only.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { isIPv4 } = require('node:net')
const forge = require('node-forge')

const host = process.argv[2]
const outDir = process.argv[3] || process.cwd()
if (!host || !isIPv4(host)) throw Error('Usage: node tooling/phone-cert.cjs <private-ipv4> [outDir]')
if (!/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) throw Error('Private IPv4 only')

// Only the public CA certificate is exported. Never persist the signing key.
const signer = forge.pki.rsa.generateKeyPair(2048)
const ca = forge.pki.createCertificate()
ca.publicKey = signer.publicKey
ca.serialNumber = '01'+require('node:crypto').randomBytes(15).toString('hex')
ca.validity.notBefore = new Date(Date.now()-3600000)
ca.validity.notAfter = new Date(Date.now()+825*86400000)
ca.setSubject([{name:'commonName',value:'Siyagha Shop CA '+host}])
ca.setIssuer(ca.subject.attributes)
ca.setExtensions([
  {name:'basicConstraints',critical:true,cA:true,pathLenConstraint:0},
  {name:'keyUsage',critical:true,keyCertSign:true,cRLSign:true},
  {name:'subjectKeyIdentifier'}
])
ca.sign(signer.privateKey,forge.md.sha256.create())
const keys = forge.pki.rsa.generateKeyPair(2048)
const cert = forge.pki.createCertificate()
cert.serialNumber = '01'
cert.publicKey = keys.publicKey
cert.validity.notBefore = new Date(Date.now() - 60000)
cert.validity.notAfter = new Date(Date.now() + 820 * 24 * 60 * 60 * 1000)
cert.setSubject([{ name: 'commonName', value: 'Siyagha Shop' }])
cert.setIssuer(ca.subject.attributes)
cert.setExtensions([
  { name: 'basicConstraints', cA: false },
  { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
  { name: 'extKeyUsage', serverAuth: true },
  { name: 'subjectAltName', altNames: [{ type: 7, ip: host }] },
])
cert.sign(signer.privateKey, forge.md.sha256.create())

fs.mkdirSync(outDir, { recursive: true })
const certFile = path.join(outDir, 'phone-cert.pem')
const keyFile = path.join(outDir, 'phone-key.pem')
const caFile = path.join(outDir,'Siyagha-CA.crt')
if([keyFile,certFile,caFile].some(f=>fs.existsSync(f))) throw Error('Use a new certificate directory')
fs.writeFileSync(keyFile, forge.pki.privateKeyToPem(keys.privateKey), { flag: 'wx',mode:0o600 })
fs.writeFileSync(certFile, forge.pki.certificateToPem(cert),{flag:'wx'})
fs.writeFileSync(caFile, forge.pki.certificateToPem(ca),{flag:'wx'})
console.log('Android CA: '+caFile)
console.log('Certificate: ' + certFile)
console.log('Private key: ' + keyFile)
console.log('Valid until ' + cert.validity.notAfter.toISOString().slice(0, 10))
console.log('\nStart the shop service with:')
console.log('npm start -- --phone ' + host + ' "' + certFile + '" "' + keyFile + '"')
