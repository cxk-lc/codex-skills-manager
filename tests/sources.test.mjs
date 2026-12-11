import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { prepareSource, searchGitHub, searchHub } from '../skills-manager/server/sources.mjs';

const description = 'Source adapter test fixture.';
const skill = (name, version = '1.2.0') => [
  '---', 'name: ' + name, 'description: ' + description, 'metadata:', '  version: ' + version, '---', '', '# Sample', '',
].join('\n');

function zipOf(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [entryName, entryBody, mode = 0x81a4] of entries) {
    const name = Buffer.from(entryName);
    const body = Buffer.from(entryBody);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(body), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(0x0314, 4);
    local.copy(directory, 6, 4);
    directory.writeUInt32LE((mode << 16) >>> 0, 38);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, name);
    offset += local.length + name.length + body.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.reduce((count, chunk) => count + chunk.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

test('local preview snapshots files and fingerprints changes to references', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'codex-source-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await mkdir(path.join(folder, 'references'));
  await writeFile(path.join(folder, 'SKILL.md'), skill('sample', '1.0'));
  const reference = path.join(folder, 'references', 'guide.md');
  await writeFile(reference, '版本一');
  const prepared = await prepareSource({ kind: 'local', input: folder });
  t.after(prepared.dispose);
  const [candidate] = prepared.candidates;
  assert.equal(candidate.key, '.');
  assert.equal(candidate.version, '1.0');
  assert.match(candidate.revision, /^[a-f0-9]{64}$/);
  await writeFile(reference, '版本二');
  assert.equal(await readFile(path.join(candidate.root, 'references', 'guide.md'), 'utf8'), '版本一');
  const replay = await prepareSource(candidate.source);
  t.after(replay.dispose);
  assert.notEqual(replay.candidates[0].revision, candidate.revision);
});

test('SkillHub search keeps canonical publishers distinct', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.hostname, 'api.skillhub.cn');
    assert.equal(url.pathname, '/api/skills');
    assert.equal(url.searchParams.get('keyword'), '可视化工具');
    assert.equal(url.searchParams.get('page'), '2');
    return Response.json({ code: 0, data: { total: 51, skills: ['first', 'second'].map(handle => ({
      slug: 'sample', name: 'Sample', description_zh: '说明', version: '1.0.0', namespace: { handle, publicSlug: 'sample' },
    })) } });
  });
  const result = await searchHub('可视化工具', 2);
  assert.deepEqual(result.items.map(item => item.input), ['@first/sample', '@second/sample']);
  assert.equal(result.items[0].description, '说明');
  assert.equal(result.hasMore, true);
});

test('SkillHub pins the previewed publisher and version across redirects and replays', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options]);
    if (url.pathname === '/api/v1/skills/sample') return Response.json({
      namespace: { canonicalName: '@publisher/sample' }, latestVersion: { version: '2.0.0' },
    });
    if (url.pathname === '/api/v1/download') {
      return new Response(null, {
        status: 302, headers: { location: 'https://skillhub-123.cos.accelerate.myqcloud.com/safe.zip' },
      });
    }
    return new Response(zipOf([['sample-v1/SKILL.md', skill('sample')]]));
  });
  const original = await prepareSource({ kind: 'skillhub', input: 'https://skillhub.cn/skills/sample', version: '1.0.0' });
  t.after(original.dispose);
  const [candidate] = original.candidates;
  assert.equal(candidate.declaredVersion, '1.2.0');
  assert.equal(candidate.version, '1.0.0');
  assert.equal(candidate.source.input, '@publisher/sample');
  assert.equal(candidate.source.key, '.');
  assert.equal(calls[1][0].searchParams.get('slug'), '@publisher/sample');
  assert.equal(calls[1][0].searchParams.get('version'), '1.0.0');
  assert.equal(calls[2][1].headers['X-API-Key'], undefined);

  const updated = await prepareSource(candidate.source);
  t.after(updated.dispose);
  assert.equal(calls[3][0].searchParams.get('namespace'), 'publisher');
  assert.equal(calls[4][0].searchParams.get('version'), '2.0.0');
  assert.equal(updated.candidates[0].revision, '@publisher/sample@2.0.0');
});

