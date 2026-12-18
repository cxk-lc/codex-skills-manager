import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const bridgeCode = await readFile(new URL('../skills-manager/ui/native-bridge.js', import.meta.url), 'utf8');

function createFixture(t) {
  const messages = [];
  const callbacks = new Set();
  const timers = new Set();
  const origin = 'https://codex-host.example';
  const host = {
    postMessage(message, targetOrigin) {
      messages.push({ ...JSON.parse(JSON.stringify(message)), targetOrigin });
    },
  };
  const dataset = {};
  const window = {
    document: { documentElement: { dataset } },
    parent: host,
    addEventListener(name, callback) {
      assert.equal(name, 'message');
      callbacks.add(callback);
    },
  };
  runInNewContext(bridgeCode, {
    window,
    setTimeout(callback, delay) {
      const timer = setTimeout(callback, delay);
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) {
      timers.delete(timer);
      clearTimeout(timer);
    },
  });
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
  });

  function fromHost(message, overrides = {}) {
    for (const callback of callbacks) {
      callback({ source: host, origin, data: { jsonrpc: '2.0', ...message }, ...overrides });
    }
  }

  return { bridge: window.skillManagerNative, messages, fromHost, origin, dataset };
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test('侧栏面板等宿主握手和会话后才调用 UI 专用工具', async (t) => {
  const { bridge, messages, fromHost, origin, dataset } = createFixture(t);
  const listed = bridge.call('list', {});
  assert.equal(messages.length, 1);
  assert.equal(messages[0].method, 'ui/initialize');
  assert.equal(messages[0].targetOrigin, '*');

  fromHost({ id: 1, result: {} }, { source: {} });
  await flushMicrotasks();
  assert.equal(messages.length, 1);

  fromHost({ id: 1, result: { hostContext: { theme: 'dark' } } });
  await flushMicrotasks();
  assert.equal(messages[1].method, 'ui/notifications/initialized');
  assert.equal(messages[1].targetOrigin, origin);
  assert.equal(dataset.theme, 'dark');
  fromHost({ method: 'ui/notifications/host-context-changed', params: { theme: 'light' } });
  assert.equal(dataset.theme, 'light');
  fromHost({ method: 'ui/notifications/host-context-changed', params: { theme: 'dark' } }, {
    origin: 'https://different.example',
  });
  assert.equal(dataset.theme, 'light');

  fromHost({ method: 'ui/notifications/tool-result', params: { _meta: { skillManagerSession: 'wrong-origin' } } }, {
    origin: 'https://different.example',
  });
  await flushMicrotasks();
  assert.equal(messages.length, 2);

  fromHost({ method: 'ui/notifications/tool-result', params: { _meta: { skillManagerSession: 'session-id' } } });
  await flushMicrotasks();
  assert.equal(messages[2].method, 'tools/call');
  assert.deepEqual(messages[2].params, {
    name: 'skill_manager_action',
    arguments: { session: 'session-id', action: 'list', body: {} },
  });

  const response = { projectPath: null, items: [] };
  fromHost({ id: messages[2].id, result: { structuredContent: { ok: true, data: response } } });
  assert.deepEqual(await listed, response);
});

test('会话先到仍可切换项目，服务端错误会显示给用户', async (t) => {
  const { bridge, messages, fromHost } = createFixture(t);
  fromHost({ method: 'ui/notifications/tool-result', params: { _meta: { skillManagerSession: 'ready-session' } } });
  const selected = bridge.call('setProject', { projectPath: 'C:\\项目' });
  const rejection = assert.rejects(selected, /项目目录不存在/);
  fromHost({ id: messages[0].id, result: {} });
  await flushMicrotasks();
  assert.deepEqual(messages[2].params.arguments, {
    session: 'ready-session',
    action: 'setProject',
    body: { projectPath: 'C:\\项目' },
  });
  fromHost({ id: messages[2].id, result: { structuredContent: { ok: false, error: '项目目录不存在' } } });
  await rejection;
});

