import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseDocument } from 'yaml';
import yauzl from 'yauzl';

const stagePrefix = 'codex-skill-source-';
const maxEntries = 15_000;
const maxDownload = 64 * 1024 * 1024;
const maxExtracted = 160 * 1024 * 1024;
const maxSkillMd = 1024 * 1024;
const remoteDeadline = 25_000;
const hubOrigin = 'https://api.skillhub.cn';
const hubHosts = new Set(['skillhub.cn', 'www.skillhub.cn', 'api.skillhub.cn', 'skillhub.cloud.tencent.com']);
const hubPart = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;
const githubHosts = new Set(['github.com', 'www.github.com']);
const githubOwner = /^[a-z0-9-]{1,39}$/i;
const githubRepo = /^[a-z0-9_.-]{1,100}$/i;
const githubShorthand = /^(?<owner>[a-z0-9-]{1,39})\/(?<repo>[a-z0-9_.-]{1,100})\/?$/i;
const vcsNames = new Set(['.git', '.hg', '.svn']);

function ensurePortableName(name) {
  const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
  if (!name || name === '.' || name === '..' || /[<>:"/\\|?*\u0000-\u001f]/u.test(name)
      || /[ .]$/.test(name) || name.length > 255 || reserved.test(name)) {
    throw new Error('来源含无法安全写入 Windows 的文件或目录名。');
  }
}

function splitPath(value) {
  if (value.length > 2048) throw new Error('来源的路径过长。');
  const parts = value.split('/');
  if (parts.length > 80) throw new Error('来源的目录层级过多。');
  parts.forEach(ensurePortableName);
  return parts;
}

function publicUrl(input, hosts) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error('请输入有效的 HTTPS 链接。');
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !hosts.has(url.hostname)) {
    throw new Error('只支持指定来源站点的 HTTPS 链接。');
  }
  return url;
}

function validRemotePath(url, allowedHost) {
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && allowedHost(url.hostname);
}

function sourceError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function requestError(site, signal, error, readingBody) {
  if (signal.reason?.name === 'TimeoutError' || error?.name === 'TimeoutError'
      || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(error?.cause?.code)) {
    return sourceError('SOURCE_TIMEOUT', site + '超时，请检查网络后重试。', error);
  }
  return new Error(site + (readingBody ? ' 下载中断' : ' 请求失败') + '，请检查网络后重试。', { cause: error });
}

async function fetchBytes(input, { site, limit, accept, allowHost, headers = {}, parentSignal }) {
  const deadline = AbortSignal.timeout(remoteDeadline);
  const signal = parentSignal ? AbortSignal.any([deadline, parentSignal]) : deadline;
  let url = new URL(input);
  for (let redirects = 0; redirects < 5; redirects++) {
    if (!validRemotePath(url, allowHost)) throw new Error(site + ' 返回了非预期的下载地址。');
    const response = await fetch(url, { redirect: 'manual', signal, headers: { ...headers, Accept: accept } }).catch(error => {
      throw requestError(site, signal, error, false);
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const redirect = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!redirect) throw new Error(site + ' 重定向缺少下载地址。');
      if (url.origin !== new URL(redirect, url).origin) headers = {};
      url = new URL(redirect, url);
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      const rateLimited = response.status === 429 || (response.status === 403
        && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')));
      throw new Error(site + ' 请求失败（HTTP ' + response.status + '）。'
        + (rateLimited ? ' 请求频率达到上限，请稍后重试。' : ''));
    }
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body.cancel().catch(() => {});
      throw sourceError('SOURCE_TOO_LARGE', site + ' 返回的数据超过大小限制。');
    }
    const chunks = [];
    let length = 0;
    try {
      for await (const chunk of response.body) {
        length += chunk.byteLength;
        if (length > limit) throw sourceError('SOURCE_TOO_LARGE', site + ' 返回的数据超过大小限制。');
        chunks.push(chunk);
      }
    } catch (error) {
      if (error?.code === 'SOURCE_TOO_LARGE') throw error;
      throw requestError(site, signal, error, true);
    }
    return Buffer.concat(chunks, length);
  }
  throw new Error(site + ' 下载重定向次数过多。');
}

