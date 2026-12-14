// 描いた HTML をヘッドレスブラウザで開き、Mermaid の図が描けたかを DOM で確かめる。
//
// 使い方: node mermaid-check.mjs <資料.html> [--browser <実行ファイル>]
//
// 判定は各 pre.mermaid の data-processed="true" の有無で行う。
//   処理済みでエラーの印（aria-roledescription="error"）があれば「構文エラー」（終了コード 1）
//   処理済みで印が無ければ「通過」
//   処理済みの印が無い図があれば「未検査」（CDN に接続できない等。終了コード 0）
// ブラウザが見つからない・起動できないときも止めず、終了コード 0 で「Mermaid 未検査（理由）」を 1 行出す。
// 呼び出す側（スキル）は、その 1 行を CLI の出力と報告に必ず載せる。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** ブラウザの実行ファイルを探す順。環境変数 HEC_DOC_BROWSER が最優先 */
export const BROWSER_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/microsoft-edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

export function findBrowser(env = process.env) {
  if (env.HEC_DOC_BROWSER) return existsSync(env.HEC_DOC_BROWSER) ? env.HEC_DOC_BROWSER : null;
  return BROWSER_CANDIDATES.find((p) => existsSync(p)) ?? null;
}

/**
 * ブラウザが出した DOM から、図ごとの処理済み・エラーを読む。
 * 返り値: { status: 'ok' | 'error' | 'unchecked' | 'none', diagrams: [{ index, processed, error, caption }] }
 */
export function classifyDom(html) {
  const diagrams = [];
  const re = /<pre([^>]*)class="mermaid"([^>]*)>([\s\S]*?)<\/pre>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1] + m[2];
    const after = html.slice(m.index + m[0].length, m.index + m[0].length + 400);
    const cap = /<div class="cap">([^<]*)<\/div>/.exec(after);
    diagrams.push({
      index: diagrams.length + 1,
      processed: /data-processed="true"/.test(attrs),
      error: /aria-roledescription="error"/.test(m[3]) || /Syntax error in text/.test(m[3]),
      caption: cap ? cap[1] : '',
    });
  }
  if (!diagrams.length) return { status: 'none', diagrams };
  if (diagrams.some((d) => d.processed && d.error)) return { status: 'error', diagrams };
  if (diagrams.some((d) => !d.processed)) return { status: 'unchecked', diagrams, reason: '図が描かれなかった（Mermaid の読み込み元に接続できない見込み）' };
  return { status: 'ok', diagrams };
}

/** HTML に Mermaid の図があるか（ブラウザを起こす前の確認） */
export function hasMermaid(html) {
  return /<pre[^>]*class="mermaid"/.test(html);
}

/** 資料をヘッドレスブラウザで開き、図の判定を返す */
export function checkMermaid(htmlPath, { browser, env = process.env, timeoutMs = 60000 } = {}) {
  const path = resolve(htmlPath);
  if (!hasMermaid(readFileSync(path, 'utf8'))) return { status: 'none', diagrams: [] };
  const exe = browser ?? findBrowser(env);
  if (!exe) return { status: 'unchecked', diagrams: [], reason: 'ブラウザ（Edge・Chrome）が見つからない。--browser か環境変数 HEC_DOC_BROWSER で実行ファイルを指す' };
  const profile = mkdtempSync(join(tmpdir(), 'hec-doc-mermaid-'));
  try {
    const r = spawnSync(exe, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${profile}`, '--virtual-time-budget=8000', '--dump-dom', pathToFileURL(path).href,
    ], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    if (r.error) return { status: 'unchecked', diagrams: [], reason: `ブラウザを起動できない（${r.error.message}）` };
    if (!r.stdout || !/<pre/.test(r.stdout)) return { status: 'unchecked', diagrams: [], reason: `ブラウザが DOM を出さなかった（終了コード ${r.status}）` };
    return classifyDom(r.stdout);
  } finally {
    // ブラウザの子プロセスがまだ握っていると消せないことがある。一時ディレクトリの残りは判定に影響しない
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* 消せなくてよい */ }
  }
}

/** 判定を CLI の 1〜数行にする */
export function formatMermaid(result) {
  switch (result.status) {
    case 'none': return 'Mermaid: 図なし';
    case 'ok': return `✅ Mermaid: ${result.diagrams.length} 枚すべて描けました`;
    case 'error': {
      const bad = result.diagrams.filter((d) => d.error).map((d) => `図 ${d.index}${d.caption ? `（${d.caption}）` : ''}`);
      return `❌ Mermaid: 構文エラー — ${bad.join('・')}（原稿の該当の図を直す。mermaid-syntax-checklist.md を参照）`;
    }
    default: return `⚠ Mermaid 未検査（${result.reason}）。資料を開いて図を確かめる`;
  }
}

// リンク（~/.copilot/scripts 等）越しに起動されると argv[1] はリンクのパス、import.meta.url は実体のパスになるため、実体で比べる
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const bi = args.indexOf('--browser');
  const browser = bi >= 0 ? args.splice(bi, 2)[1] : undefined;
  if (!args[0]) { console.error('usage: node mermaid-check.mjs <資料.html> [--browser <実行ファイル>]'); process.exit(2); }
  if (!existsSync(resolve(args[0]))) { console.error(`資料が見つかりません: ${resolve(args[0])}`); process.exit(2); }
  const result = checkMermaid(args[0], { browser });
  console.log(formatMermaid(result));
  process.exitCode = result.status === 'error' ? 1 : 0;
}