test('宿主销毁面板时确认回包，并撤销未完成的操作', async (t) => {
  const { bridge, messages, fromHost } = createFixture(t);
  const listed = bridge.call('list', {});
  const rejection = assert.rejects(listed, /管理器已关闭/);
  fromHost({ id: messages[0].id, result: {} });
  await flushMicrotasks();
  fromHost({ id: 'teardown', method: 'ui/resource-teardown' });
  await rejection;
  assert.equal(messages.at(-1).id, 'teardown');
  assert.deepEqual(messages.at(-1).result, {});
});

const tokenA = 'a'.repeat(64);
const tokenB = 'b'.repeat(64);

async function panel(t, projectPath = null) {
  const fixture = createFixture(t);
  const { bridge, messages, fromHost } = fixture;
  const states = [];
  bridge.onConnectionChange(state => states.push(state));
  const opening = { _meta: { skillManagerSession: tokenA }, structuredContent: { projectPath } };
  const sendOpening = () => fromHost({ method: 'ui/notifications/tool-result', params: opening });
  const respond = async (message, structuredContent, token) => {
    fromHost({ id: message.id, result: { structuredContent, _meta: { skillManagerSession: token } } });
    await flushMicrotasks();
  };
  const success = (message, data, token) => respond(message, { ok: true, data }, token);
  const fail = (message, code) => respond(message, { ok: false, code, error: '测试错误' });
  const unavailable = async message => {
    fromHost({ id: message.id, error: { code: -32603, message: '服务暂时不可用' } });
    await flushMicrotasks();
  };
  sendOpening();
  const opened = bridge.call('list', {});
  fromHost({ id: 1, result: {} });
  await flushMicrotasks();
  const first = messages.at(-1);
  const ready = async () => {
    await success(first, { projectPath, items: [] });
    await opened;
  };
  const last = () => messages.at(-1);
  const calls = name => messages.filter(m => m.params?.name === name);
  return { ...fixture, states, opened, ready, last, success, fail, sendOpening, unavailable,
    actions: () => calls('skill_manager_action'), connections: () => calls('skill_manager_reconnect') };
}

test('首次读取时旧会话已丢失，使用打开时的项目重建且忽略迟到的打开通知', async t => {
  const projectPath = 'C:\\demo';
  const p = await panel(t, projectPath);
  await p.fail(p.last(), 'SESSION_NOT_FOUND');
  assert.deepEqual(p.last().params, { name: 'skill_manager_reconnect', arguments: { projectPath } });
  await p.success(p.last(), { projectPath }, tokenB);
  assert.deepEqual(p.last().params.arguments, { session: tokenB, action: 'list', body: {} });
  await p.success(p.last(), { projectPath, items: [] });
  await p.opened;
  p.sendOpening();
  const check = p.bridge.call('search', { query: 'one' });
  await flushMicrotasks();
  assert.equal(p.last().params.arguments.session, tokenB);
  await p.success(p.last(), { items: [] });
  await check;
  assert.deepEqual(p.states, ['connecting', 'connected']);
});

test('并发、重连中及迟到的失败请求共用一次重连，绑定最后确认的工作目录和 Git 根', async t => {
  const p = await panel(t);
  await p.ready();
  const projectPath = 'D:\\repo\\sub';
  const projectRoot = 'D:\\repo';
  const select = p.bridge.call('setProject', { projectPath });
  await flushMicrotasks();
  await p.success(p.last(), { projectPath });
  await select;
  const list = p.bridge.call('list', {});
  await flushMicrotasks();
  await p.success(p.last(), { projectPath: projectRoot });
  await list;
  const requests = ['list', 'search', 'preview'].map(action => p.bridge.call(action, {}));
  await flushMicrotasks();
  const [first, second, late] = p.actions().slice(-3);
  await p.fail(first, 'SESSION_EXPIRED');
  await p.fail(second, 'SESSION_NOT_FOUND');
  requests.push(p.bridge.call('checkUpdate', {}));
  await flushMicrotasks();
  assert.deepEqual(p.last().params.arguments, { projectPath, projectRoot });
  await p.success(p.last(), { projectPath }, tokenB);
  await p.fail(late, 'SESSION_NOT_FOUND');
  assert.equal(p.connections().length, 1);
  const retried = p.actions().filter(m => m.params.arguments.session === tokenB);
  assert.equal(retried.length, 4);
  for (const m of retried) await p.success(m, { projectPath: projectRoot });
  await Promise.all(requests);
});