export async function searchGitHub(query, page = 1) {
  const pageSize = 20;
  const maxPages = 1000 / pageSize;
  if (typeof query !== 'string' || !query.trim() || query.length > 200
      || !Number.isInteger(page) || page < 1 || page > maxPages) {
    throw new Error('GitHub 搜索参数无效。请输入仓库名称。');
  }
  const terms = query.trim().split(/\s+/u);
  if (terms.some(term => !/^[\p{L}\p{M}\p{N}_.-]+$/u.test(term))) {
    throw new Error('GitHub 搜索接受仓库名称关键词。仓库链接或 owner/repo 可直接预览。');
  }
  const keyword = terms.map(term => /^-|^(?:AND|OR|NOT)$/i.test(term) ? '"' + term + '"' : term).join(' ');
  const url = new URL('https://api.github.com/search/repositories');
  url.searchParams.set('q', keyword + ' in:name is:public');
  url.searchParams.set('per_page', pageSize);
  url.searchParams.set('page', page);
  const bytes = await fetchBytes(url, {
    site: 'GitHub 仓库搜索',
    limit: 4 * 1024 * 1024,
    accept: 'application/vnd.github+json',
    headers: { 'User-Agent': 'Codex-Skill-Manager', 'X-GitHub-Api-Version': '2022-11-28' },
    allowHost: host => host === 'api.github.com',
  });
  let result;
  try {
    result = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Error('GitHub 仓库搜索返回了无法读取的响应。', { cause: error });
  }
  if (!Array.isArray(result?.items) || !Number.isInteger(result.total_count) || result.total_count < 0) {
    throw new Error('GitHub 仓库搜索返回了无法读取的结果。');
  }
  const items = result.items.flatMap(item => {
    const location = typeof item?.full_name === 'string' ? githubShorthand.exec(item.full_name) : null;
    const { owner, repo } = location?.groups ?? {};
    if (item?.private !== false || (item.visibility && item.visibility !== 'public') || !validGitHubRepository(owner, repo)) return [];
    return [{
      name: owner + '/' + repo,
      input: 'https://github.com/' + owner + '/' + repo,
      description: typeof item.description === 'string' ? item.description : '',
      publisher: owner,
    }];
  });
  return { items, page, hasMore: page < maxPages && result.total_count > page * pageSize };
}

function hubUrl(relative, params = {}) {
  const url = new URL(relative, hubOrigin);
  for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
  return url;
}

function hubHeaders() {
  const key = process.env.SKILLHUB_API_KEY?.trim();
  return key ? { 'X-API-Key': key } : {};
}

async function hubJson(url) {
  const bytes = await fetchBytes(url, {
    site: 'SkillHub',
    limit: 4 * 1024 * 1024,
    accept: 'application/json',
    headers: hubHeaders(),
    allowHost: host => host === 'api.skillhub.cn',
  });
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Error('SkillHub 返回了无法读取的响应。', { cause: error });
  }
}

function hubIdentity(input) {
  let parts;
  if (input.includes('://')) {
    const url = publicUrl(input, hubHosts);
    parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] === 'skills') parts.shift();
    const namespace = url.searchParams.get('namespace');
    if (namespace && parts.length === 1) parts.unshift(namespace);
  } else {
    parts = input.split('/');
  }
  if (parts.length === 2) parts[0] = parts[0].replace(/^@/, '');
  if (![1, 2].includes(parts.length) || parts.some(part => !hubPart.test(part))) {
    throw new Error('请输入 SkillHub 技能详情链接、slug 或 @发布者/slug。');
  }
  const [slug, publisher] = parts.reverse();
  return { slug, publisher, input: publisher ? '@' + publisher + '/' + slug : slug };
}

