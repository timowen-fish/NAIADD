# Build a local candidate only. Never installs, deploys, pushes, or edits C:\TSE\NAIADD.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location -LiteralPath $root

function Invoke-Checked([string] $Program, [string[]] $Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE" }
}

if ((Split-Path $root -Leaf) -ne 'NAIADD_Jan27') {
    throw 'Run this release script only from the NAIADD_Jan27 modernization clone.'
}
$branch = (& git branch --show-current).Trim()
if ($LASTEXITCODE -ne 0 -or $branch -ne 'modernization/jan-2027') {
    throw 'Expected branch modernization/jan-2027. No release built.'
}
$sourceCommit = (& git rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Unable to identify source commit.' }
$sourceStatus = @(& git status --short --untracked-files=normal)
if ($LASTEXITCODE -ne 0) { throw 'Unable to inspect source status.' }
if ($sourceStatus.Count -ne 0) { throw "Commit the reviewed Phase 5 source first (do not add generated binaries or resource bundles).`n$($sourceStatus -join "`n")" }

$rustInfo = @(& rustc -vV)
if ($LASTEXITCODE -ne 0 -or ($rustInfo -notcontains 'host: x86_64-pc-windows-msvc')) {
    throw 'The x64 MSVC Rust toolchain is required. Check rustc -vV and Tauri Windows build prerequisites.'
}
$nodeMajor = [int]((node --version).Trim().TrimStart("v").Split(".")[0])
if ($LASTEXITCODE -ne 0 -or $nodeMajor -lt 24) { throw 'Use Node.js 24 or newer to run the full TypeScript test suite.' }

$tests = @(Get-ChildItem -Path 'scripts/test-*.mjs' -File | Sort-Object Name | ForEach-Object { $_.FullName })
Invoke-Checked 'node' (@('--test') + $tests)
Invoke-Checked 'npm' @('ci')
Invoke-Checked 'npm' @('run','build')
Invoke-Checked 'npm' @('--prefix','offline-helper','ci')
# Tauri compiles and embeds exact resources; cargo test requires frontendDist.
Invoke-Checked 'npm' @('--prefix','offline-helper','run','build')
Invoke-Checked 'node' @('offline-helper/sync-naiadd-app.mjs')
Invoke-Checked 'cargo' @('test','--locked','--manifest-path','offline-helper/Cargo.toml','--lib')

$installer = Join-Path $root 'offline-helper\target\release\bundle\nsis\NAIADD Offline Helper_1.0.1_x64-setup.exe'
$buildStarted = [DateTime]::UtcNow
Invoke-Checked 'npm' @('--prefix','offline-helper','run','tauri','--','build','--bundles','nsis')
if (!(Test-Path -LiteralPath $installer -PathType Leaf)) { throw "Expected installer not found: $installer" }
$installerInfo = Get-Item -LiteralPath $installer
if ($installerInfo.LastWriteTimeUtc -lt $buildStarted.AddSeconds(-2)) {
    throw 'Installer does not appear to have been rebuilt during this invocation.'
}
Invoke-Checked 'node' @('scripts/verify-offline-release.mjs')

$stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
$output = Join-Path "$HOME\Downloads" "NAIADD_Jan27_Offline_Helper_1.0.1_RC_$stamp"
New-Item -ItemType Directory -Path $output | Out-Null
$copy = Join-Path $output 'NAIADD-Offline-Helper-1.0.1-x64-setup.exe'
Copy-Item -LiteralPath $installer -Destination $copy
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $copy).Hash
$manifest = Get-Content -Raw -LiteralPath 'dist/offline-app-manifest.json' | ConvertFrom-Json
[ordered]@{
    releaseCandidate = $true
    helperVersion = '1.0.1'
    branch = $branch
    sourceCommit = $sourceCommit
    appVersion = $manifest.version
    builtAt = $manifest.builtAt
    compatibilityEpoch = $manifest.compatibilityEpoch
    assetCount = $manifest.files.Count
    installerBytes = (Get-Item -LiteralPath $copy).Length
    installerSHA256 = $hash
    manifestSHA256 = (Get-FileHash -Algorithm SHA256 -LiteralPath 'dist/offline-app-manifest.json').Hash
    installerTested = $false
    published = $false
} | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $output 'release-report.json')
Copy-Item -LiteralPath 'dist/offline-app-manifest.json' -Destination $output
Write-Host "`nRelease candidate: $copy"
Write-Host "SHA256: $hash"
if ($installerInfo.Length -ge 100MB) {
    Write-Warning 'Installer meets/exceeds GitHub individual-file limit. Review release hosting separately; do not add it to Git.'
}
Write-Host 'Not installed or published. Back up the workspace, then perform the runtime acceptance checklist.'
