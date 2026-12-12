import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createManager } from '../skills-manager/server/manager.mjs';
import { applySkillRule, configRules, removeSkillRule, skillEnabled } from '../skills-manager/server/state.mjs';

async function writeSkill(root, name, version, body = '测试正文') {
  const folder = path.join(root, name);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'SKILL.md'), [
    '---', 'name: ' + name, 'description: 测试说明', 'metadata:', '  version: "' + version + '"',
    '---', '', body, '',
  ].join('\n'));
  return folder;
}

async function fixture(t, { linkedHome = false, ...options } = {}) {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'skills-manager-test-'));
  const home = path.join(scratch, 'user 目录');
  const codexHome = path.join(home, '.codex');
  const project = path.join(scratch, '项目');
  await fs.mkdir(project, { recursive: true });
  if (linkedHome) {
    const actual = path.join(scratch, '实际 Codex 目录');
    await fs.mkdir(actual);
    await fs.mkdir(home);
    await fs.symlink(actual, codexHome, process.platform === 'win32' ? 'junction' : 'dir');
  }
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

test('根目录联接支持个人和项目安装、调用策略、更新及卸载', async (t) => {
  const { dispatch, scratch, codexHome } = await fixture(t, { linkedHome: true });
  const actual = await fs.realpath(codexHome);
  const source = { kind: 'local', input: await writeSkill(scratch, 'root-link', '1') };
  async function install(scope) {
    const preview = await dispatch('preview', { source });
    const { items: [item] } = await dispatch('install', {
      scope, token: preview.token, keys: [preview.candidates[0].key], status: 'manual',
    });
    return item;
  }
  const personal = await install('personal');
  const project = await install('project');
  assert.equal(personal.writable, true);
  assert.equal(personal.uninstallable, true);
  assert.equal(await fs.realpath(personal.path), path.join(actual, 'skills', 'root-link', 'SKILL.md'));
  for (const status of ['auto', 'disabled', 'manual']) {
    const { item } = await dispatch('setStatus', { id: personal.id, status });
    assert.equal(item.status, status);
    const policy = await fs.readFile(path.join(actual, 'skills', 'root-link', 'agents', 'openai.yaml'), 'utf8');
    assert.ok(policy.includes('allow_implicit_invocation: ' + (status !== 'manual')));
  }
  await writeSkill(scratch, 'root-link', '2');
  const next = await dispatch('checkUpdate', { id: personal.id });
  const updated = await dispatch('update', { id: personal.id, token: next.token });
  assert.equal(updated.item.version, '2');
  assert.equal(updated.item.status, 'manual');
  const removed = await dispatch('uninstall', { id: personal.id });
  assert.match(await fs.readFile(path.join(removed.backup, 'SKILL.md'), 'utf8'), /version: "2"/);
  assert.deepEqual((await dispatch('list')).items.map(item => item.id), [project.id]);
  await dispatch('uninstall', { id: project.id, backup: false });
  assert.equal((await fs.lstat(codexHome)).isSymbolicLink(), true);
});

test('根目录联接兼容原有安装登记及路径规则', async (t) => {
  const { dispatch, home, codexHome, scratch } = await fixture(t, { linkedHome: true });
  const actual = await fs.realpath(codexHome);
  const folder = await writeSkill(path.join(codexHome, 'skills'), 'existing', '1');
  const file = path.join(folder, 'SKILL.md');
  const oldId = process.platform === 'win32' ? file.toLowerCase() : file;
  const config = path.join(actual, 'config.toml');
  const registry = path.join(actual, 'skills-manager', 'installs.json');
  const source = { kind: 'local', input: await writeSkill(scratch, 'existing', '2') };
  await fs.mkdir(path.dirname(registry));
  await fs.writeFile(registry, JSON.stringify({ [oldId]: { version: '1', source } }));
  const preference = '# 保留用户设置\n';
  await fs.writeFile(config, applySkillRule(preference, { path: file, name: 'existing' }, false));
  const { items: [installed] } = await dispatch('list');
  assert.equal(installed.status, 'disabled');
  assert.deepEqual(installed.source, source);
  const hostManager = createManager({ home, codexHome: actual });
  t.after(() => hostManager.close());
  const { items: [fromHost] } = await hostManager.dispatch('list');
  assert.equal(fromHost.id, installed.id);
  assert.equal(fromHost.status, 'disabled');
  assert.deepEqual(fromHost.source, source);
  const { item } = await dispatch('setStatus', { id: installed.id, status: 'manual' });
  assert.equal(item.status, 'manual');
  assert.equal((await fs.readFile(config, 'utf8')).trim(), preference.trim());
  await dispatch('uninstall', { id: installed.id, backupPath: path.join(codexHome, 'my-backups') });
  assert.deepEqual(JSON.parse(await fs.readFile(registry, 'utf8')), {});
  assert.equal((await fs.readdir(path.join(actual, 'my-backups'))).length, 1);
});

