// システム管理: 町内会管理
(function () {
  var root = document.querySelector('.associations-admin');
  if (!root) return;
  var csrf = root.getAttribute('data-csrf') || '';
  var api = '/admin/associations/api';
  var state = { items: [], reauthUntil: null, mfaEnrolled: true, current: null };
  var $ = function (selector) { return root.querySelector(selector); };
  var esc = function (value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var fmtDate = function (value, withTime) { if (!value) return ''; var opt = { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }; if (withTime) { opt.hour = '2-digit'; opt.minute = '2-digit'; } return new Date(value).toLocaleString('ja-JP', opt); };
  var statusLabel = { pending: '承認待ち', active: '公開中', inactive: '停止中', rejected: '却下', hidden: '非表示' };
  var statusKind = { pending: 'unverified', active: 'active', inactive: 'withdrawn', rejected: 'withdrawn', hidden: 'withdrawn' };
  var logLabel = { 'association.approved': '承認', 'association.hidden': '非表示', 'association.restored': '再表示' };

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
  function badge(text, kind) { return '<span class="ua-badge' + (kind ? ' is-' + kind : '') + '">' + esc(text) + '</span>'; }
  var userLink = function (name, id) { return id ? '<a href="/admin/users?user=' + encodeURIComponent(id) + '">' + esc(name) + '</a>' : esc(name); };

  // ---- 一覧 ----
  var filters = $('[data-filters]');
  function query() { var p = new URLSearchParams(); ['q', 'status'].forEach(function (n) { var v = filters[n].value.trim(); if (v) p.set(n, v); }); var t = p.toString(); return t ? '?' + t : ''; }
  function renderList() {
    var list = $('[data-list]');
    if (!state.items.length) { list.innerHTML = '<div class="ua-empty">条件に合う町内会はありません。</div>'; return; }
    list.innerHTML = state.items.map(function (a) {
      var managers = a.managers.length ? a.managers.map(function (m) { return m.name; }).join('、') : '（未設定）';
      return '<button type="button" class="ua-row' + (a.status === 'hidden' ? ' is-withdrawn' : '') + '" data-association="' + esc(a.id) + '">' +
        '<span class="ua-name"><strong>' + esc(a.name) + '</strong><small>' + esc(a.serviceArea || '対象地域未設定') + ' ・ 登録 ' + esc(fmtDate(a.createdAt)) + '</small></span>' +
        '<span class="ua-assoc"><span>町内会管理者：' + esc(managers) + '</span><small>申請者：' + esc(a.requestedBy || '不明') + ' ・ 会員 ' + a.members + ' 人 ・ 世帯 ' + a.households + ' ・ 班・地区 ' + a.districts + '</small></span>' +
        '<span class="ua-badges">' + badge(statusLabel[a.status] || a.status, statusKind[a.status]) + '</span></button>';
    }).join('');
  }
  var seq = 0;
  function load() {
    var current = ++seq;
    return request('GET', '/associations' + query()).then(function (data) {
      if (current !== seq) return;
      state.items = data.associations; state.reauthUntil = data.reauthUntil; state.mfaEnrolled = data.mfaEnrolled;
      root.querySelectorAll('[data-mfa-only]').forEach(function (el) { el.hidden = !state.mfaEnrolled; });
      $('[data-count]').textContent = data.associations.length + ' 件を表示（全 ' + data.total + ' 件）';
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
  function renderDetail(a) {
    $('[data-detail-title]').textContent = a.name;
    var c = a.counts, actions = [];
    if (a.status === 'pending') actions.push('<button type="button" class="button button-primary" data-op="approve">申請を承認する</button>');
    if (a.status === 'hidden') actions.push('<button type="button" class="button button-primary" data-op="restore">再表示する</button>');
    else actions.push('<button type="button" class="button button-quiet" data-op="hide">非表示にする</button>');
    actions.push('<button type="button" class="button button-danger-outline" data-op="delete">完全に削除する</button>');
    $('[data-detail-body]').innerHTML =
      '<section class="ua-section"><h3>基本情報</h3><dl class="ua-dl">' +
        '<dt>状態</dt><dd>' + esc(statusLabel[a.status] || a.status) + (a.deletedAt ? '（' + esc(fmtDate(a.deletedAt)) + ' に ' + esc(a.deletedBy || '不明') + ' が非表示）' : '') + '</dd>' +
        '<dt>対象地域</dt><dd>' + esc(a.serviceArea || '未設定') + '</dd>' +
        '<dt>申請者</dt><dd>' + userLink(a.requestedBy.name || '不明', a.requestedBy.id) + '（' + esc(fmtDate(a.createdAt)) + '）</dd>' +
        '<dt>承認</dt><dd>' + (a.approvedAt ? esc(fmtDate(a.approvedAt)) + '（' + esc(a.approvedBy || '不明') + '）' : 'まだ承認されていません') + '</dd>' +
        '<dt>最終更新</dt><dd>' + esc(fmtDate(a.updatedAt, true)) + '</dd>' +
        '<dt>Google Drive</dt><dd>' + (a.drive.connected ? '連携済み（' + esc(fmtDate(a.drive.connectedAt)) + (a.drive.accountEmail ? '・' + esc(a.drive.accountEmail) : '') + '）' : '未連携') + '</dd></dl></section>' +
      '<section class="ua-section"><h3>規模</h3><dl class="ua-dl">' +
        '<dt>会員</dt><dd>' + c.members + ' 人' + (c.pending ? '（参加申請中 ' + c.pending + ' 人）' : '') + (c.withdrawing ? '（退会手続き中 ' + c.withdrawing + ' 人）' : '') + '</dd>' +
        '<dt>世帯</dt><dd>' + c.households + '</dd><dt>班・地区</dt><dd>' + c.districts + '</dd><dt>部署</dt><dd>' + c.departments + '</dd><dt>会計の記録</dt><dd>' + c.finances + ' 件</dd></dl></section>' +
      '<section class="ua-section"><h3>役員・班長など（現在）</h3>' + table(['役職', '名前', '就任'], a.officers.map(function (o) { return '<tr><td>' + esc(o.role) + '</td><td>' + userLink(o.name, o.userId) + '</td><td>' + esc(fmtDate(o.since)) + '</td></tr>'; }), '現在の役職者はいません。') + '</section>' +
      '<section class="ua-section"><h3>会員（' + a.members.length + ' 人）</h3>' + table(['名前', '登録日'], a.members.map(function (m) { return '<tr><td>' + userLink(m.name, m.userId) + '</td><td>' + esc(fmtDate(m.since)) + '</td></tr>'; }), '会員はいません。') + '<p class="help-text">名前を押すと、ユーザー管理でその人の詳細を開きます。</p></section>' +
      '<section class="ua-section"><h3>最近の記録</h3>' + table(['日時', '内容', '操作した人'], a.logs.map(function (l) { return '<tr><td>' + esc(fmtDate(l.at, true)) + '</td><td>' + esc(logLabel[l.action] || l.action) + '</td><td>' + esc(l.actor) + '</td></tr>'; }), '記録はありません。') + '</section>' +
      '<section class="ua-section"><h3>操作</h3><div class="ua-actions">' + actions.join('') + '</div>' +
        '<p class="help-text">「非表示」はデータと記録を残したまま、一覧や利用者の画面から隠します（あとで再表示できます）。「完全に削除」は会員・役職・世帯・行事などの関連データも消え、元に戻せません。完全な削除には本人確認と町内会名の入力が必要です。</p></section>';
  }
  function openDetail(id) {
    var message = $('[data-detail-message]'); message.textContent = ''; message.classList.remove('is-error');
    return request('GET', '/associations/' + encodeURIComponent(id)).then(function (a) {
      state.current = a; renderDetail(a);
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
    approve: { confirm: function (a) { return '「' + a.name + '」の申請を承認します。\n申請者（' + (a.requestedBy.name || '不明') + '）がこの町内会の管理者になります。よろしいですか？'; }, run: function (a) { return request('POST', '/associations/' + a.id + '/approve'); }, done: function () { return '承認しました。申請者を町内会管理者にしました。'; } },
    hide: { confirm: function (a) { return '「' + a.name + '」を非表示にします。\n町内会の一覧や利用者の画面に表示されなくなります（データは残り、あとで再表示できます）。よろしいですか？'; }, run: function (a) { return request('POST', '/associations/' + a.id + '/hide'); }, done: function () { return '非表示にしました。'; } },
    restore: { confirm: function (a) { return '「' + a.name + '」を再表示します。よろしいですか？'; }, run: function (a) { return request('POST', '/associations/' + a.id + '/restore'); }, done: function () { return '再表示しました。'; } },
    'delete': { reauth: true, close: true,
      confirm: function (a) { return '「' + a.name + '」を完全に削除します。\n会員 ' + a.counts.members + ' 人・世帯 ' + a.counts.households + ' などの関連データも消え、元に戻せません。\n\n削除する前に「データ管理」でバックアップを作成することをおすすめします。続けますか？'; },
      prompt: function (a) { return window.prompt('確認のため、町内会名「' + a.name + '」を正確に入力してください。'); },
      run: function (a, typed) { return request('DELETE', '/associations/' + a.id, { confirmName: typed }); }, done: function (r) { return '「' + r.name + '」を完全に削除しました。'; } }
  };
  detail.addEventListener('click', function (event) {
    if (event.target.closest('[data-action="close-detail"]')) return closeDetail();
    var button = event.target.closest('[data-op]');
    if (!button || !state.current) return;
    var op = ops[button.getAttribute('data-op')], a = state.current, message = $('[data-detail-message]');
    if (!op || !window.confirm(op.confirm(a))) return;
    var typed = null;
    if (op.prompt) { typed = op.prompt(a); if (typed === null) return; if (typed.trim() !== a.name) { message.classList.add('is-error'); message.textContent = '町内会名が一致しないため、削除しませんでした。'; return; } }
    button.disabled = true; message.classList.remove('is-error'); message.textContent = '処理しています...';
    (op.reauth ? ensureReauth() : Promise.resolve())
      .then(function () { return op.run(a, typed); })
      .then(function (result) {
        var text = op.done(result);
        return load().then(function () {
          if (op.close) { closeDetail(); $('[data-count]').textContent = text + ' ' + $('[data-count]').textContent; return; }
          return openDetail(a.id).then(function () { message.textContent = text; });
        });
      })
      .catch(function (error) { if (error.reauthRequired) state.reauthUntil = null; message.classList.add('is-error'); message.textContent = error.message; button.disabled = false; });
  });

  root.addEventListener('click', function (event) {
    if (event.target.closest('[data-action="reauth-cancel"]')) return closeReauth();
    var row = event.target.closest('[data-association]');
    if (row) openDetail(row.getAttribute('data-association'));
  });

  load().then(function () {
    var id = new URLSearchParams(window.location.search).get('association');
    if (id) openDetail(id);
  });
})();
