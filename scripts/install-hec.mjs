#!/usr/bin/env node
/**
 * hec-knowledge-minimum を Copilot CLI のユーザー単位の置き場（`~/.copilot/`）へ接続する。
 * 拡張リポジトリを指定すると、その方針とスキルを重ねて接続する。
 *
 * 使い方:
 *   node scripts/install-hec.mjs                     接続する・更新する
 *   node scripts/install-hec.mjs --ext <拡張のパス>  拡張を重ねて接続する。以後は入口から拡張を見つける
 *   node scripts/install-hec.mjs --check             状態を確かめるだけ（変えない）。そろっていなければ終了コード 1
 *   node scripts/install-hec.mjs --uninstall         本リポジトリと拡張が張ったものだけを外す
 *
 * 接続するもの:
 *   - instructions/*.instructions.md → <COPILOT_HOME>/instructions/hec-minimum/ へ写す。
 *     `{{HEC_MINIMUM_ROOT}}` を本リポジトリの絶対パスに置き換える。Copilot CLI はユーザー単位の
 *     instructions を `.instructions.md` の実ファイルとして読むため、リンクではなく写しにする
 *   - skills/<名前>/ → <COPILOT_HOME>/skills/<名前>（ジャンクション）
 *   - scripts/ → <COPILOT_HOME>/scripts（ジャンクション）。スキルの本文が
 *     `<本スキルのディレクトリ>/../../scripts/...` でスクリプトを指すため
 *   - 全体の git の無視リストに `.hec-local/` の行を足す（作業リポジトリの、コミットしないファイルの置き場）
 *
 * 拡張を重ねるもの:
 *   - <COPILOT_HOME>/hec-minimum-ext → 拡張のルート（ジャンクション。拡張の入口）
 *   - 拡張の instructions/*.instructions.md → <COPILOT_HOME>/instructions/hec-minimum-ext/ へ写す。
 *     先頭（frontmatter があればその後）に、基本方針と食い違う点は拡張に従う旨の 1 行を足す。
 *     `{{HEC_MINIMUM_EXT_ROOT}}` を拡張の絶対パスに、`{{HEC_MINIMUM_ROOT}}` を本リポジトリの絶対パスに置き換える
 *   - 拡張の skills/<名前>/ → <COPILOT_HOME>/skills/<名前>。本リポジトリと同じ名前のスキルは、拡張の側で置き換える
 *
 * 既に別の実体を指すリンク・ディレクトリがある場所は変えず、衝突として報告する。
 * 本リポジトリか拡張のスキルを指すリンクのうち、今の対象に無いもの（消したスキル・替えた拡張のスキル）は外す。
 *
 * 環境変数:
 *   COPILOT_HOME          Copilot CLI の設定の置き場（既定 ~/.copilot）
 *   HEC_GIT_IGNORE_FILE   無視リストのファイル（既定は git の core.excludesFile、無ければ ~/.config/git/ignore）
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLACEHOLDER = '{{HEC_MINIMUM_ROOT}}';
const EXT_PLACEHOLDER = '{{HEC_MINIMUM_EXT_ROOT}}';
const IGNORE_LINE = '.hec-local/';
const INSTRUCTIONS_DIR = 'hec-minimum';
const EXT_INSTRUCTIONS_DIR = 'hec-minimum-ext';
const EXT_ENTRY = 'hec-minimum-ext';
const EXT_NOTE = '> 拡張の方針。基本方針と食い違う点は、こちらに従う。\n\n';
const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

const toSlash = (p) => p.replace(/\\/g, '/');

/** パスに何かがあるか（壊れたリンクも含む） */
const present = (p) => { try { lstatSync(p); return true; } catch { return false; } };

/** リンク（Windows ではジャンクションを含む）か */
const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** 実体のパス。たどれなければ null */
const real = (p) => { try { return realpathSync(p); } catch { return null; } };

/** リンクの指す先。先が無ければ、リンクに書かれた先 */
const linkTarget = (p) => real(p) ?? (() => { try { return resolve(dirname(p), readlinkSync(p)); } catch { return null; } })();

