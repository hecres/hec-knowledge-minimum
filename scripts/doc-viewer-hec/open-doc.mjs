#!/usr/bin/env node
/**
 * HTML資料をローカルビューアで開く。
 *
 *   node open-doc.mjs <HTMLファイルのパス>
 *
 * 資料ごとに固定のURLを与えるため、同じ資料を何度出し直しても
 * タブは1枚のままで、その場で最新の内容へ入れ替わる。
 * 別の資料は別のURLになるので、並べて読みたければ別タブで開かれる。
 * 表示中の資料はファイルを保存した時点で自動的に再読込される。
 *
 * **読み手のフォーカスは決して奪わない。** ブラウザの起動は既定で行わず、
 * 既に開いているタブの更新と、他のタブの隅への通知だけで済ませる。
 * ウィンドウを前面に出す操作は読み手のクリックからしか起きない。
 *
 * 資料の出所（リポジトリ・ブランチ）はファイルの位置から自動で判別する。
 * どのセッションが作った資料かを一覧へ出す場合は --session で識別子を渡す。
 *
 *   node open-doc.mjs <HTMLファイルのパス> --session <セッション識別子>
 *
 * 環境変数
 *   HEC_DOC_VIEWER_PORT    待受ポート（既定 7357）
 *   HEC_DOC_VIEWER_LAUNCH  1 を指定したときだけ、タブが無い資料でブラウザを起動する
 *   HEC_DOC_VIEWER_SESSION セッション識別子の既定値（--session が優先）
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.HEC_DOC_VIEWER_PORT ?? 7357);
const SERVER_PATH = fileURLToPath(new URL('./doc-viewer-server.mjs', import.meta.url));
const LAUNCH = process.env.HEC_DOC_VIEWER_LAUNCH === '1';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** ビューアへのHTTP呼び出し。keep-alive を使わずソケットを都度閉じ、コマンドが即座に終われるようにする */
const call = (path, { method = 'GET', body = null, timeoutMs = 1500 } = {}) =>
  new Promise((done) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: PORT,
        path,
        method,
        agent: false,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': payload.length }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // JSON以外の応答は他プロセスがポートを使っている場合に起こる
          }
          done({ status: res.statusCode, json, text });
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', () => done(null));
    if (payload) req.write(payload);
    req.end();
  });

const health = async (timeoutMs = 700) => {
  const res = await call('/health', { timeoutMs });
  return res?.json?.ok ? res.json : null;
};

/** その資料を表示しているタブの数 */
const tabsOf = (status, name) => status?.docs?.find((doc) => doc.name === name)?.clients ?? 0;

const startServer = async () => {
  spawn(process.execPath, [SERVER_PATH], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  }).unref();
  for (let i = 0; i < 60; i += 1) {
    await sleep(100);
    const alive = await health(300);
    if (alive) return alive;
  }
  return null;
};

/** 既定ブラウザでURLを開く。PATH が絞られた環境でも動くよう、起動子は絶対パスで解決して順に試す */
const launchBrowser = (url) => {
  const candidates = [];
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    candidates.push([process.env.COMSPEC ?? `${systemRoot}\\System32\\cmd.exe`, ['/c', 'start', '', url]]);
    candidates.push([`${systemRoot}\\explorer.exe`, [url]]);
  } else if (process.platform === 'darwin') {
    candidates.push(['/usr/bin/open', [url]], ['open', [url]]);
  } else {
    candidates.push(['xdg-open', [url]], ['/usr/bin/xdg-open', [url]]);
  }
  return new Promise((done) => {
    const attempt = (index) => {
      if (index >= candidates.length) return done(false);
      const [command, args] = candidates[index];
      const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
      child.on('error', () => attempt(index + 1));
      child.on('spawn', () => {
        child.unref();
        done(true);
      });
    };
    attempt(0);
  });
};

const abort = (message) => {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
};