test('允许根目录联接时，技能目录和子目录联接依然受保护', async (t) => {
  const { dispatch, codexHome, scratch } = await fixture(t, { linkedHome: true });
  const nestedLink = process.platform === 'win32' ? 'junction' : 'dir';
  const outside = await writeSkill(scratch, 'outside', '1');
  const root = path.join(codexHome, 'skills');
  await fs.mkdir(root);
  await fs.symlink(outside, path.join(root, 'linked-skill'), nestedLink);
  const folder = await writeSkill(root, 'linked-policy', '1');
  await fs.symlink(outside, path.join(folder, 'agents'), nestedLink);
  const { items } = await dispatch('list');
  const linked = items.find(item => item.name === 'outside');
  assert.equal(linked.writable, false);
  assert.equal(linked.uninstallable, false);
  await assert.rejects(dispatch('uninstall', { id: linked.id, backup: false }), /不在当前范围|符号链接/);
  const policy = items.find(item => item.name === 'linked-policy');
  await assert.rejects(dispatch('setStatus', { id: policy.id, status: 'manual' }), /联接/);
  assert.deepEqual(await fs.readdir(outside), ['SKILL.md']);
});

test('根目录下的 skills 或写入锁目录再次联接时拒绝安装', async (t) => {
  for (const subfolder of ['skills', 'skills-manager']) {
    await t.test(subfolder, async (t) => {
      const { dispatch, codexHome, scratch } = await fixture(t, { linkedHome: true });
      const outside = path.join(scratch, 'other');
      await fs.mkdir(outside);
      await fs.symlink(outside, path.join(codexHome, subfolder), process.platform === 'win32' ? 'junction' : 'dir');
      const source = { kind: 'local', input: await writeSkill(scratch, 'blocked', '1') };
      const preview = await dispatch('preview', { source });
      await assert.rejects(dispatch('install', {
        scope: 'personal', token: preview.token, keys: [preview.candidates[0].key], status: 'auto',
      }), /符号链接或目录联接/);
      assert.deepEqual(await fs.readdir(outside), []);
    });
  }
});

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

test('卸载移出安装、只清除选中的托管记录与规则，支持重新安装', async (t) => {
  const { dispatch, codexHome, scratch } = await fixture(t);
  const name = 'remove-sample';
  const sourceRoot = path.join(scratch, 'sources');
  const source = { kind: 'local', input: await writeSkill(sourceRoot, name, '1.0.0') };
  const config = path.join(codexHome, 'config.toml');
  const registry = path.join(codexHome, 'skills-manager', 'installs.json');
  const skillPath = path.join(codexHome, 'skills', name, 'SKILL.md');
  const preference = [
    '# 用户的精确路径配置', '[[skills.config]]', 'path = ' + JSON.stringify(skillPath), 'enabled = true', '',
  ].join('\n');
  await fs.mkdir(codexHome, { recursive: true });
  await fs.writeFile(config, preference);

  const install = async (scope, status) => {
    const preview = await dispatch('preview', { source });
    const { items } = await dispatch('install', { scope, status, token: preview.token, keys: [preview.candidates[0].key] });
    return items[0];
  };
  const original = await install('personal', 'disabled');
  const project = await install('project', 'disabled');
  assert.equal(original.uninstallable, true);
  assert.equal(original.uninstallBackupPath, path.join(codexHome, '.skills-manager-backups'));
  assert.equal(project.uninstallable, true);
  assert.match(await fs.readFile(config, 'utf8'), /Skills Manager override/);

  await writeSkill(sourceRoot, name, '1.1.0');
  const update = await dispatch('checkUpdate', { id: original.id });
  assert.ok(update.token);
  const removed = await dispatch('uninstall', { id: original.id });
  assert.equal(removed.item.id, original.id);
  assert.equal(path.dirname(removed.backup), path.join(codexHome, '.skills-manager-backups'));
  await assert.rejects(fs.stat(original.path), { code: 'ENOENT' });
  assert.match(await fs.readFile(path.join(removed.backup, 'SKILL.md'), 'utf8'), /1\.0\.0/);
  const snapshot = await dispatch('list');
  assert.deepEqual(snapshot.items.map((skill) => skill.id), [project.id]);
  const finalConfig = await fs.readFile(config, 'utf8');
  assert.ok(finalConfig.startsWith(preference));
  const rules = configRules(finalConfig).map((rule) => ({ ...rule }));
  assert.deepEqual(rules, [{ path: original.path, enabled: true }, { path: project.path, enabled: false }]);
  const records = JSON.parse(await fs.readFile(registry, 'utf8'));
  assert.deepEqual(Object.keys(records), [project.id]);

  await writeSkill(sourceRoot, name, '1.0.0');
  const reinstalled = await install('personal', 'auto');
  assert.equal(reinstalled.id, original.id);
  assert.equal(reinstalled.status, 'auto');
  await assert.rejects(dispatch('update', { id: reinstalled.id, token: update.token }), /预览已失效/);
});

