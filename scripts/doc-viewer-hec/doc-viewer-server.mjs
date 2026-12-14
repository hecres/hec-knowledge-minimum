#!/usr/bin/env node
/**
 * HTML資料ビューアの常駐サーバ。
 *
 * 資料ごとに短い固定URL（/doc/<名前>）を与え、そのURLのタブが既に開いていれば
 * 新しいタブを作らずに中身を更新する。表示中ファイルの変更も自動で反映する。
 * 資料が違えばURLも違うため、別々のタブで並べて読める。
 *
 * ルート（/）は資料の一覧ダッシュボード。直近の作成・更新順に並べ、
 * 資料の出所（リポジトリ・ブランチ・セッション）と更新通知を表示する。
 *
 * URLと実ファイルの対応は一時ディレクトリへ保存するため、サーバを再起動しても
 * 同じURLで開き直せる。ブックマークもそのまま使える。
 *
 * 資料本体はそのまま配信し、末尾に自動更新クライアントだけを差し込む。
 * ラッパー（iframe 等）を挟まないため、スクロール・検索・印刷は資料本体に直接効く。
 *
 * タブを持たない資料が用意された場合は、開いている他のタブへ通知するに留める。
 * 読み手のフォーカスを奪う操作は行わない。
 *
 * 資料が相対パスで読むファイル（議事録の data/*.js、UI モックの css/・assets/ 等）は、読み込み元の資料の隣から配る。
 * 資料の URL は変えず、要求の Referer から読み込み元の資料を決める。
 * スタイルシートが読むフォント・画像のように、配ったファイルがさらに読むファイルは、そのファイルを配った資料から決める。
 *
 * 起動は open-doc.mjs が必要時に行うため、通常は直接実行しない。
 */
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { watch } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const PORT = Number(process.env.HEC_DOC_VIEWER_PORT ?? 7357);
/** タブが1枚も無いまま放置されたときに自然終了するまでの時間。0 を指定すると終了しない */
const IDLE_EXIT_MS = Number(process.env.HEC_DOC_VIEWER_IDLE_MINUTES ?? 480) * 60 * 1000;
/** ダッシュボードに並べる最大件数 */
const LIST_LIMIT = Number(process.env.HEC_DOC_VIEWER_LIST_LIMIT ?? 30);
/** 対応表に残す最大件数 */
const REGISTRY_LIMIT = 200;
const CLIENT_PATH = fileURLToPath(new URL('./doc-viewer-client.js', import.meta.url));
const STREAM_PATH = fileURLToPath(new URL('./doc-viewer-stream.js', import.meta.url));
const DASHBOARD_PATH = fileURLToPath(new URL('./doc-viewer-dashboard.html', import.meta.url));
const REGISTRY_PATH = join(tmpdir(), `hec-doc-viewer-${PORT}.json`);
const LOG_PATH = join(tmpdir(), `hec-doc-viewer-${PORT}.log`);
/** 停止したビューアを再開するコマンド。ダッシュボードへ埋め込んで案内する */
const SERVE_COMMAND = `node "${fileURLToPath(new URL('./open-doc.mjs', import.meta.url))}" --serve`;

/** 資料の集約先（本リポジトリの scratch/）。この下の走査ディレクトリでは、直下のフォルダ名が資料の出所を表す */
const SCRATCH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../scratch');
/**
 * 一括削除で残す種別。どちらも作業の副産物ではない。
 * 議事録（minutes）は各セッションが書き続ける記録のビューア、UI モック（mocks）はデザインの基準として版を重ねる資料である。
 * 種別の名前は走査ディレクトリの名前（作業リポジトリの .hec-local/minutes/・.hec-local/mocks/）から付く
 */
const KEEP_CATEGORIES = new Set(['minutes', 'mocks']);
/** 資料の隣から配るファイルの種類 */
const ASSET_TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};
/**
 * 配ったファイルの URL（/doc/ からの相対）と、そのファイルを配った資料の名前の対応。
 * スタイルシートが読むフォント・画像の要求は、Referer がスタイルシートを指すため、ここから読み込み元の資料を引く。
 * 別の資料が同じ相対パスのファイルを配ると、後から配った資料で上書きされる
 */
const assetOwners = new Map();

/** 既存資料を拾い集めるディレクトリ */
const roots = new Set();
/** 走査で潜らないディレクトリ */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.claude', 'Library', 'Temp', 'obj', 'bin',
  'dist', 'build', '.vs', '.idea', 'Logs', 'UserSettings',
]);
const SCAN_DEPTH = 6;

/** 資料の状態。キーはURLに使う名前 */
const docs = new Map();
/** ダッシュボードを開いているタブ */
const dashboards = new Set();
let lastActivity = Date.now();

const log = (message) => {
  try {
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // ログが書けないこと自体は動作に影響しない
  }
};

// 1タブの異常で配信全体が落ちないようにする
process.on('uncaughtException', (error) => log(`uncaughtException: ${error?.stack ?? error}`));
process.on('unhandledRejection', (error) => log(`unhandledRejection: ${error?.stack ?? error}`));

const isHtml = (path) => ['.html', '.htm'].includes(extname(path).toLowerCase());

const docUrl = (entry) => `http://${HOST}:${PORT}/doc/${encodeURIComponent(entry.name)}`;

const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

const sendJson = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

const sendText = (res, status, body, type = 'text/plain; charset=utf-8') => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
};

// ---- 資料の素性 -------------------------------------------------------------

