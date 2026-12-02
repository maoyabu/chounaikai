// システム管理: ユーザー管理
(function () {
  var root = document.getElementById('users-admin');
  if (!root) return;
  var csrf = root.getAttribute('data-csrf') || '';
  var api = '/admin/users/api';
  var state = { users: [], reauthUntil: null, mfaEnrolled: true, current: null, filtersReady: false };
  var $ = function (selector) { return root.querySelector(selector); };
  var esc = function (value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var fmtDate = function (value, withTime) { if (!value) return ''; var opt = { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }; if (withTime) { opt.hour = '2-digit'; opt.minute = '2-digit'; } return new Date(value).toLocaleString('ja-JP', opt); };
  var statusLabel = { active: '有効', unverified: 'メール未確認', withdrawn: '利用停止' };
  var membershipLabel = { pending: '参加申請中', active: '会員', withdrawal_pending: '退会手続き中', inactive: '退会済み', rejected: '申請却下' };
  var actionLabel = { user_password_reset_sent: 'パスワード再設定メールを送信', user_logged_out: '強制ログアウト', user_mfa_reset: '多要素認証をリセット', user_admin_changed: '管理者権限を変更', user_deleted: '削除' };

  function request(method, path, body) {
    var headers = { 'Accept': 'application/json', 'X-CSRF-Token': csrf };
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(api + path, { method: method, headers: headers, credentials: 'same-origin', body: body ? JSON.stringify(body) : undefined })
      .catch(function () { throw new Error('サーバーに接続できません。通信状態を確認してください。'); })
      .then(function (res) {
        var type = res.headers.get('content-type') || '';
        if (type.indexOf('application/json') === -1) {
          if (res.redirected || res.status === 401) throw new Error('ログインの有効期限が切れました。画面を再読み込みしてください。');
          throw new Error(res.status === 403 ? '操作を確認できませんでした。画面を再読み込みしてから、もう一度お試しください。' : 'サーバーから正常な応答がありません（HTTP ' + res.status + '）。');
        }
        return res.json().then(function (data) {
          if (!res.ok) { var error = new Error(data.error || '処理に失敗しました。'); error.reauthRequired = data.reauthRequired; throw error; }
          return data;
        });
      });
  }

  // ---- 一覧 ----
  var filters = $('[data-filters]');
  function query() {
    var params = new URLSearchParams();
    ['q', 'association', 'role', 'status'].forEach(function (name) { var value = filters[name].value.trim(); if (value) params.set(name, value); });
    var text = params.toString();
    return text ? '?' + text : '';
  }
  function fillFilters(data) {
    if (state.filtersReady) return;
    state.filtersReady = true;
    data.associations.forEach(function (item) { filters.association.insertAdjacentHTML('beforeend', '<option value="' + esc(item.id) + '">' + esc(item.name) + '</option>'); });
    data.roles.forEach(function (name) { filters.role.insertAdjacentHTML('beforeend', '<option value="' + esc(name) + '">' + esc(name) + '</option>'); });
  }
  function badge(text, kind) { return '<span class="ua-badge' + (kind ? ' is-' + kind : '') + '">' + esc(text) + '</span>'; }
  function renderList() {
    var list = $('[data-list]');
    if (!state.users.length) { list.innerHTML = '<div class="ua-empty">条件に合うユーザーはいません。</div>'; return; }
    list.innerHTML = state.users.map(function (user) {
      var associations = user.associations.length ? user.associations.map(function (a) {
        return '<span>' + esc(a.name) + ' <small>' + esc(a.status ? membershipLabel[a.status] || a.status : '') + (a.roles.length ? '・' + esc(a.roles.join('、')) : '') + '</small></span>';
      }).join('') : '<small>町内会への所属なし</small>';
      var security = [user.mfa ? '多要素認証' : '', user.passkeys ? 'パスキー' + user.passkeys : '', user.line ? 'LINE' : ''].filter(Boolean);
      return '<button type="button" class="ua-row' + (user.status === 'withdrawn' ? ' is-withdrawn' : '') + '" data-user="' + esc(user.id) + '">' +
        '<span class="ua-name"><strong>' + esc(user.displayname || user.username) + '</strong><small>' + esc(user.username) + ' ・ ' + esc(user.email) + '</small></span>' +
        '<span class="ua-assoc">' + associations + '</span>' +
        '<span class="ua-badges">' + (user.self ? badge('あなた', 'self') : '') + (user.isAdmin ? badge('システム管理者', 'admin') : '') + badge(statusLabel[user.status] || user.status, user.status) +
        security.map(function (item) { return badge(item); }).join('') + '</span></button>';
    }).join('');
  }
  var loadSeq = 0;
  function load() {
    var seq = ++loadSeq;
    return request('GET', '/users' + query()).then(function (data) {
      if (seq !== loadSeq) return;
      fillFilters(data);
      state.users = data.users; state.reauthUntil = data.reauthUntil; state.mfaEnrolled = data.mfaEnrolled;
      root.querySelectorAll('[data-mfa-only]').forEach(function (el) { el.hidden = !state.mfaEnrolled; });
      $('[data-count]').textContent = data.users.length + ' 人を表示（全 ' + data.total + ' 人）';
      renderList();
    }).catch(function (error) { $('[data-count]').textContent = error.message; });
  }
  var timer = null;
  filters.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(load, 250); });
  filters.addEventListener('change', load);
  filters.addEventListener('submit', function (event) { event.preventDefault(); load(); });

  // ---- 詳細 ----
  var detail = $('[data-detail]');
  function table(headers, rows, emptyText) {
    if (!rows.length) return '<p class="help-text">' + esc(emptyText) + '</p>';
    return '<div class="ua-table-wrap"><table class="ua-table"><thead><tr>' + headers.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') + '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div>';
  }
  function renderDetail(user) {
    $('[data-detail-title]').textContent = user.displayname || user.username;
    var mfaText = user.security.mfaEnabledAt ? '設定済み（' + fmtDate(user.security.mfaEnabledAt) + '）' : '未設定';
    var actions = [];
    if (user.status !== 'withdrawn') actions.push('<button type="button" class="button button-quiet" data-op="password-reset">パスワード再設定メールを送る</button>');
    if (!user.self) actions.push('<button type="button" class="button button-quiet" data-op="logout">強制ログアウト</button>');
    if (!user.self && user.security.mfaEnabledAt) actions.push('<button type="button" class="button button-quiet" data-op="mfa-reset">多要素認証をリセット</button>');
    if (!user.self && !user.isAdmin && user.status === 'active') actions.push('<button type="button" class="button button-quiet" data-op="grant-admin">システム管理者にする</button>');
    if (!user.self && user.isAdmin) actions.push('<button type="button" class="button button-quiet" data-op="revoke-admin">管理者権限を外す</button>');
    actions.push('<button type="button" class="button button-danger-outline" data-op="delete"' + (user.deletion.allowed ? '' : ' disabled') + '>削除</button>');
    $('[data-detail-body]').innerHTML =
      '<section class="ua-section"><h3>基本情報</h3><dl class="ua-dl">' +
        '<dt>ユーザー名</dt><dd>' + esc(user.username) + '</dd><dt>表示名</dt><dd>' + esc(user.displayname || '（未設定）') + '</dd>' +
        '<dt>メール</dt><dd>' + esc(user.email) + (user.emailVerifiedAt ? '（確認済み）' : '') + '</dd>' +
        '<dt>状態</dt><dd>' + esc(statusLabel[user.status] || user.status) + (user.withdrawnAt ? '（' + fmtDate(user.withdrawnAt) + '）' : '') + (user.isAdmin ? '・システム管理者' : '') + '</dd>' +
        '<dt>登録日</dt><dd>' + esc(fmtDate(user.createdAt)) + '</dd></dl></section>' +
      '<section class="ua-section"><h3>ログインの設定</h3><dl class="ua-dl">' +
        '<dt>多要素認証</dt><dd>' + esc(mfaText) + '</dd><dt>パスキー</dt><dd>' + (user.security.passkeys ? user.security.passkeys + ' 件' : 'なし') + '</dd>' +
        '<dt>LINE 連携</dt><dd>' + (user.security.lineLinkedAt ? '連携済み（' + esc(fmtDate(user.security.lineLinkedAt)) + '）' : 'なし') + '</dd>' +
        '<dt>ログイン中</dt><dd>' + user.security.activeSessions + ' 件の端末・ブラウザ</dd></dl></section>' +
      '<section class="ua-section"><h3>所属町内会</h3>' + table(['町内会', '状態', '登録日'], user.memberships.map(function (m) { return '<tr' + (m.status === 'active' ? '' : ' class="is-past"') + '><td>' + esc(m.association) + '</td><td>' + esc(m.statusLabel) + '</td><td>' + esc(fmtDate(m.since)) + '</td></tr>'; }), '町内会への所属はありません。') + '</section>' +
      '<section class="ua-section"><h3>役職の履歴</h3>' + table(['町内会', '役職', '期間'], user.roles.map(function (r) { return '<tr' + (r.current ? '' : ' class="is-past"') + '><td>' + esc(r.association) + '</td><td>' + esc(r.role) + (r.current ? '' : '（終了）') + '</td><td>' + esc(fmtDate(r.startsAt)) + ' 〜 ' + esc(r.endsAt ? fmtDate(r.endsAt) : '') + '</td></tr>'; }), '役職の記録はありません。') + '</section>' +
      '<section class="ua-section"><h3>世帯</h3>' + table(['町内会', '世帯', '立場'], user.households.map(function (h) { return '<tr' + (h.current ? '' : ' class="is-past"') + '><td>' + esc(h.association) + '</td><td>' + esc(h.household) + '</td><td>' + esc(h.kind) + '</td></tr>'; }), '世帯との結び付きはありません。') + '</section>' +
      '<section class="ua-section"><h3>最近の記録</h3>' + table(['日時', '場所', '内容', ''], user.logs.map(function (l) { return '<tr><td>' + esc(fmtDate(l.at, true)) + '</td><td>' + esc(l.source) + '</td><td>' + esc(actionLabel[l.action] || l.action) + '</td><td>' + esc(l.role) + '</td></tr>'; }), '記録はありません。') + '</section>' +
      '<section class="ua-section"><h3>操作</h3><div class="ua-actions">' + actions.join('') + '</div>' +
        (user.deletion.allowed ? '' : '<ul class="ua-reasons">' + user.deletion.reasons.map(function (r) { return '<li>削除できない理由：' + esc(r) + '</li>'; }).join('') + '</ul>') +
        '<p class="help-text">多要素認証のリセット・管理者権限の変更・削除には本人確認が必要です。</p></section>';
  }
  function openDetail(id) {
    var message = $('[data-detail-message]'); message.textContent = ''; message.classList.remove('is-error');
    return request('GET', '/users/' + encodeURIComponent(id)).then(function (user) {
      state.current = user; renderDetail(user);
      if (!detail.open) { if (typeof detail.showModal === 'function') detail.showModal(); else detail.setAttribute('open', ''); }
    }).catch(function (error) { $('[data-count]').textContent = error.message; });
  }
  function closeDetail() { if (detail.open) detail.close(); else detail.removeAttribute('open'); }

  // ---- 本人確認 ----
  var reauthDialog = $('[data-reauth-dialog]'), reauthForm = $('[data-reauth-form]'), pending = null;
  function ensureReauth() {
    if (state.reauthUntil && state.reauthUntil - Date.now() > 30000) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      pending = { resolve: resolve, reject: reject };
      reauthForm.reset(); $('[data-reauth-error]').textContent = '';
      if (typeof reauthDialog.showModal === 'function') reauthDialog.showModal(); else reauthDialog.setAttribute('open', '');
      reauthForm.password.focus();
    });
  }
  function closeReauth() { if (reauthDialog.open) reauthDialog.close(); else reauthDialog.removeAttribute('open'); }
  reauthForm.addEventListener('submit', function (event) {
    event.preventDefault();
    var submit = reauthForm.querySelector('[type="submit"]'); submit.disabled = true;
    request('POST', '/reauth', { password: reauthForm.password.value, code: reauthForm.code.value.trim(), recoveryCode: reauthForm.recoveryCode.value.trim() })
      .then(function (data) { state.reauthUntil = data.reauthUntil; var p = pending; pending = null; closeReauth(); if (p) p.resolve(); })
      .catch(function (error) { $('[data-reauth-error]').textContent = error.message; })
      .then(function () { submit.disabled = false; });
  });
  reauthDialog.addEventListener('close', function () { if (pending) { pending.reject(new Error('本人確認を取り消しました。')); pending = null; } });

  // ---- 操作 ----
  var ops = {
    'password-reset': { confirm: function (u) { return u.email + ' にパスワード再設定メールを送ります。よろしいですか？'; }, run: function (u) { return request('POST', '/users/' + u.id + '/password-reset'); }, done: function (r) { return r.email + ' に送信しました（届かない場合は迷惑メールフォルダも確認してもらってください）。'; } },
    logout: { confirm: function (u) { return (u.displayname || u.username) + ' さんを、すべての端末・ブラウザからログアウトさせます。よろしいですか？'; }, run: function (u) { return request('POST', '/users/' + u.id + '/logout'); }, done: function (r) { return r.sessions + ' 件のログインを終了しました。'; } },
    'mfa-reset': { reauth: true, confirm: function (u) { return (u.displayname || u.username) + ' さんの多要素認証の設定を消します。\n次回ログイン時に認証アプリを登録し直してもらいます（ログイン中の端末もログアウトします）。よろしいですか？'; }, run: function (u) { return request('POST', '/users/' + u.id + '/mfa-reset'); }, done: function () { return '多要素認証をリセットしました。'; } },
    'grant-admin': { reauth: true, confirm: function (u) { return (u.displayname || u.username) + ' さんをシステム管理者にします。\nすべての町内会のデータを管理できるようになります。よろしいですか？'; }, run: function (u) { return request('POST', '/users/' + u.id + '/admin', { isAdmin: true }); }, done: function () { return 'システム管理者にしました。次回の操作から管理者メニューが使えます（多要素認証の登録が必要です）。'; } },
    'revoke-admin': { reauth: true, confirm: function (u) { return (u.displayname || u.username) + ' さんのシステム管理者権限を外します。よろしいですか？'; }, run: function (u) { return request('POST', '/users/' + u.id + '/admin', { isAdmin: false }); }, done: function () { return '管理者権限を外しました。'; } },
    'delete': { reauth: true, confirm: function (u) { return (u.displayname || u.username) + '（' + u.username + '）のアカウントを削除します。\n元に戻せません。よろしいですか？'; }, run: function (u) { return request('DELETE', '/users/' + u.id); }, done: function () { return '削除しました。'; }, close: true }
  };
  detail.addEventListener('click', function (event) {
    if (event.target.closest('[data-action="close-detail"]')) return closeDetail();
    var button = event.target.closest('[data-op]');
    if (!button || !state.current) return;
    var op = ops[button.getAttribute('data-op')], user = state.current, message = $('[data-detail-message]');
    if (!op || !window.confirm(op.confirm(user))) return;
    button.disabled = true; message.classList.remove('is-error'); message.textContent = '処理しています...';
    (op.reauth ? ensureReauth() : Promise.resolve())
      .then(function () { return op.run(user); })
      .then(function (result) {
        var text = op.done(result);
        return load().then(function () {
          if (op.close) { closeDetail(); $('[data-count]').textContent = text + ' ' + $('[data-count]').textContent; return; }
          return openDetail(user.id).then(function () { message.textContent = text; });
        });
      })
      .catch(function (error) { if (error.reauthRequired) state.reauthUntil = null; message.classList.add('is-error'); message.textContent = error.message; button.disabled = false; });
  });

  root.addEventListener('click', function (event) {
    if (event.target.closest('[data-action="reauth-cancel"]')) return closeReauth();
    var row = event.target.closest('[data-user]');
    if (row) openDetail(row.getAttribute('data-user'));
  });

  load().then(function () {
    // 町内会管理などからのリンク（/admin/users?user=ID）は、その人の詳細を開く
    var id = new URLSearchParams(window.location.search).get('user');
    if (id) openDetail(id);
  });
})();
