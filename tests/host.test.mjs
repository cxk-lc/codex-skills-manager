import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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
    pickFolderImpl: async (_signal, purpose) => ({ path: purpose === 'backup' ? root : null }),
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
  assert.deepEqual(await (await post(first.url, 'pickFolder', { purpose: 'backup' })).json(), { ok: true, data: { path: root } });
  const changed = await post(personal.url, 'setProject', { projectPath: firstProject });
  assert.deepEqual(await changed.json(), { ok: true, data: { projectPath: await realpath(firstProject) } });
  const otherProject = await post(second.url, 'list', {});
  assert.equal((await otherProject.json()).data.projectPath, await realpath(secondProject));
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

test('内嵌会话满六小时失效，重建后保留项目且不续期浏览器链接', async t => {
  const project = await realpath(await temporaryDirectory(t));
  const calls = [];
  const server = await startBrowserServer({ dispatch: (action, body, path) => calls.push(path) });
  t.after(() => server.close());
  const started = Date.now();
  t.mock.method(Date, 'now', () => started);
  const old = await server.openApp(project);
  const perform = session => server.performAppAction({ session, action: 'uninstall', body: {} });
  Date.now.mock.mockImplementation(() => started + 6 * 3600000);
  assert.throws(() => perform(old.session), { panelCode: 'SESSION_EXPIRED' });
  assert.throws(() => perform(old.session), { panelCode: 'SESSION_NOT_FOUND' });
  assert.throws(() => perform('invalid'), { panelCode: 'SESSION_INVALID' });
  assert.deepEqual(calls, []);
  const next = await server.reconnectApp({ projectPath: project, projectRoot: project });
  assert.notEqual(next.session, old.session);
  await perform(next.session);
  assert.deepEqual(calls, [project]);
  assert.equal((await fetch(old.url)).status, 410);
});

test('跨服务和容量淘汰后可以重新建连，不能误用旧凭证或改变原项目根目录', async t => {
  const dir = await temporaryDirectory(t);
  const original = await startBrowserServer({});
  const next = await startBrowserServer({ dispatch: (action, body, path) => path });
  t.after(() => Promise.all([original.close(), next.close()]));
  const old = await original.openApp(dir);
  await original.close();
  const perform = session => next.performAppAction({ session, action: 'list', body: {} });
  assert.throws(() => perform(old.session), { panelCode: 'SESSION_NOT_FOUND' });
  const args = { projectPath: old.projectPath, projectRoot: old.projectPath };
  const restored = await next.reconnectApp(args);
  assert.equal(await perform(restored.session), old.projectPath);
  const browser = await next.open();
  for (let i = 0; i < 64; i++) await next.reconnectApp({ projectPath: null });
  assert.throws(() => perform(restored.session), { panelCode: 'SESSION_NOT_FOUND' });
  assert.equal(await perform((await next.reconnectApp(args)).session), old.projectPath);
  assert.equal((await fetch(browser.url)).status, 200);
  const child = join(old.projectPath, 'nested');
  await mkdir(child);
  await mkdir(join(old.projectPath, '.git'));
  const nested = { ...args, projectPath: child };
  assert.equal((await next.reconnectApp(nested)).projectPath, child);
  await mkdir(join(child, '.git'));
  await assert.rejects(next.reconnectApp(nested), { panelCode: 'PROJECT_UNAVAILABLE' });
  for (const bad of [{}, { projectPath: 'relative' }, { projectPath: join(dir, 'missing') }, { ...args, projectPath: null }]) {
    await assert.rejects(next.reconnectApp(bad), { panelCode: 'PROJECT_UNAVAILABLE' });
  }
});

