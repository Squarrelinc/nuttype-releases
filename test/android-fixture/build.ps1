$ErrorActionPreference='Stop'
$root=Resolve-Path (Join-Path $PSScriptRoot '../..')
$build=Join-Path $root '.test-data/android-fixture'
$tools=Join-Path $env:LOCALAPPDATA 'Android/Sdk/build-tools/36.0.0'
$platform=Join-Path $env:LOCALAPPDATA 'Android/Sdk/platforms/android-36/android.jar'
New-Item -ItemType Directory -Force "$build/classes","$build/dex","$build/assets" | Out-Null
Copy-Item -LiteralPath "$root/.test-data/speech.wav" -Destination "$build/assets/speech.wav" -Force
& "$tools/aapt2.exe" link --debug-mode -o "$build/base.apk" -I $platform --manifest "$PSScriptRoot/AndroidManifest.xml" -A "$build/assets" -0 wav
if($LASTEXITCODE -ne 0){throw 'Fixture manifest build failed.'}
$sources=@(Get-ChildItem $PSScriptRoot -Filter '*.java' | ForEach-Object FullName)
& javac -encoding UTF-8 -source 11 -target 11 -classpath $platform -d "$build/classes" @sources
if($LASTEXITCODE -ne 0){throw 'Fixture Java build failed.'}
$classes=@(Get-ChildItem "$build/classes" -Recurse -Filter '*.class' | ForEach-Object FullName)
& "$tools/d8.bat" --lib $platform --min-api 28 --output "$build/dex" @classes
if($LASTEXITCODE -ne 0){throw 'Fixture dex build failed.'}
Copy-Item -LiteralPath "$build/base.apk" -Destination "$build/unsigned.apk" -Force
Push-Location "$build/dex"
try{& jar uf "$build/unsigned.apk" classes.dex}finally{Pop-Location}
& "$tools/zipalign.exe" -f 4 "$build/unsigned.apk" "$build/aligned.apk"
& "$tools/apksigner.bat" sign --ks "$root/mobile/android/build/debug.keystore" --ks-pass pass:android --out "$build/fixture.apk" "$build/aligned.apk"
if($LASTEXITCODE -ne 0){throw 'Fixture signing failed.'}
& "$tools/apksigner.bat" verify "$build/fixture.apk"
if($LASTEXITCODE -ne 0){throw 'Fixture signature invalid.'}
Write-Output "Fixture APK: $build/fixture.apk"
