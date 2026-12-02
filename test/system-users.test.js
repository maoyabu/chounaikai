import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import mongoose from 'mongoose';
import { systemUsersRouter } from '../src/routes/systemUsers.js';
import { createSystemUserService, userStatus, roleIsActive } from '../src/services/systemUserService.js';
import { passwordFingerprint } from '../src/services/mfaService.js';

const { ObjectId } = mongoose.Types;

test('user status and active role rules', () => {
  assert.equal(userStatus({}), 'active');
  assert.equal(userStatus({ emailVerificationRequired: true }), 'unverified');
  assert.equal(userStatus({ emailVerificationRequired: true, emailVerifiedAt: new Date() }), 'active');
  assert.equal(userStatus({ unsubscribe_date: new Date() }), 'withdrawn');
  const now = new Date('2026-12-02T00:00:00Z');
  assert.equal(roleIsActive({ startsAt: new Date('2026-04-01'), endsAt: null }, now), true);
  assert.equal(roleIsActive({ startsAt: new Date('2026-04-01'), endsAt: new Date('2026-11-30') }, now), false);
  assert.equal(roleIsActive({ startsAt: new Date('2027-04-01') }, now), false);
});

// 画面の API: 管理者だけ・CSRF 必須・危険な操作は本人確認必須・閲覧は監査ログに記録
const startApp = async ({ user, reauth, service, audit = [] } = {}) => {
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => { res.render = view => res.json({ view }); next(); });
  app.use((req, _res, next) => {
    req.session = { csrfToken: 'token', ...(reauth ? { systemReauth: reauth } : {}) };
    req.user = user; req.isAuthenticated = () => Boolean(user);
    req.auditPersonalData = async options => { audit.push(options); };
    next();
  });
  app.locals.systemUserService = service;
  app.locals.mfaService = { getEnrollmentState: async () => ({ credential: { enabledAt: new Date() } }) };
  app.use(systemUsersRouter);
  app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
};
const fakeService = calls => new Proxy({}, { get: (_t, name) => async (...args) => {
  calls.push(name);
  if (name === 'listUsers') return { users: [{ id: String(new ObjectId()) }], total: 1, associations: [], roles: [] };
  if (name === 'userDetail') return { id: args[0] };
  return { ok: true };
} });
test('routes: admin only, CSRF, re-authentication for dangerous actions, privacy audit for viewing', async () => {
  const target = String(new ObjectId());
  const admin = { _id: new ObjectId(), isAdmin: true, hash: 'h' };
  const freshReauth = { userId: String(admin._id), passwordFingerprint: passwordFingerprint(admin), at: Date.now() };

  const anonymous = await startApp({ service: fakeService([]) });
  try {
    const res = await fetch(`${anonymous.base}/admin/users/api/users`, { redirect: 'manual' });
    assert.equal(res.status, 302);
  } finally { await anonymous.close(); }

  const member = await startApp({ user: { _id: new ObjectId(), isAdmin: false }, service: fakeService([]) });
  try { assert.equal((await fetch(`${member.base}/admin/users/api/users`)).status, 403); }
  finally { await member.close(); }

  const calls = [], audit = [];
  const noReauth = await startApp({ user: admin, service: fakeService(calls), audit });
  try {
    assert.equal((await fetch(`${noReauth.base}/admin/users/api/users?q=abc`)).status, 200);
    assert.equal((await fetch(`${noReauth.base}/admin/users/api/users/${target}`)).status, 200);
    assert.deepEqual(audit.map(item => [item.category, item.resource]), [['accounts', 'admin-users'], ['accounts', 'admin-user-detail']]);
    assert.ok(audit[0].targets[0].startsWith('user:'));
    const post = (path, body, headers = { 'x-csrf-token': 'token' }) => fetch(`${noReauth.base}/admin/users/api/users/${target}${path}`, { method: path === '' ? 'DELETE' : 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body || {}) });
    assert.equal((await post('/logout', {}, {})).status, 403, 'CSRF required');
    assert.equal((await post('/password-reset')).status, 200);
    assert.equal((await post('/logout')).status, 200);
    for (const [path, body] of [['/mfa-reset'], ['/admin', { isAdmin: true }], ['']]) {
      const res = await post(path, body);
      assert.equal(res.status, 403, path);
      assert.equal((await res.json()).reauthRequired, true, path);
    }
    assert.deepEqual(calls, ['listUsers', 'userDetail', 'sendPasswordReset', 'forceLogout']);
  } finally { await noReauth.close(); }

  const reauthCalls = [];
  const withReauth = await startApp({ user: admin, reauth: freshReauth, service: fakeService(reauthCalls) });
  try {
    const post = (path, body, method = 'POST') => fetch(`${withReauth.base}/admin/users/api/users/${target}${path}`, { method, headers: { 'content-type': 'application/json', 'x-csrf-token': 'token' }, body: JSON.stringify(body || {}) });
    assert.equal((await post('/mfa-reset')).status, 200);
    assert.equal((await post('/admin', { isAdmin: 'yes' })).status, 400, 'isAdmin must be boolean');
    assert.equal((await post('/admin', { isAdmin: false })).status, 200);
    assert.equal((await post('', {}, 'DELETE')).status, 200);
    assert.deepEqual(reauthCalls, ['resetMfa', 'setAdmin', 'deleteUser']);
  } finally { await withReauth.close(); }
});