export async function searchHub(query, page = 1) {
  if (typeof query !== 'string' || query.length > 250 || !Number.isInteger(page) || page < 1 || page > 500) {
    throw new Error('SkillHub 搜索参数无效。');
  }
  const keyword = query.trim();
  const pageSize = 20;
  const response = await hubJson(hubUrl('/api/skills', {
    keyword, page, pageSize, sortBy: keyword ? 'score' : 'downloads',
  }));
  if (response.code !== 0 || !Array.isArray(response.data?.skills)) {
    throw new Error('SkillHub 搜索返回了无法读取的结果。');
  }
  const { skills, total } = response.data;
  const items = skills.flatMap(item => {
    const slug = item.namespace?.publicSlug ?? item.slug;
    const publisher = item.namespace?.handle ?? item.ownerName;
    if (!hubPart.test(slug ?? '') || (publisher && !hubPart.test(publisher))) return [];
    return [{
      name: item.name || slug,
      description: item.description_zh || item.description || '',
      version: item.version || null,
      input: publisher ? '@' + publisher + '/' + slug : slug,
      publisher: publisher || null,
    }];
  });
  return { items, page, hasMore: Number.isFinite(total) ? total > page * pageSize : skills.length === pageSize };
}

async function fetchHub(input, requestedVersion) {
  const identity = hubIdentity(input);
  const details = await hubJson(hubUrl('/api/v1/skills/' + encodeURIComponent(identity.slug), {
    namespace: identity.publisher,
  }));
  const canonicalName = details.namespace?.canonicalName;
  const canonical = hubIdentity(canonicalName || identity.input);
  if (canonical.slug.toLowerCase() !== identity.slug.toLowerCase()
      || (identity.publisher && canonical.publisher?.toLowerCase() !== identity.publisher.toLowerCase())) {
    throw new Error('SkillHub 返回了不同发布者的技能，请使用发布者和 slug 核对来源。');
  }
  const version = requestedVersion || details.latestVersion?.version;
  if (typeof version !== 'string' || !/^[a-z0-9][a-z0-9.+_-]{0,100}$/i.test(version)) {
    throw new Error('SkillHub 未提供可下载的版本。');
  }
  const zip = await fetchBytes(hubUrl('/api/v1/download', { slug: canonical.input, version }), {
    site: 'SkillHub',
    limit: maxDownload,
    accept: 'application/zip',
    headers: hubHeaders(),
    allowHost: host => host === 'api.skillhub.cn'
      || /^skillhub-\d+\.cos(?:\.[a-z0-9-]+)+\.myqcloud\.com$/.test(host),
  });
  return { zip, input: canonical.input, version, revision: canonical.input + '@' + version };
}

function validGitHubRepository(owner, repo) {
  return githubOwner.test(owner ?? '') && githubRepo.test(repo ?? '') && repo !== '.' && repo !== '..';
}

function githubLocation(input) {
  const shorthand = githubShorthand.exec(input);
  const url = publicUrl(shorthand ? 'https://github.com/' + input : input, githubHosts);
  const [owner, repoWithSuffix, view, ...location] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const repo = repoWithSuffix?.replace(/\.git$/i, '');
  if (!validGitHubRepository(owner, repo) || (view && (!['tree', 'blob'].includes(view) || !location.length))) {
    throw new Error('请输入 owner/repo，或 GitHub 仓库、目录或 SKILL.md 的 HTTPS 链接。');
  }
  location.forEach(component => splitPath(component));
  if (view === 'blob' && location.at(-1) !== 'SKILL.md') {
    throw new Error('GitHub 文件链接必须指向 SKILL.md。');
  }
  const base = 'https://github.com/' + owner + '/' + repo;
  return { owner, repo, base, view, location };
}

