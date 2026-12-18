import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const repository = fileURLToPath(new URL('../', import.meta.url));

const powershell = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
const desktopCli = windows && spawnSync('powershell.exe', [...powershell, '-Command', `
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  $app = Get-AppxPackage -Name OpenAI.Codex |
    Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' | Select-Object -First 1
  if ($app.InstallLocation) {
    $cli = Join-Path $app.InstallLocation 'app\\resources\\codex.exe'
    if (Test-Path -LiteralPath $cli -PathType Leaf) { $cli }
  }
`], { windowsHide: true, encoding: 'utf8', timeout: 20000 }).stdout?.trim();
const codex = windows && spawnSync('codex.exe', ['--version'], { windowsHide: true }).status === 0
  ? 'codex.exe' : desktopCli;
const withoutCliPath = '$env:Path = $PSHOME + ";" + [Environment]::SystemDirectory';

test('Windows 安装器在 PATH 和桌面版都没有 CLI 时给出修复提示', { skip: !windows }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-no-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = spawnSync('powershell.exe', [...powershell, '-Command', `
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    ${withoutCliPath}
    function Get-AppxPackage {}
    & .\\install.ps1
  `], {
    cwd: repository, env: { ...process.env, CODEX_HOME: root, USERPROFILE: root, HOME: root },
    windowsHide: true, encoding: 'utf8', timeout: 20000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Codex 桌面版/);
  assert.match(result.stderr, /codex\.exe.*PATH/);
});

test('Windows 安装器只探测与桌面包内容一致的副本，跳过同大小的其他版本', { skip: !windows }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-cli-copy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = join(root, 'app', 'resources');
  const cache = join(root, 'OpenAI', 'Codex', 'bin', '测试目录');
  for (const folder of [bundle, cache]) await mkdir(folder, { recursive: true });
  await writeFile(join(bundle, 'codex.exe'), 'desktop-v2');
  await writeFile(join(cache, 'codex.exe'), 'desktop-v1');
  const result = spawnSync('powershell.exe', [...powershell, '-Command', String.raw`
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    ${withoutCliPath}
    function Get-AppxPackage {}
    # Load the resolver without touching any real marketplace.
    try { . .\install.ps1 } catch { if ($_.Exception.Message -notmatch 'Codex CLI') { throw } }
    function Get-AppxPackage {
        [pscustomobject]@{ PackageFamilyName = 'OpenAI.Codex_2p2nqsd0c76g0'; InstallLocation = $env:LOCALAPPDATA }
    }
    $probes = [Collections.Generic.List[string]]::new()
    $cached = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin\测试目录\codex.exe'
    $bundledCli = Join-Path $env:LOCALAPPDATA 'app\resources\codex.exe'
    function Test-CodexCli([string]$File) {
        $probes.Add($File)
        return $File -eq $cached
    }
    try { Resolve-CodexCli; throw 'Accepted stale copy' }
    catch { if ($_.Exception.Message -notmatch 'Codex CLI') { throw } }
    if ($probes.Count -ne 1 -or $probes[0] -ne $bundledCli) { throw 'Probed stale copy' }
    Copy-Item -LiteralPath $bundledCli -Destination $cached -Force
    if ((Resolve-CodexCli) -ne $cached) { throw 'Matching copy not selected' }
    if ($probes.Count -ne 3 -or $probes[2] -ne $cached) { throw 'Matching copy not probed' }
    Write-Output 'verified'
  `], {
    cwd: repository, env: { ...process.env, CODEX_HOME: root, USERPROFILE: root, HOME: root, LOCALAPPDATA: root },
    windowsHide: true, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'verified');
});

test('Windows 卸载后可以从新目录重装，独立保留其他插件市场', { skip: !codex, timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-marketplace-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = join(root, 'codex');
  const previous = join(root, '首次安装 A');
  const current = join(root, '重装 B');
  for (const dir of [profile, previous, current]) await mkdir(dir);
  for (const folder of [previous, current]) {
    for (const part of ['install.ps1', '.agents/plugins', 'skills-manager']) {
      await cp(join(repository, part), join(folder, part), {
        recursive: true, filter: filename => !filename.endsWith('node_modules'),
      });
    }
  }
  const env = { ...process.env, CODEX_HOME: profile, USERPROFILE: root, HOME: root };
  const run = (command, args, cwd = root) => spawnSync(command, args, {
    cwd, env, windowsHide: true, encoding: 'utf8', timeout: 20000,
  });
  const plugin = (...args) => {
    const result = run(codex, ['plugin', ...args, '--json']);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const install = dir => run('powershell.exe', [...powershell, '-File', join(dir, 'install.ps1')], dir);
  const installed = () => plugin('list', '--marketplace', 'createinstaller-local').installed;
  const source = () => plugin('marketplace', 'list').marketplaces.find(market => market.name === 'createinstaller-local').root;
  const id = 'skills-manager@createinstaller-local';
  const initial = install(previous);
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(installed()[0].pluginId, id);
  plugin('remove', id);
  assert.equal(installed().length, 0);
  assert.equal(source(), previous);
  const original = join(previous, '.agents', 'plugins', 'marketplace.json');
  const oldManifest = await readFile(original, 'utf8');
  const shared = JSON.parse(oldManifest);
  shared.plugins.push({ name: 'sibling', source: { source: 'local', path: './sibling' } });
  await writeFile(original, JSON.stringify(shared));
  assert.notEqual(install(current).status, 0);
  assert.equal(source(), previous);
  await writeFile(original, oldManifest);
  // Exercise every marketplace migration command without codex.exe on PATH.
  const moved = desktopCli
    ? run('powershell.exe', [...powershell, '-Command', `${withoutCliPath}; & .\\install.ps1`], current)
    : install(current);
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(source(), current);
  assert.equal(installed()[0].enabled, true);
  assert.equal(await readFile(original, 'utf8'), oldManifest);
  plugin('remove', id);
  const same = install(current);
  assert.equal(same.status, 0, same.stderr);
  assert.equal(installed()[0].enabled, true);
});

test('Windows 启动器和 Node 服务运行时允许替换插件缓存目录', { skip: !windows, timeout: 20000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-launcher-'));
  const cache = join(root, '版本缓存');
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(join(cache, 'server'), { recursive: true });
  await copyFile(join(repository, 'skills-manager', 'launch.ps1'), join(cache, 'launch.ps1'));
  await writeFile(join(cache, 'server', 'main.mjs'), "console.log('ready');\nprocess.stdin.resume();\n");
  const child = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(cache, 'launch.ps1'),
  ], {
    env: { ...process.env, SKILLS_MANAGER_NODE: process.execPath },
    cwd: cache, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const output = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([once(output, 'line'), closed]);
    assert.equal(line, 'ready');
    await rename(cache, join(root, 'old-cache'));
  } finally {
    child.stdin.end();
    await closed;
    output.close();
  }
});
