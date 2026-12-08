<#
.SYNOPSIS
  Build and sign HanKun Android APK without Gradle overhead.
.DESCRIPTION
  Reads version from js/version.js, syncs web assets into android/assets/www/,
  compiles resources with aapt2, compiles Java sources with javac,
  converts bytecode with d8, aligns with zipalign, and signs with apksigner (v1+v2+v3).
#>
param(
  [string]$OutApk = '',
  [string]$JavaHome = '',
  [string]$AndroidHome = '',
  [string]$KeystorePass = 'hankun2026',
  [string]$KeyAlias = 'hankun'
)

$ErrorActionPreference = 'Stop'

$AndroidDir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir     = Split-Path -Parent $AndroidDir
$BuildDir    = Join-Path $AndroidDir 'build'
$AssetsWww   = Join-Path $AndroidDir 'assets\www'
$Keystore    = Join-Path $AndroidDir 'hankun.jks'
$VersionFile = Join-Path $RootDir 'js\version.js'

# Read semver from js/version.js (single source of truth)
$AppVersion = '1.0.0'
if (Test-Path $VersionFile) {
  $vText = [System.IO.File]::ReadAllText($VersionFile, [System.Text.Encoding]::UTF8)
  if ($vText -match "version:\s*'([0-9]+)\.([0-9]+)\.([0-9]+)'") {
    $AppVersion = "$($Matches[1]).$($Matches[2]).$($Matches[3])"
    $VerCode = ([int]$Matches[1] * 10000) + ([int]$Matches[2] * 100) + [int]$Matches[3]
  } else {
    $VerCode = 10000
  }
} else {
  $VerCode = 10000
}

if (-not $OutApk) {
  $OutApk = Join-Path $RootDir "HanKun-v$AppVersion.apk"
}

function Find-Jdk {
  param([string]$Hint)
  $candidates = @()
  if ($Hint) { $candidates += $Hint }
  if ($env:JAVA_HOME) { $candidates += $env:JAVA_HOME }
  $candidates += @(
    "$env:USERPROFILE\.jdks\temurin-17",
    "$env:USERPROFILE\.jdks\temurin-21",
    'C:\Program Files\Android\Android Studio\jbr'
  )
  foreach ($base in @("$env:USERPROFILE\.jdks", 'C:\Program Files\Eclipse Adoptium', 'C:\Program Files\Java', 'C:\Program Files\Microsoft')) {
    if (Test-Path $base) {
      Get-ChildItem $base -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | ForEach-Object {
        $candidates += $_.FullName
      }
    }
  }
  foreach ($c in $candidates) {
    if ($c -and (Test-Path (Join-Path $c 'bin\javac.exe'))) {
      return $c
    }
  }
  $javacCmd = Get-Command javac.exe -ErrorAction SilentlyContinue
  if ($javacCmd) { return Split-Path -Parent (Split-Path -Parent $javacCmd.Source) }
  throw 'JDK not found. Install JDK 17+ or pass -JavaHome <path>.'
}

function Find-AndroidSdk {
  param([string]$Hint)
  $candidates = @($Hint, $env:ANDROID_HOME, $env:ANDROID_SDK_ROOT, "$env:LOCALAPPDATA\Android\Sdk", 'C:\Android\Sdk')
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { return $c }
  }
  throw 'Android SDK not found. Pass -AndroidHome <path>.'
}

$jdk = Find-Jdk $JavaHome
$sdk = Find-AndroidSdk $AndroidHome
$env:JAVA_HOME = $jdk
$env:PATH = (Join-Path $jdk 'bin') + ';' + $env:PATH

$javac   = Join-Path $jdk 'bin\javac.exe'
$keytool = Join-Path $jdk 'bin\keytool.exe'

$btRoot = Join-Path $sdk 'build-tools'
if (-not (Test-Path $btRoot)) { throw "Android build-tools missing in $sdk" }
$btDir = Get-ChildItem $btRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
if (-not $btDir) { throw "No build-tools version found in $btRoot" }

$platRoot = Join-Path $sdk 'platforms'
if (-not (Test-Path $platRoot)) { throw "Android platforms missing in $sdk" }
$platJar = Join-Path $platRoot 'android-34\android.jar'
if (-not (Test-Path $platJar)) {
  $platDir = Get-ChildItem $platRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
  if ($platDir) { $platJar = Join-Path $platDir 'android.jar' }
}
if (-not (Test-Path $platJar)) { throw "No android.jar found in $platRoot" }

$aapt2     = Join-Path $btDir 'aapt2.exe'
$d8        = Join-Path $btDir 'd8.bat'
$zipalign  = Join-Path $btDir 'zipalign.exe'
$apksigner = Join-Path $btDir 'apksigner.bat'

Write-Host "App Version: v$AppVersion (code $VerCode)"
Write-Host "JDK        : $jdk"
Write-Host "SDK        : $sdk"
Write-Host "Build-Tools: $btDir"
Write-Host "Platform   : $platJar"

