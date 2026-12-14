#!/usr/bin/env node
// @ts-check
//
// check-doc-viewer-stream.mjs
//
// 資料ビューアの通知伝送路（WebSocket / EventSource）を機械検証するスクリプト。
//
//   実行: node check-doc-viewer-stream.mjs
//   終了コード: 失敗あり 1 / 全項目通過 0
//
// doc-viewer-server.mjs の WebSocket は依存を持たずに自前で組んでいる。読んだだけでは成否が
// 判らないうえ、フレームの長さ表記のように「短い英数字では動くが日本語や大きな一覧で壊れる」
// 種類の誤りが混ざりうるため、専用のポートでサーバを起こして実際に繋いで確かめる。
//
// 検証項目:
//   1. ハンドシェイク — 署名（Sec-WebSocket-Accept）が正しい。誤っていればクライアントが接続を拒む
//   2. フレーム長の3経路 — 125バイト以下 / 65535バイト以下 / それ以上のいずれも復元できる
//   3. マルチバイト — 日本語のタイトルが欠けずに届く（長さを文字数で数えると壊れる経路）
//   4. 同時接続 — ブラウザのHTTP接続上限（6本）を超えて張っても全員へ配れる
//   5. 資料の購読 — ファイルの書き換えが changed として届く
//   6. オリジン検証 — 別オリジンを名乗る接続を拒み、自分自身のオリジンは受け入れる
//   7. 不正フレーム — 仕様に反するフレームでその接続だけを切り、サーバは動き続ける
//   8. 切断の検知 — 閉じた購読者を対応表から外す
//   9. 控えの伝送路 — EventSource でも同じ通知が届く
//  10. 受信部 — doc-viewer-stream.js が通知を受け取り、種類ごとに配る
//  11. 再接続 — サーバが落ちて戻ったとき、受信部が自力で張り直す
//  12. 退避 — WebSocket が繋がらない環境で EventSource へ切り替わる
//  13. 差し込みの位置 — 自動更新のスクリプトを最後の </body> の直前へ入れる。資料のスクリプトの中の同じ文字列には入れない
//  14. 読むファイルの更新 — 資料が読んだ CSS 等の書き換えが changed として届く。読んでいないファイルでは届かない。再起動の後も届く
//
// 10〜12 はブラウザ側のコードを node 上で動かして確かめる。DOM は最小限の代用を与える。

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';

const SERVER_PATH = fileURLToPath(new URL('./doc-viewer-server.mjs', import.meta.url));
const STREAM_PATH = fileURLToPath(new URL('./doc-viewer-stream.js', import.meta.url));

// EventSource は既定では用意されていない。控えの伝送路まで検証するため、有効にして起動し直す
if (typeof EventSource === 'undefined' && !process.env.HEC_DOC_VIEWER_CHECK_REEXEC) {
  const args = ['--experimental-eventsource', '--disable-warning=UNDICI-ES', fileURLToPath(import.meta.url)];
  const again = spawnSync(process.execPath, args, {
    stdio: 'inherit',
    env: { ...process.env, HEC_DOC_VIEWER_CHECK_REEXEC: '1' },
  });
  process.exit(again.status ?? 1);
}

/** 通知が届くまで待つ既定の上限。監視は書き込みの収束を待つため、資料の更新だけ長めに取る */
const WAIT_MS = 5000;
const WATCH_WAIT_MS = 15000;

// ---- 小道具 -----------------------------------------------------------------

const sleep = (ms) => new Promise((wake) => setTimeout(wake, ms));

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });

const once = (target, type, timeoutMs) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${type} を待って時間切れ`)), timeoutMs);
    target.addEventListener(
      type,
      (event) => {
        clearTimeout(timer);
        resolve(event);
      },
      { once: true }
    );
    if (type === 'open') {
      target.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error('接続を確立できなかった'));
        },
        { once: true }
      );
    }
  });

/**
 * WebSocket を開き、届いた通知を貯める。
 * 受信の byte 数も控える。サーバがどの長さ表記の経路を通ったかを、この値で確かめる。
 */
const openSocket = async (url) => {
  const socket = new WebSocket(url);
  const queue = [];
  let wake = null;
  socket.addEventListener('message', (event) => {
    const raw = String(event.data);
    queue.push({ bytes: Buffer.byteLength(raw, 'utf8'), message: JSON.parse(raw) });
    if (wake) {
      const resume = wake;
      wake = null;
      resume();
    }
  });
  await once(socket, 'open', WAIT_MS);
  return {
    socket,
    /**
     * 指定した種類の通知が届くまで待ち、取り出す。
     * 通知は連続して届くため、狙った内容を条件で選べるようにする（先に溜まった別の通知を掴まないため）
     */
    async take(event, timeoutMs = WAIT_MS, accept = () => true) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const at = queue.findIndex((item) => item.message.event === event && accept(item));
        if (at >= 0) return queue.splice(at, 1)[0];
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`通知 ${event} が届かなかった`);
        await new Promise((resume) => {
          wake = resume;
          setTimeout(resume, Math.min(left, 100));
        });
      }
    },
    close: () => socket.close(),
  };
};

/** ハンドシェイクだけを手で行う。クライアント任せでは送れないヘッダを試すために使う */
const rawHandshake = (port, path, headers) =>
  new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    });
    req.on('upgrade', (res, socket) => resolve({ status: res.statusCode, socket }));
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode, socket: null });
    });
    req.on('error', reject);
    req.end();
  });

// ---- 検証本体 ---------------------------------------------------------------

const results = [];

const check = async (name, run) => {
  try {
    const detail = await run();
    results.push({ ok: true, name, detail: detail ?? '' });
  } catch (error) {
    results.push({ ok: false, name, detail: String(error?.message ?? error) });
  }
};

const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const workDir = mkdtempSync(join(tmpdir(), 'hec-doc-viewer-check-'));
const registryPath = join(tmpdir(), `hec-doc-viewer-${port}.json`);
const logPath = join(tmpdir(), `hec-doc-viewer-${port}.log`);

const writeDoc = (file, title, body = '') => {
  const path = join(workDir, file);
  writeFileSync(path, `<!doctype html>\n<html><head><title>${title}</title></head><body>${body}</body></html>\n`);
  return path;
};

const openDoc = async (path) => {
  const res = await fetch(`${base}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path, repo: 'ViewerCheck', branch: 'main', session: 'check' }),
  });
  expect(res.ok, `/open が失敗した: ${res.status}`);
  return res.json();
};

const health = async () => (await fetch(`${base}/health`)).json();

const serverLog = [];

const startServer = () => {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      HEC_DOC_VIEWER_PORT: String(port),
      // 検証中に自然終了させない。一覧の打ち切りも外し、大きな通知を作れるようにする
      HEC_DOC_VIEWER_IDLE_MINUTES: '0',
      HEC_DOC_VIEWER_LIST_LIMIT: '500',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => serverLog.push(String(chunk)));
  child.stderr.on('data', (chunk) => serverLog.push(String(chunk)));
  return child;
};

const waitForServer = async () => {
  const ready = Date.now() + 15000;
  for (;;) {
    try {
      const res = await fetch(`${base}/ping`);
      if (res.ok) return;
    } catch {
      // まだ受け付けていない
    }
    if (Date.now() > ready) throw new Error(`サーバが起動しなかった\n${serverLog.join('')}`);
    await sleep(100);
  }
};

/**
 * ブラウザ側の受信部を node 上で動かす。
 * 参照するのは限られた DOM だけなので、必要な分を代用で与えれば実物のコードをそのまま検証できる。
 */
const loadStream = (overrides = {}) => {
  // 受信部は相対URLで繋ぐ（ブラウザの流儀）。node の EventSource は絶対URLしか受け取らない
  class RelativeEventSource extends EventSource {
    constructor(url) {
      super(new URL(url, base).href);
    }
  }
  const documentStub = { hidden: false, addEventListener: () => {} };
  const windowStub = { WebSocket: overrides.WebSocket ?? WebSocket, addEventListener: () => {} };
  const context = createContext({
    window: windowStub,
    document: documentStub,
    location: { protocol: 'http:', host: `127.0.0.1:${port}` },
    WebSocket: overrides.WebSocket ?? WebSocket,
    EventSource: RelativeEventSource,
    setTimeout,
    clearTimeout,
  });
  runInContext(readFileSync(STREAM_PATH, 'utf8'), context);
  return windowStub.HecDocStream;
};

