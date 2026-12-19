import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { readHandoffDraft } from '../scripts/update-handoff.mjs';

const frontmatter = '---\nrecord: handoff\n---\n\n## 交接提示\n';

test('交接记录接受摘要标签、项目相对路径及 HTTPS 链接', async () => {
  const text = frontmatter + '- 已合并上下文摘要（本机交接摘要）。参考 docs/product-design.md 与 https://example.com/docs。\n';
  assert.equal(readHandoffDraft('演练模式\r\n' + text.replaceAll('\n', '\r\n')), text);
  const current = await readFile(new URL('../docs/handoff-record.md', import.meta.url), 'utf8');
  assert.equal(readHandoffDraft(current), current.replace(/\r\n/g, '\n').trimEnd() + '\n');
  const deferred = await readFile(new URL('../docs/browser-session-recovery.md', import.meta.url), 'utf8');
  assert.doesNotThrow(() => readHandoffDraft(frontmatter + deferred));
});

test('交接记录拒绝 Windows、UNC、Unix 本机绝对路径和 file 链接', () => {
  for (const path of [
    String.raw`C:\Users\example\context.md`, 'D:/projects/notes.md',
    String.raw`\\server\share\context.md`, '//server/share/context.md', '/home/example/context.md',
    'file:///Users/example/context.md',
  ]) {
    assert.throws(() => readHandoffDraft(frontmatter + '- 摘要（' + path + '）'), /含本机绝对路径/);
  }
});
