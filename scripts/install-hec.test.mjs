import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './install-hec.mjs';

const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';
const slash = (p) => p.replace(/\\/g, '/');

/** 本リポジトリと同じ構成のリポジトリと、空の COPILOT_HOME を作る */
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hec-min-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo');
  mkdirSync(join(root, 'instructions'), { recursive: true });
  writeFileSync(join(root, 'instructions', 'a.instructions.md'), '読む: {{HEC_MINIMUM_ROOT}}/references/x.md\n');
  mkdirSync(join(root, 'skills', 's-hec'), { recursive: true });
  writeFileSync(join(root, 'skills', 's-hec', 'SKILL.md'), '# s');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  const env = { COPILOT_HOME: join(dir, 'copilot'), HEC_GIT_IGNORE_FILE: join(dir, 'git-ignore') };
  writeFileSync(env.HEC_GIT_IGNORE_FILE, 'node_modules/');
  const lines = [];
  const go = (...argv) => { lines.length = 0; return run(argv, { root, env, log: (s) => lines.push(s) }); };
  return { dir, root, env, go, lines };
}

/** 拡張リポジトリを作る。skills は名前の並び */
function makeExt(dir, name, { instructions = {}, skills = [] } = {}) {
  const ext = join(dir, name);
  mkdirSync(join(ext, 'instructions'), { recursive: true });
  for (const [file, text] of Object.entries(instructions)) writeFileSync(join(ext, 'instructions', file), text);
  for (const s of skills) {
    mkdirSync(join(ext, 'skills', s), { recursive: true });
    writeFileSync(join(ext, 'skills', s, 'SKILL.md'), `# ${s}（${name}）`);
  }
  return ext;
}

test('install copies instructions with the root, links skills and scripts, adds the ignore line, and check passes', (t) => {
  const { root, env, go } = sandbox(t);
  assert.equal(go('--check'), 1, '接続前は check が 1');
  assert.equal(go(), 0);
  const copied = readFileSync(join(env.COPILOT_HOME, 'instructions', 'hec-minimum', 'a.instructions.md'), 'utf8');
  assert.equal(copied, `読む: ${slash(root)}/references/x.md\n`);
  assert.equal(realpathSync(join(env.COPILOT_HOME, 'skills', 's-hec')), realpathSync(join(root, 'skills', 's-hec')));
  assert.equal(realpathSync(join(env.COPILOT_HOME, 'scripts')), realpathSync(join(root, 'scripts')));
  assert.equal(readFileSync(env.HEC_GIT_IGNORE_FILE, 'utf8'), 'node_modules/\n.hec-local/\n');
  assert.equal(go('--check'), 0);
  assert.equal(go(), 0, '2 回目は変えずに 0');
  assert.equal(readFileSync(env.HEC_GIT_IGNORE_FILE, 'utf8'), 'node_modules/\n.hec-local/\n', '無視の行を重ねない');
  assert.ok(!existsSync(join(env.COPILOT_HOME, 'hec-minimum-ext')), '拡張を指定しなければ入口を作らない');
});

test('check reports a stale copy and install refreshes it', (t) => {
  const { root, env, go, lines } = sandbox(t);
  go();
  writeFileSync(join(root, 'instructions', 'a.instructions.md'), '新しい本文\n');
  assert.equal(go('--check'), 1);
  assert.ok(lines.some((l) => l.includes('a.instructions.md') && l.includes('古い')));
  go();
  assert.equal(readFileSync(join(env.COPILOT_HOME, 'instructions', 'hec-minimum', 'a.instructions.md'), 'utf8'), '新しい本文\n');
});

test('a link that points elsewhere is reported as a conflict and left as is', (t) => {
  const { dir, env, go, lines } = sandbox(t);
  const other = join(dir, 'other-scripts');
  mkdirSync(other);
  mkdirSync(env.COPILOT_HOME, { recursive: true });
  symlinkSync(other, join(env.COPILOT_HOME, 'scripts'), LINK_TYPE);
  assert.equal(go(), 1);
  assert.ok(lines.some((l) => l.startsWith('NG') && l.includes('scripts')));
  assert.equal(realpathSync(join(env.COPILOT_HOME, 'scripts')), realpathSync(other), '他の実体を指すリンクを変えない');
});