async function runGit(args, cwd) {
  return new Promise((resolve, reject) => {
    childProcess.execFile('git', [
      '-c', 'credential.helper=', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
      '-c', 'core.hooksPath=/dev/null', '--literal-pathspecs', ...args,
    ], {
      cwd, timeout: remoteDeadline, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function gitHubGitError(error, phase) {
  if (error.code === 'ENOENT') return new Error('GitHub 安装需要 Git for Windows，并将 git 加入 PATH。', { cause: error });
  if (error.killed) {
    return new Error('GitHub ' + phase + '超时，请检查网络后重试，或使用具体 Skill 目录链接。', { cause: error });
  }
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return new Error('GitHub ' + phase + '返回的目录信息过多，请使用具体 Skill 目录链接。', { cause: error });
  }
  return new Error('无法从 GitHub ' + phase + '。请检查网络并确认仓库为公开。', { cause: error });
}

async function resolveGitHub(info) {
  const { base, view, location } = info;
  const pinned = /^[a-f0-9]{40}$/i.test(location[0] ?? '');
  if (pinned) return { sha: location[0], ref: location[0], subtree: location.slice(1) };
  const prefixCount = location[0]?.includes('/') ? 1 : location.length - Number(view === 'blob');
  const prefixes = view ? Array.from({ length: prefixCount }, (_, index) => (
    location.slice(0, index + 1).join('/')
  )).filter(ref => !/[~^[\s]/u.test(ref)) : [];
  const lookups = view ? prefixes.flatMap(ref => ['refs/heads/' + ref, 'refs/tags/' + ref, 'refs/tags/' + ref + '^{}']) : ['HEAD'];
  if (!lookups.length || lookups.length > 240) throw new Error('GitHub 分支或标签地址无效。');
  let stdout;
  try {
    stdout = await runGit(['ls-remote', '--symref', base + '.git', ...lookups], tmpdir());
  } catch (error) {
    throw gitHubGitError(error, '读取仓库版本');
  }
  const refs = new Map(stdout.split(/\r?\n/).flatMap(line => {
    const [sha, ref] = line.split('\t');
    return /^[a-f0-9]{40}$/i.test(sha) && ref ? [[ref, sha]] : [];
  }));
  if (!view && refs.has('HEAD')) return { sha: refs.get('HEAD'), ref: null, subtree: [] };
  for (const ref of prefixes.reverse()) {
    const sha = refs.get('refs/heads/' + ref) || refs.get('refs/tags/' + ref + '^{}') || refs.get('refs/tags/' + ref);
    if (sha) return { sha, ref, subtree: ref === location[0] ? location.slice(1) : location.slice(ref.split('/').length) };
  }
  throw new Error('GitHub 中找不到指定的分支、标签或提交。');
}

async function prepareGitHub(input, key, stage) {
  const info = githubLocation(input);
  const { sha, ref, subtree } = await resolveGitHub(info);
  if (subtree.some(part => part.includes('/'))) throw new Error('GitHub 文件夹链接的目录有误。');
  const selected = info.view === 'blob' ? subtree.slice(0, -1) : subtree;
  const root = 'https://codeload.github.com/' + info.owner + '/' + info.repo + '/zip/' + sha;
  let base;
  try {
    const zip = await fetchBytes(root, {
      site: 'GitHub 仓库归档', limit: maxDownload, accept: 'application/zip', allowHost: host => host === 'codeload.github.com',
    });
    const archive = path.join(stage, 'archive');
    await mkdir(archive);
    await extractZip(zip, archive);
    const entries = await readdir(archive, { withFileTypes: true });
    if (entries.length !== 1 || !entries[0].isDirectory()) throw new Error('GitHub 压缩包缺少仓库根目录。');
    base = path.join(archive, entries[0].name);
  } catch (error) {
    if (!['SOURCE_TIMEOUT', 'SOURCE_TOO_LARGE'].includes(error?.code)) throw error;
    base = await stageGitHubSkills(info, sha, selected, key, stage);
  }
  const canonical = ref ? info.base + '/' + info.view + '/' + [ref, ...subtree].map(encodeURIComponent).join('/') : info.base;
  return { base, input: canonical, revision: sha, subtree: selected };
}

const inDirectory = (entry, directory) => !directory || entry === directory || entry.startsWith(directory + '/');

async function stageGitHubSkills(info, sha, subtree, key, stage) {
  const directory = subtree.join('/');
  const hasKey = key !== undefined && key !== null && key !== '';
  const selected = hasKey ? (key === '.' ? '' : splitPath(key).join('/')) : directory;
  if (!inDirectory(selected, directory)) throw new Error('所选技能超出源目录。');

  const metadata = path.join(stage, 'git-metadata');
  await mkdir(metadata);
  let tree;
  try {
    await runGit(['init', '--bare', '--template='], metadata);
    await runGit(['fetch', '--no-auto-maintenance', '--no-tags', '--depth=1', '--filter=blob:none', info.base + '.git', sha], metadata);
    tree = await runGit(['ls-tree', '-r', '-z', '--full-tree', sha, '--', ...(selected ? [selected] : [])], metadata);
  } catch (error) {
    throw gitHubGitError(error, '读取技能目录');
  }

  const entries = tree.split('\0').filter(Boolean).map(line => {
    const delimiter = line.indexOf('\t');
    const [mode, type, oid] = line.slice(0, delimiter).split(' ');
    return { mode, type, oid, relative: line.slice(delimiter + 1) };
  });
  const directories = entries.filter(entry => entry.relative === 'SKILL.md' || entry.relative.endsWith('/SKILL.md'))
    .map(entry => entry.relative.slice(0, -'SKILL.md'.length).replace(/\/$/, ''))
    .filter(candidate => inDirectory(candidate, selected) && (!hasKey || candidate === selected))
    .sort((first, second) => first.length - second.length);
  const roots = [];
  for (const candidate of directories) {
    if (!roots.some(root => inDirectory(candidate, root))) roots.push(candidate);
    if (roots.length > 100) throw new Error('来源包含过多技能，请提供更具体的目录。');
  }
  if (!roots.length) throw new Error(hasKey ? '所选技能在源版本中已不存在。' : '所选来源没有找到 SKILL.md。');

  const seenPaths = new Map();
  const entriesToDownload = entries.filter(entry => roots.some(root => inDirectory(entry.relative, root)))
    .flatMap(entry => {
      const parts = splitPath(entry.relative);
      if (parts.some(part => vcsNames.has(part.toLowerCase()))) return [];
      if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) {
        throw new Error('GitHub 技能目录包含符号链接或不支持的文件类型。');
      }
      recordPortablePath(parts, false, seenPaths);
      return [{ ...entry, parts }];
    });
  if (entriesToDownload.length > maxEntries) throw new Error('技能文件过多，请提供更具体的目录。');

  const output = path.join(stage, 'github-skills');
  await mkdir(output);
  const controller = new AbortController();
  const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(remoteDeadline)]);
  const stats = { count: 0, bytes: 0 };
  let next = 0;
  let failure;
  async function downloadFiles() {
    try {
      while (!deadline.aborted && next < entriesToDownload.length) {
        const entry = entriesToDownload[next++];
        const url = ['https://raw.githubusercontent.com', info.owner, info.repo, sha, ...entry.parts.map(encodeURIComponent)].join('/');
        const bytes = await fetchBytes(url, {
          site: 'GitHub 技能文件下载',
          limit: entry.parts.at(-1) === 'SKILL.md' ? maxSkillMd : maxDownload,
          accept: 'application/octet-stream',
          allowHost: host => host === 'raw.githubusercontent.com',
          parentSignal: deadline,
        });
        enforceSize(stats, bytes.length);
        const actualOid = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
        if (actualOid !== entry.oid) throw new Error('GitHub 技能文件与锁定的提交不一致，请使用实际的 Skill 目录链接后重试。');
        const target = path.join(output, ...entry.parts);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, bytes, { flag: 'wx' });
      }
    } catch (error) {
      if (!failure) {
        failure = error;
        controller.abort();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, entriesToDownload.length) }, downloadFiles));
  if (failure) throw failure;
  if (deadline.aborted) throw new Error('GitHub 技能文件下载超时，请检查网络后重试，或使用具体 Skill 目录链接。');
  return output;
}