test('可卸载旧版独立 Skill，项目 Skill 只能在对应项目中卸载', async (t) => {
  const { dispatch, home, project, scratch } = await fixture(t);
  const personalRoots = path.join(home, '.agents', 'skills');
  const legacy = await writeSkill(path.join(personalRoots, 'collection'), 'old-skill', '0.1');
  const projectSkill = await writeSkill(path.join(project, '.agents', 'skills'), 'project-only', '0.2');
  const { items } = await dispatch('list');
  const independent = items.find((item) => item.path === path.join(legacy, 'SKILL.md'));
  const scoped = items.find((item) => item.path === path.join(projectSkill, 'SKILL.md'));
  assert.equal(independent.source, null);
  assert.equal(independent.uninstallable, true);
  assert.equal(scoped.uninstallable, true);
  await assert.rejects(dispatch('uninstall', { id: scoped.id }, null), /不在当前范围/);
  await assert.rejects(dispatch('uninstall', { id: scoped.id }, scratch), /不在当前范围/);

  const removed = await dispatch('uninstall', { id: independent.id });
  assert.equal(path.dirname(removed.backup), path.join(path.dirname(personalRoots), '.skills-manager-backups'));
  assert.match(await fs.readFile(path.join(removed.backup, 'SKILL.md'), 'utf8'), /old-skill/);
  assert.match(await fs.readFile(scoped.path, 'utf8'), /project-only/);
  assert.deepEqual((await dispatch('list')).items.map((item) => item.id), [scoped.id]);
  await dispatch('uninstall', { id: scoped.id });
  assert.equal((await dispatch('list')).items.length, 0);
});

test('不能卸载配置的扫描根、系统、插件或链接 Skill', async (t) => {
  const { dispatch, codexHome, home, project, scratch } = await fixture(t);
  await writeSkill(codexHome, 'skills', '1');
  await writeSkill(path.join(project, '.agents'), 'skills', '1');
  await writeSkill(path.join(codexHome, 'skills', '.system'), 'system-skill', '1');
  await writeSkill(path.join(codexHome, 'plugins', 'cache', 'market', 'plugin', '1', 'skills'), 'plugin-skill', '1');
  const legacyRoot = path.join(home, '.agents', 'skills');
  await fs.mkdir(legacyRoot, { recursive: true });
  const linked = await writeSkill(scratch, 'linked-target', '1');
  await fs.symlink(linked, path.join(legacyRoot, 'local-link'), process.platform === 'win32' ? 'junction' : 'dir');
  const { items } = await dispatch('list');
  assert.equal(items.length, 5);
  for (const item of items) {
    assert.equal(item.uninstallable, false);
    await assert.rejects(dispatch('uninstall', { id: item.id }), /独立 Skill 文件夹|不在当前范围/);
    assert.match(await fs.readFile(item.path, 'utf8'), /测试正文/);
  }
});

