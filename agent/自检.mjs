// 可选的离线完整性检查。只读取规则文件，不遍历用户项目或交付物。
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const expected = [
  '.gitignore', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'README.md',
  'agent/环境约定.md', 'agent/验收场景.md', 'agent/自检.mjs'
];
const errors = [];
const files = new Map();

// 按段比较真实文件名，避免在大小写不敏感的系统上隐藏迁移问题。
function exactPath(relative) {
  if (!relative || posix.isAbsolute(relative) || /[:\\]/.test(relative)) return null;
  let current = root;
  const parts = relative.split('/');
  for (const [index, part] of parts.entries()) {
    if (!part || part === '..' || part === '.' || !readdirSync(current).includes(part)) return null;
    current = join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) return null;
  }
  return current;
}

// 新流程和模板直接从规则目录发现，缺失文件由正文中的链接反查。
for (const dir of ['agent/流程', 'agent/模板']) {
  try {
    const path = exactPath(dir);
    if (!path) throw new Error('目录缺失、大小写不匹配或依赖链接');
    const names = readdirSync(path).filter(s => /\.md$/i.test(s));
    if (!names.length) throw new Error('无 Markdown 文件');
    for (const name of names) expected.push(dir + '/' + name);
  } catch (e) {
    errors.push(dir + ' — ' + e.message);
  }
}

const contents = new Map();
for (const name of expected) {
  try {
    const path = exactPath(name);
    if (!path || !lstatSync(path).isFile()) throw new Error('缺失、大小写不匹配或依赖链接');
    const body = new TextDecoder('utf-8', {fatal: true}).decode(readFileSync(path)).replace(/\r\n/g, '\n').trim();
    if (!body) throw new Error('空文件');
    if (/^(?:<{7}|={7}|>{7})(?:\s|$)/m.test(body)) throw new Error('存在未解决的合并冲突');
    if (contents.has(body)) errors.push(name + ' 与 ' + contents.get(body) + ' 内容重复');
    contents.set(body, name);
    files.set(name, body);
  } catch (e) {
    errors.push(name + ' — ' + e.message);
  }
}
for (const [name, directive] of [['CLAUDE.md', '@AGENTS.md'], ['GEMINI.md', '@./AGENTS.md']]) {
  if (files.get(name) !== directive) errors.push(name + ' 应只导入同级 AGENTS.md');
}
const core = files.get('AGENTS.md') || '';
const ids = core.match(/\bAHP-[\d.]+/g) ?? [];
if (ids.length !== 1 || !/^AHP-\d+\.\d+\.\d+$/.test(ids[0])) errors.push('AGENTS.md 应包含唯一的三段式版本标识');
if (/^\s*@/m.test(core)) errors.push('主规则存在额外导入，请排除循环引用和宿主间差异');
const sections = [...core.matchAll(/^## (\d+)\. /gm)].map(m => Number(m[1]));
if (sections.length < 6 || sections.some((n, i) => n !== i + 1)) {
  errors.push('主规则章节缺失、重号或顺序错误');
}

let links = 0;
const graph = new Map();
for (const [name, body] of files) {
  if (!/\.md$/i.test(name)) continue;
  const targets = new Set();
  graph.set(name, targets);
  for (const [, href] of body.matchAll(/\]\(([^)\n]+)\)/g)) {
    if (/^(https?:|#)/i.test(href)) continue;
    const target = posix.normalize(posix.join(posix.dirname(name), href.split('#')[0]));
    links++;
    if (posix.isAbsolute(href) || !files.has(target)) {
      errors.push(name + ' → ' + href);
      continue;
    }
    if (name === 'AGENTS.md' && targets.has(target)) errors.push('主规则存在重复入口 ' + target);
    targets.add(target);
  }
}
// 即使文件仍在，主规则或流程遗漏链接也会让另一台电脑无法按任务找到它。
const reachable = new Set(['AGENTS.md']);
for (const name of reachable) {
  for (const target of graph.get(name) ?? []) reachable.add(target);
}
for (const name of expected.filter(s => s.startsWith('agent/') && /\.md$/i.test(s))) {
  if (!reachable.has(name)) errors.push('从 AGENTS.md 无法到达 ' + name);
  else if (name.startsWith('agent/流程/') && !graph.get('AGENTS.md').has(name)) {
    errors.push('主规则缺少直接流程入口 ' + name);
  }
}
// .gitignore 的规则有顺序。只接受先排除全部，再精确放行目录和规则文件。
const patterns = (files.get('.gitignore') ?? '').split('\n').filter(s => s && !s.startsWith('#'));
const allowed = new Set(['!/agent/', '!/agent/流程/', '!/agent/模板/', ...expected.map(s => '!/' + s)]);
if (patterns.shift() !== '*' || patterns.some(s => !allowed.delete(s)) || allowed.size) {
  errors.push('.gitignore 应仅放行规则目录及核准文件，逐项检查新增路径');
}
if (process.argv.includes('--git')) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  try {
    if (git('rev-parse', '--show-prefix').trim()) throw new Error('当前规则目录不是独立仓库根');
    const missing = new Set(expected);
    for (const row of git('ls-files', '--stage', '-z').split('\0').filter(Boolean)) {
      const [meta, name] = row.split('\t');
      if (!/^100(644|755) [0-9a-f]+ 0$/.test(meta) || !missing.delete(name)) {
        errors.push('索引含非规则路径、特殊文件或冲突项 ' + JSON.stringify(name));
      }
    }
    for (const name of missing) errors.push('索引缺少 ' + name);
    if (git('diff', '--name-only', '--', '.gitignore')) errors.push('白名单与索引不一致');
  } catch (e) {
    errors.push('Git 核对失败 — ' + e.message);
  }
}
// 只提示可能改变加载结果的本地约定，不打开配置，也不替用户改它们。
for (const name of ['AGENTS.override.md', 'CLAUDE.local.md', '.claude/rules', '.cursor/rules',
  '.cursorrules', '.gemini/settings.json', '.codex/config.toml']) {
  try {
    if (exactPath(name)) console.warn('发现额外配置 ' + name + '，请核对其适用范围和加载顺序。');
  } catch {
    console.warn('无法检查附加配置位置 ' + name);
  }
}
if (errors.length) {
  console.error('发现以下问题\n' + errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log(ids[0] + ' 通过。已核对 ' + files.size + ' 个文件和 ' + links + ' 处本地引用。');
  console.log('Codex、Cursor 共用 AGENTS.md，Claude Code 和 Gemini CLI 的导入指向同一正文。');
  console.log('仅检查文件和引用。实际加载受会话根目录、宿主设置和信任状态影响。');
}