function enforceSize(stats, size = 0) {
  stats.count++;
  stats.bytes += size;
  if (stats.count > maxEntries || stats.bytes > maxExtracted) {
    throw sourceError('SOURCE_TOO_LARGE', '来源文件过多或解包后超过大小限制。');
  }
}

function recordPortablePath(parts, directory, seenPaths) {
  for (let index = 0; index < parts.length; index++) {
    const relative = parts.slice(0, index + 1).join('/');
    const folded = relative.normalize('NFC').toLowerCase();
    const prior = seenPaths.get(folded);
    const isDir = directory || index < parts.length - 1;
    if (prior && (prior.relative !== relative || !prior.isDir || !isDir)) {
      throw new Error('来源包含重名或大小写冲突的路径。');
    }
    seenPaths.set(folded, { relative, isDir });
  }
}

async function extractZip(buffer, destination) {
  const zip = await yauzl.fromBufferPromise(buffer, { strictFileNames: true });
  const stats = { count: 0, bytes: 0 };
  const seenPaths = new Map();
  try {
    for await (const entry of zip.eachEntry()) {
      enforceSize(stats, entry.uncompressedSize);
      const directory = entry.fileName.endsWith('/');
      const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
      if ((mode !== 0 && mode !== (directory ? 0x4000 : 0x8000))
          || (entry.externalFileAttributes & 0x0400)) {
        throw new Error('压缩包包含符号链接或不支持的文件类型。');
      }
      const parts = splitPath(directory ? entry.fileName.slice(0, -1) : entry.fileName);
      if (parts.some(part => vcsNames.has(part.toLowerCase()))) continue;
      recordPortablePath(parts, directory, seenPaths);
      const target = path.join(destination, ...parts);
      await mkdir(directory ? target : path.dirname(target), { recursive: true });
      if (!directory) await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(target, { flags: 'wx' }));
    }
  } finally {
    zip.close();
  }
}

