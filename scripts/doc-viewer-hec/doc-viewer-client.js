/**
 * 資料ビューアの自動更新クライアント。
 *
 * doc-viewer-server.mjs が配信時に資料の末尾へ差し込む。資料ファイル自体は書き換えない。
 * 表示中ファイルが更新されたらタブを再読込し、直前のスクロール位置へ戻す。
 * 別の資料が用意された場合は、このタブの隅に知らせるだけに留める（勝手にタブを開かない）。
 */
(function () {
  var id = decodeURIComponent(location.pathname.replace(/^\/doc\//, ''));
  if (!id || id === location.pathname) return;

  var STORE_KEY = 'hec-doc-viewer:' + id;
  /** ダッシュボードの本文エリアに埋め込まれて表示されているか */
  var embedded = window.top !== window.self;

  // ダッシュボードのリンクが、この資料の既存タブを見つけられるようにする。
  // 埋め込み側に同じ名前を付けると、別タブで開く操作が本文エリアの差し替えになってしまう
  if (!embedded) {
    try {
      window.name = 'hecdoc:' + id;
    } catch (e) {
      // 名前を付けられない場合はリンクが新しいタブを開くだけで、実害はない
    }
  }

  var saved = null;
  try {
    saved = JSON.parse(sessionStorage.getItem(STORE_KEY) || 'null');
    sessionStorage.removeItem(STORE_KEY);
  } catch (e) {
    saved = null;
  }

  var PILL =
    'position:fixed;right:16px;bottom:16px;z-index:2147483647;padding:9px 15px;' +
    'background:rgba(17,24,39,.94);color:#e5e7eb;border-radius:999px;' +
    'font:12.5px/1.5 system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.25);' +
    'opacity:0;transition:opacity .25s';

  var current = null;
  function mount(el) {
    if (current) current.remove();
    current = el;
    var attach = function () {
      document.body.appendChild(el);
      requestAnimationFrame(function () {
        el.style.opacity = '1';
      });
    };
    if (document.body) attach();
    else document.addEventListener('DOMContentLoaded', attach);
  }
  function dismiss(el) {
    el.style.opacity = '0';
    setTimeout(function () {
      el.remove();
      if (current === el) current = null;
    }, 400);
  }

  /** 一定時間で消える通知 */
  function flash(text) {
    var el = document.createElement('div');
    el.textContent = text;
    el.style.cssText = PILL + ';pointer-events:none';
    mount(el);
    setTimeout(function () {
      dismiss(el);
    }, 2200);
  }

  /** 別の資料が用意されたことの通知。開くかどうかは読み手が決める */
  function notice(title, url) {
    var el = document.createElement('div');
    el.style.cssText = PILL;
    var label = document.createElement('span');
    label.textContent = '新しい資料: ' + title;
    var link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = '開く';
    link.style.cssText = 'margin-left:12px;color:#7dd3fc;font-weight:700;text-decoration:none';
    var close = document.createElement('span');
    close.textContent = '×';
    close.style.cssText = 'margin-left:10px;color:#94a3b8;cursor:pointer';
    close.addEventListener('click', function () {
      dismiss(el);
    });
    el.appendChild(label);
    el.appendChild(link);
    el.appendChild(close);
    mount(el);
    setTimeout(function () {
      if (current === el) dismiss(el);
    }, 30000);
  }

  // 再読込前の位置へ戻す。図の遅延描画で高さが変わるため、読み込み後に数回やり直す
  var restoring = !!saved && saved.y > 0;
  function restore() {
    if (restoring) window.scrollTo(0, saved.y);
  }
  function stopRestore() {
    restoring = false;
  }
  if (restoring) {
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
    ['wheel', 'touchstart', 'keydown', 'mousedown'].forEach(function (name) {
      window.addEventListener(name, stopRestore, { once: true, passive: true });
    });
    restore();
    window.addEventListener('load', function () {
      restore();
      setTimeout(restore, 200);
      setTimeout(function () {
        restore();
        stopRestore();
      }, 800);
    });
  }

  if (saved && saved.updated) flash('資料の更新を反映しました');

  var reloading = false;
  function reload() {
    if (reloading) return;
    reloading = true;
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify({ y: window.scrollY || 0, updated: true }));
    } catch (e) {
      // 保存できなくても再読込は行う
    }
    location.reload();
  }

  // 受信は doc-viewer-stream.js が担う。伝送路の選択と再接続はそちらの受け持ち
  HecDocStream.connect({
    id: id,
    on: {
      changed: reload,
      reload: reload,
      announce: function (data) {
        // 埋め込み表示ではダッシュボード側が通知するため、二重に出さない
        if (embedded) return;
        notice(data.title, data.url);
      },
    },
  });
})();