/** 通知を貯めて待つ、受信部の呼び出し側の代用 */
const collector = () => {
  const seen = [];
  let wake = null;
  const record = (event) => (data) => {
    seen.push({ event, data });
    if (wake) {
      const resume = wake;
      wake = null;
      resume();
    }
  };
  return {
    on: { state: record('state'), activity: record('activity'), changed: record('changed') },
    seen,
    async wait(event, timeoutMs = WAIT_MS) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const at = seen.findIndex((item) => item.event === event);
        if (at >= 0) return seen.splice(at, 1)[0];
        if (Date.now() > deadline) throw new Error(`受信部へ ${event} が渡らなかった`);
        await new Promise((resume) => {
          wake = resume;
          setTimeout(resume, 100);
        });
      }
    },
  };
};

let server = startServer();

try {
  await waitForServer();

  const plainTitle = 'コミット確認 — 検証用の資料';
  const plain = await openDoc(writeDoc('plain.html', plainTitle));

  let dashboard = null;

  await check('1. ハンドシェイクの署名が正しい', async () => {
    // クライアント（undici）は Sec-WebSocket-Accept を検証する。誤っていれば open に至らない
    dashboard = await openSocket(`ws://127.0.0.1:${port}/events`);
    return '接続を確立した';
  });

  await check('2-a. 長さ表記（126バイト未満）の経路', async () => {
    const doc = await openSocket(`ws://127.0.0.1:${port}/events?id=${encodeURIComponent(plain.name)}`);
    try {
      // 資料を書き換えると、監視が拾って changed（本文は空）が届く
      writeDoc('plain.html', plainTitle, '<p>書き換え</p>');
      const hit = await doc.take('changed', WATCH_WAIT_MS);
      expect(hit.bytes < 126, `126バイト未満で届くはずが ${hit.bytes} バイトだった`);
      return `${hit.bytes} バイトで受信`;
    } finally {
      doc.close();
    }
  });

  await check('2-b. 長さ表記（126〜65535バイト）の経路', async () => {
    const hit = await dashboard.take('state');
    expect(hit.bytes >= 126 && hit.bytes < 65536, `この範囲に入らなかった: ${hit.bytes} バイト`);
    return `${hit.bytes} バイトで受信`;
  });

  await check('2-c. 長さ表記（65536バイト以上）の経路', async () => {
    // 長いタイトルの資料を足し、一覧の通知そのものを 64bit 表記の領域へ入れる。
    // タイトルの読み取りは先頭2万文字までのため、1件では 65536 バイトに届かない
    const huge = 'あ'.repeat(16000);
    await openDoc(writeDoc('huge-1.html', huge));
    await openDoc(writeDoc('huge-2.html', huge));
    const hit = await dashboard.take(
      'state',
      WATCH_WAIT_MS,
      (item) => item.message.data.docs.filter((row) => row.title === huge).length >= 2
    );
    expect(hit.bytes >= 65536, `65536バイト以上で届くはずが ${hit.bytes} バイトだった`);
    return `${hit.bytes} バイトで受信`;
  });

  await check('3. 日本語のタイトルが欠けずに届く', async () => {
    // 一覧を配り直させ、その中の日本語タイトルが元のまま復元できているかを見る
    await openDoc(join(workDir, 'plain.html'));
    const hit = await dashboard.take('state', WATCH_WAIT_MS, (item) =>
      item.message.data.docs.some((row) => row.name === plain.name)
    );
    const listed = hit.message.data.docs.find((row) => row.name === plain.name);
    expect(listed.title === plainTitle, `タイトルが一致しない: ${JSON.stringify(listed.title)}`);
    return listed.title;
  });

  await check('4. 6本を超える同時接続へ配れる', async () => {
    const sockets = [];
    try {
      for (let i = 0; i < 12; i += 1) sockets.push(await openSocket(`ws://127.0.0.1:${port}/events`));
      const before = await health();
      expect(before.dashboards >= 12, `接続数が足りない: ${before.dashboards}`);
      // 新しい資料の登録は、繋がっている全ダッシュボードへ activity として届く
      await openDoc(writeDoc('fanout.html', '同時配信の確認'));
      const seen = [];
      for (const item of sockets) seen.push((await item.take('activity', WATCH_WAIT_MS)).message.data.title);
      expect(
        seen.every((title) => title === '同時配信の確認'),
        `届かなかった接続がある: ${JSON.stringify(seen)}`
      );
      return `${sockets.length} 本すべてが受信`;
    } finally {
      for (const item of sockets) item.close();
    }
  });

  await check('5. 資料の書き換えが購読者へ届く', async () => {
    const target = await openDoc(writeDoc('watched.html', '監視の確認'));
    const doc = await openSocket(`ws://127.0.0.1:${port}/events?id=${encodeURIComponent(target.name)}`);
    try {
      await sleep(300);
      writeDoc('watched.html', '監視の確認', '<p>更新</p>');
      await doc.take('changed', WATCH_WAIT_MS);
      return 'changed を受信';
    } finally {
      doc.close();
    }
  });

  await check('6-a. 別オリジンを名乗る接続を拒む', async () => {
    const res = await rawHandshake(port, '/events', { Origin: 'http://evil.example' });
    if (res.socket) res.socket.destroy();
    expect(res.status !== 101, 'ハンドシェイクが成立してしまった');
    return `status ${res.status}`;
  });

  await check('6-b. 自分自身のオリジンは受け入れる', async () => {
    const res = await rawHandshake(port, '/events', { Origin: base });
    expect(res.status === 101, `ブラウザからの接続が拒まれる: status ${res.status}`);
    res.socket.destroy();
    return 'status 101';
  });

  await check('6-c. 登録の無い資料の購読を拒む', async () => {
    const res = await rawHandshake(port, '/events?id=not-registered', { Origin: base });
    if (res.socket) res.socket.destroy();
    expect(res.status !== 101, 'ハンドシェイクが成立してしまった');
    return `status ${res.status}`;
  });

  await check('7. 不正なフレームで接続だけが切れる', async () => {
    const res = await rawHandshake(port, '/events', { Origin: base });
    expect(res.status === 101, `ハンドシェイクに失敗した: status ${res.status}`);
    // 読み出しを始めないと、届いた通知が溜まったままになり close まで進まない
    res.socket.resume();
    const closed = new Promise((resolve) => res.socket.once('close', resolve));
    // クライアントからのフレームはマスクが必須。マスク無しのテキストフレームは仕様違反
    res.socket.write(Buffer.from([0x81, 0x03, 0x61, 0x62, 0x63]));
    await Promise.race([closed, sleep(WAIT_MS).then(() => Promise.reject(new Error('接続が切れなかった')))]);
    const after = await fetch(`${base}/ping`);
    expect(after.ok, 'サーバが応答しなくなった');
    return '接続を切り、サーバは応答を続けた';
  });

  await check('8. 閉じた購読者を対応表から外す', async () => {
    dashboard.close();
    dashboard = null;
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const now = await health();
      if (now.dashboards === 0) return '対応表から外れた';
      if (Date.now() > deadline) throw new Error(`購読者が残っている: ${now.dashboards}`);
      await sleep(100);
    }
  });

  await check('9. 控えの伝送路（EventSource）でも届く', async () => {
    const abort = new AbortController();
    try {
      const res = await fetch(`${base}/events`, {
        headers: { accept: 'text/event-stream' },
        signal: abort.signal,
      });
      expect(res.ok, `接続できなかった: ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = '';
      const deadline = Date.now() + WAIT_MS;
      while (!text.includes('event: state')) {
        if (Date.now() > deadline) throw new Error('state が届かなかった');
        const chunk = await reader.read();
        if (chunk.done) throw new Error('接続が閉じられた');
        text += decoder.decode(chunk.value, { stream: true });
      }
      return 'state を受信';
    } finally {
      abort.abort();
    }
  });

  await check('10. 受信部が通知を受け取り、種類ごとに配る', async () => {
    const stream = loadStream();
    const sink = collector();
    const subscription = stream.connect({ on: sink.on });
    try {
      const hit = await sink.wait('state', WATCH_WAIT_MS);
      expect(Array.isArray(hit.data.docs), '一覧が渡らなかった');
      await openDoc(writeDoc('to-client.html', '受信部の確認'));
      const activity = await sink.wait('activity', WATCH_WAIT_MS);
      expect(activity.data.title === '受信部の確認', `別の通知が渡った: ${activity.data.title}`);
      return 'state と activity を受け取った';
    } finally {
      subscription.close();
    }
  });

  await check('11. サーバが戻ったとき受信部が自力で張り直す', async () => {
    const stream = loadStream();
    const sink = collector();
    const subscription = stream.connect({ on: sink.on });
    try {
      await sink.wait('state', WATCH_WAIT_MS);
      server.kill();
      await sleep(500);
      server = startServer();
      await waitForServer();
      // 張り直しに成功していれば、繋いだ直後に配られる一覧が再び渡る
      await sink.wait('state', WATCH_WAIT_MS);
      return '再接続して一覧を受け取った';
    } finally {
      subscription.close();
    }
  });

  await check('12. WebSocket が繋がらない環境では EventSource へ退避する', async () => {
    /** 接続できない WebSocket の代用。実装が退避に踏み切るかだけを見る */
    class DeadSocket {
      constructor() {
        setTimeout(() => {
          if (this.onerror) this.onerror();
          if (this.onclose) this.onclose();
        }, 10);
      }
      close() {}
    }
    const stream = loadStream({ WebSocket: DeadSocket });
    const sink = collector();
    const subscription = stream.connect({ on: sink.on });
    try {
      await sink.wait('state', WATCH_WAIT_MS);
      return 'EventSource へ切り替えて一覧を受け取った';
    } finally {
      subscription.close();
    }
  });

  await check('13. 自動更新のスクリプトを最後の </body> の直前へ差し込む', async () => {
    // 資料のスクリプトのコメントに同じ文字列があっても、そこへ差し込まない。差し込むと資料のスクリプトが途中で切れる
    const body = '<script>\n  // （</body> の直前）に置く\n  window.probe = 1;\n</script>';
    const opened = await openDoc(writeDoc('inject.html', '差し込みの確認', body));
    const html = await (await fetch(opened.url)).text();
    const client = html.indexOf('/viewer-client.js');
    const lastBodyEnd = html.lastIndexOf('</body>');
    expect(html.split('/viewer-client.js').length === 2, '差し込みが1回でない');
    expect(client > html.indexOf('window.probe = 1;'), '差し込みが資料のスクリプトの途中に入った');
    expect(client < lastBodyEnd, '差し込みが最後の </body> より後にある');
    return '資料のスクリプトの後、最後の </body> の直前に1回だけ入った';
  });

  await check('14. 資料が読むファイルの更新で再読込し、読んでいないファイルでは再読込しない', async () => {
    const dir = join(workDir, 'asset-doc');
    mkdirSync(join(dir, 'css'), { recursive: true });
    const css = join(dir, 'css', 'probe.css');
    writeFileSync(css, 'body{color:red}');
    const opened = await openDoc(writeDoc(join('asset-doc', 'index.html'), '読むファイルの確認'));
    const served = await fetch(`${base}/doc/css/probe.css`, { headers: { referer: opened.url } });
    expect(served.ok, `ファイルを配れなかった: ${served.status}`);
    const subscribeDoc = () => openSocket(`ws://127.0.0.1:${port}/events?id=${encodeURIComponent(opened.name)}`);

    const doc = await subscribeDoc();
    try {
      await sleep(300);
      writeFileSync(join(dir, 'notes.md'), '読まれていないファイル');
      const spurious = await doc.take('changed', 1500).then(() => true, () => false);
      expect(!spurious, '読んでいないファイルの書き換えで changed が届いた');
      writeFileSync(css, 'body{color:blue}');
      await doc.take('changed', WATCH_WAIT_MS);
    } finally {
      doc.close();
    }

    // 再起動の後は配り直しが無くても、開いたままのタブへ更新を届ける
    server.kill();
    await sleep(500);
    server = startServer();
    await waitForServer();
    const reopened = await subscribeDoc();
    try {
      await sleep(300);
      writeFileSync(css, 'body{color:green}');
      await reopened.take('changed', WATCH_WAIT_MS);
    } finally {
      reopened.close();
    }
    return '書き換えと、再起動の後の書き換えで changed を受信し、読んでいないファイルでは届かなかった';
  });

  if (dashboard) dashboard.close();
} finally {
  server.kill();
  await sleep(200);
  rmSync(workDir, { recursive: true, force: true });
  rmSync(registryPath, { force: true });
  rmSync(logPath, { force: true });
}

// ---- 結果出力 ---------------------------------------------------------------

const failed = results.filter((item) => !item.ok);
for (const item of results) {
  console.log(`${item.ok ? '  OK  ' : ' FAIL '} ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
}
if (failed.length === 0) {
  console.log(`\n✅ 問題なし — ${results.length} 項目すべてを通過しました。`);
  process.exit(0);
}
console.log(`\n❌ ${failed.length} / ${results.length} 項目が失敗しました。`);
process.exit(1);
