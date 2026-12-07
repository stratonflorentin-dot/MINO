<#
.SYNOPSIS
    Builds MINO's Android app (phone-app/) into .mino\android\MINO.apk.

.DESCRIPTION
    No Gradle and no Android Studio: the toolchain is the bare minimum, kept
    in .mino\android — a Java 17 runtime with the Eclipse compiler (ecj),
    Android build-tools 34 and the API 34
    android.jar — unpacked from the zips in .mino\android\dl. The steps are the
    ones Gradle runs underneath: aapt2 compile + link the manifest and icon,
    javac against android.jar, d8 to dex, add the dex, zipalign, apksigner with
    a local key made on first build.
#>
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$A = Join-Path $Root '.mino\android'
$Dl = Join-Path $A 'dl'
$App = Join-Path $Root 'phone-app'
$Out = Join-Path $A 'build'

function Unpack([string]$Zip, [string]$Into) {
  if (-not (Test-Path $Into)) {
    Write-Host "  unpacking $(Split-Path -Leaf $Zip)"
    Expand-Archive -Force -LiteralPath $Zip -DestinationPath $Into
  }
}
Unpack (Join-Path $Dl 'jre.zip') (Join-Path $A 'jre')
Unpack (Join-Path $Dl 'bt.zip') (Join-Path $A 'build-tools')
Unpack (Join-Path $Dl 'platform.zip') (Join-Path $A 'platform')

$Jdk = (Get-ChildItem (Join-Path $A 'jre') -Directory | Select-Object -First 1).FullName
$Ecj = Join-Path $Dl 'ecj.jar'
$Bt = (Get-ChildItem (Join-Path $A 'build-tools') -Directory | Select-Object -First 1).FullName
$AndroidJar = (Get-ChildItem (Join-Path $A 'platform') -Recurse -Filter android.jar | Select-Object -First 1).FullName
$env:JAVA_HOME = $Jdk
$env:PATH = "$Jdk\bin;$env:PATH"

if (Test-Path $Out) { Remove-Item -Recurse -Force $Out }
New-Item -ItemType Directory -Force "$Out\res\drawable-nodpi", "$Out\compiled", "$Out\gen", "$Out\classes", "$Out\dex" | Out-Null
Copy-Item (Join-Path $Root 'desktop\icon.png') "$Out\res\drawable-nodpi\icon.png"

# The home screen's page, with three.js and the globe's land dots as plain
# scripts: a WebView will not load ES modules or fetch JSON from file://.
$HomeDir = "$Out\assets\home"
New-Item -ItemType Directory -Force $HomeDir | Out-Null
Copy-Item "$App\assets\home\*" $HomeDir
$three = [IO.File]::ReadAllText((Join-Path $Root 'node_modules\three\build\three.cjs'))
[IO.File]::WriteAllText("$HomeDir\three.js", "(function(){var exports={};`n$three`nwindow.THREE=exports;})();")
$land = [IO.File]::ReadAllText((Join-Path $Root 'desktop\wallpaper\land-dots.json'))
[IO.File]::WriteAllText("$HomeDir\land.js", "window.LAND=$land;")

function Run([string]$Exe, [string[]]$ArgList) {
  & $Exe @ArgList
  if ($LASTEXITCODE -ne 0) { throw "$(Split-Path -Leaf $Exe) failed ($LASTEXITCODE)" }
}

Write-Host '  resources'
Run "$Bt\aapt2.exe" @('compile', '--dir', "$Out\res", '-o', "$Out\compiled\res.zip")
Run "$Bt\aapt2.exe" @('link', '-o', "$Out\base.apk", '-I', $AndroidJar, '--manifest', "$App\AndroidManifest.xml",
  '--java', "$Out\gen", "$Out\compiled\res.zip")

Write-Host '  java'
$sources = @(Get-ChildItem "$App\src", "$Out\gen" -Recurse -Filter *.java | ForEach-Object FullName)
Run "$Jdk\bin\java.exe" (@('-jar', $Ecj, '-8', '-nowarn', '-encoding', 'UTF-8',
  '-bootclasspath', "$AndroidJar;$Bt\core-lambda-stubs.jar", '-d', "$Out\classes") + $sources)

Write-Host '  dex'
$classes = @(Get-ChildItem "$Out\classes" -Recurse -Filter *.class | ForEach-Object FullName)
Run "$Bt\d8.bat" (@('--release', '--min-api', '24', '--lib', $AndroidJar, '--output', "$Out\dex") + $classes)

Write-Host '  package'
Copy-Item "$Out\base.apk" "$Out\unsigned.apk"
Push-Location "$Out\dex"
try { Run "$Bt\aapt.exe" @('add', "$Out\unsigned.apk", 'classes.dex') | Out-Null } finally { Pop-Location }
# Assets added by relative path with forward slashes: aapt2's -A on Windows
# stores "assets/home\index.html", which Android cannot find.
Push-Location $Out
try {
  $assets = @(Get-ChildItem "$Out\assets" -Recurse -File | ForEach-Object { $_.FullName.Substring($Out.Length + 1).Replace('\', '/') })
  Run "$Bt\aapt.exe" (@('add', "$Out\unsigned.apk") + $assets) | Out-Null
} finally { Pop-Location }
Run "$Bt\zipalign.exe" @('-f', '-p', '4', "$Out\unsigned.apk", "$Out\aligned.apk")

$Key = Join-Path $A 'mino.keystore'
if (-not (Test-Path $Key)) {
  Write-Host '  making a signing key'
  Run "$Jdk\bin\keytool.exe" @('-genkeypair', '-keystore', $Key, '-storepass', 'mino-local', '-keypass', 'mino-local',
    '-alias', 'mino', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000', '-dname', 'CN=MINO')
}
$Apk = Join-Path $A 'MINO.apk'
Run "$Bt\apksigner.bat" @('sign', '--ks', $Key, '--ks-pass', 'pass:mino-local', '--key-pass', 'pass:mino-local',
  '--out', $Apk, "$Out\aligned.apk")
Write-Host "  built $Apk"
