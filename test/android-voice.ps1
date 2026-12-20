param([ValidateSet('tap','hold')][string]$Mode='tap',[string]$Serial='emulator-5554',[ValidateSet('emulator','speaker')][string]$InputSource='emulator',[string]$AppPackage='com.squarrel.nuttype',[ValidateSet('1001','1005','1006','1007')][string]$Field='1001',[switch]$MoveFocus,[switch]$SwapDraft)
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$adb=Join-Path $env:LOCALAPPDATA 'Android/Sdk/platform-tools/adb.exe'
$start=[Diagnostics.ProcessStartInfo]::new($adb)
foreach($argument in @('-s',$Serial,'shell','am','instrument','-w','-e','mode',$Mode,'-e','input',$InputSource,'-e','appPackage',$AppPackage,'-e','field',$Field)+@(if($MoveFocus){'-e','switch','true'})+@(if($SwapDraft){'-e','swap','true'})+@('com.squarrel.nuttype.fixture/.VoiceFlowTest')){$start.ArgumentList.Add($argument)}
$start.WorkingDirectory=$root;$start.UseShellExecute=$false;$start.CreateNoWindow=$true;$start.WindowStyle='Hidden';$start.RedirectStandardOutput=$true;$start.RedirectStandardError=$true
$process=[Diagnostics.Process]::Start($start)
$output=[Collections.Generic.List[string]]::new();$injected=$false
while(($line=$process.StandardOutput.ReadLine()) -ne $null){
  $output.Add($line);Write-Output $line
  if($line.Contains('NUTTYPE_AUDIO_READY') -and !$injected){
    if($InputSource -eq 'speaker'){$injected=$true;continue}
    & node (Join-Path $PSScriptRoot 'emulator-audio.mjs') inject (Join-Path $root '.test-data/speech.f32')
    if($LASTEXITCODE -ne 0){Write-Output 'Synthetic emulator microphone injection failed; waiting for native test cleanup.'}else{$injected=$true}
  }
}
$process.WaitForExit();$errorOutput=$process.StandardError.ReadToEnd();if($errorOutput){Write-Output $errorOutput}
if(!$injected -or !($output -match 'NUTTYPE_VOICE_PASS')){throw "Android $Mode native voice test failed."}
Write-Output "Android $Mode native voice test passes."