test('只有明确在执行前拒绝的写入可重试，卸载仍需再次确认', async t => {
  for (const action of ['install', 'update', 'setStatus', 'pickFolder', 'setProject', 'uninstall']) {
    const p = await panel(t);
    await p.ready();
    const body = { token: 'preview', id: 'skill' };
    const result = p.bridge.call(action, body);
    const checked = action === 'uninstall' ? assert.rejects(result, { code: 'CONFIRM_UNINSTALL' }) : result;
    await flushMicrotasks();
    await p.fail(p.last(), 'SESSION_EXPIRED');
    await p.success(p.last(), { projectPath: null }, tokenB);
    assert.equal(p.actions().length, action === 'uninstall' ? 2 : 3);
    if (action !== 'uninstall') {
      assert.deepEqual(p.last().params.arguments, { action, body, session: tokenB });
      await p.success(p.last(), { projectPath: null });
    }
    await checked;
  }
});

test('写入响应丢失后仅恢复连接，不重复提交，预览过期和业务错误不重连', async t => {
  for (const action of ['install', 'update', 'uninstall', 'setStatus', 'pickFolder']) {
    const p = await panel(t);
    await p.ready();
    const checked = assert.rejects(p.bridge.call(action, {}), { code: 'RESULT_UNKNOWN' });
    await flushMicrotasks();
    await p.unavailable(p.last());
    await p.success(p.last(), { projectPath: null }, tokenB);
    await checked;
    assert.equal(p.actions().length, 2);
  }
  const p = await panel(t);
  await p.ready();
  for (const code of ['PREVIEW_EXPIRED', 'SESSION_INVALID', 'OTHER']) {
    const checked = assert.rejects(p.bridge.call('install', {}), { code });
    await flushMicrotasks();
    await p.fail(p.last(), code);
    await checked;
  }
  assert.equal(p.connections().length, 0);
});

test('项目丢失时停止原操作，不回退个人目录，允许明确切换项目', async t => {
  const p = await panel(t, 'D:\\old');
  await p.ready();
  const stopped = assert.rejects(p.bridge.call('install', {}), { code: 'PROJECT_UNAVAILABLE' });
  await flushMicrotasks();
  await p.fail(p.last(), 'SESSION_NOT_FOUND');
  await p.fail(p.last(), 'PROJECT_UNAVAILABLE');
  await stopped;
  await assert.rejects(p.bridge.call('install', {}), { code: 'PROJECT_UNAVAILABLE' });
  assert.equal(p.actions().length, 2);
  const projectPath = 'D:\\new';
  const browse = p.bridge.call('pickFolder', { purpose: 'project' });
  await flushMicrotasks();
  await p.success(p.last(), { projectPath: null }, 'd'.repeat(64));
  assert.equal(p.last().params.arguments.action, 'pickFolder');
  await p.success(p.last(), { path: projectPath });
  assert.equal((await browse).path, projectPath);
  await assert.rejects(p.bridge.call('install', {}), { code: 'PROJECT_UNAVAILABLE' });
  const selected = p.bridge.call('setProject', { projectPath });
  await flushMicrotasks();
  assert.deepEqual(p.last().params.arguments, { projectPath });
  await p.success(p.last(), { projectPath }, tokenB);
  assert.equal((await selected).projectPath, projectPath);
  assert.equal(p.actions().length, 3);
});

test('一次重试仍失效时停止，手动重连不能触发原请求', async t => {
  const p = await panel(t);
  const stopped = assert.rejects(p.opened, { code: 'SESSION_NOT_FOUND' });
  await p.fail(p.last(), 'SESSION_EXPIRED');
  await p.success(p.last(), { projectPath: null }, tokenB);
  await p.fail(p.last(), 'SESSION_NOT_FOUND');
  await stopped;
  assert.equal(p.connections().length, 1);
  assert.equal(p.states.at(-1), 'failed');
  const retry = p.bridge.reconnect();
  await flushMicrotasks();
  await p.success(p.last(), { projectPath: null }, 'c'.repeat(64));
  await retry;
  assert.equal(p.states.at(-1), 'connected');
  assert.equal(p.actions().length, 2);
});

