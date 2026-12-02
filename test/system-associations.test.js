import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import mongoose from 'mongoose';
import { systemAssociationsRouter } from '../src/routes/systemAssociations.js';
import { createSystemAssociationService, associationStatus } from '../src/services/systemAssociationService.js';
import { passwordFingerprint } from '../src/services/mfaService.js';

const { ObjectId } = mongoose.Types;

test('association status: hidden wins over the stored status', () => {
  assert.equal(associationStatus({ status: 'active' }), 'active');
  assert.equal(associationStatus({ status: 'pending' }), 'pending');
  assert.equal(associationStatus({ status: 'inactive', deletedAt: new Date() }), 'hidden');
});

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
  app.locals.systemAssociationService = service;
  app.locals.mfaService = { getEnrollmentState: async () => ({ credential: null }) };
  app.use(systemAssociationsRouter);
  app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
};
const fakeService = calls => new Proxy({}, { get: (_t, name) => async (...args) => {
  calls.push(name);
  if (name === 'listAssociations') return { associations: [{ id: String(new ObjectId()) }], total: 1 };
  if (name === 'associationDetail') return { id: args[0], officers: [{ userId: String(new ObjectId()) }], members: [] };
  return { name: 'テスト町内会' };
} });
test('routes: admin only, CSRF, re-authentication for permanent deletion, privacy audit for viewing', async () => {
  const target = String(new ObjectId());
  const admin = { _id: new ObjectId(), isAdmin: true, hash: 'h' };
  const anonymous = await startApp({ service: fakeService([]) });
  try { assert.equal((await fetch(`${anonymous.base}/admin/associations/api/associations`, { redirect: 'manual' })).status, 302); }
  finally { await anonymous.close(); }
  const member = await startApp({ user: { _id: new ObjectId(), isAdmin: false }, service: fakeService([]) });
  try { assert.equal((await fetch(`${member.base}/admin/associations/api/associations`)).status, 403); }
  finally { await member.close(); }

  const calls = [], audit = [];
  const noReauth = await startApp({ user: admin, service: fakeService(calls), audit });
  try {
    assert.equal((await fetch(`${noReauth.base}/admin/associations/api/associations?status=pending`)).status, 200);
    assert.equal((await fetch(`${noReauth.base}/admin/associations/api/associations/${target}`)).status, 200);
    assert.deepEqual(audit.map(item => [item.category, item.resource]), [['officers', 'admin-associations'], ['officers', 'admin-association-detail']]);
    assert.ok(audit[1].targets[0].startsWith('user:'));
    const send = (path, method = 'POST', headers = { 'x-csrf-token': 'token' }) => fetch(`${noReauth.base}/admin/associations/api/associations/${target}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ confirmName: 'テスト町内会' }) });
    assert.equal((await send('/approve', 'POST', {})).status, 403, 'CSRF required');
    for (const path of ['/approve', '/hide', '/restore']) assert.equal((await send(path)).status, 200, path);
    const del = await send('', 'DELETE');
    assert.equal(del.status, 403);
    assert.equal((await del.json()).reauthRequired, true);
    assert.deepEqual(calls, ['listAssociations', 'associationDetail', 'approve', 'hide', 'restore']);
  } finally { await noReauth.close(); }

  const reauthCalls = [];
  const fresh = await startApp({ user: admin, reauth: { userId: String(admin._id), passwordFingerprint: passwordFingerprint(admin), at: Date.now() }, service: fakeService(reauthCalls) });
  try {
    const res = await fetch(`${fresh.base}/admin/associations/api/associations/${target}`, { method: 'DELETE', headers: { 'content-type': 'application/json', 'x-csrf-token': 'token' }, body: JSON.stringify({ confirmName: 'テスト町内会' }) });
    assert.equal(res.status, 200);
    assert.deepEqual(reauthCalls, ['permanentlyDelete']);
  } finally { await fresh.close(); }
});

const uri = process.env.SYSTEM_BACKUP_TEST_MONGODB_URI;
test('real MongoDB: list, detail, approve, hide, restore and permanent deletion', { skip: !uri }, async () => {
  const parsed = new mongoose.mongo.MongoClient(uri).options;
  assert.ok(parsed.hosts.length === 1 && ['127.0.0.1', 'localhost', '::1'].includes(parsed.hosts[0].host), 'loopback MongoDB only');
  process.env.PERSONAL_DATA_ENCRYPTION_KEY ||= crypto.randomBytes(32).toString('hex');
  await mongoose.connect(uri, { dbName: `chounaikai_assoc_test_${crypto.randomBytes(6).toString('hex')}` });
  try {
    const db = mongoose.connection.db;
    const { NeighborhoodAssociation } = await import('../src/models/neighborhoodAssociation.js');
    const { AssociationMembership } = await import('../src/models/associationMembership.js');
    const { RoleAssignment, RoleDefinition } = await import('../src/models/role.js');
    const ids = { admin: new ObjectId(), applicant: new ObjectId(), adminApplicant: new ObjectId(), member: new ObjectId() };
    await db.collection('users').insertMany([
      { _id: ids.admin, username: 'admin', email: 'a@example.invalid', isAdmin: true },
      { _id: ids.applicant, username: 'applicant', displayname: '申請者さん', email: 'b@example.invalid' },
      { _id: ids.adminApplicant, username: 'adminapp', email: 'c@example.invalid', isAdmin: true },
      { _id: ids.member, username: 'member', displayname: '会員さん', email: 'd@example.invalid' }
    ]);
    const pending = await NeighborhoodAssociation.create({ name: '承認待ち町内会', requestedBy: ids.applicant, requestedGroupName: 'group-a', serviceArea: '東町', publicSlug: 'test-a' });
    const blocked = await NeighborhoodAssociation.create({ name: '管理者が申請', requestedBy: ids.adminApplicant, requestedGroupName: 'group-b', publicSlug: 'test-b' });
    const service = createSystemAssociationService();
    const admin = { _id: ids.admin };

    let list = await service.listAssociations();
    assert.equal(list.total, 2);
    assert.deepEqual(list.associations.map(a => a.status), ['pending', 'pending']);
    assert.deepEqual((await service.listAssociations({ q: '東町' })).associations.map(a => a.name), ['承認待ち町内会']);

    await assert.rejects(service.approve(String(blocked._id), admin), error => error.expose && /システム管理者/.test(error.message));
    await service.approve(String(pending._id), admin);
    await assert.rejects(service.approve(String(pending._id), admin), /承認待ちの町内会ではありません/);
    await AssociationMembership.collection.insertOne({ association: pending._id, user: ids.member, status: 'active', joinedBy: 'application', createdAt: new Date() });
    await db.collection('households').insertOne({ association: pending._id, displayName: '会員さん世帯', active: true, phone: 'pii:v1:1:x:y:z' });
    list = await service.listAssociations({ status: 'active' });
    assert.equal(list.associations.length, 1);
    assert.deepEqual(list.associations[0].managers.map(m => m.name), ['申請者さん']);
    assert.equal(list.associations[0].members, 2);
    assert.equal(list.associations[0].households, 1, 'households are counted without decrypting addresses');

    const detail = await service.associationDetail(String(pending._id));
    assert.equal(detail.status, 'active');
    assert.equal(detail.counts.members, 2);
    assert.deepEqual(detail.officers.map(o => [o.role, o.name]), [['町内会管理者', '申請者さん']]);
    assert.ok(detail.logs.some(log => log.action === 'association.approved'));
    await assert.rejects(service.associationDetail('nope'), /見つかりません/);

    await service.hide(String(pending._id), admin);
    assert.equal((await service.associationDetail(String(pending._id))).status, 'hidden');
    await assert.rejects(service.hide(String(pending._id), admin), /すでに非表示/);
    await service.restore(String(pending._id), admin);
    assert.equal((await service.associationDetail(String(pending._id))).status, 'active');

    await assert.rejects(service.permanentlyDelete(String(pending._id), '違う名前'), /町内会名を正確に/);
    await service.permanentlyDelete(String(pending._id), '承認待ち町内会');
    assert.equal(await NeighborhoodAssociation.countDocuments({ _id: pending._id }), 0);
    assert.equal(await AssociationMembership.countDocuments({ association: pending._id }), 0);
    assert.equal(await RoleAssignment.countDocuments({ association: pending._id }), 0);
    assert.equal(await RoleDefinition.countDocuments({ association: pending._id }), 0);
    assert.equal(await db.collection('users').countDocuments(), 4, 'users themselves are kept');
  } finally {
    await mongoose.connection.db.dropDatabase().catch(() => {});
    await mongoose.disconnect();
  }
});