// 実際の MongoDB（ループバックのみ）で、一覧・詳細・各操作を確かめる
const uri = process.env.SYSTEM_BACKUP_TEST_MONGODB_URI;
test('real MongoDB: list, detail and admin actions', { skip: !uri }, async () => {
  const parsed = new mongoose.mongo.MongoClient(uri).options;
  assert.ok(parsed.hosts.length === 1 && ['127.0.0.1', 'localhost', '::1'].includes(parsed.hosts[0].host), 'loopback MongoDB only');
  const dbName = `chounaikai_users_test_${crypto.randomBytes(6).toString('hex')}`;
  await mongoose.connect(uri, { dbName });
  try {
    const db = mongoose.connection.db;
    const { User } = await import('../src/models/user.js');
    const { AssociationMembership } = await import('../src/models/associationMembership.js');
    const { RoleAssignment, RoleDefinition } = await import('../src/models/role.js');
    const { MfaCredential, MfaEvent } = await import('../src/models/mfaCredential.js');
    const { ResidentRegistration } = await import('../src/models/residentRegistration.js');
    const ids = { admin: new ObjectId(), admin2: new ObjectId(), officer: new ObjectId(), lonely: new ObjectId(), withdrawn: new ObjectId(), unverified: new ObjectId(), association: new ObjectId() };
    await db.collection('neighborhood_associations').insertOne({ _id: ids.association, name: 'テスト町内会', status: 'active', requestedBy: ids.officer });
    await db.collection('users').insertMany([
      { _id: ids.admin, username: 'admin', email: 'admin@example.invalid', isAdmin: true, hash: 'h' },
      { _id: ids.admin2, username: 'admin2', email: 'admin2@example.invalid', isAdmin: true, hash: 'h' },
      { _id: ids.officer, username: 'officer', displayname: '役員さん', email: 'officer@example.invalid', hash: 'h' },
      { _id: ids.lonely, username: 'lonely', email: 'lonely@example.invalid', hash: 'h' },
      { _id: ids.withdrawn, username: 'gone', email: 'gone@example.invalid', unsubscribe_date: new Date(), hash: 'h' },
      { _id: ids.unverified, username: 'new', email: 'new@example.invalid', emailVerificationRequired: true }
    ]);
    const role = await RoleDefinition.create({ association: ids.association, name: '会長', permissions: ['association.manage'] });
    await AssociationMembership.collection.insertOne({ association: ids.association, user: ids.officer, status: 'active', joinedBy: 'application', createdAt: new Date() });
    await RoleAssignment.create({ association: ids.association, user: ids.officer, role: role._id, startsAt: new Date('2026-04-01') });
    await MfaCredential.collection.insertOne({ user: ids.lonely, enabledAt: new Date(), revision: 'r', encryptedSecret: 'x' });
    await ResidentRegistration.collection.insertOne({ user: ids.lonely });
    const session = id => ({ _id: crypto.randomUUID(), expires: new Date(Date.now() + 86400000), session: JSON.stringify({ cookie: {}, passport: { user: String(id) } }) });
    await db.collection('chounaikai_sessions').insertMany([session(ids.lonely), session(ids.lonely), session(ids.officer), { _id: 'anon', expires: new Date(Date.now() + 86400000), session: '{"cookie":{}}' }]);
    const mails = [];
    const service = createSystemUserService({ sendResetMail: async email => { mails.push(email); } });

    const all = await service.listUsers({}, ids.admin);
    assert.equal(all.total, 6);
    const officerRow = all.users.find(user => user.username === 'officer');
    assert.deepEqual(officerRow.associations.map(a => [a.name, a.status, a.roles]), [['テスト町内会', 'active', ['会長']]]);
    assert.equal(all.users.find(user => user.username === 'admin').self, true);
    assert.equal(all.users.find(user => user.username === 'lonely').mfa, true);
    assert.deepEqual((await service.listUsers({ role: '会長' })).users.map(u => u.username), ['officer']);
    assert.deepEqual((await service.listUsers({ role: 'admin' })).users.map(u => u.username), ['admin', 'admin2']);
    assert.deepEqual((await service.listUsers({ status: 'withdrawn' })).users.map(u => u.username), ['gone']);
    assert.deepEqual((await service.listUsers({ status: 'unverified' })).users.map(u => u.username), ['new']);
    assert.deepEqual((await service.listUsers({ association: String(ids.association) })).users.map(u => u.username), ['officer']);
    assert.deepEqual((await service.listUsers({ q: '役員' })).users.map(u => u.username), ['officer']);
    assert.deepEqual(all.roles, ['会長']);

    const officer = await service.userDetail(String(ids.officer), ids.admin);
    assert.equal(officer.deletion.allowed, false);
    assert.ok(officer.deletion.reasons.some(reason => reason.includes('会員')));
    assert.ok(officer.deletion.reasons.some(reason => reason.includes('役職')));
    assert.ok(officer.deletion.reasons.some(reason => reason.includes('作成申請')));
    assert.equal(officer.security.activeSessions, 1);
    assert.equal((await service.userDetail(String(ids.admin), ids.admin)).deletion.allowed, false, 'self / admin cannot be deleted');
    await assert.rejects(service.userDetail('not-an-id'), /見つかりません/);

    // パスワード再設定メール
    await service.sendPasswordReset(String(ids.officer));
    assert.deepEqual(mails, ['officer@example.invalid']);
    await assert.rejects(service.sendPasswordReset(String(ids.withdrawn)), /利用停止中/);
    const noMail = createSystemUserService({ sendResetMail: async () => { throw Object.assign(new Error('SMTP_HOST_is_required'), { code: 'mail_not_configured' }); } });
    await assert.rejects(noMail.sendPasswordReset(String(ids.officer)), error => error.status === 503 && error.expose && /送信設定/.test(error.message));
    const mailDown = createSystemUserService({ sendResetMail: async () => { throw new Error('ECONNREFUSED'); } });
    await assert.rejects(mailDown.sendPasswordReset(String(ids.officer)), error => error.status === 503 && /時間をおいて/.test(error.message));
    await assert.rejects(service.sendPasswordReset(String(ids.unverified)), /パスワードを設定していません/);

    // 強制ログアウトは対象者のログインだけを消す
    assert.deepEqual(await service.forceLogout(String(ids.lonely), ids.admin), { sessions: 2 });
    assert.equal(await db.collection('chounaikai_sessions').countDocuments(), 2);
    await assert.rejects(service.forceLogout(String(ids.admin), ids.admin), /ご自身/);

    // 多要素認証のリセット
    await service.resetMfa(String(ids.lonely), ids.admin);
    assert.equal(await MfaCredential.countDocuments({ user: ids.lonely }), 0);
    assert.equal(await MfaEvent.countDocuments({ user: ids.lonely, action: 'reset_by_admin' }), 1);
    await assert.rejects(service.resetMfa(String(ids.lonely), ids.admin), /設定していません/);

    // 管理者権限
    await assert.rejects(service.setAdmin(String(ids.admin), false, ids.admin), /ご自身/);
    await assert.rejects(service.setAdmin(String(ids.unverified), true, ids.admin), /メール未確認/);
    await service.setAdmin(String(ids.admin2), false, ids.admin);
    assert.equal((await User.findById(ids.admin2).lean()).isAdmin, false);
    await User.updateOne({ _id: ids.admin }, { $set: { isAdmin: true } });
    await service.setAdmin(String(ids.officer), true, ids.admin2);
    await service.setAdmin(String(ids.officer), false, ids.admin2);
    await User.updateOne({ _id: ids.admin2 }, { $set: { isAdmin: true } });
    await service.setAdmin(String(ids.admin2), false, ids.officer);
    await assert.rejects(service.setAdmin(String(ids.admin), false, ids.officer), /最後のシステム管理者/);

    // 削除：記録が残る人は不可、記録の無い人は関連データごと消える
    await assert.rejects(service.deleteUser(String(ids.officer), ids.admin), error => error.status === 409 && /会員/.test(error.message));
    await assert.rejects(service.deleteUser(String(ids.admin), ids.admin), /ご自身/);
    await db.collection('chounaikai_sessions').insertOne(session(ids.lonely));
    await service.deleteUser(String(ids.lonely), ids.admin);
    assert.equal(await User.countDocuments({ _id: ids.lonely }), 0);
    assert.equal(await ResidentRegistration.countDocuments({ user: ids.lonely }), 0);
    assert.equal(await db.collection('chounaikai_sessions').countDocuments(), 2, 'only the deleted user sessions are removed');
    assert.equal(await User.countDocuments({ _id: ids.officer }), 1);
  } finally {
    await mongoose.connection.db.dropDatabase().catch(() => {});
    await mongoose.disconnect();
  }
});
