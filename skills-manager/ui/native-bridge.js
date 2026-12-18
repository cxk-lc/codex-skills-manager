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
  let connectionChanged = () => {};
  let cancelDelay;
  const pending = new Map();
  const sessionErrors = new Set(['SESSION_EXPIRED', 'SESSION_NOT_FOUND']);
  const reads = new Set(['list', 'search', 'preview', 'checkUpdate']);

  function failure(code, message) {
    return Object.assign(new Error(message), { code });
  }

  function send(message) {
    host.postMessage({ jsonrpc: '2.0', ...message }, hostOrigin);
  }

  function request(method, params, timeout) {
    if (tornDown) return Promise.reject(new Error('管理器已关闭，请从 Codex 左侧栏重新打开。'));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(failure('SERVICE_UNAVAILABLE', 'Codex 未及时响应。请重试，或从左侧栏重新打开管理器。'));
      }, timeout);
      pending.set(id, { timer, resolve, reject });
      try {
        send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  function updateSession(result) {
    // A delayed copy of the opening notification must not replace a recovered session.
    if (session || tornDown) return;
    const next = result?._meta?.skillManagerSession;
    if (typeof next === 'string' && next.length) {
      session = { token: next, projectPath: result.structuredContent?.projectPath };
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
      if (message.error) {
        const unavailable = [-32603, -32000, -32001, -32002].includes(message.error.code);
        request.reject(failure(unavailable ? 'SERVICE_UNAVAILABLE' : 'HOST_ERROR', message.error.message || 'Codex 调用失败。'));
      } else request.resolve(message.result);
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
      cancelDelay?.();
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
        appInfo: { name: 'skills-manager', version: '0.9.0' },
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

  async function invoke(name, args, timeout) {
    const result = await request('tools/call', { name, arguments: args }, timeout);
    const envelope = result?.structuredContent;
    if (envelope?.ok !== true) {
      throw failure(envelope?.code, envelope?.error || result?.content?.find(item => item.type === 'text')?.text
        || 'Codex 未返回有效的技能管理器响应。');
    }
    return result;
  }

  function waitForService(ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cancelDelay = undefined;
        resolve();
      }, ms);
      cancelDelay = () => {
        clearTimeout(timer);
        cancelDelay = undefined;
        reject(sessionError);
      };
    });
  }

  function disconnected(current, error) {
    if (tornDown || current !== session) return;
    current.failure = error;
    connectionChanged('failed', error);
  }

  async function replaceSession(current, context) {
    if (context.projectPath === undefined) {
      throw failure('PROJECT_UNAVAILABLE', '无法确定原项目，请重新选择项目。');
    }
    const delays = [0, 1000, 3000];
    for (const [index, delay] of delays.entries()) {
      if (tornDown) throw sessionError;
      if (delay) await waitForService(delay);
      let result;
      try {
        result = await invoke('skill_manager_reconnect', context, 5000);
      } catch (error) {
        if (error.code === 'SERVICE_UNAVAILABLE' && index < delays.length - 1) continue;
        throw error;
      }
      if (tornDown) throw sessionError;
      const token = result._meta?.skillManagerSession;
      const projectPath = result.structuredContent.data?.projectPath;
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || token === current.token
          || (context.projectPath === null ? projectPath !== null : typeof projectPath !== 'string' || !projectPath)) {
        throw failure('SESSION_INVALID', '未收到有效的新会话。');
      }
      if (!current.selecting && projectPath !== context.projectPath) {
        throw failure('PROJECT_UNAVAILABLE', '原项目目录已变更，请重新选择项目。');
      }
      if (session !== current) throw new Error('项目已切换，请重试。');
      session = { token, projectPath, projectRoot: context.projectRoot };
      return session;
    }
  }

  function recover(current, selection) {
    // The old session keeps the promise so late failures join the same recovery.
    if (tornDown) return Promise.reject(sessionError);
    if (current.recovery) return current.recovery;
    if (current !== session) return Promise.reject(new Error('项目已切换，请重试。'));
    const context = selection ?? {
      projectPath: current.projectPath,
      ...(current.projectRoot && { projectRoot: current.projectRoot }),
    };
    connectionChanged('connecting');
    const hint = setTimeout(() => connectionChanged('waiting'), 1000);
    current.recovery = replaceSession(current, context).then(restored => {
      connectionChanged('connected');
      return restored;
    }).catch(error => {
      disconnected(current, error);
      throw error;
    }).finally(() => clearTimeout(hint));
    return current.recovery;
  }

  async function perform(current, action, body) {
    if (tornDown) throw sessionError;
    if (current !== session) throw new Error('项目已切换，请重试。');
    const result = await invoke('skill_manager_action', { session: current.token, action, body },
      action === 'pickFolder' ? 300000 : 180000);
    const data = result.structuredContent.data;
    if (action === 'setProject') {
      if (current !== session || current.recovery) throw new Error('连接已变更，请重新选择项目。');
      session = { token: current.token, projectPath: data.projectPath };
    }
    if (action === 'list' && current === session && !current.recovery) {
      if (current.projectPath === undefined) current.projectPath = data.projectPath;
      current.projectRoot = data.projectPath || undefined;
    }
    return data;
  }

  async function call(action, body) {
    await initialize();
    const current = await getSession();
    if (current.failure) {
      if (action === 'pickFolder' && body.purpose === 'project' && current.failure.code === 'PROJECT_UNAVAILABLE') {
        // Allow the user to browse for a replacement without rebinding any pending work.
        const picker = await invoke('skill_manager_reconnect', { projectPath: null }, 5000);
        const token = picker._meta?.skillManagerSession;
        if (!token || current !== session) throw new Error('无法打开项目选择窗口，请直接输入目录。');
        const result = await invoke('skill_manager_action', { session: token, action, body }, 300000);
        return result.structuredContent.data;
      }
      if (action !== 'setProject') throw current.failure;
      const restored = await retryConnection(current, { projectPath: body.projectPath });
      return { projectPath: restored.projectPath };
    }
    if (current.selecting) throw new Error('正在切换项目，请稍候。');
    let error;
    if (!current.recovery) {
      try {
        return await perform(current, action, body);
      } catch (caught) {
        if (!sessionErrors.has(caught.code) && caught.code !== 'SERVICE_UNAVAILABLE') throw caught;
        error = caught;
      }
    }
    const restored = await recover(current);
    // Losing a reply does not prove that a write was rejected before dispatch.
    if (error?.code === 'SERVICE_UNAVAILABLE' && !reads.has(action)) {
      throw failure('RESULT_UNKNOWN', '连接已恢复，操作结果未知。请核对当前状态，未自动重复操作。');
    }
    if (action === 'uninstall') {
      throw failure('CONFIRM_UNINSTALL', '连接已恢复，请核对安装目录后再次确认卸载。');
    }
    try {
      return await perform(restored, action, body);
    } catch (retryError) {
      if (sessionErrors.has(retryError.code) || retryError.code === 'SERVICE_UNAVAILABLE') {
        disconnected(restored, retryError);
      }
      throw retryError;
    }
  }

  function retryConnection(current, selection) {
    if (current.failure) {
      // A late request for the old project must never join an explicit project switch.
      const { token, projectPath, projectRoot } = current;
      session = { token, projectPath, projectRoot, selecting: !!selection };
      return recover(session, selection);
    }
    return recover(current, selection);
  }

  window.skillManagerNative = Object.freeze({
    call,
    onConnectionChange(listener) { connectionChanged = listener; },
    async reconnect() {
      await retryConnection(await getSession());
    },
  });
})();
