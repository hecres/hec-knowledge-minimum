/**
 * 資料ビューアの通知受信。ダッシュボードと資料タブの双方が読み込む。
 *
 * 伝送路は WebSocket を主とする。ブラウザが同じ host:port へ張れる HTTP 接続は6本までで、
 * この枠はタブでもウィンドウでもなくプロファイル全体で共有される。通知を EventSource で受けると
 * ダッシュボードと表示中の資料で1本ずつ占有し続けるため、セッションを並行させると枠が尽き、
 * 資料本体の取得要求が送信されないまま待たされる。WebSocket は別のソケットプールを使うため、
 * 並行数が増えても資料の表示を妨げない。
 *
 * WebSocket には EventSource のような自動再接続が無いため、張り直しはこちらで行う。
 * 接続そのものが成立しない場合に備え、一度も開けないまま二度失敗したら EventSource へ退避する。
 */
(function () {
  /** 再接続の待ち時間。切れるたびに倍にし、上限で頭打ちにする */
  var RETRY_MIN_MS = 1000;
  var RETRY_MAX_MS = 15000;
  /** WebSocket を諦めて EventSource へ退避するまでの失敗回数 */
  var FALLBACK_AFTER = 2;

  /**
   * 通知の購読を開始する。
   *
   * options.id       資料の名前。省略するとダッシュボードとしての購読になる
   * options.on       イベント名をキーにした受け取り関数の一覧。data は解釈済みで渡る
   * options.onStatus 接続状態の変化。('open' | 'closed', 'ws' | 'sse') を受け取る
   */
  function connect(options) {
    var id = options.id || null;
    var handlers = options.on || {};
    var onStatus = options.onStatus || function () {};
    var query = id ? '?id=' + encodeURIComponent(id) : '';
    var wsUrl = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/events' + query;
    var sseUrl = '/events' + query;

    var socket = null;
    var source = null;
    var timer = null;
    var waitMs = RETRY_MIN_MS;
    var failures = 0;
    var everOpened = false;
    var stopped = false;

    function dispatch(event, data) {
      var handler = handlers[event];
      if (handler) handler(data);
    }

    function scheduleRetry() {
      if (stopped || timer) return;
      timer = setTimeout(function () {
        timer = null;
        open();
      }, waitMs);
      waitMs = Math.min(waitMs * 2, RETRY_MAX_MS);
    }

    function openWebSocket() {
      var opened = false;
      socket = new WebSocket(wsUrl);
      socket.onopen = function () {
        opened = true;
        everOpened = true;
        failures = 0;
        waitMs = RETRY_MIN_MS;
        onStatus('open', 'ws');
      };
      socket.onmessage = function (event) {
        var message;
        try {
          message = JSON.parse(event.data);
        } catch (e) {
          return;
        }
        dispatch(message.event, message.data);
      };
      socket.onclose = function () {
        socket = null;
        onStatus('closed', 'ws');
        // 一度も開けていない失敗が続く場合だけ、伝送路そのものを疑って退避する
        if (!opened && !everOpened) failures += 1;
        scheduleRetry();
      };
      // onerror の直後には必ず onclose が来るため、ここでは何もしない
      socket.onerror = function () {};
    }

    function openEventSource() {
      source = new EventSource(sseUrl);
      Object.keys(handlers).forEach(function (event) {
        source.addEventListener(event, function (message) {
          var data;
          try {
            data = JSON.parse(message.data);
          } catch (e) {
            return;
          }
          dispatch(event, data);
        });
      });
      // EventSource は自力で再接続するため、こちらで張り直さない
      source.addEventListener('open', function () {
        onStatus('open', 'sse');
      });
      source.addEventListener('error', function () {
        onStatus('closed', 'sse');
      });
    }

    function open() {
      if (stopped || socket || source) return;
      if (failures >= FALLBACK_AFTER || !window.WebSocket) openEventSource();
      else openWebSocket();
    }

    /** 表示へ戻った直後は待たずに繋ぎ直す。背景のタブではタイマーが間引かれ、待ち時間が伸びるため */
    function resume() {
      if (stopped || document.hidden || socket || source) return;
      clearTimeout(timer);
      timer = null;
      waitMs = RETRY_MIN_MS;
      open();
    }

    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    // 離脱時に閉じておくと、サーバ側の「表示中かどうか」が速やかに正しくなる
    window.addEventListener('pagehide', function () {
      if (socket) socket.close();
    });

    open();

    return {
      close: function () {
        stopped = true;
        clearTimeout(timer);
        timer = null;
        if (socket) socket.close();
        if (source) source.close();
        socket = null;
        source = null;
      },
    };
  }

  window.HecDocStream = { connect: connect };
})();
