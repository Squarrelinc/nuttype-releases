param([string]$Sdk = "$env:LOCALAPPDATA/Android/Sdk",[switch]$Isolated,[int]$VersionCode=0,[string]$VersionName='',[switch]$Release,[string]$Jar='')
$ErrorActionPreference='Stop'
$root=$PSScriptRoot
$build=if($Isolated){[IO.Path]::GetFullPath((Join-Path $root '../../.test-data/android-qa'))}else{Join-Path $root 'build'}
$tools=Join-Path $Sdk 'build-tools/36.0.0'
$platform=Join-Path $Sdk 'platforms/android-36/android.jar'
if(!(Test-Path -LiteralPath "$tools/aapt2.exe")){throw 'Install Android SDK build-tools;36.0.0 first.'}
# Bouncy Castle (D6): fetched beforehand by `node mobile/android/fetch-bcprov.mjs` (no secrets). Pin checked again right before javac and d8.
$pin,$jarName=(Get-Content -Raw -LiteralPath (Join-Path $root 'bcprov.sha256')).Trim() -split '\s+'
if(!$Jar){$Jar=[IO.Path]::GetFullPath((Join-Path $root "../../.cache/$jarName"))}
if(!(Test-Path -LiteralPath $Jar)){throw "Missing $jarName. Run: node mobile/android/fetch-bcprov.mjs"}
function Assert-Jar{if((Get-FileHash -LiteralPath $Jar -Algorithm SHA256).Hash.ToLowerInvariant() -ne $pin){throw "$jarName does not match mobile/android/bcprov.sha256. Build stopped."}}
Remove-Item -Recurse -Force -LiteralPath "$build/classes","$build/dex" -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force "$build/classes","$build/gen","$build/dex" | Out-Null
$manifest=Join-Path $root 'AndroidManifest.xml'
if($Isolated){
  [xml]$document=Get-Content -Raw -LiteralPath $manifest
  $android='http://schemas.android.com/apk/res/android'
  [void]$document.DocumentElement.SetAttribute('package','com.squarrel.nuttype.qa')
  foreach($node in $document.SelectNodes('//*')){if($node.HasAttribute('name',$android)){$name=$node.GetAttribute('name',$android);if($name.StartsWith('.')){[void]$node.SetAttribute('name',$android,'com.squarrel.nuttype'+$name)}}}
  [void]$document.manifest.application.SetAttribute('label',$android,'NutType QA')
  foreach($data in $document.SelectNodes('//data')){if($data.GetAttribute('scheme',$android) -eq 'com.squarrel.nuttype'){[void]$data.SetAttribute('scheme',$android,'com.squarrel.nuttype.qa')}}
  foreach($service in $document.manifest.application.service){if($service.GetAttribute('name',$android).EndsWith('NutTypeAccessibility')){[void]$service.SetAttribute('label',$android,'NutType QA insertion')}}
  $manifest=Join-Path $build 'AndroidManifest.xml';$document.Save($manifest)
}
& "$tools/aapt2.exe" compile --dir "$root/res" -o "$build/resources.zip"
if($LASTEXITCODE -ne 0){throw 'Android resource compilation failed.'}
$link=@('link','-o',"$build/base.apk",'-I',$platform,'--manifest',$manifest,'--java',"$build/gen")
if($Isolated){$link+=@('--custom-package','com.squarrel.nuttype')} # R stays in source package after manifest rename
if(!$Release){$link+='--debug-mode'}
if($VersionCode -gt 0){$link+=@('--version-code',"$VersionCode")}
if($VersionName){$link+=@('--version-name',$VersionName)}
& "$tools/aapt2.exe" @link "$build/resources.zip"
if($LASTEXITCODE -ne 0){throw 'Android resource linking failed.'}
# sconnect service built in from SCONNECT_RELAY, SCONNECT_CLERK, SCONNECT_CLIENT (none set: no sconnect).
& node (Join-Path $root 'sconnect-defaults.mjs') "$build/gen"
if($LASTEXITCODE -ne 0){throw 'sconnect defaults failed.'}
$sources=@(Get-ChildItem "$root/src","$root/crypto","$build/gen" -Recurse -Filter '*.java' | ForEach-Object FullName)
Assert-Jar
& javac -proc:none -encoding UTF-8 -source 11 -target 11 -classpath "$platform$([IO.Path]::PathSeparator)$Jar" -d "$build/classes" @sources
if($LASTEXITCODE -ne 0){throw 'Android Java compilation failed.'}
# One jar, not one argument per class file: d8.bat runs under cmd.exe, whose 8191-character line limit long paths hit.
& jar cf "$build/classes.jar" -C "$build/classes" .
if($LASTEXITCODE -ne 0){throw 'Android class packaging failed.'}
Assert-Jar
& "$tools/d8.bat" --lib $platform --min-api 28 --output "$build/dex" "$build/classes.jar" $Jar
if($LASTEXITCODE -ne 0){throw 'Android dex compilation failed.'}
# A dropped classes2.dex would fail only at run time on the phone.
$dex=@(Get-ChildItem "$build/dex" | ForEach-Object Name)
if($dex.Count -ne 1 -or $dex[0] -ne 'classes.dex'){throw "d8 wrote $($dex -join ', '), expected only classes.dex."}
Copy-Item -LiteralPath "$build/base.apk" -Destination "$build/unsigned.apk" -Force
Push-Location "$build/dex"
try{ & jar uf "$build/unsigned.apk" classes.dex }finally{Pop-Location}
# Bouncy Castle's MIT licence travels with the APK.
$license=Join-Path $build 'license'
Remove-Item -Recurse -Force -LiteralPath $license -ErrorAction SilentlyContinue;New-Item -ItemType Directory -Force $license | Out-Null
Push-Location $license
try{ & jar xf $Jar META-INF/LICENSE.md;if(!(Test-Path 'META-INF/LICENSE.md')){throw 'Bouncy Castle LICENSE.md missing from the jar.'};& jar uf "$build/unsigned.apk" META-INF/LICENSE.md }finally{Pop-Location}
& "$tools/zipalign.exe" -f 4 "$build/unsigned.apk" "$build/aligned.apk"
if($LASTEXITCODE -ne 0){throw 'Android APK alignment failed.'}
if($Release){
  # Release key comes only from CI secrets; the temporary keystore never outlives this block.
  if(!$env:ANDROID_KEYSTORE_B64 -or !$env:ANDROID_KEYSTORE_PASSWORD){throw 'Release signing needs ANDROID_KEYSTORE_B64 and ANDROID_KEYSTORE_PASSWORD.'}
  $keystore=Join-Path $build 'release.p12';$apk="$build/nuttype.apk"
  try{
    [IO.File]::WriteAllBytes($keystore,[Convert]::FromBase64String($env:ANDROID_KEYSTORE_B64))
    & "$tools/apksigner.bat" sign --ks $keystore --ks-key-alias nuttype --ks-pass env:ANDROID_KEYSTORE_PASSWORD --out $apk "$build/aligned.apk"
    if($LASTEXITCODE -ne 0){throw 'Android APK signing failed.'}
  }finally{Remove-Item -LiteralPath $keystore -Force -ErrorAction SilentlyContinue}
}else{
  $keystore=Join-Path $build 'debug.keystore';$apk="$build/nuttype-debug.apk"
  if(!(Test-Path -LiteralPath $keystore)){& keytool -genkeypair -keystore $keystore -storepass android -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 -validity 3650 -dname 'CN=NutType development, O=Squarrel, C=US' | Out-Null}
  & "$tools/apksigner.bat" sign --ks $keystore --ks-pass pass:android --out $apk "$build/aligned.apk"
  if($LASTEXITCODE -ne 0){throw 'Android APK signing failed.'}
}
& "$tools/apksigner.bat" verify $apk
if($LASTEXITCODE -ne 0){throw 'Android APK verification failed.'}
Write-Output "APK: $apk"