test('SkillHub rejects archives with escape paths, streams, links and case collisions', async t => {
  for (const [name, invalid, message] of [
    ['traversal', [['../unsafe.txt', 'data']], /invalid relative path/],
    ['alternate stream', [['file.txt:stream', 'data']], /无法安全写入/],
    ['symbolic link', [['unsafe', 'target', 0xa1ff]], /符号链接/],
    ['case collision', [['ref.md', 'a'], ['REF.md', 'b']], /大小写冲突/],
  ]) {
    await t.test(name, async t => {
      t.mock.method(globalThis, 'fetch', async url => url.pathname === '/api/v1/download'
        ? new Response(zipOf([['SKILL.md', skill('sample')], ...invalid]))
        : Response.json({ namespace: { canonicalName: '@publisher/sample' }, latestVersion: { version: '1.0.0' } }));
      await assert.rejects(() => prepareSource({ kind: 'skillhub', input: '@publisher/sample' }), message);
    });
  }
});

test('GitHub searches public repository names, keeping the server result order', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.origin + url.pathname, 'https://api.github.com/search/repositories');
    assert.equal(url.searchParams.get('q'), 'agent-skills in:name is:public');
    assert.equal(url.searchParams.get('page'), '2');
    assert.equal(url.searchParams.get('per_page'), '20');
    assert.equal(url.searchParams.get('sort'), null);
    assert.equal(options.headers.Authorization, undefined);
    return Response.json({ total_count: 58, items: [
      { full_name: 'team/agent-skills', description: '可安装的 Skill', private: false },
      { full_name: 'someone/agent-skills', description: null, private: false, html_url: 'https://example.com/' },
      { full_name: 'team/private-agent-skills', private: true },
      { full_name: 'team/../agent-skills', private: false },
    ] });
  });
  assert.deepEqual(await searchGitHub('  agent-skills  ', 2), { items: [
    { name: 'team/agent-skills', input: 'https://github.com/team/agent-skills', description: '可安装的 Skill', publisher: 'team' },
    { name: 'someone/agent-skills', input: 'https://github.com/someone/agent-skills', description: '', publisher: 'someone' },
  ], page: 2, hasMore: true });
});

test('GitHub search prevents qualifier injection and caps pagination', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.searchParams.get('q'), 'agent "OR" skill in:name is:public');
    return Response.json({ total_count: 2400, items: [] });
  });
  await assert.rejects(() => searchGitHub('test in:readme'), /仓库名称关键词/);
  await assert.rejects(() => searchGitHub('owner/repo'), /直接预览/);
  await assert.rejects(() => searchGitHub('test', 51), /参数无效/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await searchGitHub('agent OR skill', 50), { items: [], page: 50, hasMore: false });
});

test('GitHub search surfaces an exhausted unauthenticated rate limit', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{}', {
    status: 403, headers: { 'X-RateLimit-Remaining': '0' },
  }));
  await assert.rejects(() => searchGitHub('agent-skills'), /HTTP 403.*频率达到上限/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('GitHub pinned directory and SKILL.md links stage a skill and retain its repository path', async t => {
  const sha = '29fa4496481f2bf9e08914ef18de2a1783b35697';
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.href, 'https://codeload.github.com/owner/repo/zip/' + sha);
    return new Response(zipOf([
      ['repo-' + sha + '/skills/sample/SKILL.md', skill('sample')],
      ['repo-' + sha + '/skills/other/SKILL.md', skill('other')],
    ]));
  });
  for (const pointer of ['tree/' + sha + '/skills/sample', 'blob/' + sha + '/skills/sample/SKILL.md']) {
    const prepared = await prepareSource({ kind: 'github', input: 'https://github.com/owner/repo/' + pointer });
    t.after(prepared.dispose);
    assert.deepEqual(prepared.candidates.map(row => row.name), ['sample']);
    assert.equal(prepared.candidates[0].revision, sha);
    assert.equal(prepared.candidates[0].key, 'skills/sample');
  }

  const collection = await prepareSource({
    kind: 'github', input: 'https://github.com/owner/repo/tree/' + sha + '/skills',
  });
  t.after(collection.dispose);
  assert.deepEqual(collection.candidates.map(row => row.name), ['other', 'sample']);
  const replay = await prepareSource(collection.candidates[1].source);
  t.after(replay.dispose);
  assert.deepEqual(replay.candidates.map(row => row.name), ['sample']);
});

