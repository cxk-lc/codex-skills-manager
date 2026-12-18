import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import appPackage from '../package.json' with { type: 'json' };
import { createManager, resolveProject } from './manager.mjs';
import { samePath } from './state.mjs';

const toolName = 'open_skill_manager';
const panelActionName = 'skill_manager_action';
const reconnectName = 'skill_manager_reconnect';
const widgetUri = 'ui://skills-manager/panel.html';
const widgetMime = 'text/html;profile=mcp-app';
const loopbackHost = '127.0.0.1';
const widget = { uri: widgetUri, name: '技能管理器', mimeType: widgetMime };
const uiDirectoryUrl = new URL('../ui/', import.meta.url);
const maximumRequestBytes = 64 * 1024;
const panelActions = [
  'list', 'pickFolder', 'setProject', 'search', 'preview', 'install',
  'setStatus', 'checkUpdate', 'update', 'uninstall',
];
const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const assets = {
  '': ['index.html', 'text/html; charset=utf-8'],
  'style.css': ['style.css', 'text/css; charset=utf-8'],
  'app.js': ['app.js', 'text/javascript; charset=utf-8'],
};
const icon = await readFile(new URL('../assets/icon.svg', import.meta.url));
const tool = {
  name: toolName,
  title: '技能管理器',
  description: '显示本机 Skill 管理面板。聊天有项目时可以传入其绝对路径。无法显示内嵌面板时，可打开返回的本机链接。',
  icons: [{ src: 'data:image/svg+xml;base64,' + icon.toString('base64'), mimeType: 'image/svg+xml', sizes: ['any'] }],
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      projectPath: {
        type: 'string',
        description: '当前聊天的项目目录绝对路径。无项目时省略。不要传入插件安装目录。',
      },
    },
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: {
    ui: { resourceUri: widgetUri },
    'openai/ui': { entrypoints: [{ type: 'global' }] },
  },
};
const panelAction = {
  name: panelActionName,
  description: '在已打开的技能管理器面板中执行用户选择的操作。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['session', 'action', 'body'],
    properties: {
      session: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      action: { type: 'string', enum: panelActions },
      body: { type: 'object' },
    },
  },
  _meta: { ui: { visibility: ['app'] } },
};

const reconnectTool = {
  name: reconnectName,
  description: '为当前内嵌面板重新建立会话，校验原项目目录。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['projectPath'],
    properties: {
      projectPath: { type: ['string', 'null'] },
      projectRoot: { type: 'string' },
    },
  },
  _meta: { ui: { visibility: ['app'] } },
};

function httpError(statusCode, message, panelCode) {
  return Object.assign(new Error(message), { statusCode, panelCode });
}

function writeResponse(res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  res.end(body);
}

function sendJson(res, status, value) {
  writeResponse(res, status, 'application/json; charset=utf-8', JSON.stringify(value));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maximumRequestBytes) {
      req.resume();
      throw httpError(413, '请求内容过大。');
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // Treat malformed JSON and values outside the API shape identically.
  }
  throw httpError(400, '请求必须包含有效的 JSON 对象。');
}

async function normalizeProject(projectPath) {
  if (projectPath == null) return null;
  if (typeof projectPath !== 'string' || !isAbsolute(projectPath)) {
    throw new Error('请提供当前项目的绝对目录路径。');
  }
  try {
    const directory = await realpath(projectPath);
    if ((await stat(directory)).isDirectory()) return directory;
  } catch {
    // The requested project is no longer available on disk.
  }
  throw new Error('当前项目目录不存在或无法访问。');
}

async function pickFolder(signal, purpose) {
  if (process.platform !== 'win32') return { path: null };
  const description = {
    project: 'Select the project folder',
    backup: 'Select the folder for Skill backups',
    skill: 'Select a folder containing SKILL.md',
  }[purpose];
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dialog.Description = "' + description + '"',
    '$dialog.ShowNewFolderButton = $' + (purpose === 'backup' ? 'true' : 'false'),
    'try { if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($dialog.SelectedPath) } } finally { $dialog.Dispose() }',
  ].join('\n');
  const { stdout } = await promisify(execFile)('powershell.exe', [
    '-NoLogo', '-NoProfile', '-STA', '-NonInteractive', '-Command', script,
  ], { signal, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 });
  return { path: stdout.trim() || null };
}

