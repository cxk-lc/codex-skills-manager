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