test('GitHub archive body timeout falls back to pinned files for skill folders only', async t => {
  const sha = '29fa4496481f2bf9e08914ef18de2a1783b35697';
  const files = new Map([
    ['.agents/skills/sample/SKILL.md', skill('sample')],
    ['.agents/skills/sample/references/guide.md', 'Supplementary material.'],
    ['.agents/skills/other/SKILL.md', skill('other')],
    ['unrelated-large-file.bin', 'This must not be downloaded.'],
  ]);
  const commands = [];
  const tree = [...files].map(([name, data]) => {
    const oid = createHash('sha1').update('blob ' + Buffer.byteLength(data) + '\0').update(data).digest('hex');
    return '100644 blob ' + oid + '\t' + name + '\0';
  }).join('');
  t.mock.method(childProcess, 'execFile', (command, args, _options, callback) => {
    assert.equal(command, 'git');
    commands.push(args);
    const stdout = args.includes('ls-remote') ? sha + '\tHEAD\n' : args.includes('ls-tree') ? tree : '';
    callback(null, stdout, '');
  });
  const downloaded = [];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.hostname === 'codeload.github.com') return new Response(new ReadableStream({
      start(controller) { controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError')); },
    }));
    assert.equal(url.hostname, 'raw.githubusercontent.com');
    const prefix = '/owner/repo/' + sha + '/';
    assert.ok(url.pathname.startsWith(prefix));
    const name = url.pathname.slice(prefix.length);
    downloaded.push(name);
    return new Response(files.get(name));
  });

  const prepared = await prepareSource({ kind: 'github', input: 'https://github.com/owner/repo' });
  t.after(prepared.dispose);
  assert.ok(commands.some(args => args.includes('--bare') && args.includes('--template=')));
  assert.ok(commands.some(args => args.includes('fetch') && args.includes('--filter=blob:none')));
  assert.ok(!commands.some(args => args.includes('checkout')));
  assert.deepEqual(prepared.candidates.map(({ key, revision }) => [key, revision]), [
    ['.agents/skills/other', sha], ['.agents/skills/sample', sha],
  ]);
  assert.deepEqual(downloaded.sort(), [...files.keys()].filter(name => name.startsWith('.agents/')).sort());
  const sample = prepared.candidates[1];
  assert.equal(await readFile(path.join(sample.root, 'references', 'guide.md'), 'utf8'), 'Supplementary material.');

  downloaded.length = 0;
  const replay = await prepareSource(sample.source);
  t.after(replay.dispose);
  assert.deepEqual(replay.candidates.map(({ key }) => key), [sample.key]);
  assert.deepEqual(downloaded.sort(), [...files.keys()].filter(name => name.startsWith(sample.key + '/')).sort());
});

test('GitHub fallback verifies each fetched file against the pinned tree', async t => {
  const sha = '29fa4496481f2bf9e08914ef18de2a1783b35697';
  const metadata = skill('sample');
  const correct = createHash('sha1').update('blob ' + Buffer.byteLength(metadata) + '\0').update(metadata).digest('hex');
  t.mock.method(childProcess, 'execFile', (_command, args, _options, callback) => {
    const stdout = args.includes('ls-tree') ? '100644 blob ' + correct + '\tsample/SKILL.md\0' : '';
    callback(null, stdout, '');
  });
  t.mock.method(globalThis, 'fetch', async url => url.hostname === 'codeload.github.com'
    ? new Response('large', { headers: { 'Content-Length': String(128 * 1024 * 1024) } })
    : new Response(skill('modified')));
  await assert.rejects(
    () => prepareSource({ kind: 'github', input: 'https://github.com/owner/repo/tree/' + sha + '/sample' }),
    /文件与锁定的提交不一致/,
  );
});

test('SkillHub reports a timed-out response body in Chinese without a raw browser error', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError')); },
  })));
  await assert.rejects(() => searchHub('test'), error => {
    assert.equal(error.code, 'SOURCE_TIMEOUT');
    assert.match(error.message, /SkillHub.*超时.*重试/);
    assert.doesNotMatch(error.message, /aborted|TimeoutError/);
    return true;
  });
});
