$ErrorActionPreference = 'Stop'

# Both PowerShell and Node must release the installed cache directory on Windows.
Set-Location -LiteralPath $PSHOME
[Environment]::CurrentDirectory = $PSHOME

$bundledNode = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
$pathNode = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
$candidates = @($env:SKILLS_MANAGER_NODE, $pathNode, $bundledNode)

foreach ($candidate in $candidates) {
    if (-not $candidate -or -not (Test-Path -LiteralPath $candidate -PathType Leaf)) {
        continue
    }

    $nodeVersion = & $candidate -p "process.versions.node.split('-')[0]"
    if ($LASTEXITCODE -eq 0 -and [version]$nodeVersion -ge [version]'24.5.0') {
        & $candidate (Join-Path $PSScriptRoot 'server\main.mjs') @args
        exit $LASTEXITCODE
    }
}

[Console]::Error.WriteLine('Skills Manager needs Node.js 24.5+. Install it or set SKILLS_MANAGER_NODE to node.exe.')
exit 1