# ---- 1. Sync web assets ----
if (Test-Path $AssetsWww) { Remove-Item -Recurse -Force $AssetsWww }
New-Item -ItemType Directory -Force -Path (Join-Path $AssetsWww 'js'), (Join-Path $AssetsWww 'icons') | Out-Null
Copy-Item (Join-Path $RootDir 'index.html') $AssetsWww -Force
Copy-Item (Join-Path $RootDir 'styles.css') $AssetsWww -Force
if (Test-Path (Join-Path $RootDir 'manifest.webmanifest')) {
  Copy-Item (Join-Path $RootDir 'manifest.webmanifest') $AssetsWww -Force
}
Copy-Item (Join-Path $RootDir 'js\*.js') (Join-Path $AssetsWww 'js') -Force
if (Test-Path (Join-Path $RootDir 'icons')) {
  Copy-Item (Join-Path $RootDir 'icons\*') (Join-Path $AssetsWww 'icons') -Force
}

# ---- 2. Prepare clean build directory ----
if (Test-Path $BuildDir) { Remove-Item -Recurse -Force $BuildDir }
$genDir     = Join-Path $BuildDir 'gen'
$classesDir = Join-Path $BuildDir 'classes'
$dexDir     = Join-Path $BuildDir 'dex'
$resZip     = Join-Path $BuildDir 'compiled_res.zip'
$unaligned  = Join-Path $BuildDir 'app-unaligned.apk'
$aligned    = Join-Path $BuildDir 'app-aligned.apk'
New-Item -ItemType Directory -Force -Path $genDir, $classesDir, $dexDir | Out-Null

# ---- 3. Compile & link Android resources ----
Write-Host '[1/6] Compiling resources with aapt2...'
& $aapt2 compile --dir (Join-Path $AndroidDir 'res') -o $resZip
if ($LASTEXITCODE -ne 0) { throw 'aapt2 compile failed' }

Write-Host '[2/6] Linking resources & assets with aapt2...'
& $aapt2 link `
  -I $platJar `
  --manifest (Join-Path $AndroidDir 'AndroidManifest.xml') `
  -A (Join-Path $AndroidDir 'assets') `
  --java $genDir `
  --min-sdk-version 24 `
  --target-sdk-version 34 `
  --version-code $VerCode `
  --version-name $AppVersion `
  --replace-version `
  -o $unaligned `
  $resZip
if ($LASTEXITCODE -ne 0) { throw 'aapt2 link failed' }

# ---- 4. Compile Java sources ----
Write-Host '[3/6] Compiling Java sources with javac...'
$javaFiles = @(
  Get-ChildItem -Recurse -Filter '*.java' -Path (Join-Path $AndroidDir 'src'), $genDir |
    Select-Object -ExpandProperty FullName
)
& $javac -source 11 -target 11 -encoding UTF-8 -classpath $platJar -d $classesDir @javaFiles
if ($LASTEXITCODE -ne 0) { throw 'javac failed' }

# ---- 5. DEX conversion with d8 ----
Write-Host '[4/6] Converting bytecode to DEX with d8...'
$classFiles = @(
  Get-ChildItem -Recurse -Filter '*.class' -Path $classesDir |
    Select-Object -ExpandProperty FullName
)
& $d8 --release --min-api 24 --lib $platJar --output $dexDir @classFiles
if ($LASTEXITCODE -ne 0) { throw 'd8 failed' }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($unaligned, [System.IO.Compression.ZipArchiveMode]::Update)
try {
  $dexFiles = Get-ChildItem -Filter 'classes*.dex' -Path $dexDir
  foreach ($df in $dexFiles) {
    $existing = $zip.GetEntry($df.Name)
    if ($existing) { $existing.Delete() }
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
      $zip, $df.FullName, $df.Name, [System.IO.Compression.CompressionLevel]::NoCompression
    ) | Out-Null
  }
} finally {
  $zip.Dispose()
}

# ---- 6. Zipalign ----
Write-Host '[5/6] Aligning APK with zipalign...'
& $zipalign -f -p 4 $unaligned $aligned
if ($LASTEXITCODE -ne 0) { throw 'zipalign failed' }

# ---- 7. Generate reusable keystore if absent & sign ----
if (-not (Test-Path $Keystore)) {
  Write-Host "Creating signing keystore: $Keystore"
  & $keytool -genkeypair -v `
    -keystore $Keystore `
    -storetype PKCS12 `
    -storepass $KeystorePass `
    -alias $KeyAlias `
    -keypass $KeystorePass `
    -keyalg RSA `
    -keysize 2048 `
    -validity 10000 `
    -dname 'CN=HanKun, OU=App, O=HanKun, L=Bangkok, S=Bangkok, C=TH'
  if ($LASTEXITCODE -ne 0) { throw 'keytool failed' }
}

Write-Host '[6/6] Signing & verifying APK with apksigner...'
if (Test-Path $OutApk) { Remove-Item -Force $OutApk }
& $apksigner sign `
  --ks $Keystore `
  --ks-key-alias $KeyAlias `
  --ks-pass "pass:$KeystorePass" `
  --key-pass "pass:$KeystorePass" `
  --v1-signing-enabled true `
  --v2-signing-enabled true `
  --v3-signing-enabled true `
  --out $OutApk `
  $aligned
if ($LASTEXITCODE -ne 0) { throw 'apksigner sign failed' }

& $apksigner verify --print-certs $OutApk
if ($LASTEXITCODE -ne 0) { throw 'apksigner verify failed' }

$idsig = "$OutApk.idsig"
if (Test-Path $idsig) { Remove-Item -Force $idsig }

$sizeKb = [math]::Round((Get-Item $OutApk).Length / 1KB, 1)
Write-Host ''
Write-Host "SUCCESS! Built APK: $OutApk ($sizeKb KB)" -ForegroundColor Green