/** 資料の冒頭から題名を読む */
const readTitle = async (path) => {
  try {
    const head = (await readFile(path, 'utf8')).slice(0, 20000);
    const title = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (title) {
      const text = title[1].replace(/\s+/g, ' ').trim();
      if (text) return text;
    }
  } catch {
    // 読めない場合はファイル名だけで扱う
  }
  return basename(path);
};

/** 資料が属するリポジトリ名とブランチ名を、ファイルの位置から遡って求める */
const readOrigin = (path) => {
  let dir = dirname(path);
  for (let depth = 0; depth < 12; depth += 1) {
    const gitPath = join(dir, '.git');
    if (existsSync(gitPath)) {
      const origin = { repo: basename(dir), branch: null };
      try {
        const head = readFileSync(join(gitPath, 'HEAD'), 'utf8').trim();
        const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/);
        origin.branch = ref ? ref[1] : head.slice(0, 7);
      } catch {
        // ワークツリーや submodule では HEAD を読めないことがある
      }
      return origin;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { repo: null, branch: null };
};

/** git が追跡しているファイルか。リポジトリの外や git が無い環境では false */
const isGitTracked = (path) =>
  new Promise((done) => {
    // ビューアはコンソールを持たずに常駐するため、子プロセスの窓が一瞬開かないようにする
    execFile(
      'git',
      ['-C', dirname(path), 'ls-files', '--error-unmatch', '--', basename(path)],
      { windowsHide: true, timeout: 10000 },
      (error) => done(!error),
    );
  });

/** 追跡状態が未判定の資料を判定する。一覧の描画ごとに git を呼ばないよう、結果は資料に持たせる */
const resolveTracked = async (entries) => {
  let changed = false;
  for (const entry of entries) {
    if (entry.tracked !== null) continue;
    entry.tracked = await isGitTracked(entry.path);
    changed = true;
  }
  if (changed) saveRegistry();
  return changed;
};

// ---- 対応表 -----------------------------------------------------------------

const newEntry = (name, path, extra = {}) => ({
  name,
  path,
  title: extra.title ?? basename(path),
  repo: extra.repo ?? null,
  branch: extra.branch ?? null,
  session: extra.session ?? null,
  openedAt: extra.openedAt ?? Date.now(),
  pinned: extra.pinned === true,
  unread: extra.unread === true,
  lastChangeAt: extra.lastChangeAt ?? 0,
  // 更新判定の基準になる mtime。0 のままだと、無関係なイベントでも「更新あり」と誤判定する
  v: extra.v ?? 0,
  // git 追跡中か。null は未判定。追跡中の資料はリポジトリの資産なので一括削除の対象にしない
  tracked: typeof extra.tracked === 'boolean' ? extra.tracked : null,
  // 資料が読んだファイルの絶対パスと、配ったときの mtime。ビューアを再起動しても開いたままのタブの更新を拾えるよう、対応表へ残す
  assets: new Map(Object.entries(extra.assets ?? {})),
  clients: new Set(),
  watcher: null,
  assetWatcher: null,
});

const saveRegistry = () => {
  try {
    const all = [...docs.values()].sort((a, b) => b.openedAt - a.openedAt);
    // ピン留めした資料は件数の上限に関わらず残す
    const kept = [...all.filter((entry) => entry.pinned), ...all.filter((entry) => !entry.pinned).slice(0, REGISTRY_LIMIT)];
    const table = {};
    for (const entry of kept) {
      table[entry.name] = {
        path: entry.path,
        title: entry.title,
        repo: entry.repo,
        branch: entry.branch,
        session: entry.session,
        openedAt: entry.openedAt,
        pinned: entry.pinned,
        unread: entry.unread,
        lastChangeAt: entry.lastChangeAt,
        v: entry.v,
        tracked: entry.tracked,
        assets: Object.fromEntries(entry.assets),
      };
    }
    writeFileSync(REGISTRY_PATH, JSON.stringify({ roots: [...roots], docs: table }, null, 2), 'utf8');
  } catch (error) {
    log(`registry save failed: ${error}`);
  }
};

const loadRegistry = () => {
  try {
    const saved = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'));
    const table = saved.docs ?? saved;
    for (const root of saved.roots ?? []) roots.add(root);
    for (const [name, value] of Object.entries(table)) {
      const stored = typeof value === 'string' ? { path: value } : value;
      docs.set(name, newEntry(name, stored.path, stored));
    }
  } catch {
    // 対応表が無い状態から始めてよい
  }
};

/** 登録済みのディレクトリを歩いて、まだ載っていないHTML資料を拾う */
const scanRoots = async () => {
  let added = 0;
  const visit = async (dir, depth, root) => {
    if (depth > SCAN_DEPTH) return;
    let items;
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = join(dir, item.name);
      if (item.isDirectory()) {
        if (SKIP_DIRS.has(item.name) || item.name.startsWith('.')) continue;
        await visit(full, depth + 1, root);
        continue;
      }
      if (!item.isFile() || !isHtml(full)) continue;
      if (findEntry(full)) continue;
      const title = await readTitle(full);
      // 集約先では、走査ディレクトリ直下のフォルダ名が資料の出所を表す。集約先の外（議事録の置き場等）は、ファイルの位置から求める
      const segments = relative(root, full).split(sep);
      const origin = isInside(SCRATCH_ROOT, root) && segments.length > 1 ? { repo: segments[0], branch: null } : readOrigin(full);
      let openedAt = Date.now();
      let v = 0;
      try {
        v = (await stat(full)).mtimeMs;
        openedAt = v;
      } catch {
        // 読めないものは現在時刻で扱う
      }
      const entry = newEntry(nameFor(full), full, { title, ...origin, openedAt, v });
      docs.set(entry.name, entry);
      added += 1;
    }
  };
  for (const root of roots) await visit(root, 0, root);
  if (added > 0) saveRegistry();
  return added;
};