/** 実行元の作業リポジトリ名とブランチ名。資料の置き場所ではなく、どこで作った資料かを表す */
const originOfCwd = () => {
  let dir = process.cwd();
  for (let depth = 0; depth < 12; depth += 1) {
    if (existsSync(join(dir, '.git'))) {
      const origin = { repo: basename(dir), branch: null };
      try {
        const head = readFileSync(join(dir, '.git', 'HEAD'), 'utf8').trim();
        const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/);
        origin.branch = ref ? ref[1] : head.slice(0, 7);
      } catch {
        // ワークツリーでは HEAD をこの位置に持たないことがある
      }
      return origin;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { repo: null, branch: null };
};

/** 資料の集約先の親。本リポジトリの scratch/ 配下に種別ごとのディレクトリを切る */
const scratchRoot = () => join(resolve(dirname(fileURLToPath(import.meta.url)), '../..'), 'scratch');

/** 資料の集約先。本リポジトリの scratch/<種別>/<リポジトリ名>/ に置く */
const scratchDir = (category, repo) => {
  const dir = join(scratchRoot(), category, repo || 'misc');
  mkdirSync(dir, { recursive: true });
  return dir;
};

/**
 * 集約先の種別ディレクトリを、ビューアの走査対象として登録する。
 * ダッシュボードの種別タブは登録済みディレクトリとの位置関係で決まるため、
 * 新しい種別の資料を最初に開いた時点で登録しておく（登録は冪等）。
 */
const registerCategory = async (path) => {
  // 議事録（<作業リポジトリ>/.hec-local/minutes/<作業名>/index.html）は、置き場の minutes/ を「議事録」の種別として登録する。
  // UI モック（<作業リポジトリ>/.hec-local/mocks/<モック名>/ の中の HTML）は、置き場の mocks/ を「UI モック」の種別として登録する
  const local =
    path.match(/^(.*[\\/]\.hec-local[\\/]minutes)[\\/][^\\/]+[\\/]index\.html?$/i) ??
    path.match(/^(.*[\\/]\.hec-local[\\/]mocks)[\\/][^\\/]+[\\/].+\.html?$/i);
  if (local) {
    await call('/scan', { method: 'POST', body: { root: local[1] }, timeoutMs: 60000 });
    return;
  }
  const rel = relative(scratchRoot(), path);
  if (!rel || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return;
  const category = rel.split(sep)[0];
  if (!category || category === basename(path)) return;
  await call('/scan', { method: 'POST', body: { root: join(scratchRoot(), category) }, timeoutMs: 60000 });
};

const main = async () => {
  const args = process.argv.slice(2);
  const sessionAt = args.indexOf('--session');
  const scanAt = args.indexOf('--scan');
  const session = sessionAt >= 0 ? args[sessionAt + 1] : process.env.HEC_DOC_VIEWER_SESSION;
  const origin = originOfCwd();

  // --reports-dir / --plans-dir は資料の出力先を教えるだけ。ディレクトリが無ければ作る
  if (args.includes('--reports-dir')) return process.stdout.write(`${scratchDir('reports', origin.repo)}\n`);
  if (args.includes('--plans-dir')) return process.stdout.write(`${scratchDir('plans', origin.repo)}\n`);

  // --serve はビューアを立ち上げるだけ。停止したまま資料を開けなくなったときの復帰口
  if (args.includes('--serve')) {
    const alive = (await health()) ?? (await startServer());
    if (!alive) return abort(`ビューアを起動できなかった。ポート ${PORT} が他用途で使われている可能性がある`);
    return process.stdout.write(`ビューアは稼働中: http://127.0.0.1:${PORT}/\n登録 ${alive.docs?.length ?? 0} 件\n`);
  }

  // --stop はビューアを終了する。以後も資料を開けば自動で再起動する（常駐が既定）
  if (args.includes('--stop')) {
    if (!(await health())) return process.stdout.write('ビューアは既に停止している\n');
    await call('/stop', { method: 'POST' });
    for (let i = 0; i < 30; i += 1) {
      await sleep(100);
      if (!(await health(300))) return process.stdout.write('ビューアを停止した\n');
    }
    return abort('停止を要求したが、ビューアがまだ応答している（/stop を持たない旧版が稼働中の場合は、node プロセスを手動終了する）');
  }

  // --scan は既存資料の取り込み。表示は行わない
  if (scanAt >= 0) {
    const root = resolve(args[scanAt + 1] ?? '.');
    if (!(await health()) && !(await startServer())) return abort('ビューアを起動できなかった');
    const res = await call('/scan', { method: 'POST', body: { root }, timeoutMs: 120000 });
    if (!res?.json?.ok) return abort(`取り込みに失敗した: ${res?.status ?? '応答なし'} ${res?.text ?? ''}`);
    return process.stdout.write(
      `資料を取り込んだ: ${res.json.added} 件追加 / 登録 ${res.json.total} 件\n対象: ${root}\n`,
    );
  }

  // --session の値を資料のパスと取り違えない。--session が無いとき（sessionAt が -1）は、先頭の引数を外さない
  const target = args.filter((arg, index) => !arg.startsWith('--') && (sessionAt < 0 || index !== sessionAt + 1))[0];
  if (!target) return abort('使い方: node open-doc.mjs <HTMLファイルのパス> [--session <セッション識別子>]');

  const path = resolve(target);
  if (!existsSync(path) || !statSync(path).isFile()) return abort(`ファイルが見つからない: ${path}`);
  if (!['.html', '.htm'].includes(extname(path).toLowerCase())) {
    return abort(`HTMLファイルではない: ${path}`);
  }

  let status = await health();
  if (!status) {
    status = await startServer();
    if (!status) {
      return abort(
        `ビューアを起動できなかった。ポート ${PORT} が他用途で使われている場合は HEC_DOC_VIEWER_PORT で変更する`,
      );
    }
  }

  await registerCategory(path);

  const res = await call('/open', {
    method: 'POST',
    body: { path, session: session ?? null, repo: origin.repo, branch: origin.branch },
  });
  if (!res?.json?.ok) return abort(`ビューアへの送信に失敗した: ${res?.status ?? '応答なし'} ${res?.text ?? ''}`);
  const opened = res.json;
  // 読者へ渡すのはダッシュボード経由のURL。資料の一覧と他の資料への導線を保ったまま本文が開く。
  // 資料そのものの直URL（opened.url）は、ダッシュボードの「新しいタブで開く」から辿れる。
  const entryUrl = `http://127.0.0.1:${PORT}/?doc=${encodeURIComponent(opened.name)}`;

  if (opened.clients > 0) {
    return process.stdout.write(`開いているタブを更新した: ${opened.title}\n${entryUrl}\n`);
  }

  if (!LAUNCH) {
    const note = opened.notified > 0 ? `開いている資料のタブ${opened.notified}枚に通知した` : 'タブは開いていない';
    return process.stdout.write(
      `ビューアへ用意した（${note}。フォーカスは移動していない）: ${opened.title}\n${entryUrl}\n`,
    );
  }

  // 起動は資料の直URLで行う。タブの成立判定（tabsOf）が資料側の接続数を見ているため
  const launched = await launchBrowser(opened.url);
  if (!launched) {
    return process.stdout.write(
      `ビューアへ用意した（ブラウザを起動できなかったため手動で開く）: ${opened.title}\n${entryUrl}\n`,
    );
  }
  for (let i = 0; i < 50; i += 1) {
    await sleep(100);
    if (tabsOf(await health(300), opened.name) > 0) {
      return process.stdout.write(`タブを開いた: ${opened.title}\n${entryUrl}\n`);
    }
  }
  process.stdout.write(`ビューアへ用意した（タブの表示は未確認）: ${opened.title}\n${entryUrl}\n`);
};

await main();
