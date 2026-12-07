$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, UIAutomationClient, UIAutomationTypes, System.Web.Extensions
Add-Type -Path (Join-Path $PSScriptRoot '../src/platform/windows.cs') -ReferencedAssemblies System.Windows.Forms, UIAutomationClient, UIAutomationTypes, System.Web.Extensions
Write-Output 'Windows native helper compiles.'
