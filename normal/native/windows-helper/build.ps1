$ErrorActionPreference = 'Stop'

$HelperDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $HelperDir)
$OutDir = Join-Path $ProjectRoot 'bin'
$OutExe = Join-Path $OutDir 'open-cua-helper.exe'
$FrameworkDir = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319'
$Csc = Join-Path $FrameworkDir 'csc.exe'

if (-not (Test-Path $Csc)) { throw "C# compiler not found: $Csc" }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$sources = Get-ChildItem -Path $HelperDir -Filter '*.cs' | Sort-Object Name | ForEach-Object { $_.FullName }
if ($sources.Count -eq 0) { throw "No C# sources found in $HelperDir" }

$references = @(
    (Join-Path $FrameworkDir 'System.dll'),
    (Join-Path $FrameworkDir 'System.Core.dll'),
    (Join-Path $FrameworkDir 'System.Drawing.dll'),
    (Join-Path $FrameworkDir 'System.Windows.Forms.dll'),
    (Join-Path $FrameworkDir 'System.Web.Extensions.dll'),
    (Join-Path $FrameworkDir 'WPF\UIAutomationClient.dll'),
    (Join-Path $FrameworkDir 'WPF\UIAutomationTypes.dll'),
    (Join-Path $FrameworkDir 'WPF\WindowsBase.dll')
)

foreach ($reference in $references) {
    if (-not (Test-Path $reference)) { throw "Required .NET Framework reference not found: $reference" }
}

$arguments = @(
    '/nologo',
    '/optimize+',
    '/platform:x64',
    '/target:exe',
    '/utf8output',
    "/out:$OutExe"
) + ($references | ForEach-Object { "/reference:$_" }) + $sources

$compilerOutput = & $Csc @arguments 2>&1
$exitCode = $LASTEXITCODE
if ($compilerOutput) { $compilerOutput | Out-Host }
if ($exitCode -ne 0) { throw "Compilation failed with exit code $exitCode" }
if (-not (Test-Path $OutExe)) { throw "Compilation did not produce $OutExe" }

Write-Host "Built $OutExe"
