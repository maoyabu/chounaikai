// システム管理: データ管理（バックアップ・ダウンロード・復元）
(function () {
  var root = document.getElementById('data-admin');
  if (!root) return;
  var csrf = root.getAttribute('data-csrf') || '';
  var confirmText = root.getAttribute('data-confirm') || 'chounaikai';
  var api = '/admin/data/api';
  var state = { reauthUntil: null, mfaEnrolled: true, busy: false };
  var $ = function (selector) { return root.querySelector(selector); };
  var esc = function (value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var fmtDate = function (value) { return value ? new Date(value).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''; };
  var fmtSize = function (bytes) { if (bytes == null) return ''; return bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB'; };
  var triggerLabel = { automatic: '自動', manual: '手動', 'pre-restore': '復元前' };
  var actionLabel = { reauth_succeeded: '本人確認', reauth_failed: '本人確認に失敗', backup_requested: 'バックアップを作成', backup_downloaded: 'ダウンロード', restore_started: '復元を開始', restore_completed: '復元が完了', restore_failed: '復元に失敗' };
  var setStatus = function (el, text, isError) { el.textContent = text || ''; el.classList.toggle('is-error', Boolean(isError)); };
  var sleep = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };

  function request(method, path, body, isForm) {
    var headers = { 'Accept': 'application/json', 'X-CSRF-Token': csrf };
    if (body && !isForm) headers['Content-Type'] = 'application/json';
    return fetch(api + path, { method: method, headers: headers, credentials: 'same-origin', body: body ? (isForm ? body : JSON.stringify(body)) : undefined })
      .catch(function () { throw new Error('サーバーに接続できません。通信状態を確認してください。'); })
      .then(function (res) {
        var type = res.headers.get('content-type') || '';
        if (type.indexOf('application/json') === -1) {
          if (res.status === 403) throw new Error('操作を確認できませんでした。画面を再読み込みしてから、もう一度お試しください。');
          throw new Error('サーバーから正常な応答がありません（HTTP ' + res.status + '）。');
        }
        return res.json().then(function (data) {
          if (!res.ok) { var error = new Error(data.error || '処理に失敗しました。'); error.reauthRequired = data.reauthRequired; throw error; }
          return data;
        });
      });
  }

  function render(data) {
    state.reauthUntil = data.reauthUntil; state.mfaEnrolled = data.mfaEnrolled;
    var latest = data.latest;
    $('[data-latest]').innerHTML = latest
      ? '<div class="da-row"><div><strong>' + esc(latest.filename) + '</strong><small>' + esc(fmtDate(latest.createdAt)) + '（' + esc(triggerLabel[latest.trigger] || latest.trigger || '') + '）・' + esc(fmtSize(latest.size)) + '</small></div>' +
        '<button type="button" class="button button-quiet" data-action="download" data-file="' + esc(latest.fileId) + '">ダウンロード</button></div>'
      : '<p class="help-text">保存されているバックアップはまだありません。「今すぐバックアップを作成」を押してください。</p>';
    $('[data-history]').innerHTML = data.history.length
      ? '<div class="da-table-wrap"><table class="da-table"><thead><tr><th>日時</th><th>種類</th><th>結果</th><th>ファイル</th></tr></thead><tbody>' + data.history.map(function (h) {
        return '<tr><td>' + esc(fmtDate(h.createdAt)) + '</td><td>' + esc(triggerLabel[h.trigger] || h.trigger) + '</td><td>' + (h.status === 'success' ? '<span class="da-badge">成功</span>' : '<span class="da-badge is-failed">失敗</span>') + '</td><td>' + esc(h.filename || h.error || '') + (h.size ? '（' + esc(fmtSize(h.size)) + '）' : '') + '</td></tr>';
      }).join('') + '</tbody></table></div><p class="help-text">サーバーに残っているファイルは最新の 1 件だけです。</p>'
      : '<p class="help-text">履歴はまだありません。</p>';
    $('[data-audit]').innerHTML = data.audit.length
      ? '<div class="da-table-wrap"><table class="da-table"><thead><tr><th>日時</th><th>操作</th><th>実行した人</th><th>内容</th></tr></thead><tbody>' + data.audit.map(function (a) {
        var d = a.detail || {}; var detail = d.filename || d.file || '';
        if (a.action === 'restore_completed') detail = (d.file || '') + '（' + (d.collections || 0) + ' 種類・' + (d.documents || 0) + ' 件）';
        if (a.action === 'restore_failed') detail = (d.file || '') + ' ' + (d.error || '');
        return '<tr><td>' + esc(fmtDate(a.at)) + '</td><td>' + esc(actionLabel[a.action] || a.action) + '</td><td>' + esc(a.actorName) + '</td><td>' + esc(detail) + '</td></tr>';
      }).join('') + '</tbody></table></div>'
      : '<p class="help-text">記録はまだありません。</p>';
    root.querySelectorAll('[data-mfa-only]').forEach(function (el) { el.hidden = !state.mfaEnrolled; });
  }

  function load() {
    return request('GET', '/status').then(function (data) {
      render(data);
      if (data.running && !state.busy) follow(data.running);
    }).catch(function (error) { $('[data-latest]').innerHTML = '<p class="help-text">' + esc(error.message) + '</p>'; });
  }

  // 本人確認（パスワード＋多要素認証）。有効期限内なら聞かない
  var dialog = $('[data-reauth-dialog]'), reauthForm = $('[data-reauth-form]'), pending = null;
  function ensureReauth() {
    if (state.reauthUntil && state.reauthUntil - Date.now() > 30000) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      pending = { resolve: resolve, reject: reject };
      reauthForm.reset(); $('[data-reauth-error]').textContent = '';
      if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
      reauthForm.password.focus();
    });
  }
  function closeDialog() { if (dialog.open) dialog.close(); else dialog.removeAttribute('open'); }
  reauthForm.addEventListener('submit', function (event) {
    event.preventDefault();
    var submit = reauthForm.querySelector('[type="submit"]'); submit.disabled = true;
    request('POST', '/reauth', { password: reauthForm.password.value, code: reauthForm.code.value.trim(), recoveryCode: reauthForm.recoveryCode.value.trim() })
      .then(function (data) { state.reauthUntil = data.reauthUntil; closeDialog(); if (pending) pending.resolve(); pending = null; })
      .catch(function (error) { $('[data-reauth-error]').textContent = error.message; })
      .then(function () { submit.disabled = false; });
  });
  dialog.addEventListener('close', function () { if (pending) { pending.reject(new Error('本人確認を取り消しました。')); pending = null; } });

  // 実行中の処理を最後まで追う（復元中はログインが無効になるが、ID だけで状況を確認できる）
  function follow(job) {
    state.busy = true;
    var statusEl = job.kind === 'restore' ? $('[data-restore-status]') : $('[data-backup-status]');
    var tick = function (current) {
      if (current.status === 'running') {
        if (current.kind === 'restore') setStatus(statusEl, current.phase === 'pre-backup' ? '復元前のバックアップを作成しています...' : '復元しています...（' + (current.done || 0) + ' / ' + (current.total == null ? '?' : current.total) + '）。画面を閉じずにお待ちください。');
        else setStatus(statusEl, 'バックアップを作成しています...');
        return sleep(1500).then(function () { return request('GET', '/jobs/' + encodeURIComponent(current.id)); }).then(tick);
      }
      state.busy = false;
      if (current.status === 'failed') throw new Error(current.error);
      if (current.kind === 'restore') {
        var r = current.result, total = r.collections.reduce(function (sum, item) { return sum + item.count; }, 0);
        statusEl.innerHTML = esc('復元しました（' + r.collections.length + ' 種類・' + total + ' 件。バックアップ作成日時: ' + fmtDate(r.backupCreatedAt) + '）。復元前のデータは「' + r.preRestoreBackup + '」として保存しました。') + ' <a href="/login">ログインし直す</a>';
        statusEl.classList.remove('is-error');
        return null;
      }
      setStatus(statusEl, 'バックアップを作成しました: ' + current.result.filename);
      return load();
    };
    return tick(job).catch(function (error) { state.busy = false; setStatus(statusEl, error.message, true); });
  }

  root.addEventListener('click', function (event) {
    var button = event.target.closest('[data-action]');
    if (!button) return;
    var action = button.getAttribute('data-action');
    if (action === 'reauth-cancel') closeDialog();
    if (action === 'backup') {
      button.disabled = true; setStatus($('[data-backup-status]'), 'バックアップを作成しています...');
      request('POST', '/backups').then(follow).catch(function (error) { setStatus($('[data-backup-status]'), error.message, true); }).then(function () { button.disabled = false; });
    }
    if (action === 'download') {
      var fileId = button.getAttribute('data-file');
      ensureReauth().then(function () { window.location.href = api + '/backups/' + encodeURIComponent(fileId) + '/download'; setTimeout(load, 1500); })
        .catch(function (error) { setStatus($('[data-backup-status]'), error.message, true); });
    }
  });

  $('[data-restore-form]').addEventListener('submit', function (event) {
    event.preventDefault();
    var form = event.target, statusEl = $('[data-restore-status]');
    var file = form.backup.files[0];
    if (!file) return setStatus(statusEl, 'バックアップの ZIP ファイルを選択してください。', true);
    if (form.confirm.value.trim() !== confirmText) return setStatus(statusEl, '確認のため「' + confirmText + '」と入力してください。', true);
    if (!window.confirm('「' + file.name + '」の内容で、町内会のデータをすべて置き換えます。\n全員がログアウトされます。よろしいですか？')) return;
    var submit = form.querySelector('[type="submit"]');
    ensureReauth().then(function () {
      submit.disabled = true; setStatus(statusEl, 'ファイルを送信しています...');
      var body = new FormData(); body.append('confirm', form.confirm.value.trim()); body.append('backup', file);
      return request('POST', '/restore', body, true).then(follow);
    }).catch(function (error) {
      if (error.reauthRequired) state.reauthUntil = null;
      setStatus(statusEl, error.message, true);
    }).then(function () { submit.disabled = false; });
  });

  load();
})();
