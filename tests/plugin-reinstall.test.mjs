import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const repository = fileURLToPath(new URL('../', import.meta.url));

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
