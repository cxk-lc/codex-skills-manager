(() => {
  const host = window.parent;
  if (host === window) return;

  let hostOrigin = '*';
  let nextId = 0;
  let session;
  let sessionError;
  let waitingForSession;
  let hasInitialized = false;
  let tornDown = false;
  const pending = new Map();

  function send(message) {
    host.postMessage({ jsonrpc: '2.0', ...message }, hostOrigin);
  }

  function request(method, params, timeout) {
    if (tornDown) return Promise.reject(new Error('管理器已关闭，请从 Codex 左侧栏重新打开。'));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Codex 未及时响应。请重试，或从左侧栏重新打开管理器。'));
      }, timeout);
      pending.set(id, { timer, resolve, reject });
      send({ id, method, params });
    });
  }

  function updateSession(result) {
    const next = result?._meta?.skillManagerSession;
    if (typeof next === 'string' && next.length) {
      session = next;
      sessionError = undefined;
      waitingForSession?.resolve(session);
    } else if (result?.isError) {
      sessionError = new Error(result.content?.find((item) => item.type === 'text')?.text
        || 'Codex 无法启动技能管理器。');
      waitingForSession?.reject(sessionError);
    }
  }

  function applyHostTheme(context) {
    if (context?.theme === 'light' || context?.theme === 'dark') {
      window.document.documentElement.dataset.theme = context.theme;
    }
  }

  function getSession() {
    if (session) return Promise.resolve(session);
    if (sessionError) return Promise.reject(sessionError);
    if (!waitingForSession) {
      const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waitingForSession = undefined;
          reject(new Error('未收到技能管理器会话，请从 Codex 左侧栏重新打开。'));
        }, 20000);
        const settle = (callback) => (result) => {
          clearTimeout(timer);
          waitingForSession = undefined;
          callback(result);
        };
        waitingForSession = { resolve: settle(resolve), reject: settle(reject) };
      });
      waitingForSession.promise = promise;
    }
    return waitingForSession.promise;
  }

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (event.source !== host || message?.jsonrpc !== '2.0') return;
    if (hostOrigin !== '*' && event.origin !== hostOrigin) return;
    if (!message.method) {
      const request = pending.get(message.id);
      if (!request) return;
      if (message.id === 1 && event.origin && event.origin !== 'null') hostOrigin = event.origin;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error.message || 'Codex 调用失败。'));
      else request.resolve(message.result);
      return;
    }
    if (message.method === 'ui/notifications/tool-result') updateSession(message.params);
    if (message.method === 'ui/notifications/host-context-changed') applyHostTheme(message.params);
    if (message.method === 'ui/notifications/tool-cancelled') {
      sessionError = new Error('已取消打开技能管理器。');
      waitingForSession?.reject(sessionError);
    }
    if (message.method === 'ui/resource-teardown') {
      if (message.id != null) send({ id: message.id, result: {} });
      tornDown = true;
      sessionError = new Error('管理器已关闭，请从 Codex 左侧栏重新打开。');
      waitingForSession?.reject(sessionError);
      for (const [id, operation] of pending) {
        clearTimeout(operation.timer);
        operation.reject(sessionError);
        pending.delete(id);
      }
    }
  });

  function initialize() {
    if (!hasInitialized) {
      hasInitialized = request('ui/initialize', {
        appInfo: { name: 'skills-manager', version: '0.5.0' },
        appCapabilities: {},
        protocolVersion: '2026-01-26',
      }, 20000).then((result) => {
        applyHostTheme(result?.hostContext);
        send({ method: 'ui/notifications/initialized' });
      }).catch((error) => {
        hasInitialized = false;
        throw error;
      });
    }
    return hasInitialized;
  }

  window.skillManagerNative = Object.freeze({
    async call(action, body) {
      await initialize();
      const result = await request('tools/call', {
        name: 'skill_manager_action',
        arguments: { session: await getSession(), action, body },
      }, action === 'pickFolder' ? 300000 : 180000);
      const envelope = result?.structuredContent;
      if (envelope?.ok === true) return envelope.data;
      throw new Error(envelope?.error || result?.content?.find((item) => item.type === 'text')?.text
        || 'Codex 未返回有效的技能管理器响应。');
    },
  });
})();
