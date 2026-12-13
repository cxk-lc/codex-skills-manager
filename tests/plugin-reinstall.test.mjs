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

const codexAvailable = windows && spawnSync('codex.exe', ['--version'], { windowsHide: true }).status === 0;

test('Windows 卸载后可以从新目录重装，独立保留其他插件市场', { skip: !codexAvailable, timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-marketplace-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = join(root, 'codex');
  const previous = join(root, '首次安装 A');
  const current = join(root, '重装 B');
  for (const dir of [profile, previous, current]) await mkdir(dir);
  for (const folder of [previous, current]) {
    for (const part of ['install.ps1', '.agents/plugins', 'skills-manager']) {
      await cp(join(repository, part), join(folder, part), { recursive: true });
    }
  }
  const env = { ...process.env, CODEX_HOME: profile, USERPROFILE: root, HOME: root };
  const run = (command, args, cwd = root) => spawnSync(command, args, {
    cwd, env, windowsHide: true, encoding: 'utf8', timeout: 20000,
  });
  const plugin = (...args) => {
    const result = run('codex.exe', ['plugin', ...args, '--json']);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const install = dir => run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'install.ps1'),
  ], dir);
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
  const moved = install(current);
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