test('服务离线时等待一秒及三秒，最多尝试三次，之后可手动重连', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = await panel(t);
  const checked = assert.rejects(p.opened, { code: 'SERVICE_UNAVAILABLE' });
  await p.fail(p.last(), 'SESSION_EXPIRED');
  await p.unavailable(p.last());
  for (const [count, delay] of [[1, 1000], [2, 3000]]) {
    t.mock.timers.tick(delay - 1);
    await flushMicrotasks();
    assert.equal(p.connections().length, count);
    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(p.connections().length, count + 1);
    await p.unavailable(p.last());
  }
  await checked;
  assert.deepEqual(p.states, ['connecting', 'waiting', 'failed']);
  t.mock.timers.tick(30000);
  assert.equal(p.connections().length, 3);
  const retry = p.bridge.reconnect();
  await flushMicrotasks();
  await p.success(p.last(), { projectPath: null }, tokenB);
  await retry;
  assert.equal(p.states.at(-1), 'connected');
});

test('销毁面板会中止正在进行和等待退避的重连', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const delayed of [false, true]) {
    const p = await panel(t);
    const closed = assert.rejects(p.opened, /管理器已关闭/);
    await p.fail(p.last(), 'SESSION_NOT_FOUND');
    if (delayed) await p.unavailable(p.last());
    p.fromHost({ method: 'ui/resource-teardown', id: 'close' });
    await closed;
    t.mock.timers.tick(60000);
    await flushMicrotasks();
    assert.deepEqual(p.states, ['connecting']);
    assert.equal(p.connections().length, 1);
  }
});

test('写入超时仍可恢复，迟到的结果不触发第二次提交', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = await panel(t);
  await p.ready();
  const check = assert.rejects(p.bridge.call('install', { token: 'stale' }), { code: 'RESULT_UNKNOWN' });
  await flushMicrotasks();
  const original = p.last();
  t.mock.timers.tick(180000);
  await flushMicrotasks();
  await p.success(p.last(), { projectPath: null }, tokenB);
  await check;
  await p.success(original, { items: [] });
  assert.equal(p.actions().length, 2);
  assert.equal(p.connections().length, 1);
});

test('不同项目或无效会话的重连响应不能用于原项目写入', async t => {
  for (const [projectPath, token, code] of [
    ['D:\\another', tokenB, 'PROJECT_UNAVAILABLE'],
    ['D:\\orig', tokenA, 'SESSION_INVALID'],
    ['D:\\orig', '', 'SESSION_INVALID'],
    [null, tokenB, 'SESSION_INVALID'],
  ]) {
    const p = await panel(t, 'D:\\orig');
    await p.ready();
    const stopped = assert.rejects(p.bridge.call('setStatus', {}), { code });
    await flushMicrotasks();
    await p.fail(p.last(), 'SESSION_EXPIRED');
    await p.success(p.last(), { projectPath }, token);
    await stopped;
    assert.equal(p.actions().length, 2);
    assert.equal(p.states.at(-1), 'failed');
  }
});

test('手动换项目时，旧项目迟到的失效请求不会跟随重试', async t => {
  const p = await panel(t, 'D:\\old');
  await p.ready();
  const failed = assert.rejects(p.bridge.call('list', {}), { code: 'PROJECT_UNAVAILABLE' });
  const delayed = assert.rejects(p.bridge.call('setStatus', {}), { code: 'PROJECT_UNAVAILABLE' });
  await flushMicrotasks();
  const [list, write] = p.actions().slice(-2);
  await p.fail(list, 'SESSION_EXPIRED');
  await p.fail(p.last(), 'PROJECT_UNAVAILABLE');
  await failed;
  const projectPath = 'D:\\new';
  const switchProject = p.bridge.call('setProject', { projectPath });
  await flushMicrotasks();
  const switchRequest = p.last();
  await p.fail(write, 'SESSION_NOT_FOUND');
  await delayed;
  await p.success(switchRequest, { projectPath }, tokenB);
  await switchProject;
  assert.equal(p.actions().length, 3);
});