/** dir の中（dir 自身を含む）にある path か */
const isInside = (dir, path) => {
  const rel = relative(dir, path);
  return !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
};

/**
 * URLに使う名前を決める。既に別の資料が使っている名前なら連番を足す。
 * index.html はディレクトリの顔なので、ディレクトリの名前を使う（議事録の .hec-local/minutes/<作業名>/index.html 等）
 */
const nameFor = (path) => {
  const file = basename(path);
  const stem = /^index\.html?$/i.test(file) ? basename(dirname(path)) : file.replace(/\.[^.]+$/, '');
  const base =
    stem
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'doc';
  for (let i = 1; ; i += 1) {
    const name = i === 1 ? base : `${base}-${i}`;
    const existing = docs.get(name);
    if (!existing || samePath(existing.path, path)) return name;
  }
};

/**
 * 資料の種別。集約先（走査対象ディレクトリ）のどれに属するかだけで決まる。
 * 資料は必ずいずれかの種別を持ち、集約先の外にある資料は other にまとまる。
 * 種別に何を与えるかはここだけが決め、一覧の絞り込みも表示もこの値に従う。
 */
const categoryOf = (path) => {
  for (const root of roots) {
    const rel = relative(root, path);
    if (rel && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)) return basename(root);
  }
  return 'other';
};

const findEntry = (path) => {
  for (const entry of docs.values()) if (samePath(entry.path, path)) return entry;
  return null;
};

// ---- 通知 -------------------------------------------------------------------

/** 購読者へ1件配る。伝送路（WebSocket / EventSource）の違いはチャンネルが吸収する */
const push = (clients, event, data) => {
  const message = { event, data };
  for (const channel of [...clients]) {
    try {
      channel.send(message);
    } catch (error) {
      clients.delete(channel);
      log(`drop dead client: ${error}`);
    }
  }
};

/** ダッシュボードへ並べる一覧。更新が新しい順 */
const listForDashboard = async () => {
  const rows = [];
  const stale = [];
  for (const entry of docs.values()) {
    let updatedAt = entry.openedAt;
    let missing = false;
    try {
      updatedAt = (await stat(entry.path)).mtimeMs;
    } catch {
      missing = true;
    }
    if (missing) {
      // ピン留めしたものは、一時的に読めないだけの場合に備えて残す
      if (!entry.pinned) stale.push(entry.name);
      continue;
    }
    rows.push({
      name: entry.name,
      url: docUrl(entry),
      title: entry.title,
      repo: entry.repo,
      branch: entry.branch,
      session: entry.session,
      // git 追跡中の資料はリポジトリの資産。置き場所に関わらず、消してよい作業資料とは別の種別にする
      category: entry.tracked ? 'reference' : categoryOf(entry.path),
      updatedAt,
      openedAt: entry.openedAt,
      pinned: entry.pinned,
      unread: entry.unread,
      tracked: entry.tracked,
      lastChangeAt: entry.lastChangeAt,
      clients: entry.clients.size,
    });
  }
  rows.sort((a, b) => b.updatedAt - a.updatedAt);
  // ピン留めは先頭に固め、表示件数の上限から外す
  const result = [...rows.filter((row) => row.pinned), ...rows.filter((row) => !row.pinned).slice(0, LIST_LIMIT)];
  if (stale.length > 0) {
    for (const name of stale) {
      disarmWatcher(docs.get(name));
      docs.delete(name);
    }
    saveRegistry();
    // 消えた資料が一覧から外れたことを、開いているダッシュボードへ即時反映する
    push(dashboards, 'state', { docs: result });
  }
  return result;
};

const pushDashboardState = async () => {
  if (dashboards.size === 0) return;
  push(dashboards, 'state', { docs: await listForDashboard() });
};

/** 追跡状態の判定を待たずに一覧を出し、判定が済んだら描き直す */
const resolveTrackedThenPush = () => {
  resolveTracked([...docs.values()]).then((changed) => {
    if (changed) pushDashboardState();
  });
};

/** 資料に動きがあったことを、ダッシュボードと他の資料のタブへ知らせる */
const notifyActivity = async (entry, kind) => {
  entry.lastChangeAt = Date.now();
  // 誰も表示していない資料だけを未読にする。表示中の資料は目の前で内容が入れ替わるため既読のまま
  if (entry.clients.size === 0 && !entry.unread) {
    entry.unread = true;
    saveRegistry();
  }
  const activity = { kind, title: entry.title, url: docUrl(entry), name: entry.name };
  push(dashboards, 'activity', activity);
  await pushDashboardState();
  let notified = dashboards.size;
  for (const other of docs.values()) {
    if (other === entry || other.clients.size === 0) continue;
    if (kind === 'opened') {
      push(other.clients, 'announce', activity);
      notified += other.clients.size;
    }
  }
  return notified;
};

// ---- 監視 -------------------------------------------------------------------

/**
 * 資料が読んだファイル（CSS・JS・画像等）の更新を監視する。
 * 資料の隣の別のファイルで再読込しないよう、イベントの対象ではなく、配ったファイルの mtime の変化で判定する
 */
