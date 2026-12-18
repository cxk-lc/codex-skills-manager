$ErrorActionPreference = 'Stop'
$marketplace = 'createinstaller-local'
$pluginId = 'skills-manager@createinstaller-local'
$source = $PSScriptRoot

function Test-CodexCli([string]$File) {
    # Windows PowerShell treats redirected native warnings as errors under Stop.
    $ErrorActionPreference = 'Continue'
    try {
        $version = & $File --version 2>$null
        return ($LASTEXITCODE -eq 0 -and ($version -join ' ') -match '^codex(?:-cli)?\s')
    } catch {
        return $false
    }
}

function Get-CodexCliHash([string]$File) {
    # Get-FileHash may be unavailable in a minimal Windows PowerShell session.
    # Use the Windows provider instead of hashing large binaries in managed code on .NET Framework.
    $sha = if ($PSVersionTable.PSEdition -eq 'Desktop') {
        [Security.Cryptography.SHA256Cng]::new()
    } else {
        [Security.Cryptography.SHA256]::Create()
    }
    try {
        $stream = [IO.File]::OpenRead($File)
        try { return [BitConverter]::ToString($sha.ComputeHash($stream)) }
        finally { $stream.Dispose() }
    } finally {
        $sha.Dispose()
    }
}

function Find-CodexDesktopCopy([System.IO.FileInfo]$Bundled) {
    if (-not $env:LOCALAPPDATA) { return }
    $bin = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin'
    $reference = $null
    foreach ($folder in Get-ChildItem -LiteralPath $bin -Directory -ErrorAction SilentlyContinue) {
        $file = Get-Item -LiteralPath (Join-Path $folder.FullName 'codex.exe') -ErrorAction SilentlyContinue
        if (-not $file -or $file.PSIsContainer -or $file.Length -ne $Bundled.Length) { continue }
        # Never run a cached executable until it matches the installed desktop package.
        try {
            if (-not $reference) {
                $reference = Get-CodexCliHash $Bundled.FullName
            }
            $hash = Get-CodexCliHash $file.FullName
        } catch {
            continue
        }
        if ($reference -and $hash -eq $reference -and (Test-CodexCli $file.FullName)) {
            return $file.FullName
        }
    }
}

function Resolve-CodexCli {
    $commands = Get-Command codex.exe -CommandType Application -All -ErrorAction SilentlyContinue
    foreach ($command in $commands) {
        if (Test-CodexCli $command.Source) { return $command.Source }
    }

    # A terminal started outside Codex may not inherit the app's resource directory.
    try {
        $apps = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction Stop
    } catch {
        $apps = @()
    }
    foreach ($app in $apps) {
        if ($app.PackageFamilyName -ne 'OpenAI.Codex_2p2nqsd0c76g0' -or -not $app.InstallLocation) { continue }
        $cli = Get-Item -LiteralPath (Join-Path $app.InstallLocation 'app\resources\codex.exe') -ErrorAction SilentlyContinue
        if (-not $cli -or $cli.PSIsContainer) { continue }
        if (Test-CodexCli $cli.FullName) { return $cli.FullName }
        $copy = Find-CodexDesktopCopy $cli
        if ($copy) { return $copy }
    }
    throw '未找到可运行的 Codex CLI。请启动或更新 Codex 桌面版，或将可用的 codex.exe 所在目录加入 PATH 后重新打开 PowerShell。'
}

function Test-SkillManagerSource([string]$Root) {
    $file = Join-Path $Root '.agents\plugins\marketplace.json'
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $false }
    $manifest = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
    return $manifest.name -eq $marketplace -and @($manifest.plugins).Count -eq 1 -and
        $manifest.plugins[0].name -eq 'skills-manager' -and
        $manifest.plugins[0].source.source -eq 'local' -and
        $manifest.plugins[0].source.path -eq './skills-manager'
}

function Add-SkillManagerSource([string]$Root) {
    # Capture the CLI diagnostic so only a known source collision triggers migration.
    $ErrorActionPreference = 'Continue'
    $output = & $codexCli plugin marketplace add $Root --json 2>&1
    if ($LASTEXITCODE -ne 0) { throw ($output -join [Environment]::NewLine) }
}

$codexCli = Resolve-CodexCli
if (-not (Test-SkillManagerSource $source)) {
    throw '请在完整解压的技能管理器目录中运行安装脚本。'
}
foreach ($file in @('plugin.json', 'launch.ps1', 'server\main.mjs', 'ui\index.html',
                    'server\vendor.mjs', 'assets\icon.svg', 'mcp.json', 'THIRD-PARTY-NOTICES.txt')) {
    if (-not (Test-Path -LiteralPath (Join-Path $source "skills-manager\$file") -PathType Leaf)) {
        throw "安装文件缺失：$file。请解压完整的 Windows 安装包。"
    }
}

$previousEncoding = [Console]::OutputEncoding
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$oldRoot = $null
$added = $false
# Avoid discovering a second copy from the shell's current project.
Push-Location -LiteralPath ([IO.Path]::GetTempPath())
try {
    try {
        Add-SkillManagerSource $source
    } catch {
        if ($_.Exception.Message -notlike "*marketplace '$marketplace' is already added from a different source*") { throw }
        $listing = & $codexCli plugin marketplace list --json
        if ($LASTEXITCODE -ne 0) { throw '无法读取已登记的插件市场，原来源仍保留。' }
        $existing = @(($listing | ConvertFrom-Json).marketplaces | Where-Object { $_.name -eq $marketplace })
        if ($existing.Count -ne 1 -or -not (Test-SkillManagerSource $existing[0].root)) {
            throw '同名市场包含其他插件或无法核实来源。请在 Codex 插件设置中检查 createinstaller-local。'
        }
        $previousSource = $existing[0].root
        & $codexCli plugin marketplace remove $marketplace --json | Out-Null
        if ($LASTEXITCODE -ne 0) { throw '移除旧市场登记失败。' }
        $oldRoot = $previousSource
        Add-SkillManagerSource $source
        $added = $true
    }
    $result = & $codexCli plugin add $pluginId --json
    if ($LASTEXITCODE -ne 0) { throw '安装失败。若原版本仍在运行，请完全退出 Codex 后重试。' }
    $version = ($result | ConvertFrom-Json).version
    Write-Output "已安装 Codex 技能管理器 v$version。请重新启动 Codex。"
} catch {
    $failure = $_
    if ($oldRoot) {
        if ($added) {
            & $codexCli plugin marketplace remove $marketplace --json | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "安装失败，恢复旧来源时出错。$failure" }
        }
        Add-SkillManagerSource $oldRoot
    }
    throw $failure
} finally {
    Pop-Location
    [Console]::OutputEncoding = $previousEncoding
}
