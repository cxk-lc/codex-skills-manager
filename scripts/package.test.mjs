import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { packagePlugin, validateManifests } from './package.mjs';
import manifest from '../skills-manager/plugin.json' with { type: 'json' };
import mcp from '../skills-manager/mcp.json' with { type: 'json' };

test('拒绝无效的 Agent Plugins 清单和非相对启动路径', () => {
  validateManifests(manifest, mcp);
  assert.throws(() => validateManifests({ ...manifest, $schema: 'unknown' }, mcp));
  assert.throws(() => validateManifests({ ...manifest, name: 'bad--name' }, mcp));
  const invalid = structuredClone(mcp);
  invalid.mcpServers['skills-manager'].cwd = '../';
  assert.throws(() => validateManifests(manifest, invalid));
});

test('两种 ZIP 独立打包，插件根目录干净且离线可启动', async t => {
  const root = await mkdtemp(join(tmpdir(), 'skills-package-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const windowsPath = join(root, 'windows.zip');
  const uploadPath = join(root, 'upload.zip');
  await assert.rejects(packagePlugin(windowsPath, windowsPath), /文件名必须不同/);
  await packagePlugin(windowsPath, uploadPath);
  const windows = unzipSync(await readFile(windowsPath));
  const upload = unzipSync(await readFile(uploadPath));
  assert.ok(windows['.agents/plugins/marketplace.json'] && windows['install.ps1']);
  assert.ok(windows['skills-manager/.codex-plugin/plugin.json'] && windows['skills-manager/.mcp.json']);
  assert.deepEqual([...new Set(Object.keys(upload).map(name => name.split('/')[0]))].sort(), [
    'THIRD-PARTY-NOTICES.txt', 'assets', 'launch.ps1', 'mcp.json', 'package.json', 'plugin.json', 'server', 'ui',
  ]);
  for (const name of [...Object.keys(windows), ...Object.keys(upload)]) {
    assert.doesNotMatch(name, /\\|(^|\/)(node_modules|\.git|\.\.)(\/|$)/);
  }
  const extracted = join(root, 'extracted');
  for (const [name, bytes] of Object.entries(upload)) {
    assert.deepEqual(bytes, windows['skills-manager/' + name]);
    const file = join(extracted, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  const request = JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', params: {}, id: 1 });
  const probe = spawnSync(process.execPath, [join(extracted, 'server/main.mjs')], {
    cwd: root, input: request + '\n', encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: { ...process.env, NODE_PATH: '', CODEX_HOME: join(root, 'codex'), USERPROFILE: root, HOME: root },
  });
  assert.equal(probe.status, 0, probe.stderr);
  const { tools } = JSON.parse(probe.stdout).result;
  assert.ok(tools.some(tool => tool.name === 'open_skill_manager'));
  assert.deepEqual(tools.find(tool => tool.name === 'skill_manager_reconnect')._meta.ui.visibility, ['app']);
  const runtime = JSON.parse(Buffer.from(upload['package.json']).toString());
  assert.equal(runtime.version, manifest.version);
  assert.ok(Buffer.from(upload['ui/native-bridge.js']).toString().includes("version: '" + runtime.version + "'"));
});