const armAssetWatcher = (entry) => {
  if (entry.assetWatcher || entry.assets.size === 0) return;
  let timer = null;
  try {
    entry.assetWatcher = watch(dirname(entry.path), { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        let updated = false;
        for (const [path, served] of entry.assets) {
          try {
            const { mtimeMs } = await stat(path);
            if (mtimeMs === served) continue;
            entry.assets.set(path, mtimeMs);
            updated = true;
          } catch {
            // 上書き保存の途中は一瞬消えて見える。書き終えたときのイベントで判定する
          }
        }
        if (!updated) return;
        saveRegistry();
        push(entry.clients, 'changed', {});
        await notifyActivity(entry, 'updated');
      }, 200);
    });
    entry.assetWatcher.on('error', (error) => {
      log(`asset watch failed for ${entry.path}: ${error}`);
      entry.assetWatcher?.close();
      entry.assetWatcher = null;
    });
  } catch (error) {
    log(`asset watch failed for ${entry.path}: ${error}`);
  }
};

/** 表示中ファイルの更新を監視する。ファイル単体の監視は保存方式によって外れるためディレクトリを見る */
const armWatcher = (entry) => {
  armAssetWatcher(entry);
  if (entry.watcher) return;
  // 基準の mtime が未取得なら先に取る。Windows の fs.watch は変更が集中するとファイル名なしのイベントを出し、
  // 同じディレクトリを見ている全資料へ届くため、基準が無いままだと一斉に「更新あり」になってしまう
  if (!entry.v) {
    stat(entry.path)
      .then((stats) => {
        if (!entry.v) entry.v = stats.mtimeMs;
      })
      .catch(() => {
        // 消えている場合は監視側で拾う
      });
  }
  const name = basename(entry.path);
  let timer = null;
  try {
    entry.watcher = watch(dirname(entry.path), (_type, changed) => {
      if (changed && basename(changed) !== name) return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        let stats = null;
        try {
          stats = await stat(entry.path);
        } catch {
          // 上書き保存の途中は一瞬消えて見えるため、少し置いてから消滅と判断する
          await new Promise((wake) => setTimeout(wake, 700));
          try {
            stats = await stat(entry.path);
          } catch {
            if (!entry.pinned) {
              disarmWatcher(entry);
              docs.delete(entry.name);
              saveRegistry();
            }
            await pushDashboardState();
            return;
          }
        }
        if (stats.mtimeMs === entry.v) return;
        entry.v = stats.mtimeMs;
        entry.title = await readTitle(entry.path);
        push(entry.clients, 'changed', {});
        await notifyActivity(entry, 'updated');
      }, 200);
    });
  } catch (error) {
    log(`watch failed for ${entry.path}: ${error}`);
  }
};

const disarmWatcher = (entry) => {
  // 一覧生成が同時に走ると、既に削除済みの資料を渡されることがある
  if (!entry) return;
  entry.watcher?.close();
  entry.watcher = null;
  entry.assetWatcher?.close();
  entry.assetWatcher = null;
};

/** ダッシュボードが開いている間は、一覧に載る資料をすべて監視する */
const syncWatchers = () => {
  for (const entry of docs.values()) {
    if (entry.clients.size > 0 || dashboards.size > 0) armWatcher(entry);
    else disarmWatcher(entry);
  }
};

// ---- 配信 -------------------------------------------------------------------

/**
 * 資料が相対パスで読むファイルを、読み込み元の資料の隣から配る。
 * 資料は /doc/<名前> で配るため、資料の中の data/config.js は /doc/data/config.js として要求される。
 * 読み込み元は Referer（同じオリジンの /doc/<名前>）で決め、その資料のディレクトリの外は配らない。
 * Referer が配ったファイル（/doc/css/common.css 等）を指すときは、そのファイルを配った資料を読み込み元とする
 */
const serveAsset = async (req, rel, res) => {
  let referrer = null;
  try {
    const ref = new URL(req.headers.referer ?? '');
    if (ref.host === `${HOST}:${PORT}` && ref.pathname.startsWith('/doc/')) {
      const refName = decodeURIComponent(ref.pathname.slice('/doc/'.length));
      referrer = docs.get(refName) ?? docs.get(assetOwners.get(refName) ?? '');
    }
  } catch {
    // Referer が無い・読めない要求は、資料の名前として扱った結果（404）を返す
  }
  const type = ASSET_TYPES[extname(rel).toLowerCase()];
  if (!referrer || !type) return false;
  const base = dirname(referrer.path);
  const path = resolve(base, rel);
  if (!isInside(base, path)) return false;
  let body;
  let mtimeMs;
  try {
    // 読む前に mtime を取る。読んだ直後の書き込みを、配った内容と同じとみなして取りこぼさないためである
    ({ mtimeMs } = await stat(path));
    body = await readFile(path);
  } catch {
    return false;
  }
  assetOwners.set(rel, referrer.name);
  if (referrer.assets.get(path) !== mtimeMs) {
    referrer.assets.set(path, mtimeMs);
    saveRegistry();
  }
  // 購読が始まった後で読まれたファイル（遅れて読む画像等）でも、監視を始める
  if (referrer.watcher) armAssetWatcher(referrer);
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store, must-revalidate' });
  res.end(body);
  return true;
};