/** 比べられる形のパス（区切り・末尾の区切り・長いパスの接頭辞・Windows の大小をそろえる） */
const norm = (p) => {
  const s = toSlash(real(p) ?? p).replace(/^\/\/\?\//, '').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};

const samePath = (a, b) => !!a && !!b && norm(a) === norm(b);

/** p が dir の中にあるか */
const inside = (p, dir) => !!p && !!dir && norm(p).startsWith(`${norm(dir)}/`);

/** ディレクトリ直下の名前。無ければ空 */
const entries = (dir) => (existsSync(dir) ? readdirSync(dir) : []);

/** ディレクトリ直下のサブディレクトリ名。無ければ空 */
const subdirs = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : []);

/** frontmatter を壊さずに、拡張の方針の先頭へ優先の 1 行を足す */
const withExtNote = (text) => {
  const front = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  return front ? `${front[0]}${EXT_NOTE}${text.slice(front[0].length)}` : `${EXT_NOTE}${text}`;
};

/** git の全体の無視リストのパス */
function ignoreFile(env) {
  if (env.HEC_GIT_IGNORE_FILE) return env.HEC_GIT_IGNORE_FILE;
  const r = spawnSync('git', ['config', '--global', '--get', 'core.excludesFile'], { encoding: 'utf8' });
  const set = r.status === 0 ? r.stdout.trim() : '';
  if (set) return set.startsWith('~') ? join(homedir(), set.slice(1)) : set;
  const xdg = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(xdg, 'git', 'ignore');
}

/**
 * 重ねる拡張。--ext の指定、無ければ入口のリンクの先。
 * previous は入口が今指している先で、拡張を替えたときに前の拡張のリンクを見つけるために使う。
 */
function extension(argv, copilotHome) {
  const entry = join(copilotHome, EXT_ENTRY);
  const previous = isLink(entry) ? linkTarget(entry) : null;
  const at = argv.indexOf('--ext');
  if (at >= 0) {
    const given = argv[at + 1];
    if (!given || given.startsWith('--')) return { entry, error: '--ext の後に拡張のパスを書く' };
    const dir = resolve(given);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return { entry, error: `拡張のディレクトリが無い: ${toSlash(dir)}` };
    return { entry, root: real(dir), previous };
  }
  if (!present(entry)) return { entry, root: null, previous: null };
  if (!isLink(entry)) return { entry, error: `${toSlash(entry)} がリンクではない。確かめて外してから、--ext を付けて実行する` };
  if (!real(entry)) return { entry, error: `拡張の入口 ${toSlash(entry)} の先が無い。--ext <拡張のパス> を付けて張り直す` };
  return { entry, root: real(entry), previous };
}

/** 方針の写しの対象。写し先にあって元に無いファイルは消す対象にする */
function instructionItems(srcDir, destDir, dirLabel, transform) {
  const items = [];
  const sources = srcDir ? entries(srcDir).filter((n) => n.endsWith('.instructions.md')) : [];
  for (const name of sources) {
    const content = transform(readFileSync(join(srcDir, name), 'utf8'));
    const dest = join(destDir, name);
    const state = !existsSync(dest) ? 'missing' : readFileSync(dest, 'utf8') === content ? 'ok' : 'stale';
    items.push({ kind: 'file', label: `instructions/${dirLabel}/${name}`, dest, content, state });
  }
  for (const name of entries(destDir).filter((n) => !sources.includes(n))) {
    items.push({ kind: 'extra-file', label: `instructions/${dirLabel}/${name}`, dest: join(destDir, name), state: 'extra' });
  }
  return items;
}

/** リンクの状態。owned のどれかの中を指すリンクは、本リポジトリか拡張が張ったものとして張り直してよい */
function linkState(dest, target, owned) {
  if (!present(dest)) return 'missing';
  if (samePath(linkTarget(dest), target)) return 'ok';
  return isLink(dest) && owned.some((d) => inside(linkTarget(dest), d)) ? 'stale' : 'conflict';
}

/** 接続の対象を、今の状態とともに並べる */
function plan(root, copilotHome, env, ext) {
  const items = [];
  if (ext.root) {
    const state = !present(ext.entry) ? 'missing' : samePath(linkTarget(ext.entry), ext.root) ? 'ok' : isLink(ext.entry) ? 'stale' : 'conflict';
    items.push({ kind: 'link', label: `${EXT_ENTRY}（拡張の入口）`, dest: ext.entry, target: ext.root, state });
  }

  const fill = (text) => text.split(PLACEHOLDER).join(toSlash(root));
  items.push(...instructionItems(join(root, 'instructions'), join(copilotHome, 'instructions', INSTRUCTIONS_DIR), INSTRUCTIONS_DIR, fill));
  const fillExt = (text) => withExtNote(fill(text.split(EXT_PLACEHOLDER).join(toSlash(ext.root ?? ''))));
  items.push(...instructionItems(ext.root && join(ext.root, 'instructions'), join(copilotHome, 'instructions', EXT_INSTRUCTIONS_DIR), EXT_INSTRUCTIONS_DIR, fillExt));

  const baseSkills = subdirs(join(root, 'skills'));
  const extSkills = ext.root ? subdirs(join(ext.root, 'skills')) : [];
  const names = [...new Set([...baseSkills, ...extSkills])].sort();
  const owned = [root, ext.root, ext.previous].filter(Boolean).map((r) => join(r, 'skills'));
  for (const name of names) {
    const fromExt = extSkills.includes(name);
    const target = join(fromExt ? ext.root : root, 'skills', name);
    const note = !fromExt ? '' : baseSkills.includes(name) ? '（拡張で置き換え）' : '（拡張）';
    const dest = join(copilotHome, 'skills', name);
    items.push({ kind: 'link', label: `skills/${name}${note}`, dest, target, state: linkState(dest, target, owned) });
  }
  for (const name of entries(join(copilotHome, 'skills')).filter((n) => !names.includes(n))) {
    const dest = join(copilotHome, 'skills', name);
    if (isLink(dest) && owned.some((d) => inside(linkTarget(dest), d))) {
      items.push({ kind: 'extra-link', label: `skills/${name}`, dest, state: 'leftover' });
    }
  }

  const scripts = join(copilotHome, 'scripts');
  items.push({ kind: 'link', label: 'scripts', dest: scripts, target: join(root, 'scripts'), state: linkState(scripts, join(root, 'scripts'), []) });

  const ignore = ignoreFile(env);
  const lines = existsSync(ignore) ? readFileSync(ignore, 'utf8').split(/\r?\n/).map((l) => l.trim()) : [];
  items.push({ kind: 'ignore', label: `git の無視リスト ${toSlash(ignore)} の ${IGNORE_LINE}`, dest: ignore, state: lines.includes(IGNORE_LINE) || lines.includes('.hec-local') ? 'ok' : 'missing' });
  return items;
}

/** 本リポジトリと拡張が置いたものだけを外す。拡張の入口が壊れていても外せるよう、入口に書かれた先を使う */
function uninstall(root, copilotHome, log) {
  const entry = join(copilotHome, EXT_ENTRY);
  const ext = isLink(entry) ? linkTarget(entry) : null;
  for (const dir of [INSTRUCTIONS_DIR, EXT_INSTRUCTIONS_DIR]) {
    const p = join(copilotHome, 'instructions', dir);
    if (!present(p)) continue;
    rmSync(p, { recursive: true, force: true });
    log(`外した: instructions/${dir}/`);
  }
  const owned = [root, ext].filter(Boolean).map((r) => join(r, 'skills'));
  for (const name of entries(join(copilotHome, 'skills'))) {
    const p = join(copilotHome, 'skills', name);
    if (!isLink(p) || !owned.some((d) => inside(linkTarget(p), d))) continue;
    unlinkSync(p);
    log(`外した: skills/${name}`);
  }
  const scripts = join(copilotHome, 'scripts');
  if (isLink(scripts) && samePath(linkTarget(scripts), join(root, 'scripts'))) {
    unlinkSync(scripts);
    log('外した: scripts');
  }
  if (ext) {
    unlinkSync(entry);
    log(`外した: ${EXT_ENTRY}（拡張の入口。拡張の実体は残した）`);
  }
  log(`git の無視リストの ${IGNORE_LINE} は残した`);
  return 0;
}

const DONE_TEXT = { file: '写した', 'extra-file': '消した', 'extra-link': '外した', link: '張った', ignore: '足した' };
const STATE_TEXT = {
  ok: 'そろっている',
  missing: '無い',
  stale: '古い',
  conflict: '別の実体を指している（変えない）',
  extra: '元に無いファイル',
  leftover: '今の対象に無いスキルを指している',
};

/**
 * CLI の本体。終了コードを返す。
 * @param {string[]} argv
 * @param {{ root?: string, env?: NodeJS.ProcessEnv, log?: (s: string) => void }} [opts] テスト用の差し替え
 */
export function run(argv, opts = {}) {
  const root = opts.root ?? ROOT;
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((s) => console.log(s));
  const copilotHome = env.COPILOT_HOME || join(homedir(), '.copilot');
  const mode = argv.includes('--uninstall') ? 'uninstall' : argv.includes('--check') ? 'check' : 'install';
  if (mode === 'uninstall') return uninstall(root, copilotHome, log);

  const ext = extension(argv, copilotHome);
  if (ext.error) {
    log(`NG   ${ext.error}`);
    return 1;
  }
  const items = plan(root, copilotHome, env, ext);
  let problem = false;
  for (const item of items) {
    if (mode === 'check' || item.state === 'ok') {
      log(`${item.state === 'ok' ? 'ok  ' : 'NG  '} ${item.label}: ${STATE_TEXT[item.state]}`);
      if (item.state !== 'ok') problem = true;
      continue;
    }
    if (item.state === 'conflict') {
      log(`NG   ${item.label}: ${STATE_TEXT.conflict}。${toSlash(item.dest)} を確かめて外してから、もう一度実行する`);
      problem = true;
      continue;
    }
    mkdirSync(dirname(item.dest), { recursive: true });
    if (item.kind === 'file') writeFileSync(item.dest, item.content);
    if (item.kind === 'extra-file') rmSync(item.dest, { force: true });
    if (item.kind === 'extra-link') unlinkSync(item.dest);
    if (item.kind === 'link') {
      if (item.state === 'stale') unlinkSync(item.dest);
      symlinkSync(item.target, item.dest, LINK_TYPE);
    }
    if (item.kind === 'ignore') {
      const before = existsSync(item.dest) ? readFileSync(item.dest, 'utf8') : '';
      writeFileSync(item.dest, `${before}${before && !before.endsWith('\n') ? '\n' : ''}${IGNORE_LINE}\n`);
    }
    log(`${item.kind === 'link' && item.state === 'stale' ? '張り直した' : DONE_TEXT[item.kind]} ${item.label}`);
  }
  return problem ? 1 : 0;
}

// ~/.copilot/scripts のジャンクション越しに起動されても実体で比べる
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = run(process.argv.slice(2));
}
