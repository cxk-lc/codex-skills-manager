import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startBrowserServer } from '../skills-manager/server/main.mjs';

async function temporaryDirectory(t) {
  const folder = await mkdtemp(join(tmpdir(), 'codex-skills-host-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

function post(base, action, body, headers) {
  const url = new URL(base);
  return fetch(new URL(`api/${action}`, url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url.origin, ...headers },
    body: JSON.stringify(body),
  });
}

test('local panel serves the UI and isolates project and personal sessions', async (t) => {
  const root = await temporaryDirectory(t);
  const firstProject = join(root, '工作区 一');
  const secondProject = join(root, '工作区 二');
  await mkdir(firstProject);
  await mkdir(secondProject);
  await writeFile(join(root, 'index.html'), '<p>Local panel fixture</p>');
  await writeFile(join(root, 'style.css'), 'body { color: black; }');
  await writeFile(join(root, 'app.js'), 'console.log("panel");');
  const browser = await startBrowserServer({
    dispatch: (action, body, projectPath) => ({ action, body, projectPath }),
  }, {
    uiDirectory: pathToFileURL(root + sep),
    pickFolderImpl: async () => ({ path: null }),
  });
  t.after(() => browser.close());

  const first = await browser.open(firstProject);
  const second = await browser.open(secondProject);
  const personal = await browser.open();
  assert.equal(new URL(first.url).hostname, '127.0.0.1');
  assert.notEqual(first.url, second.url);
  assert.notEqual(first.url, personal.url);
  assert.ok(first.url.endsWith('/'));
  assert.equal(first.projectPath, await realpath(firstProject));
  await assert.rejects(() => browser.open('.'), /绝对目录/);

  const page = await fetch(first.url);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(await page.text(), /Local panel fixture/);
  assert.match((await fetch(new URL('style.css', first.url))).headers.get('content-type'), /text\/css/);
  assert.match((await fetch(new URL('app.js', first.url))).headers.get('content-type'), /javascript/);

  for (const session of [first, second, personal]) {
    const result = await post(session.url, 'list', { projectPath: 'ignored' });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), {
      ok: true,
      data: { action: 'list', body: { projectPath: 'ignored' }, projectPath: session.projectPath },
    });
  }
  assert.deepEqual(await (await post(first.url, 'pickFolder', {})).json(), { ok: true, data: { path: null } });
});

test('local panel rejects stale links, invalid body, and requests from other origins', async (t) => {
  let calls = 0;
  const browser = await startBrowserServer({
    dispatch() {
      calls += 1;
    },
  });
  t.after(() => browser.close());
  const { url } = await browser.open();
  const origin = new URL(url).origin;

  const external = await post(url, 'list', {}, { Origin: 'https://example.com' });
  assert.equal(external.status, 403);
  assert.equal(external.headers.get('access-control-allow-origin'), null);
  assert.equal((await external.json()).ok, false);
  assert.equal((await post(url, 'list', {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await fetch(new URL('api/list', url), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  })).status, 403);
  assert.equal((await post(url, 'list', {}, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(url, 'list', [])).status, 400);
  assert.equal((await post(url, 'list', { text: 'a'.repeat(80 * 1024) })).status, 413);
  assert.equal((await fetch(`${origin}/${'0'.repeat(64)}/`)).status, 410);
  assert.equal((await fetch(new URL('%2e%2e/server/main.mjs', url))).status, 404);
  const wrongHost = await new Promise((resolve, reject) => {
    const req = request(url, { headers: { Host: 'attacker.invalid' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.once('error', reject);
    req.end();
  });
  assert.equal(wrongHost, 403);
  assert.equal(calls, 0);
});

test('MCP stdio advertises and returns the local Skill Manager widget', async (t) => {
  const temporary = await temporaryDirectory(t);
  const project = join(temporary, 'sample project');
  const codexHome = join(temporary, 'codex');
  await mkdir(project);
  await mkdir(codexHome);
  const launch = fileURLToPath(new URL('../skills-manager/server/main.mjs', import.meta.url));
  const child = spawn(process.execPath, [launch], {
    env: { ...process.env, CODEX_HOME: codexHome, USERPROFILE: temporary, HOME: temporary },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let stderr = '';
  let id = 0;
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  t.after(async () => {
    lines.close();
    if (child.exitCode !== null) return;
    await new Promise((complete) => {
      child.once('exit', complete);
      child.kill();
    });
  });

  async function call(method, params = {}) {
    const requestId = ++id;
    const response = await new Promise((complete, fail) => {
      const timer = setTimeout(() => fail(new Error(`MCP 没有返回 ${method}。 ${stderr}`)), 5000);
      pending.set(requestId, (message) => { clearTimeout(timer); complete(message); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
    });
    assert.equal(response.jsonrpc, '2.0');
    assert.equal(response.error, undefined);
    return response.result;
  }

  const init = await call('initialize', { protocolVersion: '2025-11-25' });
  assert.equal(init.protocolVersion, '2025-11-25');
  const { tools: [tool] } = await call('tools/list');
  assert.equal(tool.name, 'open_skill_manager');
  const uri = tool._meta.ui.resourceUri;
  const { resources: [resource] } = await call('resources/list');
  assert.equal(resource.uri, uri);
  const { contents: [widget] } = await call('resources/read', { uri });
  assert.equal(widget.mimeType, 'text/html;profile=mcp-app');
  assert.match(widget.text, /ui\/initialize/);
  assert.equal(widget.text, await readFile(new URL('../skills-manager/server/launch-widget.html', import.meta.url), 'utf8'));

  const result = await call('tools/call', { name: tool.name, arguments: { projectPath: project } });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.projectPath, await realpath(project));
  assert.match(result.structuredContent.url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/);
  assert.ok(result.content[0].text.includes(result.structuredContent.url));
  const personal = await call('tools/call', { name: tool.name });
  assert.equal(personal.structuredContent.projectPath, null);
  assert.notEqual(personal.structuredContent.url, result.structuredContent.url);
  const invalid = await call('tools/call', { name: tool.name, arguments: { projectPath: 'relative' } });
  assert.equal(invalid.isError, true);
});