async function snapshotFolder(input, target, stats) {
  const info = await lstat(input).catch(error => {
    if (error.code === 'ENOENT') throw new Error('找不到所选的本地文件夹。', { cause: error });
    throw error;
  });
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('请选择实际文件夹，其中不能包含符号链接。');
  for (const name of await readdir(input)) {
    if (vcsNames.has(name.toLowerCase())) continue;
    ensurePortableName(name);
    const from = path.join(input, name);
    const to = path.join(target, name);
    const entry = await lstat(from);
    if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) {
      throw new Error('本地文件夹包含符号链接或不支持的文件类型。');
    }
    enforceSize(stats, entry.isFile() ? entry.size : 0);
    if (entry.isDirectory()) {
      await mkdir(to);
      await snapshotFolder(from, to, stats);
    } else {
      await copyFile(from, to);
    }
  }
}

async function fingerprint(root) {
  const hash = createHash('sha256');
  async function scan(directory, segments) {
    const entries = await readdir(directory);
    for (const name of entries.sort()) {
      const absolute = path.join(directory, name);
      const relative = [...segments, name];
      const entry = await lstat(absolute);
      if (entry.isDirectory()) {
        hash.update(JSON.stringify(['dir', relative]));
        await scan(absolute, relative);
      } else {
        const contents = await readFile(absolute);
        hash.update(JSON.stringify(['file', relative, contents.length]));
        hash.update(contents);
      }
    }
  }
  await scan(root, []);
  return hash.digest('hex');
}

async function skillMetadata(directory) {
  const file = path.join(directory, 'SKILL.md');
  if ((await lstat(file)).size > maxSkillMd) throw new Error('SKILL.md 超过大小限制。');
  const contents = await readFile(file, 'utf8');
  const frontMatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(contents);
  if (!frontMatter) throw new Error('SKILL.md 缺少有效的 YAML 元数据。');
  const doc = parseDocument(frontMatter[1], { strict: true, prettyErrors: false });
  const name = doc.get('name');
  const description = doc.get('description');
  if (doc.errors.length || typeof name !== 'string' || typeof description !== 'string' || !name.trim() || !description.trim()) {
    throw new Error('SKILL.md 必须声明有效的 name 和 description。');
  }
  ensurePortableName(name);
  const version = doc.getIn(['metadata', 'version'], true) ?? doc.get('version', true);
  const declaredVersion = typeof version?.value === 'string' ? version.value
    : typeof version?.value === 'number' ? version.source || String(version.value) : null;
  return { name, description: description.trim(), declaredVersion };
}

