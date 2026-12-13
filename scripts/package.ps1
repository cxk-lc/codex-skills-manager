param(
    [string]$OutputPath = 'dist\Codex-Skills-Manager-Windows.zip',
    [string]$PluginOutputPath
)

$ErrorActionPreference = 'Stop'
$entry = Join-Path $PSScriptRoot 'package.mjs'
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules\ajv\package.json'))) {
    throw 'Run npm ci --prefix scripts and npm ci --prefix skills-manager before packaging.'
}
$arguments = @($entry, $OutputPath)
if ($PluginOutputPath) { $arguments += $PluginOutputPath }
& node.exe @arguments
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