export async function startBrowserServer(manager, {
  pickFolderImpl = pickFolder,
  sessionTtlMs = 6 * 60 * 60 * 1000,
  uiDirectory = uiDirectoryUrl,
} = {}) {
  const browserSessions = new Map();
  const appSessions = new Map();
  const pickerLifetime = new AbortController();
  let origin;
  let picking = false;
  let closing;

  function createSession(sessions, projectPath) {
    const now = Date.now();
    for (const [token, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(token);
    }
    if (sessions.size >= 64) sessions.delete(sessions.keys().next().value);
    const token = randomBytes(32).toString('hex');
    sessions.set(token, { projectPath, expiresAt: now + sessionTtlMs });
    return token;
  }

  function requireSession(sessions, token) {
    const session = sessions.get(token);
    if (!session || session.expiresAt <= Date.now()) {
      sessions.delete(token);
      throw httpError(410, '面板会话已过期，请重新打开技能管理器。',
        session ? 'SESSION_EXPIRED' : 'SESSION_NOT_FOUND');
    }
    return session;
  }

  async function dispatch(session, action, body) {
    session.expiresAt = Date.now() + sessionTtlMs;
    if (action === 'setProject') {
      if (!Object.hasOwn(body, 'projectPath')) throw httpError(400, '请提供项目目录。');
      session.projectPath = await normalizeProject(body.projectPath);
      return { projectPath: session.projectPath };
    }
    if (action !== 'pickFolder') {
      return manager.dispatch(action, body, session.projectPath);
    }
    if (picking) throw httpError(409, '已有一个文件夹选择窗口。');
    const purpose = ['backup', 'project'].includes(body.purpose) ? body.purpose : 'skill';
    picking = true;
    try {
      return await pickFolderImpl(pickerLifetime.signal, purpose);
    } finally {
      picking = false;
    }
  }

  async function open(projectPath) {
    const project = await normalizeProject(projectPath);
    const token = createSession(browserSessions, project);
    return { url: origin + '/' + token + '/', projectPath: project };
  }

  async function handleRequest(req, res) {
    if (req.headers.host !== new URL(origin).host) {
      throw httpError(403, '请从技能管理器提供的本机链接打开。');
    }
    const route = /^\/([a-f0-9]{64})\/(.*)$/.exec(req.url?.split('?')[0] ?? '');
    if (!route) throw httpError(404, '请从 Codex 打开技能管理器。');
    const [, token, resource] = route;
    const session = requireSession(browserSessions, token);

    if (req.method === 'GET' && Object.hasOwn(assets, resource)) {
      const [file, type] = assets[resource];
      const data = await readFile(new URL(file, uiDirectory));
      session.expiresAt = Date.now() + sessionTtlMs;
      writeResponse(res, 200, type, data);
      return;
    }

    const endpoint = /^api\/([a-z][a-zA-Z0-9-]{0,63})$/.exec(resource);
    if (!endpoint || req.method !== 'POST') throw httpError(404, '操作不存在。');
    if (req.headers.origin !== origin || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
      throw httpError(403, '请通过技能管理器页面提交操作。');
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw httpError(415, '此操作需要 JSON 请求。');
    }
    const data = await dispatch(session, endpoint[1], await readJson(req));
    sendJson(res, 200, { ok: true, data: data ?? null });
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    handleRequest(req, res).catch((error) => {
      const reportedStatus = error.statusCode ?? error.status;
      const status = Number.isInteger(reportedStatus) && reportedStatus >= 400 && reportedStatus <= 599
        ? reportedStatus : 400;
      if (!res.headersSent) sendJson(res, status, { ok: false, error: error.message || '操作失败。' });
    });
  });

  await new Promise((complete, fail) => {
    server.once('error', fail);
    server.listen(0, loopbackHost, () => {
      server.off('error', fail);
      complete();
    });
  });
  origin = `http://${loopbackHost}:${server.address().port}`;
  return {
    open,
    async openApp(projectPath) {
      const { url, projectPath: project } = await open(projectPath);
      const session = createSession(appSessions, project);
      return { url, projectPath: project, session };
    },
    // Only the host's app-only MCP tool may create a replacement. Never renew an HTTP link.
    async reconnectApp(args) {
      if (!args || typeof args !== 'object' || Array.isArray(args)
          || Object.keys(args).some(key => !['projectPath', 'projectRoot'].includes(key))
          || (args.projectPath !== null && (typeof args.projectPath !== 'string' || !isAbsolute(args.projectPath)))
          || (args.projectRoot !== undefined && (typeof args.projectRoot !== 'string' || !isAbsolute(args.projectRoot)))) {
        throw httpError(400, '请重新选择有效的项目目录。', 'PROJECT_UNAVAILABLE');
      }
      const project = await resolveProject(args.projectPath).catch(() => null);
      if (!project || (args.projectRoot && (!project.root || !samePath(project.root, args.projectRoot)
          || !samePath(project.working, args.projectPath)))) {
        throw httpError(400, '原项目目录不可用或已变更，请重新选择项目。', 'PROJECT_UNAVAILABLE');
      }
      if (closing) throw httpError(503, '技能管理服务正在关闭。', 'SERVICE_UNAVAILABLE');
      return { projectPath: project.working, session: createSession(appSessions, project.working) };
    },
    performAppAction({ session: token, action, body }) {
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
        throw httpError(400, '面板请求无效。', 'SESSION_INVALID');
      }
      if (!panelActions.includes(action) || !body || typeof body !== 'object' || Array.isArray(body)) {
        throw httpError(400, '面板请求无效。');
      }
      if (Buffer.byteLength(JSON.stringify(body)) > maximumRequestBytes) {
        throw httpError(413, '请求内容过大。');
      }
      return dispatch(requireSession(appSessions, token), action, body);
    },
    close() {
      closing ??= (async () => {
        browserSessions.clear();
        appSessions.clear();
        pickerLifetime.abort();
        await new Promise((complete) => server.close(complete));
        await manager.close?.();
      })();
      return closing;
    },
  };
}

