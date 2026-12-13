param(
    [string]$OutputPath = 'dist\Codex-Skills-Manager-Windows.zip'
)

$ErrorActionPreference = 'Stop'
$repository = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (-not [IO.Path]::IsPathRooted($OutputPath)) {
    $OutputPath = Join-Path $repository $OutputPath
}
$OutputPath = [IO.Path]::GetFullPath($OutputPath)
if ([IO.Path]::GetExtension($OutputPath) -ne '.zip') {
    throw 'The output filename must have a .zip extension.'
}

$source = Join-Path $repository 'skills-manager'
foreach ($dependency in @('smol-toml', 'yaml', 'yauzl', 'pend')) {
    if (-not (Test-Path -LiteralPath (Join-Path $source "node_modules\$dependency\package.json"))) {
        throw 'Dependencies are missing. Run npm ci --prefix skills-manager first.'
    }
}

$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$stage = [IO.Path]::GetFullPath((Join-Path $tempRoot ('codex-skills-manager-' + [guid]::NewGuid().ToString('N'))))
$tempArchive = Join-Path ([IO.Path]::GetDirectoryName($OutputPath)) ('.skills-manager-' + [guid]::NewGuid().ToString('N') + '.zip')
try {
    New-Item -ItemType Directory -Path $stage | Out-Null
    New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($OutputPath)) -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $repository '.agents') -Destination $stage -Recurse
    Copy-Item -LiteralPath (Join-Path $repository 'README.md') -Destination $stage
    Copy-Item -LiteralPath (Join-Path $repository 'install.ps1') -Destination $stage
    $documentation = Join-Path $stage 'docs'
    New-Item -ItemType Directory -Path $documentation | Out-Null
    Copy-Item -LiteralPath (Join-Path $repository 'docs\acceptance-checklist.md') -Destination $documentation
    $target = Join-Path $stage 'skills-manager'
    New-Item -ItemType Directory -Path $target | Out-Null
    foreach ($name in @('plugin.json', '.codex-plugin', '.mcp.json', 'mcp.json', 'launch.ps1', 'package.json', 'server', 'ui', 'node_modules')) {
        Copy-Item -LiteralPath (Join-Path $source $name) -Destination $target -Recurse
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($stage, $tempArchive)
    Move-Item -LiteralPath $tempArchive -Destination $OutputPath -Force
    Write-Output $OutputPath
} finally {
    if (Test-Path -LiteralPath $tempArchive) {
        Remove-Item -LiteralPath $tempArchive -Force
    }
    $resolvedStage = Get-Item -LiteralPath $stage -ErrorAction SilentlyContinue
    if ($resolvedStage -and
        [IO.Path]::GetDirectoryName($resolvedStage.FullName).TrimEnd('\') -eq $tempRoot.TrimEnd('\') -and
        $resolvedStage.Name -match '^codex-skills-manager-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $resolvedStage.FullName -Recurse -Force
    }
}