async function findSkills(base, selectedRoot, selectedKey, kind) {
  if (selectedKey !== undefined && selectedKey !== null && selectedKey !== '') {
    const subpath = selectedKey === '.' ? [] : splitPath(selectedKey);
    const directory = path.join(base, ...subpath);
    const relative = path.relative(selectedRoot, directory);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error('所选技能超出源目录。');
    }
    if (!(await lstat(path.join(directory, 'SKILL.md')).catch(() => null))?.isFile()) {
      throw new Error('所选技能在源版本中已不存在。');
    }
    return [directory];
  }
  const found = [];
  async function walk(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.some(entry => entry.isFile() && entry.name === 'SKILL.md')) {
      found.push(directory);
      return;
    }
    for (const entry of entries) if (entry.isDirectory()) await walk(path.join(directory, entry.name));
  }
  if ((await lstat(selectedRoot).catch(() => null))?.isDirectory()) await walk(selectedRoot);
  if (!found.length) throw new Error('所选来源没有找到 SKILL.md。');
  if (found.length > 100) throw new Error('来源包含过多技能，请提供更具体的目录。');
  if (kind === 'skillhub' && found.length !== 1) throw new Error('SkillHub 压缩包应包含一个技能。');
  return found;
}

export async function prepareSource(source) {
  if (!source || !['github', 'skillhub', 'local'].includes(source.kind)
      || typeof source.input !== 'string' || !source.input.trim() || source.input.length > 8192
      || (source.key !== undefined && source.key !== null && typeof source.key !== 'string')) {
    throw new Error('请选择有效的技能来源。');
  }
  const { kind, version, key } = source;
  let input = source.input.trim();
  const tempRoot = path.resolve(tmpdir());
  const stage = await mkdtemp(path.join(tempRoot, stagePrefix));
  const dispose = async () => {
    if (path.dirname(stage) !== tempRoot || !path.basename(stage).startsWith(stagePrefix)) {
      throw new Error('暂存路径无效。');
    }
    await rm(stage, { recursive: true, force: true });
  };
  try {
    let remote = {};
    let base = stage;
    if (kind === 'local') {
      if (!path.isAbsolute(input)) throw new Error('请输入本地文件夹的绝对路径。');
      input = path.normalize(input);
      const realSource = await realpath(input).catch(error => {
        if (error.code === 'ENOENT') throw new Error('找不到所选的本地文件夹。', { cause: error });
        throw error;
      });
      const stagePath = path.relative(realSource, await realpath(stage));
      if (!stagePath || (stagePath !== '..' && !stagePath.startsWith('..' + path.sep) && !path.isAbsolute(stagePath))) {
        throw new Error('本地来源不能包含暂存目录，请选择具体的技能文件夹。');
      }
      await snapshotFolder(input, stage, { count: 0, bytes: 0 });
    } else if (kind === 'github') {
      remote = await prepareGitHub(input, key, stage);
      input = remote.input;
      base = remote.base;
    } else {
      remote = await fetchHub(input, version);
      input = remote.input;
      await extractZip(remote.zip, stage);
    }
    const selectedRoot = path.join(base, ...(remote.subtree ?? []));
    const directories = await findSkills(base, selectedRoot, kind === 'skillhub' ? null : key, kind);
    const candidates = [];
    const invalid = [];
    for (const root of directories.sort()) {
      const resolvedKey = kind === 'skillhub' ? '.' : path.relative(base, root).split(path.sep).join('/') || '.';
      try {
        const metadata = await skillMetadata(root);
        candidates.push({
          ...metadata,
          key: resolvedKey,
          version: remote.version ?? metadata.declaredVersion,
          revision: remote.revision ?? await fingerprint(root),
          root,
          source: { kind, input, key: resolvedKey },
        });
      } catch (error) {
        if (directories.length === 1 || key) throw error;
        invalid.push(resolvedKey);
      }
    }
    if (!candidates.length) throw new Error('来源中未找到元数据有效的技能。');
    return { candidates, invalid, dispose };
  } catch (error) {
    await dispose().catch(() => {});
    throw error;
  }
}