async function readPanelResource() {
  const [html, css, bridge, app] = await Promise.all(
    ['index.html', 'style.css', 'native-bridge.js', 'app.js']
      .map((asset) => readFile(new URL(asset, uiDirectoryUrl), 'utf8')),
  );
  const stylesheet = '<link rel="stylesheet" href="style.css">';
  const entry = '<script type="module" src="app.js"></script>';
  if (!html.includes(stylesheet) || !html.includes(entry)) throw new Error('找不到面板的样式或入口脚本。');
  const escapeScript = (source) => source.replace(/<\/script/gi, '<\\/script');
  return html
    .replace(stylesheet, () => '<style>' + css.replace(/<\/style/gi, '<\\/style') + '</style>')
    .replace(entry, () => '<script>' + escapeScript(bridge) + '</script>\n<script type="module">' + escapeScript(app) + '</script>');
}

async function handleMcp(method, params, browser) {
  switch (method) {
    case 'initialize': {
      const protocolVersion = protocolVersions.includes(params.protocolVersion)
        ? params.protocolVersion : protocolVersions[0];
      return {
        protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'skills-manager', version: appPackage.version },
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: [tool, panelAction, reconnectTool] };
    case 'resources/list':
      return { resources: [widget] };
    case 'resources/templates/list':
      return { resourceTemplates: [] };
    case 'resources/read':
      if (params.uri !== widgetUri) throw httpError(-32002, 'Resource not found.');
      return { contents: [{ ...widget, text: await readPanelResource(), _meta: { ui: { prefersBorder: false } } }] };
    case 'tools/call': {
      if (params.name === panelActionName || params.name === reconnectName) {
        try {
          if (params.name === reconnectName) {
            const { session, projectPath } = await browser.reconnectApp(params.arguments);
            return {
              content: [], structuredContent: { ok: true, data: { projectPath } },
              _meta: { skillManagerSession: session },
            };
          }
          const data = await browser.performAppAction(params.arguments ?? {});
          return { content: [], structuredContent: { ok: true, data: data ?? null } };
        } catch (error) {
          return { content: [], structuredContent: { ok: false, code: error.panelCode, error: error.message || '操作失败。' } };
        }
      }
      if (params.name !== toolName) throw httpError(-32602, 'Unknown tool.');
      try {
        const args = params.arguments ?? {};
        if (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some((key) => key !== 'projectPath')) {
          throw new Error('只接受可选参数 projectPath。');
        }
        const { session, ...opened } = await browser.openApp(args.projectPath);
        return {
          content: [{ type: 'text', text: `[打开 Codex 技能管理器](${opened.url})\n项目目录：${opened.projectPath ?? '仅个人技能'}。可以在 Codex 内置浏览器或本机浏览器打开。` }],
          structuredContent: opened,
          _meta: { skillManagerSession: session },
        };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    }
    default:
      throw httpError(-32601, 'Method not found.');
  }
}

function startMcp(browser) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  function reply(payload) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  }
  lines.on('line', async (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      reply({ id: null, error: { code: -32700, message: 'Invalid JSON.' } });
      return;
    }
    if (request?.jsonrpc !== '2.0' || typeof request?.method !== 'string') {
      reply({ id: request?.id ?? null, error: { code: -32600, message: 'Invalid request.' } });
      return;
    }
    if (!Object.hasOwn(request, 'id')) return;
    try {
      reply({ id: request.id, result: await handleMcp(request.method, request.params ?? {}, browser) });
    } catch (error) {
      reply({ id: request.id, error: { code: error.statusCode ?? -32603, message: error.message } });
    }
  });
  lines.once('close', () => {
    browser.close().catch((error) => console.error(error.message));
  });
}

async function main() {
  const [mode, projectPath, ...extra] = process.argv.slice(2);
  if (extra.length || (mode && mode !== '--standalone')) {
    throw new Error('用法：node server/main.mjs [--standalone [项目的绝对目录]]');
  }
  const browser = await startBrowserServer(await createManager());
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, async () => {
      try {
        await browser.close();
      } finally {
        process.exit(code);
      }
    });
  }
  if (mode === '--standalone') {
    try {
      const { url } = await browser.open(projectPath);
      console.log(url);
    } catch (error) {
      await browser.close();
      throw error;
    }
  } else {
    startMcp(browser);
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
