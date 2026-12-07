$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, UIAutomationClient, UIAutomationTypes, System.Web.Extensions
$source = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'windows.cs') -Raw
Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms, UIAutomationClient, UIAutomationTypes, System.Web.Extensions
[NutTypeDesktop]::Run()
