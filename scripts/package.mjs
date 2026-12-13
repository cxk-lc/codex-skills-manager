import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { unzipSync, zipSync } from 'fflate';
import { buildRuntime } from './build-runtime.mjs';
import manifestSchema from './schemas/plugin.schema.json' with { type: 'json' };
import mcpSchema from './schemas/mcp.schema.json' with { type: 'json' };

const repository = fileURLToPath(new URL('../', import.meta.url));
const ajv = new Ajv2020({ allErrors: true });
const validatePlugin = ajv.compile(manifestSchema);
const validateMcp = ajv.compile(mcpSchema);
const pluginFiles = [
  'plugin.json', 'mcp.json', 'launch.ps1', 'package.json', 'THIRD-PARTY-NOTICES.txt', 'assets/icon.svg',
  'server/main.mjs', 'server/manager.mjs', 'server/state.mjs', 'server/sources.mjs', 'server/vendor.mjs',
  'ui/index.html', 'ui/style.css', 'ui/app.js', 'ui/native-bridge.js',
];
const compatibilityFiles = ['.codex-plugin/plugin.json', '.mcp.json'];
const windowsFiles = ['.agents/plugins/marketplace.json', 'install.ps1', 'README.md', 'docs/acceptance-checklist.md'];

function validateSchema(check, value) {
  if (!check(value)) throw new Error(ajv.errorsText(check.errors, { separator: '\n' }));
}

export function validateManifests(manifest, mcp) {
  validateSchema(validatePlugin, manifest);
  validateSchema(validateMcp, mcp);
  assert.equal(manifest.name, 'skills-manager');
  assert.match(manifest.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  const extension = manifest.extensions['com.openai'];
  assert.equal(extension.requires_local_executor, true);
  assert.ok(extension.interface.shortDescription.trim().length > 0);
  assert.ok(Array.from(extension.interface.shortDescription).length <= 30);
  for (const field of ['logo', 'composerIcon']) assert.equal(extension.interface[field], './assets/icon.svg');
  assert.deepEqual(Object.keys(mcp.mcpServers), [manifest.name]);
  const server = mcp.mcpServers[manifest.name];
  assert.equal(server.type, 'stdio');
  assert.equal(server.command, 'powershell.exe');
  assert.equal(server.cwd, '${PLUGIN_ROOT}');
  assert.deepEqual(server.args.slice(-2), ['-File', server.cwd + '/launch.ps1']);
}

async function readFiles(names) {
  const files = {};
  for (const name of names) {
    const source = join(repository, name);
    if (!(await lstat(source)).isFile() || await realpath(source) !== source) {
      throw new Error('只能打包项目中的普通文件：' + name);
    }
    files[name] = await readFile(source);
  }
  return files;
}

function makeZip(files) {
  const entries = Object.entries(files);
  const keys = new Set();
  for (const [name, contents] of entries) {
    const segments = name.split('/');
    const key = name.normalize('NFC').toLowerCase();
    assert.ok(!keys.has(key) && segments.length <= 20 && !/[\\:]/.test(name), '无效或重复的 ZIP 路径：' + name);
    assert.ok(segments.every(part => part && part.trim() === part && part !== '.' && part !== '..'));
    keys.add(key);
    assert.ok(contents.length && contents.length <= 100 * 1024 * 1024, '文件为空或超出限制：' + name);
  }
  assert.ok(entries.length <= 5000 && entries.reduce((size, [, data]) => size + data.length, 0) <= 512 * 1024 * 1024);
  const zip = zipSync(files, { level: 9, mtime: new Date(2000, 0, 1) });
  assert.ok(zip.length <= 100_000_000);
  const unpacked = unzipSync(zip);
  assert.deepEqual(Object.keys(unpacked).sort(), [...Object.keys(files)].sort());
  for (const [name, data] of entries) assert.ok(data.equals(unpacked[name]), '压缩包回读校验失败：' + name);
  return zip;
}

async function saveZip(filename, bytes) {
  await mkdir(dirname(filename), { recursive: true });
  const temp = filename + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, bytes, { flag: 'wx' });
    await rename(temp, filename);
  } finally {
    await rm(temp, { force: true });
  }
  console.log(filename);
}

export async function packagePlugin(windowsPath, uploadPath) {
  const outputs = [windowsPath, uploadPath].map(filename => resolve(repository, filename));
  assert.ok(outputs.every(filename => /\.zip$/i.test(filename)), '输出文件必须是 ZIP。');
  assert.notEqual(outputs[0].toLowerCase(), outputs[1].toLowerCase(), '两种安装包的文件名必须不同。');
  const pluginRoot = join(repository, 'skills-manager').toLowerCase() + sep;
  assert.ok(!outputs.some(filename => filename.toLowerCase().startsWith(pluginRoot)), '请将 ZIP 输出到插件目录之外。');
  await buildRuntime({ check: true });

  const windows = await readFiles([
    ...windowsFiles,
    ...[...pluginFiles, ...compatibilityFiles].map(name => 'skills-manager/' + name),
  ]);
  const standalone = Object.fromEntries(pluginFiles.map(name => [name, windows['skills-manager/' + name]]));
  const manifest = JSON.parse(standalone['plugin.json']);
  const mcp = JSON.parse(standalone['mcp.json']);
  validateManifests(manifest, mcp);
  const legacy = JSON.parse(windows['skills-manager/.codex-plugin/plugin.json']);
  assert.equal(legacy.name, manifest.name);
  assert.equal(legacy.version, manifest.version);
  assert.deepEqual(legacy.interface, manifest.extensions['com.openai'].interface);
  assert.equal(legacy.mcpServers, './.mcp.json');
  assert.deepEqual(JSON.parse(windows['skills-manager/.mcp.json']).mcpServers, mcp.mcpServers);
  const market = JSON.parse(windows['.agents/plugins/marketplace.json']);
  assert.equal(market.name, 'createinstaller-local');
  assert.deepEqual(market.plugins, [{ name: manifest.name, source: { source: 'local', path: './' + manifest.name } }]);
  assert.equal(JSON.parse(standalone['package.json']).version, manifest.version);
  assert.equal(JSON.parse(await readFile(join(repository, 'skills-manager/package-lock.json'), 'utf8')).version, manifest.version);
  assert.ok(standalone['ui/native-bridge.js'].includes("version: '" + manifest.version + "'"), '面板版本与清单不一致。');

  const portableZip = makeZip(standalone);
  const windowsZip = makeZip(windows);
  await saveZip(outputs[0], windowsZip);
  await saveZip(outputs[1], portableZip);
}

if (import.meta.main) {
  const windowsPath = process.argv[2] || 'dist/Codex-Skills-Manager-Windows.zip';
  const uploadPath = process.argv[3] || join(dirname(windowsPath), 'Codex-Skills-Manager-Plugin.zip');
  await packagePlugin(windowsPath, uploadPath);
}