test('配置或安装记录写入失败时回退卸载', async (t) => {
  for (const failedFile of ['config.toml', 'installs.json']) {
    await t.test(failedFile, async (t) => {
      const { dispatch, codexHome, scratch } = await fixture(t);
      const source = { kind: 'local', input: await writeSkill(scratch, 'rollback-skill', '1') };
      const preview = await dispatch('preview', { source });
      const { items: [installed] } = await dispatch('install', {
        token: preview.token, keys: [preview.candidates[0].key], scope: 'personal', status: 'disabled',
      });
      const config = path.join(codexHome, 'config.toml');
      const registry = path.join(codexHome, 'skills-manager', 'installs.json');
      const originalConfig = await fs.readFile(config, 'utf8');
      const originalRegistry = await fs.readFile(registry, 'utf8');
      const rename = fs.rename;
      t.mock.method(fs, 'rename', async (from, to) => {
        if (to === (failedFile === 'config.toml' ? config : registry)) throw new Error('测试写入失败');
        return rename(from, to);
      });
      await assert.rejects(dispatch('uninstall', { id: installed.id }), /测试写入失败/);
      assert.match(await fs.readFile(installed.path, 'utf8'), /rollback-skill/);
      assert.equal(await fs.readFile(config, 'utf8'), originalConfig);
      assert.equal(await fs.readFile(registry, 'utf8'), originalRegistry);
      assert.deepEqual(await fs.readdir(path.join(codexHome, '.skills-manager-backups')), []);
      assert.equal((await dispatch('list')).items[0].status, 'disabled');
    });
  }
});

test('卸载清除托管精确规则时保留用户 TOML 和多行值内的相同文字', () => {
  const skill = { name: 'abc', path: path.resolve('abc', 'SKILL.md') };
  const marker = ['# Skills Manager override', '[[skills.config]]', 'path = ' + JSON.stringify(skill.path), 'enabled = false'].join('\n');
  const before = "sample = '''\n" + marker + "\n'''\nmodel = \"fixture\"\n";
  const config = applySkillRule(before, skill, false);
  assert.equal(configRules(config).length, 1);
  assert.equal(removeSkillRule(config, skill), before);
  const editedRule = config + 'name = "external"\n';
  assert.equal(removeSkillRule(editedRule, skill), editedRule);
  const inline = '[skills]\nconfig = [{path=' + JSON.stringify(skill.path) + ',enabled=false}]\n';
  assert.equal(removeSkillRule(inline, skill), inline);
});

test('卸载可在自定义目录备份，跨卷移动回退为复制完整文件', async (t) => {
  const { dispatch, project, scratch } = await fixture(t);
  const source = await writeSkill(path.join(project, '.agents', 'skills'), 'portable', '1');
  const contents = Buffer.from([0, 1, 255, 12]);
  await fs.mkdir(path.join(source, 'node_modules'));
  await fs.writeFile(path.join(source, 'node_modules', 'support.bin'), contents);
  const { items: [installed] } = await dispatch('list');
  const backupPath = path.join(scratch, '用户备份', '我的技能');
  const rename = fs.rename;
  let crossVolumeMoves = 0;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (path.dirname(to) === backupPath && path.basename(path.dirname(from)).startsWith('.skills-manager-uninstall-')) {
      crossVolumeMoves++;
      throw Object.assign(new Error('different volumes'), { code: 'EXDEV' });
    }
    return rename(from, to);
  });
  const result = await dispatch('uninstall', { id: installed.id, backup: true, backupPath });
  assert.equal(crossVolumeMoves, 1);
  assert.equal(path.dirname(result.backup), backupPath);
  assert.equal(result.cleanupPending, undefined);
  assert.deepEqual(await fs.readFile(path.join(result.backup, 'node_modules', 'support.bin')), contents);
  await assert.rejects(fs.stat(source), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(backupPath), [path.basename(result.backup)]);
  assert.deepEqual(await fs.readdir(path.join(project, '.agents')), ['skills']);
});