const serveDoc = async (req, url, res) => {
  const name = decodeURIComponent(url.pathname.slice('/doc/'.length));
  const entry = docs.get(name);
  if (!entry && (await serveAsset(req, name, res))) return;
  if (!entry) return sendText(res, 404, `この名前の資料は登録されていない: ${name}`);
  let html;
  try {
    html = await readFile(entry.path, 'utf8');
  } catch {
    return sendText(res, 404, `資料が見つからない: ${entry.path}`);
  }
  entry.title = await readTitle(entry.path);
  try {
    entry.v = (await stat(entry.path)).mtimeMs;
  } catch {
    // 直後に消えた場合は監視側で拾う
  }
  // defer は記述順に実行されるため、受信部が先に用意される
  const client =
    '<script src="/viewer-stream.js" defer></script>\n<script src="/viewer-client.js" defer></script>';
  // 最後の </body> の直前へ入れる。資料のスクリプトのコメント等に同じ文字列があっても、そこへ入れるとスクリプトが途中で切れる
  let bodyEnd = -1;
  for (const match of html.matchAll(/<\/body>/gi)) bodyEnd = match.index;
  const injected = bodyEnd >= 0
    ? `${html.slice(0, bodyEnd)}${client}\n${html.slice(bodyEnd)}`
    : `${html}\n${client}`;
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store, must-revalidate',
  });
  res.end(injected);
};

// ---- 伝送路 -----------------------------------------------------------------

/**
 * 通知は WebSocket で配り、繋がらない環境でだけ EventSource へ退避する。
 *
 * ブラウザが同じ host:port へ張れる HTTP 接続は6本までで、この枠はタブでもウィンドウでもなく
 * プロファイル全体で共有される。通知を EventSource で受けると、ダッシュボード1枚と表示中の資料1枚で
 * 2本を占有し続けるため、セッションを3つ4つと並行させれば枠は尽きる。尽きると資料本体
 * （/doc/<名前>）の取得要求が送信されないまま待たされ、一覧の選択には応じるのに中身が
 * 切り替わらない状態になる。WebSocket はこの枠とは別のソケットプールを使うため、
 * 並行数が増えても資料の表示を妨げない。
 */

/** ハンドシェイクの署名に使う、仕様で定められた固定値 */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** 受け取りを許すフレームの上限。こちらから要求を出さない以上、大きな本文が届くこと自体が異常 */
const WS_MAX_FRAME = 1 << 20;
/** 接続の生存確認を送る間隔 */
const PING_MS = 25000;

/**
 * ハンドシェイクで名乗られたオリジンのうち、このサーバ自身とみなせるもの。
 *
 * WebSocket の接続確立には CORS が適用されない。検証しないと、読み手がたまたま開いた
 * 任意のページから接続され、資料のタイトル・リポジトリ名・ブランチ名が読み取れる状態になる。
 */
const SELF_ORIGINS = new Set([`http://${HOST}:${PORT}`, `http://localhost:${PORT}`, `http://[::1]:${PORT}`]);

/** ブラウザは必ずオリジンを名乗る。名乗らない接続（スクリプト等）はこの経路で守れる相手ではないため通す */
const originAllowed = (req) => !req.headers.origin || SELF_ORIGINS.has(req.headers.origin);

/** テキストフレームを組み立てる。長さは UTF-8 のバイト数で表す（文字数ではない） */
const encodeTextFrame = (text) => {
  const body = Buffer.from(text, 'utf8');
  let head;
  if (body.length < 126) {
    head = Buffer.alloc(2);
    head[1] = body.length;
  } else if (body.length < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(body.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(body.length), 2);
  }
  head[0] = 0x81; // 分割しないテキストフレーム
  return Buffer.concat([head, body]);
};

/** 制御フレーム。本文は125バイト以下と決まっているため、長さ表記は1バイトで足りる */
const encodeControlFrame = (opcode, body = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from([0x80 | opcode, body.length]), body]);

/**
 * 届いたフレームを読む。こちらは配るだけで本文を使わないため、切断と生存確認にだけ応じる。
 * 仕様に反するフレームは解釈を続けない。判断は呼び出し側へ返し、接続を切らせる。
 */
const readFrames = (socket, state, chunk) => {
  state.buffer = state.buffer.length > 0 ? Buffer.concat([state.buffer, chunk]) : chunk;
  for (;;) {
    const buf = state.buffer;
    if (buf.length < 2) return 'wait';
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let length = buf[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < offset + 2) return 'wait';
      length = buf.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buf.length < offset + 8) return 'wait';
      const wide = buf.readBigUInt64BE(offset);
      if (wide > BigInt(WS_MAX_FRAME)) return 'error';
      length = Number(wide);
      offset += 8;
    }
    // クライアントから届くフレームは必ずマスクされている
    if (!masked || length > WS_MAX_FRAME) return 'error';
    if (buf.length < offset + 4 + length) return 'wait';
    state.buffer = buf.subarray(offset + 4 + length);
    if (opcode === 0x8) return 'close';
    if (opcode === 0x9) {
      const mask = buf.subarray(offset, offset + 4);
      const body = Buffer.from(buf.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
      socket.write(encodeControlFrame(0xa, body.subarray(0, 125)));
    }
    // 本文（0x0 / 0x1 / 0x2）と生存確認への応答（0xa）は読み飛ばす
  }
};

/**
 * 購読を対応表へ繋ぎ、後始末の関数を返す。
 * id 無しはダッシュボード、id 付きは資料タブからの購読を表す。資料の実在は呼び出し側が確かめる。
 */
const subscribe = async (channel, id) => {
  if (!id) {
    dashboards.add(channel);
    syncWatchers();
    push(new Set([channel]), 'state', { docs: await listForDashboard() });
    // 画面を出したあとで、登録ディレクトリに増えた資料を拾い直す
    scanRoots().then((added) => {
      if (added > 0) {
        syncWatchers();
        pushDashboardState();
      }
      resolveTrackedThenPush();
    });
    return () => {
      dashboards.delete(channel);
      syncWatchers();
    };
  }
  const entry = docs.get(id);
  readTitle(entry.path).then((title) => {
    entry.title = title;
  });
  entry.clients.add(channel);
  // 表示されたら既読にする
  if (entry.unread) {
    entry.unread = false;
    saveRegistry();
  }
  armWatcher(entry);
  pushDashboardState();
  return () => {
    entry.clients.delete(channel);
    syncWatchers();
    pushDashboardState();
  };
};

