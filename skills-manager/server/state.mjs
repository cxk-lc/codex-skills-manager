import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { parse, parseDocument, isMap } from 'yaml';

const ownRule = /(?:^|\r?\n)# Skills Manager override\r?\n\[\[skills\.config\]\]\r?\npath = ("(?:[^"\\]|\\.)*")\r?\nenabled = (?:true|false)(?=\r?\n|$)/g;

export const optionalText = async (filename) => {
  try {
    return await fs.readFile(filename, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

export const samePath = (a, b) => {
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
};

export async function atomicWrite(filename, text, expected) {
  const current = await optionalText(filename);
  if (current === text) return;
  if (expected !== undefined && expected !== current) {
    throw new Error('文件已被其他程序修改。请刷新后再试。');
  }
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temp = path.join(path.dirname(filename), '.__skills-manager-' + randomUUID());
  let renamed = false;
  try {
    await fs.writeFile(temp, text, { flag: 'wx' });
    if (expected !== undefined && (await optionalText(filename)) !== expected) {
      throw new Error('文件已被其他程序修改。请刷新后再试。');
    }
    await fs.rename(temp, filename);
    renamed = true;
  } finally {
    if (!renamed) await fs.rm(temp, { force: true });
  }
}

export async function pathExists(filename) {
  try {
    await fs.lstat(filename);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function assertNoLinks(filename) {
  let current = path.resolve(filename);
  for (;;) {
    try {
      const entry = await fs.lstat(current);
      if (entry.isSymbolicLink()) throw new Error('不能修改通过符号链接或目录联接引用的 Skill：' + current);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export function readSkillHeader(contents) {
  const header = contents.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!header) return {};
  const fields = parse(header[1]) ?? {};
  const value = fields.metadata?.version ?? fields.version;
  return {
    name: typeof fields.name === 'string' ? fields.name : undefined,
    description: typeof fields.description === 'string' ? fields.description : '',
    version: typeof value === 'number' || typeof value === 'string' ? String(value) : null,
  };
}

const configData = (source) => {
  try {
    return parseToml((source ?? '').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error('Codex config.toml 无法解析：' + error.message);
  }
};

export const configRules = (source) => configData(source).skills?.config ?? [];

function matchesSkillPath(filename, skill) {
  return typeof filename === 'string' && path.isAbsolute(filename)
    && (samePath(filename, skill.path) || (skill.alternatePath && samePath(filename, skill.alternatePath)));
}

export function skillEnabled(rules, skill) {
  let enabled = true;
  for (const rule of rules) {
    if (matchesSkillPath(rule.path, skill)
      || (typeof rule.name === 'string' && rule.name === skill.name)) {
      enabled = rule.enabled !== false;
    }
  }
  return enabled;
}

function onlyRemovesExactRule(source, updated, skillPath) {
  const before = configData(source);
  let after;
  try {
    after = configData(updated);
  } catch {
    return false;
  }
  const rules = before.skills?.config;
  const remaining = after.skills?.config ?? [];
  if (!Array.isArray(rules) || !Array.isArray(remaining) || rules.length !== remaining.length + 1) return false;
  const firstDifference = remaining.findIndex((rule, index) => !isDeepStrictEqual(rule, rules[index]));
  const index = firstDifference === -1 ? rules.length - 1 : firstDifference;
  const removed = rules[index];
  if (typeof removed?.path !== 'string' || !path.isAbsolute(removed.path) || !samePath(removed.path, skillPath)
    || Object.keys(removed).some((key) => key !== 'path' && key !== 'enabled')) return false;
  rules.splice(index, 1);
  if (!rules.length && !Object.hasOwn(after.skills ?? {}, 'config')) {
    delete before.skills.config;
    if (!after.skills && !Object.keys(before.skills).length) delete before.skills;
  }
  return isDeepStrictEqual(before, after);
}

export function removeSkillRule(source, skill) {
  if (!source) return source;
  let updated = source;
  for (const match of [...source.matchAll(ownRule)].reverse()) {
    let rulePath;
    try {
      rulePath = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (!matchesSkillPath(rulePath, skill)) continue;
    const candidate = updated.slice(0, match.index) + updated.slice(match.index + match[0].length);
    // Identical text can occur inside a TOML multiline value or an edited table.
    if (onlyRemovesExactRule(updated, candidate, rulePath)) updated = candidate;
  }
  return updated;
}

export function applySkillRule(source, skill, enabled) {
  if (skillEnabled(configRules(source), skill) === enabled) return source;
  const remaining = removeSkillRule(source ?? '', skill);
  if (skillEnabled(configRules(remaining), skill) === enabled) return remaining;
  const newline = (source ?? '').includes('\r\n') ? '\r\n' : '\n';
  const rule = { path: skill.path, enabled };
  const lines = ['# Skills Manager override', '[[skills.config]]', 'path = ' + JSON.stringify(skill.path), 'enabled = ' + enabled];
  const appended = (remaining && !remaining.endsWith('\n') ? remaining + newline : remaining)
    + lines.join(newline) + newline;
  try {
    configData(appended);
    return appended;
  } catch {
    // A literal array or inline table cannot be extended using [[skills.config]].
    const data = configData(remaining);
    data.skills ??= {};
    data.skills.config ??= [];
    data.skills.config.push(rule);
    return stringifyToml(data);
  }
}

function yamlPolicy(source) {
  const doc = parseDocument(source ?? '{}');
  if (doc.errors.length) {
    throw new Error('agents/openai.yaml 无法解析：' + doc.errors[0].message);
  }
  if ((doc.contents !== null && !isMap(doc.contents)) || (doc.has('policy') && !isMap(doc.get('policy', true)))) {
    throw new Error('agents/openai.yaml 中的 policy 必须是 YAML 映射。');
  }
  return doc;
}

export function isImplicit(source) {
  return yamlPolicy(source).getIn(['policy', 'allow_implicit_invocation']) !== false;
}

export function buildPolicy(source, implicit) {
  if (isImplicit(source) === implicit) return source;
  const doc = yamlPolicy(source);
  doc.setIn(['policy', 'allow_implicit_invocation'], implicit);
  return doc.toString();
}

export function policyFilename(folder) {
  return path.join(folder, 'agents', 'openai.yaml');
}

export async function overridePolicy(folder, implicit) {
  const filename = policyFilename(folder);
  await assertNoLinks(filename);
  const source = await optionalText(filename);
  const updated = buildPolicy(source, implicit);
  if (updated !== source) {
    await atomicWrite(filename, updated, source);
  }
}

export function createLock(directory) {
  const lock = path.join(directory, 'write.lock');
  return async (callback) => {
    await assertNoLinks(directory);
    await fs.mkdir(directory, { recursive: true });
    const deadline = Date.now() + 8000;
    for (;;) {
      let handle;
      try {
        handle = await fs.open(lock, 'wx');
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const stat = await fs.stat(lock).catch(() => null);
        if (stat && Date.now() - stat.mtimeMs > 60_000) {
          const owner = Number(await optionalText(lock));
          if (!Number.isSafeInteger(owner) || owner <= 0 || isProcessGone(owner)) {
            await fs.rm(lock, { force: true });
            continue;
          }
        }
        if (Date.now() > deadline) throw new Error('另一个技能修改仍在进行。请稍后再试。');
        await new Promise((resolve) => setTimeout(resolve, 90));
        continue;
      }
      try {
        await handle.writeFile(String(process.pid));
        return await callback();
      } finally {
        await handle.close();
        await fs.rm(lock, { force: true });
      }
    }
  };
}

function isProcessGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

export function defaultLocations() {
  return {
    home: os.homedir(),
    codexHome: process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  };
}
