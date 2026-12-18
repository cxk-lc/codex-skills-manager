import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { prepareSource, searchGitHub, searchHub } from './sources.mjs';
import {
  applySkillRule, assertNoLinks, atomicWrite, configRules, createLock, defaultLocations,
  isImplicit, optionalText, overridePolicy, pathExists, policyFilename, readSkillHeader, samePath,
  removeSkillRule, skillEnabled,
} from './state.mjs';

const statuses = new Set(['auto', 'manual', 'disabled']);
const cacheLifetime = 15 * 60 * 1000;
const keyFor = (value) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);

function isBelow(root, folder) {
  const relative = path.relative(root, folder);
  return Boolean(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function resolveCodexHome(folder) {
  try {
    return realpathSync.native(folder);
  } catch (error) {
    // A new profile may not have a Codex directory until its first install.
    if (error.code === 'ENOENT') return path.resolve(folder);
    throw error;
  }
}

function defaultBackupRoot(root) {
  return path.join(path.dirname(root), '.skills-manager-backups');
}

async function resolveBackupRoot(requested, resolveAlias) {
  const value = typeof requested === 'string' ? requested.trim() : '';
  const windows = process.platform === 'win32';
  if (!value || !path.isAbsolute(value) || value.includes('\0') || (windows && !/^[a-z]:[\\/]/i.test(value))) {
    throw new Error('请输入本机备份文件夹的绝对路径。');
  }
  const absolute = resolveAlias(path.resolve(value));
  const { root } = path.parse(absolute);
  const segments = absolute.slice(root.length).split(path.sep).filter(Boolean);
  if (windows && segments.some(segment => /[ .]$|[<>:"|?*\u0000-\u001f]|^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(segment))) {
    throw new Error('备份文件夹路径包含 Windows 不支持的名称。');
  }
  await assertNoLinks(absolute);
  const missing = [];
  for (let current = absolute; ; current = path.dirname(current)) {
    const stat = await fs.lstat(current).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (stat) {
      if (!stat.isDirectory()) throw new Error('备份位置必须是文件夹。');
      return path.join(await fs.realpath(current), ...missing);
    }
    if (path.dirname(current) === current) throw new Error('无法访问备份路径所在的驱动器。');
    missing.unshift(path.basename(current));
  }
}

async function removeUninstallArtifacts(folder, parent) {
  if (!samePath(path.dirname(folder), parent)) throw new Error('无法确认卸载临时目录。');
  await assertNoLinks(folder);
  await fs.rm(folder, { recursive: true, force: true, maxRetries: 2 });
}

export async function resolveProject(requested) {
  if (!requested) return { root: null, working: null };
  if (!path.isAbsolute(requested)) throw new Error('请输入当前项目的绝对路径。');
  const working = await fs.realpath(requested);
  if (!(await fs.stat(working)).isDirectory()) throw new Error('当前项目必须是文件夹。');
  let root = working;
  for (let current = working; ; current = path.dirname(current)) {
    if (await pathExists(path.join(current, '.git'))) {
      root = current;
      break;
    }
    if (path.dirname(current) === current) break;
  }
  return { root, working };
}

async function dirs(folder) {
  try {
    return await fs.readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
}

async function scan(root, scope, writable, depth = 0) {
  if (depth > 8) return [];
  const entries = await dirs(root);
  if (entries.some((entry) => entry.isFile() && entry.name === 'SKILL.md')) {
    return [{ folder: root, scope, writable }];
  }
  const nested = entries.filter((entry) => {
    return (entry.isDirectory() || (writable && entry.isSymbolicLink()))
      && !entry.name.startsWith('.') && entry.name !== 'node_modules';
  });
  const collected = [];
  for (const entry of nested) {
    const folder = path.join(root, entry.name);
    // A linked skill directory can be discovered by Codex. It is displayed read-only here
    // so changes never unexpectedly write to the template or a second installation.
    if (entry.isSymbolicLink()) {
      const filename = path.join(folder, 'SKILL.md');
      if ((await fs.stat(filename).catch(() => null))?.isFile()) {
        collected.push({ folder, scope, writable: false });
      }
    } else {
      collected.push(...await scan(folder, scope, writable, depth + 1));
    }
  }
  return collected;
}

async function pluginSkills(codexHome) {
  const root = path.join(codexHome, 'plugins', 'cache');
  const found = [];
  for (const market of await dirs(root)) {
    if (!market.isDirectory()) continue;
    const marketDir = path.join(root, market.name);
    for (const plugin of await dirs(marketDir)) {
      if (!plugin.isDirectory()) continue;
      const pluginDir = path.join(marketDir, plugin.name);
      const versions = [];
      for (const version of await dirs(pluginDir)) {
        if (!version.isDirectory() || version.name.startsWith('.')) continue;
        const folder = path.join(pluginDir, version.name);
        const info = await fs.stat(folder).catch(() => null);
        if (info) versions.push({ folder, time: info.mtimeMs });
      }
      versions.sort((a, b) => b.time - a.time);
      if (versions[0]) found.push(...await scan(path.join(versions[0].folder, 'skills'), 'plugin', false));
    }
  }
  return found;
}

const publicCandidate = ({ key, name, description, version, revision, declaredVersion }) => {
  return { key, name, description, version, revision, declaredVersion };
};

function validateStatus(status) {
  if (!statuses.has(status)) throw new Error('请选择有效的调用方式。');
}

function skillFolderName(name) {
  // Never allow user or upstream names to become paths, Windows devices, or aliases.
  const folder = name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}-]+/gu, '-').replace(/^-+|-+$/g, '');
  if (!folder || folder.length > 100 || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(folder)) {
    throw new Error('Skill 名称不能作为 Windows 目录名：' + name);
  }
  return folder;
}

async function copyFolder(source, destination, depth = 0) {
  if (depth > 24) throw new Error('Skill 的文件夹层级过深。');
  await fs.mkdir(destination);
  for (const entry of await dirs(source)) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    const current = await fs.lstat(from);
    if (current.isSymbolicLink()) throw new Error('Skill 包含符号链接或目录联接：' + entry.name);
    if (current.isDirectory()) await copyFolder(from, to, depth + 1);
    else if (current.isFile()) await fs.copyFile(from, to, fs.constants?.COPYFILE_EXCL);
    else throw new Error('Skill 包含无法安装的文件类型：' + entry.name);
  }
}

async function restoreText(filename, before, written) {
  if (before === written) return;
  if (before === null) {
    if (await optionalText(filename) === written) await fs.rm(filename, { force: true });
  } else {
    await atomicWrite(filename, before, written);
  }
}

function recordFor(candidate) {
  return {
    source: candidate.source,
    version: candidate.version ?? null,
    revision: candidate.revision ?? null,
    declaredVersion: candidate.declaredVersion ?? null,
  };
}

export function createManager({
  home = defaultLocations().home,
  codexHome: configuredHome = defaultLocations().codexHome,
  prepare = prepareSource,
  search = searchHub,
  searchRepositories = searchGitHub,
} = {}) {
  // Resolve only the trusted Codex home. Descendants still pass assertNoLinks.
  const codexHome = resolveCodexHome(configuredHome);
  const defaultHome = path.join(home, '.codex');
  let linkedHome = null;
  if (!samePath(configuredHome, codexHome)) {
    linkedHome = configuredHome;
  } else if (!samePath(defaultHome, codexHome) && samePath(resolveCodexHome(defaultHome), codexHome)) {
    // Codex can pass the physical CODEX_HOME even when older records use the link.
    linkedHome = defaultHome;
  }
  const userRoot = path.join(codexHome, 'skills');
  const configFile = path.join(codexHome, 'config.toml');
  const dataDir = path.join(codexHome, 'skills-manager');
  const registryFile = path.join(dataDir, 'installs.json');
  const withLock = createLock(dataDir);
  const sessions = new Map();

  function resolveAlias(filename) {
    if (!linkedHome || (!samePath(linkedHome, filename) && !isBelow(linkedHome, filename))) return filename;
    return path.join(codexHome, path.relative(linkedHome, filename));
  }

  function ruleTarget(skill) {
    if (!linkedHome || !isBelow(userRoot, skill.path)) return skill;
    return { ...skill, alternatePath: path.join(linkedHome, path.relative(codexHome, skill.path)) };
  }

  async function readRegistry() {
    const original = await optionalText(registryFile);
    const records = original ? JSON.parse(original) : {};
    if (linkedHome) {
      for (const id of Object.keys(records)) {
        if (!isBelow(path.join(linkedHome, 'skills'), id)) continue;
        const canonical = keyFor(resolveAlias(id));
        records[canonical] ??= records[id];
        delete records[id];
      }
    }
    return { original, records };
  }

  async function writeRegistry(state) {
    await assertNoLinks(registryFile);
    await atomicWrite(registryFile, JSON.stringify(state.records, null, 2) + '\n', state.original);
  }

  async function writeConfig(original, updated) {
    if (original === updated) return;
    await assertNoLinks(configFile);
    await atomicWrite(configFile, updated, original);
  }

  function writableRoots(project) {
    const roots = [
      { folder: userRoot, scope: 'personal' },
      { folder: path.join(home, '.agents', 'skills'), scope: 'personal' },
    ];
    if (project.root) {
      for (let current = project.working; ; current = path.dirname(current)) {
        roots.push({ folder: path.join(current, '.agents', 'skills'), scope: 'project' });
        if (samePath(current, project.root)) break;
      }
    }
    return roots;
  }

  function uninstallRoot(item, roots) {
    if (!item.writable) return null;
    const folder = path.dirname(item.path);
    if (roots.some((root) => samePath(folder, root.folder) || isBelow(folder, root.folder))) return null;
    const managed = [path.join(userRoot, '.system'), path.join(codexHome, 'plugins', 'cache')];
    if (managed.some((root) => samePath(folder, root) || isBelow(root, folder))) return null;
    const root = roots.find((root) => isBelow(root.folder, folder));
    return root?.scope === item.scope ? root.folder : null;
  }

  async function inventory(project) {
    const { records } = await readRegistry();
    const rawConfig = await optionalText(configFile);
    let rules = [];
    let configurationError;
    try {
      rules = configRules(rawConfig);
    } catch (error) {
      configurationError = error.message;
    }

    const roots = writableRoots(project);
    const scanScope = (scope) => roots.filter((root) => root.scope === scope).map(({ folder }) => scan(folder, scope, true));
    const found = (await Promise.all([
      ...scanScope('personal'),
      scan(path.join(userRoot, '.system'), 'system', false),
      pluginSkills(codexHome),
      ...scanScope('project'),
    ])).flat();
    const items = new Map();
    for (const foundSkill of found) {
      const filename = path.join(foundSkill.folder, 'SKILL.md');
      const id = keyFor(filename);
      if (items.has(id)) continue;
      const raw = await optionalText(filename);
      if (raw === null) continue;
      let header;
      let policyError;
      let implicit = true;
      try {
        header = readSkillHeader(raw);
        implicit = isImplicit(await optionalText(policyFilename(foundSkill.folder)));
      } catch (error) {
        policyError = error.message;
      }
      const record = records[id];
      const item = {
        id,
        name: header?.name ?? path.basename(foundSkill.folder),
        description: header?.description ?? '',
        scope: foundSkill.scope,
        path: filename,
        version: record?.version ?? header?.version ?? null,
        declaredVersion: header?.version ?? record?.declaredVersion ?? null,
        revision: record?.revision ?? null,
        source: record?.source ?? null,
        writable: foundSkill.writable && !policyError && !configurationError,
        error: policyError || configurationError || undefined,
        implicit,
      };
      item.status = skillEnabled(rules, ruleTarget(item)) ? (implicit ? 'auto' : 'manual') : 'disabled';
      if (item.writable) {
        try {
          await assertNoLinks(filename);
        } catch (error) {
          item.writable = false;
          item.error = error.message;
        }
      }
      const uninstallFrom = uninstallRoot(item, roots);
      item.uninstallable = Boolean(uninstallFrom);
      item.uninstallBackupPath = uninstallFrom ? defaultBackupRoot(uninstallFrom) : null;
      items.set(id, item);
    }
    return {
      projectPath: project.root,
      items: [...items.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.scope.localeCompare(b.scope)),
      configurationError,
    };
  }

  async function find(id, project) {
    const item = (await inventory(project)).items.find((skill) => skill.id === id);
    if (!item || !item.writable) throw new Error(item?.error || '该 Skill 不在当前范围内，或由系统或其他插件管理。');
    return item;
  }

  function remember(download, project, type, id, current) {
    if (sessions.size >= 32) throw new Error('打开的预览太多，请稍后再试。');
    const token = randomUUID();
    const timer = setTimeout(() => {
      consume(token).catch(() => {});
    }, cacheLifetime);
    timer.unref();
    sessions.set(token, { download, key: project.root, type, id, current, timer });
    return token;
  }

  async function consume(token) {
    const session = sessions.get(token);
    if (!session) return;
    sessions.delete(token);
    clearTimeout(session.timer);
    await session.download.dispose();
  }

  function take(token, project, type, id) {
    const session = sessions.get(token);
    if (!session || session.key !== project.root || session.type !== type || session.id !== id) {
      throw Object.assign(new Error('预览已失效，请重新获取。'), { panelCode: 'PREVIEW_EXPIRED' });
    }
    return session;
  }

  async function stage(root, candidate, implicit) {
    await assertNoLinks(root);
    const parent = path.dirname(root);
    await fs.mkdir(parent, { recursive: true });
    const temporary = await fs.mkdtemp(path.join(parent, '.skills-manager-'));
    const staged = path.join(temporary, 'prepared');
    try {
      await copyFolder(candidate.root, staged);
      const header = readSkillHeader(await fs.readFile(path.join(staged, 'SKILL.md'), 'utf8'));
      if (header.name !== candidate.name) throw new Error('Skill 内容与预览不一致，请重新预览。');
      if (implicit !== undefined) await overridePolicy(staged, implicit);
      else isImplicit(await optionalText(policyFilename(staged)));
      return { temporary, staged };
    } catch (error) {
      await fs.rm(temporary, { recursive: true, force: true });
      throw error;
    }
  }

  async function install(body, project) {
    const session = take(body.token, project, 'install');
    validateStatus(body.status);
    if (!['personal', 'project'].includes(body.scope)) throw new Error('请选择安装范围。');
    if (body.scope === 'project' && !project.root) throw new Error('请在 Codex 的项目聊天中打开面板后重试。');
    const root = body.scope === 'personal' ? userRoot : path.join(project.root, '.agents', 'skills');
    if (!Array.isArray(body.keys) || !body.keys.length) throw new Error('请选择要安装的 Skill。');
    const candidates = [...new Set(body.keys)].map((key) => session.download.candidates.find((candidate) => candidate.key === key));
    if (candidates.some((candidate) => !candidate)) throw new Error('所选 Skill 不在预览结果中。');

    return withLock(async () => {
      take(body.token, project, 'install');
      const newSkills = [];
      const names = new Set();
      const existing = await inventory(project);
      const originalConfig = await optionalText(configFile);
      let updatedConfig = originalConfig;
      const registry = await readRegistry();
      try {
        for (const candidate of candidates) {
          const target = path.join(root, skillFolderName(candidate.name));
          const filename = path.join(target, 'SKILL.md');
          const key = keyFor(filename);
          if (names.has(key) || await pathExists(target)
            || existing.items.some((skill) => skill.scope === body.scope && skill.name === candidate.name)) {
            throw new Error('此范围已安装同名 Skill，请在已安装列表中更新：' + candidate.name);
          }
          names.add(key);
          const prepared = await stage(root, candidate, body.status === 'auto');
          newSkills.push({ ...prepared, key, target, candidate, moved: false });
          updatedConfig = applySkillRule(updatedConfig, ruleTarget({ name: candidate.name, path: filename }), body.status !== 'disabled');
          registry.records[key] = recordFor(candidate);
        }
        await writeConfig(originalConfig, updatedConfig);
        try {
          await fs.mkdir(root, { recursive: true });
          for (const skill of newSkills) {
            await fs.rename(skill.staged, skill.target);
            skill.moved = true;
          }
          await writeRegistry(registry);
        } catch (error) {
          await restoreText(configFile, originalConfig, updatedConfig);
          throw error;
        }
      } catch (error) {
        for (const skill of newSkills.filter(({ moved }) => moved)) {
          await fs.rename(skill.target, skill.staged);
        }
        throw error;
      } finally {
        for (const skill of newSkills) await fs.rm(skill.temporary, { recursive: true, force: true });
      }
      await consume(body.token).catch(() => {});
      return { items: (await inventory(project)).items.filter((item) => names.has(item.id)) };
    });
  }

  async function changeStatus(body, project) {
    validateStatus(body.status);
    return withLock(async () => {
      const item = await find(body.id, project);
      const root = path.dirname(item.path);
      const filename = policyFilename(root);
      const originalPolicy = await optionalText(filename);
      const originalConfig = await optionalText(configFile);
      const updatedConfig = applySkillRule(originalConfig, ruleTarget(item), body.status !== 'disabled');
      if (body.status !== 'disabled') await overridePolicy(root, body.status === 'auto');
      const updatedPolicy = await optionalText(filename);
      try {
        await writeConfig(originalConfig, updatedConfig);
      } catch (error) {
        await restoreText(filename, originalPolicy, updatedPolicy);
        throw error;
      }
      return { item: await find(item.id, project) };
    });
  }

  async function uninstall(body, project) {
    return withLock(async () => {
      const item = await find(body.id, project);
      const roots = writableRoots(project);
      const root = uninstallRoot(item, roots);
      if (!root) throw new Error('只能卸载当前范围中的独立 Skill 文件夹。');
      const keepBackup = body.backup === undefined ? true : body.backup;
      if (typeof keepBackup !== 'boolean' || (!keepBackup && body.backupPath !== undefined)) {
        throw new Error('备份选项无效。');
      }
      const target = path.dirname(item.path);
      const stageParent = path.dirname(root);
      let backupRoot;
      if (keepBackup) {
        backupRoot = body.backupPath === undefined ? defaultBackupRoot(root) : await resolveBackupRoot(body.backupPath, resolveAlias);
        const skillRoots = [...roots.map(({ folder }) => folder), path.join(codexHome, 'plugins', 'cache')];
        if (skillRoots.some((folder) => samePath(backupRoot, folder) || isBelow(folder, backupRoot))
          || backupRoot.split(path.sep).some((segment, index, segments) => (
            segment.toLowerCase() === '.agents' && segments[index + 1]?.toLowerCase() === 'skills'
          ))) {
          throw new Error('备份目录必须位于 Codex 的 Skill 扫描目录之外。');
        }
        await assertNoLinks(backupRoot);
        await fs.mkdir(backupRoot, { recursive: true });
      }
      const backup = backupRoot ? path.join(backupRoot, path.basename(target) + '-' + randomUUID()) : null;
      const originalConfig = await optionalText(configFile);
      const updatedConfig = removeSkillRule(originalConfig, ruleTarget(item));
      const registry = await readRegistry();
      const hadRecord = Object.hasOwn(registry.records, item.id);
      delete registry.records[item.id];
      await assertNoLinks(item.path);

      const stageDir = await fs.mkdtemp(path.join(stageParent, '.skills-manager-uninstall-'));
      const staged = path.join(stageDir, path.basename(target));
      let restoreFrom;
      let copyDir;
      let copiedBackup = false;
      let configWritten = false;
      try {
        await fs.rename(target, staged);
        restoreFrom = staged;
        if (backup) {
          await assertNoLinks(backupRoot);
          try {
            await fs.rename(staged, backup);
            restoreFrom = backup;
          } catch (error) {
            if (error.code !== 'EXDEV') throw error;
            copyDir = await fs.mkdtemp(path.join(backupRoot, '.skills-manager-copy-'));
            const copy = path.join(copyDir, path.basename(target));
            await fs.cp(staged, copy, {
              recursive: true, dereference: false, verbatimSymlinks: true, force: false, errorOnExist: true,
              preserveTimestamps: true,
            });
            await fs.rename(copy, backup);
            copiedBackup = true;
          }
        }
        await writeConfig(originalConfig, updatedConfig);
        configWritten = true;
        if (hadRecord) await writeRegistry(registry);
      } catch (error) {
        const recoveryErrors = [];
        if (configWritten && originalConfig !== updatedConfig) {
          try {
            await assertNoLinks(configFile);
            await restoreText(configFile, originalConfig, updatedConfig);
          } catch (recoveryError) {
            recoveryErrors.push(recoveryError);
          }
        }
        if (restoreFrom) {
          try {
            if (await pathExists(target)) throw new Error('原 Skill 路径已被占用。');
            await assertNoLinks(target);
            await assertNoLinks(restoreFrom);
            await fs.rename(restoreFrom, target);
            restoreFrom = null;
          } catch (recoveryError) {
            recoveryErrors.push(recoveryError);
          }
        }
        const leftover = [
          [restoreFrom && isBelow(stageDir, restoreFrom) ? null : stageDir, stageParent],
          [copiedBackup && !restoreFrom ? backup : null, backupRoot],
          [copyDir, backupRoot],
        ];
        for (const [folder, parent] of leftover) {
          if (!folder) continue;
          try {
            await removeUninstallArtifacts(folder, parent);
          } catch (recoveryError) {
            recoveryErrors.push(recoveryError);
          }
        }
        if (recoveryErrors.length) {
          const locations = [];
          for (const location of [stageDir, backup, copyDir]) {
            if (location && await pathExists(location).catch(() => true)) locations.push(location);
          }
          const message = locations.length ? '卸载未能完整回退。请检查这些位置：' + locations.join('；')
            : '卸载未能完整回退。请检查 Codex 配置。';
          throw new AggregateError([error, ...recoveryErrors], message);
        }
        throw error;
      }
      const cleanupPending = [];
      for (const [folder, parent] of [[stageDir, stageParent], [copyDir, backupRoot]]) {
        if (!folder) continue;
        try {
          await removeUninstallArtifacts(folder, parent);
        } catch {
          cleanupPending.push(folder);
        }
      }
      for (const [token, session] of sessions) {
        if (session.id === item.id) await consume(token).catch(() => {});
      }
      return { item, backup, ...(cleanupPending.length ? { cleanupPending: cleanupPending.join('；') } : {}) };
    });
  }

  async function previewUpdate(body, project) {
    const current = await find(body.id, project);
    const source = body.source ?? current.source;
    if (!source) throw new Error('这个 Skill 没有记录安装来源。请选择新的来源。');
    const download = await prepare(source);
    try {
      const matches = download.candidates.filter((candidate) => candidate.name === current.name);
      if (matches.length !== 1) throw new Error('来源中需要有且只有一个同名 Skill：' + current.name);
      const [candidate] = matches;
      const original = {
        version: current.version,
        revision: current.revision,
        source: current.source,
        candidate,
      };
      const changed = !current.source || current.revision !== candidate.revision
        || current.version !== candidate.version
        || current.source.input !== candidate.source.input || current.source.kind !== candidate.source.kind;
      const token = changed ? remember(download, project, 'update', current.id, original) : null;
      if (!changed) await download.dispose();
      return {
        token, changed, currentVersion: current.version, currentRevision: current.revision,
        candidate: publicCandidate(candidate),
      };
    } catch (error) {
      await download.dispose();
      throw error;
    }
  }

  async function update(body, project) {
    return withLock(async () => {
      const session = take(body.token, project, 'update', body.id);
      const item = await find(body.id, project);
      const expected = session.current;
      if (item.version !== expected.version || item.revision !== expected.revision
        || JSON.stringify(item.source) !== JSON.stringify(expected.source)) {
        throw new Error('已安装版本发生变化，请重新检查更新。');
      }
      const target = path.dirname(item.path);
      await assertNoLinks(target);
      const root = path.dirname(target);
      const { candidate } = expected;
      const prepared = await stage(root, candidate, item.implicit);
      const backupRoot = path.join(path.dirname(root), '.skills-manager-backups');
      const backup = path.join(backupRoot, path.basename(target) + '-' + randomUUID());
      let backupCreated = false;
      let replaced = false;
      try {
        await assertNoLinks(backupRoot);
        await fs.mkdir(backupRoot, { recursive: true });
        await fs.rename(target, backup);
        backupCreated = true;
        await fs.rename(prepared.staged, target);
        replaced = true;
        const registry = await readRegistry();
        registry.records[item.id] = recordFor(candidate);
        await writeRegistry(registry);
      } catch (error) {
        if (replaced) await fs.rename(target, prepared.staged);
        if (backupCreated) await fs.rename(backup, target);
        throw error;
      } finally {
        await fs.rm(prepared.temporary, { recursive: true, force: true });
      }
      await consume(body.token).catch(() => {});
      return { item: await find(item.id, project), backup };
    });
  }

  async function dispatch(action, body = {}, projectPath) {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求格式无效。');
    if (action === 'search') {
      const providerSearch = body.kind === 'github' ? searchRepositories : search;
      return providerSearch(body.query ?? '', body.page);
    }
    const project = await resolveProject(projectPath);
    switch (action) {
      case 'list':
        return inventory(project);
      case 'preview': {
        const download = await prepare(body.source);
        try {
          if (!download.candidates.length) throw new Error('来源中找不到可安装的 Skill。');
          const token = remember(download, project, 'install');
          return { token, candidates: download.candidates.map(publicCandidate) };
        } catch (error) {
          await download.dispose();
          throw error;
        }
      }
      case 'install':
        return install(body, project);
      case 'setStatus':
        return changeStatus(body, project);
      case 'uninstall':
        return uninstall(body, project);
      case 'checkUpdate':
        return previewUpdate(body, project);
      case 'update':
        return update(body, project);
      default:
        throw new Error('未知操作。');
    }
  }

  return { dispatch, close: async () => Promise.all([...sessions.keys()].map(consume)) };
}