test('卸载拒绝不安全的备份路径，保留技能和其他文件', async (t) => {
  const { dispatch, project, scratch } = await fixture(t);
  const scanRoot = path.join(project, '.agents', 'skills');
  const original = await writeSkill(scanRoot, 'preserve', '1');
  const notFolder = path.join(scratch, 'existing.txt');
  const linked = path.join(scratch, 'backup-link');
  await fs.writeFile(notFolder, '无关文件');
  await fs.symlink(project, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const { items: [installed] } = await dispatch('list');
  for (const [backupPath, error] of [
    ['relative-folder', /绝对路径/],
    [notFolder, /必须是文件夹/],
    [path.join(linked, 'backups'), /符号链接或目录联接/],
    [path.join(scanRoot, 'under-scan'), /扫描目录之外/],
    [path.join(original, 'inside-skill'), /扫描目录之外/],
  ]) {
    await assert.rejects(dispatch('uninstall', { id: installed.id, backup: true, backupPath }), error);
  }
  await assert.rejects(dispatch('uninstall', { id: installed.id, backup: false, backupPath: scratch }), /备份选项无效/);
  assert.match(await fs.readFile(installed.path, 'utf8'), /preserve/);
  assert.equal(await fs.readFile(notFolder, 'utf8'), '无关文件');
});

test('取消备份时卸载永久清理专属暂存目录，保留外部链接目标', async (t) => {
  const { dispatch, codexHome, scratch } = await fixture(t);
  const original = await writeSkill(path.join(codexHome, 'skills'), 'delete-without-backup', '1');
  const outside = await writeSkill(scratch, 'outside', '1');
  await fs.symlink(outside, path.join(original, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  const { items: [installed] } = await dispatch('list');
  const result = await dispatch('uninstall', { id: installed.id, backup: false });
  assert.equal(result.backup, null);
  assert.equal(result.cleanupPending, undefined);
  assert.match(await fs.readFile(path.join(outside, 'SKILL.md'), 'utf8'), /outside/);
  assert.deepEqual(await fs.readdir(codexHome), ['skills', 'skills-manager']);
  await assert.rejects(fs.stat(original), { code: 'ENOENT' });
});

test('永久清理失败时回报残留目录，仍从列表移除 Skill', async (t) => {
  const { dispatch, codexHome } = await fixture(t);
  await writeSkill(path.join(codexHome, 'skills'), 'locked-skill', '1');
  const { items: [installed] } = await dispatch('list');
  const rm = fs.rm;
  t.mock.method(fs, 'rm', async (target, options) => {
    if (path.basename(target).startsWith('.skills-manager-uninstall-')) throw new Error('测试清理失败');
    return rm(target, options);
  });
  const result = await dispatch('uninstall', { id: installed.id, backup: false });
  assert.equal(result.backup, null);
  assert.equal(path.dirname(result.cleanupPending), codexHome);
  assert.match(await fs.readFile(path.join(result.cleanupPending, 'locked-skill', 'SKILL.md'), 'utf8'), /locked-skill/);
  assert.equal((await dispatch('list')).items.length, 0);
});

test('跨卷备份或永久卸载在配置写入失败后恢复原位置', async (t) => {
  for (const backup of [true, false]) {
    await t.test(backup ? '跨卷' : '永久卸载', async (t) => {
      const { dispatch, codexHome, scratch } = await fixture(t);
      const source = { kind: 'local', input: await writeSkill(scratch, 'before-commit', '1') };
      const preview = await dispatch('preview', { source });
      const { items: [installed] } = await dispatch('install', {
        token: preview.token, keys: [preview.candidates[0].key], scope: 'personal', status: 'disabled',
      });
      const backupPath = path.join(scratch, 'custom');
      const config = path.join(codexHome, 'config.toml');
      const rename = fs.rename;
      t.mock.method(fs, 'rename', async (from, to) => {
        if (to === config) throw new Error('测试配置写入失败');
        if (path.dirname(to) === backupPath && path.basename(path.dirname(from)).startsWith('.skills-manager-uninstall-')) {
          throw Object.assign(new Error('different volumes'), { code: 'EXDEV' });
        }
        return rename(from, to);
      });
      await assert.rejects(dispatch('uninstall', {
        id: installed.id, backup, ...(backup ? { backupPath } : {}),
      }), /测试配置写入失败/);
      assert.equal((await dispatch('list')).items[0].status, 'disabled');
      assert.match(await fs.readFile(installed.path, 'utf8'), /before-commit/);
      assert.ok(!(await fs.readdir(codexHome)).some(name => name.startsWith('.skills-manager-uninstall-')));
      if (backup) assert.deepEqual(await fs.readdir(backupPath), []);
    });
  }
});
