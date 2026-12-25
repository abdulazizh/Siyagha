'use strict'
// Builds the PowerShell helper that the NSIS installer runs to validate a
// license key before any application files are copied. The helper uses the
// same device identity algorithm as server/license-manager.cjs and leaves the
// validated key in a pending file that the app re-checks online on first run.
const fs = require('node:fs')
const path = require('node:path')

function psQuote(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "''") + "'"
}

function buildActivateScript(config) {
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$msgFile = $env:SIYAGHA_LICENSE_MSG
$outFile = $env:SIYAGHA_LICENSE_OUT

function Fail([string]$message, [int]$code = 1) {
  try {
    if ($msgFile) {
      $unicode = New-Object System.Text.UnicodeEncoding($false, $true)
      [IO.File]::WriteAllText($msgFile, $message, $unicode)
    }
  } catch { }
  exit $code
}

function Read-MachineGuid64() {
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
  try {
    $key = $base.OpenSubKey('SOFTWARE\\Microsoft\\Cryptography')
    if (-not $key) { throw 'Cryptography registry key is missing' }
    try { return [string]$key.GetValue('MachineGuid') }
    finally { $key.Close() }
  } finally { $base.Close() }
}

try {
  $key = ([string]$env:SIYAGHA_LICENSE_KEY).Trim().ToUpperInvariant()
  if (-not $key -or $key.Length -gt 256) { Fail 'أدخل كود الترخيص بشكل صحيح.' 1 }

  $licenseUrl = ${psQuote(config.supabaseUrl)}
  $publishableKey = ${psQuote(config.publishableKey)}
  $productId = ${psQuote(config.productId)}
  if (-not $licenseUrl -or -not $publishableKey) {
    Fail 'خدمة التراخيص غير مهيأة في هذا المثبّت. تواصل مع مسؤول النظام.' 1
  }

  $identity = (Read-MachineGuid64).Trim()
  if (-not $identity) { Fail 'تعذر قراءة معرّف الجهاز لإتمام تفعيل الترخيص.' 1 }
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $identityHash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($identity))) -replace '-', '').ToLowerInvariant()
    $deviceId = (([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($productId + ':' + $identityHash))) -replace '-', '').ToLowerInvariant()).Substring(0, 32)
  } finally { $sha.Dispose() }

  $body = @{ key = $key; product_id = $productId; device_id = $deviceId; hw_id = $identityHash } | ConvertTo-Json -Compress
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $request = [Net.HttpWebRequest]::Create($licenseUrl.TrimEnd('/') + '/functions/v1/activate')
  $request.Method = 'POST'
  $request.ContentType = 'application/json'
  $request.Headers.Add('apikey', $publishableKey)
  $request.Timeout = 15000
  $request.ReadWriteTimeout = 15000
  $bytes = [Text.Encoding]::UTF8.GetBytes($body)
  $request.ContentLength = $bytes.Length
  $stream = $request.GetRequestStream()
  try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Close() }
  $response = $request.GetResponse()
  try {
    $reader = New-Object IO.StreamReader($response.GetResponseStream(), [Text.Encoding]::UTF8)
    try { $text = $reader.ReadToEnd() } finally { $reader.Close() }
  } finally { $response.Close() }

  $data = $text | ConvertFrom-Json
  if ($null -eq $data -or $data.success -ne $true) {
    $reason = 'كود الترخيص غير صالح أو غير مفعّل لهذا الجهاز. تحقق من الكود وحاول مرة أخرى.'
    if ($data -and $data.error -and ([string]$data.error) -match '[\u0600-\u06FF]') { $reason = [string]$data.error }
    Fail $reason 1
  }

  $dir = Split-Path -Parent $outFile
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $payload = @{ key = $key; activated_at = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json
  [IO.File]::WriteAllText($outFile, $payload, (New-Object Text.UTF8Encoding($false)))
  exit 0
} catch {
  $status = $null
  try {
    $webResponse = $_.Exception.Response
    if ($webResponse) { $status = [int]$webResponse.StatusCode }
  } catch { }
  if ($status -eq 429 -or ($status -and $status -ge 500)) {
    Fail 'خادم التراخيص غير متاح مؤقتاً. تحقق من اتصال الإنترنت وحاول لاحقاً.' 2
  } elseif ($status) {
    $reason = 'كود الترخيص غير صالح أو غير مفعّل لهذا الجهاز. تحقق من الكود وحاول مرة أخرى.'
    try {
      $errReader = New-Object IO.StreamReader($_.Exception.Response.GetResponseStream(), [Text.Encoding]::UTF8)
      try { $errText = $errReader.ReadToEnd() } finally { $errReader.Close() }
      $errData = $errText | ConvertFrom-Json
      if ($errData -and $errData.error -and ([string]$errData.error) -match '[\u0600-\u06FF]') { $reason = [string]$errData.error }
    } catch { }
    Fail $reason 1
  } else {
    $message = [string]$_.Exception.Message
    if ($message -match 'timed out|timeout|التوقيت') {
      Fail 'انتهت مهلة الاتصال بخادم التراخيص. تحقق من اتصال الإنترنت وحاول مرة أخرى.' 2
    }
    Fail 'تعذر الاتصال بخادم التراخيص. تحقق من اتصال الإنترنت وحاول مرة أخرى.' 2
  }
}
`
}

function writeActivateScript(buildDir, config) {
  const target = path.join(buildDir, 'siyagha-activate.ps1')
  const body = '\uFEFF' + buildActivateScript(config)
  fs.writeFileSync(target, body, 'utf8')
  return target
}

module.exports = { buildActivateScript, writeActivateScript, psQuote }
