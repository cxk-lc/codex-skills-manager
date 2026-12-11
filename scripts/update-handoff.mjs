import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptFile = fileURLToPath(import.meta.url);
const project = fileURLToPath(new URL('..', import.meta.url));
const contextLabel = '本机交接摘要';
const absolutePath = /[a-z]:\\|[a-z]:\/(?!\/)|file:\/\/|(?:^|[\s(（<\["'\x60=：])(?:[a-z]:\/\/|(?:\\\\|\/\/)[^\\/\s]+[\\/]|\/(?![\/\s）)\]}]))/i;

export function readHandoffDraft(output) {
  const text = output.replace(/\r\n/g, '\n');
  const header = text.search(/^---\nrecord: handoff\n/m);
  if (header < 0) throw new Error('生成器没有返回可识别的交接记录。');
  const record = text.slice(header).trimEnd() + '\n';
  const line = record.split('\n').findIndex(part => absolutePath.test(part));
  if (line >= 0) {
    throw new Error('交接记录第 ' + (line + 1) + ' 行含本机绝对路径。请改用项目相对路径或通用说明。');
  }
  return record;
}

function updateHandoff(contextFile) {
  const home = homedir();
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
  const generator = path.join(codexHome, 'skills', 'stable-delivery-workflow', 'scripts', 'handoff_record.py');
  if (!existsSync(generator)) throw new Error('找不到稳定交付工作流的交接记录生成器。');

  const bundledPython = path.join(home, '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'python', 'python.exe');
  const python = process.env.SKILLS_MANAGER_PYTHON
    || (existsSync(bundledPython) ? bundledPython : process.platform === 'win32' ? 'python' : 'python3');
  const scratch = contextFile ? mkdtempSync(path.join(tmpdir(), 'skills-manager-handoff-')) : null;
  try {
    const args = [generator, 'update', project, '--mode', contextFile ? 'continue' : 'new-session', '--no-hook', '--dry-run'];
    if (contextFile) {
      copyFileSync(contextFile, path.join(scratch, contextLabel));
      args.push('--context', contextLabel);
    }
    const draft = execFileSync(python, args, {
      cwd: scratch || project,
      encoding: 'utf8',
      env: { ...process.env, PYTHONUTF8: '1' },
      windowsHide: true,
    });
    const record = readHandoffDraft(draft);
    const target = path.join(project, 'docs', 'handoff-record.md');
    const staged = target + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(staged, record, { encoding: 'utf8', flag: 'wx' });
      renameSync(staged, target);
    } finally {
      rmSync(staged, { force: true });
    }
    console.log('已更新 docs/handoff-record.md。');
  } finally {
    if (scratch) {
      rmSync(path.join(scratch, contextLabel), { force: true });
      rmdirSync(scratch);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptFile) {
  try {
    if (process.argv.length > 3) throw new Error('用法：node scripts/update-handoff.mjs [摘要文件]');
    updateHandoff(process.argv[2] ? path.resolve(process.argv[2]) : null);
  } catch (error) {
    console.error(error.stdout?.trim() || error.message);
    process.exitCode = 1;
  }
}