test('MCP stdio exposes the global sidebar panel and isolates its UI-only actions', async (t) => {
  const temporary = await temporaryDirectory(t);
  const project = join(temporary, 'sample project');
  const codexHome = join(temporary, '.codex');
  const physicalHome = join(temporary, 'Codex data');
  await mkdir(project);
  await mkdir(physicalHome);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(physicalHome, codexHome, linkType);
  await cp(fileURLToPath(new URL('../skills-manager/', import.meta.url)), join(physicalHome, 'plugin'), {
    recursive: true, filter: filename => !filename.endsWith('node_modules'),
  });
  const launch = join(codexHome, 'plugin', 'server', 'main.mjs');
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
  const { tools: [tool, action, reconnect] } = await call('tools/list');
  assert.equal(tool.name, 'open_skill_manager');
  assert.equal(tool.title, '技能管理器');
  assert.match(tool.icons[0].src, /^data:image\/svg\+xml;base64,/);
  assert.deepEqual(tool._meta['openai/ui'].entrypoints, [{ type: 'global' }]);
  assert.equal(action.name, 'skill_manager_action');
  assert.deepEqual(action._meta.ui.visibility, ['app']);
  assert.equal(reconnect.name, 'skill_manager_reconnect');
  assert.deepEqual(reconnect._meta.ui.visibility, ['app']);
  assert.ok(action.inputSchema.properties.action.enum.includes('uninstall'));
  const uri = tool._meta.ui.resourceUri;
  const { resources: [resource] } = await call('resources/list');
  assert.equal(resource.uri, uri);
  const { contents: [widget] } = await call('resources/read', { uri });
  assert.equal(widget.mimeType, 'text/html;profile=mcp-app');
  assert.match(widget.text, /ui\/initialize/);
  assert.match(widget.text, /id="open-install"[\s\S]+id="inventory-title">已安装技能/);
  assert.match(widget.text, /<dialog id="install-dialog"[\s\S]+form="install-form"[^>]+id="install-submit"/);
  assert.match(widget.text, /<dialog id="project-dialog"[\s\S]+<dialog id="update-dialog"/);
  assert.match(widget.text, /data-view-option="list" aria-pressed="true"[\s\S]+data-view-option="grid" aria-pressed="false"/);
  assert.match(widget.text, /<ul id="inventory-list"[^>]+data-layout="list"/);
  assert.match(widget.text, /<dialog id="skill-details-dialog"[\s\S]+id="skill-detail-description"/);
  assert.match(widget.text, /id="skill-uninstall-form"[\s\S]+id="skill-uninstall-confirm"[^>]+form="skill-uninstall-form"/);
  assert.match(widget.text, /type="checkbox" id="skill-uninstall-backup"[^>]+checked/);
  assert.match(widget.text, /id="skill-uninstall-backup-mode"[\s\S]+id="skill-uninstall-backup-path"[\s\S]+id="skill-uninstall-permanent"/);
  assert.match(widget.text, /<article class="skill-card">/);
  const overlayLayout = widget.text.match(/\.overlay\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.match(overlayLayout, /\bposition:\s*fixed/);
  assert.match(overlayLayout, /\bflex-direction:\s*column/);
  const overlayMotion = widget.text.match(/@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.overlay\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.match(overlayMotion, /transition-property:\s*opacity;/);
  assert.match(widget.text, /\.install-drawer\s*\{\s*transform:\s*translateX\(100%\);/);
  assert.match(widget.text, /\.overlay\[data-closing\],\s*\.overlay\[data-closing\]::backdrop/);
  assert.match(widget.text, /@starting-style\s*\{[\s\S]*?\.overlay\[open\]/);
  assert.match(widget.text, /@media \(prefers-reduced-motion: no-preference\)/);
  assert.match(widget.text, /:root\[data-theme="dark"\]\s*\{\s*color-scheme: dark/);
  assert.match(widget.text, /<style>[\s\S]+<\/style>/);
  assert.match(widget.text, /<script type="module">[\s\S]+<\/script>/);
  assert.doesNotMatch(widget.text, /(?:href="style\.css"|src="app\.js")/);

  const result = await call('tools/call', { name: tool.name, arguments: { projectPath: project } });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.projectPath, await realpath(project));
  assert.match(result.structuredContent.url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/);
  assert.ok(result.content[0].text.includes(result.structuredContent.url));
  const personal = await call('tools/call', { name: tool.name });
  assert.equal(personal.structuredContent.projectPath, null);
  assert.notEqual(personal.structuredContent.url, result.structuredContent.url);
  assert.match(result._meta.skillManagerSession, /^[a-f0-9]{64}$/);
  assert.notEqual(result._meta.skillManagerSession, personal._meta.skillManagerSession);
  assert.ok(!JSON.stringify(result.structuredContent).includes(result._meta.skillManagerSession));
  const invalid = await call('tools/call', { name: tool.name, arguments: { projectPath: 'relative' } });
  assert.equal(invalid.isError, true);

  const perform = async (session, operation, body = {}) => {
    const actionResult = await call('tools/call', { name: action.name, arguments: { session, action: operation, body } });
    return actionResult.structuredContent;
  };
  const projectApp = result._meta.skillManagerSession;
  const personalApp = personal._meta.skillManagerSession;
  assert.equal((await perform(projectApp, 'list')).data.projectPath, await realpath(project));
  assert.equal((await perform(personalApp, 'list')).data.projectPath, null);
  assert.equal((await perform(personalApp, 'setProject', { projectPath: 'relative' })).ok, false);
  assert.equal((await perform(personalApp, 'list')).data.projectPath, null);

  const renamedProject = join(temporary, '另一个项目');
  await mkdir(renamedProject);
  assert.deepEqual(await perform(personalApp, 'setProject', { projectPath: renamedProject }), {
    ok: true,
    data: { projectPath: await realpath(renamedProject) },
  });
  assert.equal((await perform(personalApp, 'list')).data.projectPath, await realpath(renamedProject));
  assert.equal((await perform(projectApp, 'list')).data.projectPath, await realpath(project));
  const skillFolder = join(temporary, 'sidebar-test-skill');
  await mkdir(skillFolder);
  await writeFile(join(skillFolder, 'SKILL.md'), [
    '---', 'name: sidebar-test-skill', 'description: A sidebar installation fixture.',
    '---', '', 'Use this for the MCP transport integration test.',
  ].join('\n'));
  const preview = await perform(personalApp, 'preview', { source: { kind: 'local', input: skillFolder } });
  assert.equal(preview.ok, true);
  const install = await perform(personalApp, 'install', {
    token: preview.data.token,
    keys: [preview.data.candidates[0].key],
    scope: 'project',
    status: 'manual',
  });
  assert.equal(install.ok, true);
  const selectedInventory = await perform(personalApp, 'list');
  const installedItem = selectedInventory.data.items.find((entry) => entry.name === 'sidebar-test-skill');
  assert.equal(installedItem.status, 'manual');
  assert.equal(installedItem.uninstallable, true);
  assert.equal(installedItem.uninstallBackupPath, join(await realpath(renamedProject), '.agents', '.skills-manager-backups'));
  assert.equal((await perform(projectApp, 'list')).data.items.some((entry) => entry.name === 'sidebar-test-skill'), false);
  assert.equal((await perform(projectApp, 'uninstall', { id: installedItem.id })).ok, false);
  const backupPath = join(temporary, 'chosen-backups');
  const removed = await perform(personalApp, 'uninstall', { id: installedItem.id, backup: true, backupPath });
  assert.equal(removed.ok, true);
  assert.equal(removed.data.item.id, installedItem.id);
  assert.ok(removed.data.backup.startsWith(backupPath + sep));
  assert.match(await readFile(join(removed.data.backup, 'SKILL.md'), 'utf8'), /MCP transport integration test/);
  assert.equal((await perform(personalApp, 'list')).data.items.some(entry => entry.id === installedItem.id), false);
  assert.equal((await perform(personalApp, 'setProject', { projectPath: null })).data.projectPath, null);
  assert.equal((await perform(personalApp, 'list')).data.projectPath, null);

  const browserToken = new URL(result.structuredContent.url).pathname.split('/')[1];
  assert.equal((await perform(browserToken, 'list')).ok, false);
  assert.equal((await perform('a'.repeat(64), 'list')).code, 'SESSION_NOT_FOUND');
  const renew = args => call('tools/call', { name: reconnect.name, arguments: args });
  const renewed = await renew({ projectPath: project });
  assert.deepEqual(renewed.structuredContent, { ok: true, data: { projectPath: await realpath(project) } });
  assert.deepEqual(renewed.content, []);
  assert.match(renewed._meta.skillManagerSession, /^[a-f0-9]{64}$/);
  assert.equal((await perform(renewed._meta.skillManagerSession, 'list')).data.projectPath, await realpath(project));
  assert.equal((await perform(renewed._meta.skillManagerSession, 'install', { token: 'stale' })).code, 'PREVIEW_EXPIRED');
  assert.equal((await renew({ projectPath: 'relative' })).structuredContent.code, 'PROJECT_UNAVAILABLE');
  assert.equal((await perform(personalApp, 'unknown')).ok, false);
  const nativeUrl = new URL('/' + personalApp + '/', result.structuredContent.url);
  assert.equal((await fetch(nativeUrl)).status, 410);
});
