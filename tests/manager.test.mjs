import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createManager } from '../skills-manager/server/manager.mjs';
import { applySkillRule, configRules, skillEnabled } from '../skills-manager/server/state.mjs';

async function writeSkill(root, name, version, body = '测试正文') {
  const folder = path.join(root, name);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'SKILL.md'), [
    '---', 'name: ' + name, 'description: 测试说明', 'metadata:', '  version: "' + version + '"',
    '---', '', body, '',
  ].join('\n'));
  return folder;
}

async function fixture(t, options = {}) {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'skills-manager-test-'));
  const home = path.join(scratch, 'user 目录');
  const codexHome = path.join(home, '.codex');
  const project = path.join(scratch, '项目');
  await fs.mkdir(project, { recursive: true });
  const manager = createManager({ home, codexHome, ...options });
  t.after(async () => {
    await manager.close();
    await fs.rm(scratch, { recursive: true, force: true });
  });
  return {
    home, codexHome, project, scratch,
    dispatch: (action, data, context = project) => manager.dispatch(action, data, context),
  };
}

test('搜索按来源分派并兼容旧版 SkillHub 请求', async (t) => {
  const { dispatch } = await fixture(t, {
    search: async (query, page) => ({ items: [{ name: query }], page, hasMore: false }),
    searchRepositories: async (query, page) => ({ items: [{ name: 'owner/' + query }], page, hasMore: true }),
  });
  assert.deepEqual(await dispatch('search', { kind: 'github', query: 'skills', page: 2 }), {
    items: [{ name: 'owner/skills' }],
    page: 2,
    hasMore: true,
  });
  for (const kind of [undefined, 'skillhub']) {
    assert.deepEqual(await dispatch('search', { kind, query: 'skills', page: 1 }), {
      items: [{ name: 'skills' }],
      page: 1,
      hasMore: false,
    });
  }
});

test('本地安装、作用域隔离、三个调用状态、更新保留状态与旧版', async (t) => {
  const { dispatch, codexHome, project, scratch } = await fixture(t);
  const sourceFolder = await writeSkill(path.join(scratch, 'sources'), 'skill-sample', '1.0.0');
  const preview = await dispatch('preview', { source: { kind: 'local', input: sourceFolder } });
  assert.equal(preview.candidates[0].version, '1.0.0');
  const body = { keys: [preview.candidates[0].key], status: 'manual' };
  const { items: [original] } = await dispatch('install', { ...body, token: preview.token, scope: 'personal' });
  assert.equal(original.status, 'manual');
  assert.ok(original.path.startsWith(path.join(codexHome, 'skills')));
  assert.match(await fs.readFile(path.join(path.dirname(original.path), 'agents', 'openai.yaml'), 'utf8'), /allow_implicit_invocation: false/);

  const another = await dispatch('preview', { source: { kind: 'local', input: sourceFolder } });
  const { items: [projectSkill] } = await dispatch('install', { ...body, token: another.token, scope: 'project' });
  assert.ok(projectSkill.path.startsWith(path.join(project, '.agents', 'skills')));
  assert.notEqual(projectSkill.id, original.id);
  assert.equal((await dispatch('list', {}, null)).items.length, 1);

  const config = path.join(codexHome, 'config.toml');
  await fs.writeFile(config, '# 用户的设置\nmodel = "fixture"\n');
  const disabled = await dispatch('setStatus', { id: original.id, status: 'disabled' });
  assert.equal(disabled.item.status, 'disabled');
  assert.match(await fs.readFile(config, 'utf8'), /# 用户的设置/);
  assert.equal((await dispatch('list', {})).items.find((item) => item.id === projectSkill.id).status, 'manual');
  assert.equal((await dispatch('setStatus', { id: original.id, status: 'auto' })).item.status, 'auto');
  assert.equal((await dispatch('setStatus', { id: original.id, status: 'manual' })).item.status, 'manual');

  const latest = await writeSkill(path.join(scratch, 'sources'), 'skill-sample', '1.1.0', '更新正文');
  assert.equal(latest, sourceFolder);
  const update = await dispatch('checkUpdate', { id: original.id });
  assert.equal(update.changed, true);
  assert.equal(update.candidate.version, '1.1.0');
  const applied = await dispatch('update', { id: original.id, token: update.token });
  assert.equal(applied.item.version, '1.1.0');
  assert.equal(applied.item.status, 'manual');
  assert.match(await fs.readFile(applied.item.path, 'utf8'), /更新正文/);
  assert.match(await fs.readFile(path.join(applied.backup, 'SKILL.md'), 'utf8'), /测试正文/);
  assert.equal((await dispatch('checkUpdate', { id: original.id })).changed, false);
});

test('现有 Skill 刷新版本来源与安装冲突保持原文件', async (t) => {
  const { dispatch, codexHome, scratch } = await fixture(t);
  const existing = await writeSkill(path.join(codexHome, 'skills'), 'adopt', '0.1.0');
  const { items: [listed] } = await dispatch('list');
  assert.equal(listed.version, '0.1.0');
  assert.equal(listed.source, null);
  const sourceFolder = await writeSkill(scratch, 'adopt', '0.2.0');
  const source = { kind: 'local', input: sourceFolder };
  const preview = await dispatch('preview', { source });
  await assert.rejects(dispatch('install', { token: preview.token, keys: [preview.candidates[0].key], scope: 'personal', status: 'manual' }), /同名/);
  assert.match(await fs.readFile(path.join(existing, 'SKILL.md'), 'utf8'), /0\.1\.0/);
  const update = await dispatch('checkUpdate', { id: listed.id, source });
  assert.equal((await dispatch('update', { id: listed.id, token: update.token })).item.source.kind, 'local');
});

test('预览令牌不可跨项目使用，批量重名时不会写入任何 Skill', async (t) => {
  const { dispatch, scratch } = await fixture(t, {
    prepare: async () => {
      const first = await writeSkill(path.join(scratch, 'source-one'), 'duplicate', '1');
      const second = await writeSkill(path.join(scratch, 'source-two'), 'duplicate', '2');
      const candidates = ['first', 'second'].map((key, index) => ({
        key, name: 'duplicate', version: String(index + 1), root: index === 0 ? first : second,
        source: { kind: 'local', input: first, key },
      }));
      return { candidates, dispose: async () => {} };
    },
  });
  const preview = await dispatch('preview', { source: { kind: 'local', input: 'mock' } });
  const body = { token: preview.token, scope: 'project', status: 'disabled', keys: ['first', 'second'] };
  await assert.rejects(dispatch('install', body, scratch), /失效/);
  await assert.rejects(dispatch('install', body), /同名/);
  assert.equal((await dispatch('list')).items.length, 0);
});

test('禁用配置保留外部规则，支持以路径重新启用以及处理 inline TOML', () => {
  const skill = { name: 'abc', path: path.resolve('abc', 'SKILL.md') };
  const source = '# 保留\n[[skills.config]]\nname="abc"\nenabled=false\n';
  const next = applySkillRule(source, skill, true);
  assert.ok(next.includes('# 保留'));
  assert.ok(skillEnabled(configRules(next), skill));
  assert.equal(skillEnabled(configRules(applySkillRule(next, skill, false)), skill), false);
  const inline = '[skills]\nconfig = [{name="abc",enabled=false}]\n';
  assert.equal(skillEnabled(configRules(applySkillRule(inline, skill, true)), skill), true);
});