test('an extension adds instructions with the precedence note, adds skills, and replaces a skill of the same name', (t) => {
  const { dir, root, env, go } = sandbox(t);
  const ext = makeExt(dir, 'ext', {
    instructions: {
      'b.instructions.md': '# 拡張\n読む: {{HEC_MINIMUM_EXT_ROOT}}/projects/p/README.md と {{HEC_MINIMUM_ROOT}}/references/x.md\n',
      'c.instructions.md': '---\napplyTo: "**/*.sh"\n---\n# シェル\n',
    },
    skills: ['s-hec', 'e-hec'],
  });
  assert.equal(go('--ext', ext), 0);
  const home = env.COPILOT_HOME;
  assert.equal(realpathSync(join(home, 'hec-minimum-ext')), realpathSync(ext), '入口が拡張を指す');
  const b = readFileSync(join(home, 'instructions', 'hec-minimum-ext', 'b.instructions.md'), 'utf8');
  assert.equal(b, `> 拡張の方針。基本方針と食い違う点は、こちらに従う。\n\n# 拡張\n読む: ${slash(realpathSync(ext))}/projects/p/README.md と ${slash(root)}/references/x.md\n`);
  const c = readFileSync(join(home, 'instructions', 'hec-minimum-ext', 'c.instructions.md'), 'utf8');
  assert.equal(c, '---\napplyTo: "**/*.sh"\n---\n> 拡張の方針。基本方針と食い違う点は、こちらに従う。\n\n# シェル\n', 'frontmatter の後に足す');
  assert.equal(realpathSync(join(home, 'skills', 's-hec')), realpathSync(join(ext, 'skills', 's-hec')), '同じ名前は拡張で置き換える');
  assert.equal(realpathSync(join(home, 'skills', 'e-hec')), realpathSync(join(ext, 'skills', 'e-hec')));
  assert.equal(go('--check'), 0, '以後は入口から拡張を見つける');
  assert.equal(go(), 0);
});

test('switching or shrinking the extension removes what no longer applies and restores the base skill', (t) => {
  const { dir, root, env, go, lines } = sandbox(t);
  const home = env.COPILOT_HOME;
  const first = makeExt(dir, 'ext1', { instructions: { 'b.instructions.md': '# 1\n' }, skills: ['s-hec', 'e-hec'] });
  go('--ext', first);
  const second = makeExt(dir, 'ext2', { instructions: { 'd.instructions.md': '# 2\n' }, skills: ['f-hec'] });
  assert.equal(go('--ext', second), 0);
  assert.equal(realpathSync(join(home, 'hec-minimum-ext')), realpathSync(second));
  assert.ok(!existsSync(join(home, 'instructions', 'hec-minimum-ext', 'b.instructions.md')), '前の拡張の方針を消す');
  assert.ok(existsSync(join(home, 'instructions', 'hec-minimum-ext', 'd.instructions.md')));
  assert.equal(realpathSync(join(home, 'skills', 's-hec')), realpathSync(join(root, 'skills', 's-hec')), '置き換えを本リポジトリのスキルへ戻す');
  assert.ok(!existsSync(join(home, 'skills', 'e-hec')), '前の拡張だけのスキルを外す');
  assert.equal(realpathSync(join(home, 'skills', 'f-hec')), realpathSync(join(second, 'skills', 'f-hec')));
  rmSync(join(second, 'skills', 'f-hec'), { recursive: true });
  assert.equal(go('--check'), 1);
  assert.ok(lines.some((l) => l.startsWith('NG') && l.includes('skills/f-hec')));
  assert.equal(go(), 0);
  assert.ok(!existsSync(join(home, 'skills', 'f-hec')), '拡張から消したスキルを外す');
});

test('a broken extension entry stops the install and asks for --ext', (t) => {
  const { dir, env, go, lines } = sandbox(t);
  const ext = makeExt(dir, 'ext', { skills: ['e-hec'] });
  go('--ext', ext);
  rmSync(ext, { recursive: true, force: true });
  assert.equal(go(), 1);
  assert.ok(lines.some((l) => l.startsWith('NG') && l.includes('--ext')));
  assert.equal(go('--ext', join(dir, 'missing')), 1, '無いディレクトリは指定できない');
});

test('uninstall removes only what this repository and the extension placed', (t) => {
  const { dir, env, go } = sandbox(t);
  const ext = makeExt(dir, 'ext', { instructions: { 'b.instructions.md': '# 拡張\n' }, skills: ['e-hec'] });
  go('--ext', ext);
  const home = env.COPILOT_HOME;
  const foreign = join(dir, 'foreign');
  mkdirSync(foreign);
  symlinkSync(foreign, join(home, 'skills', 'other-hec'), LINK_TYPE);
  assert.equal(go('--uninstall'), 0);
  assert.ok(!existsSync(join(home, 'instructions', 'hec-minimum')));
  assert.ok(!existsSync(join(home, 'instructions', 'hec-minimum-ext')));
  assert.ok(!existsSync(join(home, 'skills', 's-hec')));
  assert.ok(!existsSync(join(home, 'skills', 'e-hec')));
  assert.ok(!existsSync(join(home, 'scripts')));
  assert.ok(!existsSync(join(home, 'hec-minimum-ext')));
  assert.ok(existsSync(join(home, 'skills', 'other-hec')), '他のリンクは残す');
  assert.ok(existsSync(join(dir, 'repo', 'skills', 's-hec', 'SKILL.md')), 'リンク先の実体は消さない');
  assert.ok(existsSync(join(ext, 'skills', 'e-hec', 'SKILL.md')), '拡張の実体は消さない');
  assert.equal(go(), 0, '外した後に --ext を付けずに接続すると、拡張を重ねない');
  assert.ok(!existsSync(join(home, 'hec-minimum-ext')));
  assert.ok(!existsSync(join(home, 'skills', 'e-hec')));
});