/** WebSocket で接続できない環境のための控え。伝送路の違いを除けば扱いは同じ */
const serveEvents = async (req, url, res) => {
  const id = url.searchParams.get('id');
  if (id && !docs.has(id)) return sendText(res, 404, '資料が登録されていない');
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  });
  res.write(': connected\n\n');
  const channel = {
    send: (message) => res.write(`event: ${message.event}\ndata: ${JSON.stringify(message.data)}\n\n`),
  };
  const ping = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(ping);
    }
  }, PING_MS);
  let dropped = false;
  const detach = await subscribe(channel, id);
  const drop = () => {
    if (dropped) return;
    dropped = true;
    clearInterval(ping);
    detach();
  };
  req.on('close', drop);
  res.on('error', drop);
  // 購読を繋ぐ間に切れていた場合、close は既に流れ終わっている
  if (req.destroyed) drop();
};

/** WebSocket として接続を引き受ける。引き受けられない要求は接続ごと閉じる */
const handleUpgrade = async (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  const id = url.searchParams.get('id');
  const key = req.headers['sec-websocket-key'];
  const acceptable =
    url.pathname === '/events' &&
    typeof key === 'string' &&
    req.headers['sec-websocket-version'] === '13' &&
    originAllowed(req) &&
    (!id || docs.has(id));
  if (!acceptable) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  socket.setNoDelay(true);
  // 圧縮拡張（permessage-deflate）は名乗り返さない。合意しなければ相手も使わない
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${createHash('sha1')
        .update(key + WS_GUID)
        .digest('base64')}\r\n` +
      '\r\n'
  );
  const channel = { send: (message) => socket.write(encodeTextFrame(JSON.stringify(message))) };
  const ping = setInterval(() => {
    try {
      socket.write(encodeControlFrame(0x9));
    } catch {
      clearInterval(ping);
    }
  }, PING_MS);
  const state = { buffer: Buffer.alloc(0) };
  let detach = null;
  let dropped = false;
  const drop = () => {
    if (dropped) return;
    dropped = true;
    clearInterval(ping);
    detach?.();
    socket.destroy();
  };
  const feed = (chunk) => {
    let status;
    try {
      status = readFrames(socket, state, chunk);
    } catch (error) {
      log(`websocket frame failed: ${error}`);
      status = 'error';
    }
    if (status === 'wait') return;
    if (status === 'close') socket.write(encodeControlFrame(0x8));
    drop();
  };
  // 相手が送信を終えた時点で購読も終わりとみなす。HTTP サーバのソケットは書き込み側を
  // 開いたままにするため、end を拾わないと close は来ず、閉じたタブが対応表に残り続ける
  socket.on('end', drop);
  socket.on('close', drop);
  socket.on('error', drop);
  socket.on('data', feed);
  if (head?.length > 0) feed(head);
  detach = await subscribe(channel, id);
  // 購読を繋ぐ間に切れていた場合、後始末が漏れないようにここで外す
  if (dropped) detach();
};

const readBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
};

const handleOpen = async (req, url, res) => {
  const body = req.method === 'POST' ? await readBody(req) : {};
  const param = body.path ?? url.searchParams.get('p');
  if (!param) return sendJson(res, 400, { error: 'path is required' });
  const path = resolve(param);
  if (!isHtml(path)) return sendJson(res, 400, { error: 'html only', path });
  try {
    await stat(path);
  } catch {
    return sendJson(res, 404, { error: 'not found', path });
  }

  const title = await readTitle(path);
  // 資料の置き場所ではなく、実行元の作業リポジトリを出所とする（集約先へ出力しても出所が保たれる）
  const origin = body.repo ? { repo: body.repo, branch: body.branch ?? null } : readOrigin(path);
  const session = body.session ?? url.searchParams.get('session') ?? null;
  let entry = findEntry(path);
  const isNew = !entry;
  if (!entry) {
    entry = newEntry(nameFor(path), path, { title, ...origin, session });
    docs.set(entry.name, entry);
  } else {
    entry.title = title;
    entry.repo = origin.repo ?? entry.repo;
    entry.branch = origin.branch ?? entry.branch;
    if (session) entry.session = session;
  }
  try {
    // ここで届いた書き込み自体を基準にする。直後に監視が同じ書き込みを拾っても二重に通知しない
    entry.v = (await stat(path)).mtimeMs;
  } catch {
    // 直後に消えた場合は監視側で拾う
  }
  saveRegistry();
  syncWatchers();
  resolveTrackedThenPush();

  // 既にこの資料のタブが開いていれば、新しいタブを作らずそのタブを更新する
  if (entry.clients.size > 0) push(entry.clients, 'reload', {});
  const notified = await notifyActivity(entry, isNew ? 'opened' : 'updated');

  sendJson(res, 200, {
    ok: true,
    name: entry.name,
    clients: entry.clients.size,
    notified: entry.clients.size > 0 ? 0 : notified,
    title: entry.title,
    url: docUrl(entry),
  });
};

// ---- 資料の削除 ---------------------------------------------------------------

/** 削除をゴミ箱への移動で行えるか。Windows 以外ではファイルを直接消す */
const CAN_RECYCLE = process.platform === 'win32';
/** 削除の確認文に添える、消したあとの行き先。ダッシュボードへ埋め込む */
const DELETE_NOTE = CAN_RECYCLE ? 'ゴミ箱へ移すので、あとから戻せます。' : 'ファイルごと消えます。';

/**
 * 資料をゴミ箱へ移す。結果は paths と同じ順に並べ、成功は null、失敗は理由を返す。
 * 既に無いファイルの理由は 'ENOENT' に揃える。
 *
 * Node の unlink はゴミ箱を通らないため、シェルの SHFileOperation を PowerShell から呼ぶ。
 * .NET の FileSystem.DeleteFile(SendToRecycleBin) は失敗時にエラーダイアログを出し、
 * コンソールを持たない常駐プロセスでは応答が返らなくなるため使わない。
 * PowerShell の起動は型のコンパイル込みで数秒かかるため、一括削除でも1回にまとめて渡す。
 *
 * ゴミ箱を持たないドライブ（ネットワークドライブ等）では、Windows の仕様で完全削除になる。
 */
const moveToTrash = async (paths) => {
  const results = paths.map((path) => (existsSync(path) ? undefined : 'ENOENT'));
  const pending = paths.map((path, index) => ({ path, index })).filter(({ index }) => results[index] === undefined);
  if (pending.length === 0) return results;

  if (!CAN_RECYCLE) {
    for (const { path, index } of pending) {
      try {
        await unlink(path);
        results[index] = null;
      } catch (error) {
        results[index] = String(error?.code ?? error);
      }
    }
    return results;
  }

  // パスは引用符やマルチバイトを含みうる。スクリプトへ直に埋め込まず、base64 で渡して向こうで戻す
  const encoded = Buffer.from(pending.map(({ path }) => path).join('\n'), 'utf8').toString('base64');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -TypeDefinition @"',
    'using System; using System.Runtime.InteropServices;',
    'public static class HecTrash {',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    '  struct Op {',
    '    public IntPtr hwnd; public uint wFunc; public string pFrom; public string pTo; public ushort fFlags;',
    '    public bool fAnyOperationsAborted; public IntPtr hNameMappings; public string lpszProgressTitle;',
    '  }',
    '  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SHFileOperation(ref Op op);',
    // FO_DELETE(3) に FOF_ALLOWUNDO(0x40, ゴミ箱へ)・FOF_NOCONFIRMATION(0x10)・FOF_SILENT(0x4)・FOF_NOERRORUI(0x400) を添え、画面を一切出さない
    '  public static int Recycle(string path) {',
    '    var op = new Op(); op.wFunc = 3; op.pFrom = path + "\\0\\0"; op.fFlags = (ushort)(0x40 | 0x10 | 0x4 | 0x400);',
    '    int code = SHFileOperation(ref op);',
    '    return code == 0 && op.fAnyOperationsAborted ? -1 : code;',
    '  }',
    '}',
    '"@',
    `$paths = @([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) -split [char]10)`,
    'for ($i = 0; $i -lt $paths.Count; $i++) { Write-Output ("{0}|{1}" -f $i, [HecTrash]::Recycle($paths[$i])) }',
  ].join('\n');
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  const outcome = await new Promise((done) => {
    execFile(
      join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout: 30000 + pending.length * 200, windowsHide: true },
      (error, stdout, stderr) => done({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }),
    );
  });
  const codes = new Map();
  for (const line of outcome.stdout.split(/\r?\n/)) {
    const row = line.trim().match(/^(\d+)\|(-?\d+)$/);
    if (row) codes.set(Number(row[1]), Number(row[2]));
  }
  const fallback = outcome.error ? `${outcome.stdout}\n${outcome.stderr}`.trim() || String(outcome.error.message) : '結果が返らなかった';
  pending.forEach(({ path, index }, order) => {
    const code = codes.get(order);
    if (code === undefined) results[index] = fallback;
    else if (code !== 0) results[index] = `SHFileOperation が ${code} を返した`;
    // 成功を返しても残っている場合は、移動できていないものとして扱う
    else results[index] = existsSync(path) ? '成功を返したがファイルが残っている' : null;
  });
  return results;
};

const server = createServer(async (req, res) => {
  lastActivity = Date.now();
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  try {
    // 入口ページ（file:// から開く）が稼働を確かめるためだけの応答。内容を持たせない
    if (url.pathname === '/ping') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      });
      return res.end('{"ok":true}');
    }
    // 明示的な終了要求。応答を返し切ってからプロセスを終える
    if (url.pathname === '/stop') {
      if (req.method !== 'POST') return sendText(res, 405, 'POST only');
      log('stop requested');
      sendJson(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 150);
      return;
    }
    if (url.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        dashboards: dashboards.size,
        docs: [...docs.values()].map((entry) => ({
          name: entry.name,
          title: entry.title,
          path: entry.path,
          repo: entry.repo,
          branch: entry.branch,
          session: entry.session,
          clients: entry.clients.size,
        })),
      });
    }
    if (url.pathname === '/') {
      // 停止後にブラウザから復帰できるよう、再開コマンドを配信時に埋め込む。削除の行き先も環境で変わるため同様に埋め込む
      const html = (await readFile(DASHBOARD_PATH, 'utf8'))
        .split('__SERVE_COMMAND__').join(SERVE_COMMAND)
        .split('__DELETE_NOTE__').join(DELETE_NOTE);
      return sendText(res, 200, html, 'text/html; charset=utf-8');
    }
    if (url.pathname === '/api/docs') return sendJson(res, 200, { docs: await listForDashboard() });
    if (url.pathname === '/delete') {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const entry = docs.get(body.name ?? url.searchParams.get('name') ?? '');
      if (!entry) return sendJson(res, 404, { error: 'not found' });
      const [failure] = await moveToTrash([entry.path]);
      if (failure) {
        log(`delete failed ${entry.path}: ${failure}`);
        return sendJson(res, 500, { error: 'delete failed', path: entry.path });
      }
      disarmWatcher(entry);
      docs.delete(entry.name);
      saveRegistry();
      await pushDashboardState();
      return sendJson(res, 200, { ok: true, name: entry.name, path: entry.path });
    }
    // ピン留めと git 追跡中を除いた全資料を削除する（ゴミ箱へ移す）。dryRun では対象を数えるだけ
    if (url.pathname === '/delete-all') {
      if (req.method !== 'POST') return sendText(res, 405, 'POST only');
      const body = await readBody(req);
      const all = [...docs.values()];
      // 追跡中の資産を消さないことが要なので、判定済みの値を信用せずこの場で判定し直す
      for (const entry of all) entry.tracked = await isGitTracked(entry.path);
      saveRegistry();
      const keptCategory = (entry) => KEEP_CATEGORIES.has(categoryOf(entry.path));
      const targets = all.filter((entry) => !entry.pinned && !entry.tracked && !keptCategory(entry));
      const kept = {
        pinned: all.filter((entry) => entry.pinned).length,
        tracked: all.filter((entry) => entry.tracked && !entry.pinned).length,
        category: all.filter((entry) => keptCategory(entry) && !entry.tracked && !entry.pinned).length,
      };
      if (body.dryRun === true) {
        await pushDashboardState();
        return sendJson(res, 200, { ok: true, count: targets.length, kept });
      }
      let deleted = 0;
      const failed = [];
      const failures = await moveToTrash(targets.map((entry) => entry.path));
      for (const [index, entry] of targets.entries()) {
        const failure = failures[index];
        // 既に消えているものは登録だけ外す。それ以外の失敗は残して報告する
        if (failure && failure !== 'ENOENT') {
          log(`delete-all failed ${entry.path}: ${failure}`);
          failed.push(entry.name);
          continue;
        }
        disarmWatcher(entry);
        docs.delete(entry.name);
        deleted += 1;
      }
      saveRegistry();
      await pushDashboardState();
      log(`delete-all: deleted ${deleted}, failed ${failed.length}, kept pinned ${kept.pinned}, tracked ${kept.tracked}`);
      return sendJson(res, 200, { ok: failed.length === 0, deleted, failed, kept });
    }
    if (url.pathname === '/scan') {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const root = body.root ?? url.searchParams.get('root');
      if (root) {
        const dir = resolve(root);
        if (body.remove === true) {
          roots.delete(dir);
        } else {
          try {
            if (!(await stat(dir)).isDirectory()) return sendJson(res, 400, { error: 'not a directory', dir });
          } catch {
            return sendJson(res, 404, { error: 'not found', dir });
          }
          roots.add(dir);
        }
      }
      const added = await scanRoots();
      saveRegistry();
      await pushDashboardState();
      return sendJson(res, 200, { ok: true, added, total: docs.size, roots: [...roots] });
    }
    if (url.pathname === '/pin') {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const entry = docs.get(body.name ?? url.searchParams.get('name') ?? '');
      if (!entry) return sendJson(res, 404, { error: 'not found' });
      entry.pinned = body.pinned === true;
      saveRegistry();
      await pushDashboardState();
      return sendJson(res, 200, { ok: true, name: entry.name, pinned: entry.pinned });
    }
    if (url.pathname === '/viewer-client.js') {
      return sendText(res, 200, await readFile(CLIENT_PATH, 'utf8'), 'text/javascript; charset=utf-8');
    }
    if (url.pathname === '/viewer-stream.js') {
      return sendText(res, 200, await readFile(STREAM_PATH, 'utf8'), 'text/javascript; charset=utf-8');
    }
    if (url.pathname === '/events') return await serveEvents(req, url, res);
    if (url.pathname === '/open') return await handleOpen(req, url, res);
    if (url.pathname.startsWith('/doc/')) return await serveDoc(req, url, res);
    sendText(res, 404, 'not found');
  } catch (error) {
    log(`request failed ${req.url}: ${error?.stack ?? error}`);
    sendText(res, 500, String(error));
  }
});

server.on('upgrade', (req, socket, head) => {
  lastActivity = Date.now();
  handleUpgrade(req, socket, head).catch((error) => {
    log(`upgrade failed ${req.url}: ${error?.stack ?? error}`);
    socket.destroy();
  });
});

server.on('error', (error) => {
  // 既に起動済みなら二重起動は不要なため静かに終了する
  if (error.code !== 'EADDRINUSE') log(`server error: ${error?.stack ?? error}`);
  process.exit(error.code === 'EADDRINUSE' ? 0 : 1);
});

loadRegistry();
server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
  process.stdout.write(`doc-viewer listening on http://${HOST}:${PORT}\n`);
  scanRoots().then((added) => {
    if (added > 0) log(`scan added ${added} docs`);
  });
});

// 監視の取りこぼし（外部ツールによる削除・移動等）を拾う安全網
setInterval(() => {
  if (dashboards.size > 0) pushDashboardState();
}, 60000).unref();

// タブをすべて閉じたまま放置されたサーバを自然消滅させる
setInterval(() => {
  if (IDLE_EXIT_MS <= 0) return;
  const connected = dashboards.size > 0 || [...docs.values()].some((entry) => entry.clients.size > 0);
  if (!connected && Date.now() - lastActivity > IDLE_EXIT_MS) {
    log(`idle exit (${IDLE_EXIT_MS / 60000} 分間タブなし)`);
    process.exit(0);
  }
}, 60000).unref();
