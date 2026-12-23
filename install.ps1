<#
.SYNOPSIS
    Windows PowerShell 5.1+ / 7+ bootstrap installer for agy-ctx.
.DESCRIPTION
    Verifies Node.js >= 22.13.0 and delegates installation or uninstallation
    to scripts/install.mjs with zero npm dependencies.
#>
[CmdletBinding()]
param(
    [switch]$Uninstall,
    [ValidateSet('pills', 'lines', 'classic')]
    [string]$Style = 'pills',
    [ValidateSet('auto', '1', '2')]
    [string]$Lines = 'auto',
    [switch]$Ascii,
    [switch]$NoStatusline,
    [switch]$WithMcp,
    [switch]$Copy,
    [switch]$DryRun,
    [switch]$Json,
    [switch]$KeepBackup,
    [string]$HomeDir,
    [string]$RepoUrl,
    [string]$InstallDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-NodeVersion {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        throw "Node.js >= 22.13.0 is required, but 'node' was not found on PATH."
    }

    $rawVersion = (& $nodeCmd.Source -p "process.versions.node").Trim()
    if (-not $rawVersion) {
        throw 'Unable to determine Node.js version.'
    }

    $cleanVersion = ($rawVersion -split '-')[0]
    $parsed = [version]$cleanVersion
    $minimum = [version]'22.13.0'
    if ($parsed -lt $minimum) {
        throw "Node.js v$rawVersion detected; agy-ctx requires Node.js >= 22.13.0."
    }

    return $nodeCmd.Source
}

function Resolve-RepoRoot {
    param(
        [string]$CustomRepoUrl,
        [string]$CustomInstallDir
    )

    if ($PSScriptRoot) {
        $localScript = Join-Path $PSScriptRoot 'scripts\install.mjs'
        $localManifest = Join-Path $PSScriptRoot 'plugin.json'
        if ((Test-Path -LiteralPath $localScript) -and (Test-Path -LiteralPath $localManifest)) {
            return $PSScriptRoot
        }
    }

    $effectiveRepoUrl = if ($CustomRepoUrl) {
        $CustomRepoUrl
    } elseif ($env:AGY_CTX_REPO_URL) {
        $env:AGY_CTX_REPO_URL
    } else {
        'https://github.com/ktxqxy/agy-ctx.git'
    }

    $baseLocalAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME '.local\share' }
    $effectiveInstallDir = if ($CustomInstallDir) {
        $CustomInstallDir
    } elseif ($env:AGY_CTX_INSTALL_DIR) {
        $env:AGY_CTX_INSTALL_DIR
    } else {
        Join-Path $baseLocalAppData 'agy-ctx'
    }

    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if (-not $gitCmd) {
        throw "git is required to clone $effectiveRepoUrl into $effectiveInstallDir."
    }

    $gitMeta = Join-Path $effectiveInstallDir '.git'
    if (Test-Path -LiteralPath $gitMeta) {
        & $gitCmd.Source -C $effectiveInstallDir pull --ff-only | Out-Null
    } else {
        $parentDir = Split-Path -Parent $effectiveInstallDir
        if ($parentDir -and -not (Test-Path -LiteralPath $parentDir)) {
            New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
        }
        if ($env:AGY_CTX_REF) {
            & $gitCmd.Source clone --depth 1 --branch $env:AGY_CTX_REF $effectiveRepoUrl $effectiveInstallDir
        } else {
            & $gitCmd.Source clone --depth 1 $effectiveRepoUrl $effectiveInstallDir
        }
        if ($LASTEXITCODE -ne 0) {
            throw "git clone failed with exit code $LASTEXITCODE."
        }
    }

    return $effectiveInstallDir
}

$nodeExe = Assert-NodeVersion
$repoRoot = Resolve-RepoRoot -CustomRepoUrl $RepoUrl -CustomInstallDir $InstallDir
$installerScript = Join-Path $repoRoot 'scripts\install.mjs'

if (-not (Test-Path -LiteralPath $installerScript)) {
    throw "Installer script not found at $installerScript."
}

$action = if ($Uninstall) { 'uninstall' } else { 'install' }
$nodeArgs = [System.Collections.Generic.List[string]]::new()
$nodeArgs.Add($installerScript)
$nodeArgs.Add($action)

if ($action -eq 'install') {
    $nodeArgs.Add('--style')
    $nodeArgs.Add($Style)
    $nodeArgs.Add('--lines')
    $nodeArgs.Add($Lines)
    if ($Ascii) { $nodeArgs.Add('--ascii') }
    if ($NoStatusline) { $nodeArgs.Add('--no-statusline') }
    if ($WithMcp) { $nodeArgs.Add('--with-mcp') }
    if ($Copy) { $nodeArgs.Add('--copy') }
} else {
    if ($KeepBackup) { $nodeArgs.Add('--keep-backup') }
}

if ($DryRun) { $nodeArgs.Add('--dry-run') }
if ($Json) { $nodeArgs.Add('--json') }
if ($HomeDir) {
    $nodeArgs.Add('--home')
    $nodeArgs.Add($HomeDir)
}

& $nodeExe @nodeArgs
exit $LASTEXITCODE
