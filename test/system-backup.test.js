import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import archiver from 'archiver';
import express from 'express';
import mongoose from 'mongoose';
import {
  readBackupDocuments, backupFileName, isExcludedCollection, createKeyCheckers, createSystemBackupService,
  BACKUP_FORMAT, BACKUP_DATABASE, LOCK_COLLECTION
} from '../src/services/systemBackupService.js';
import { encryptPersonalData } from '../src/security/personalDataCrypto.js';
import { encryptMfaSecret } from '../src/services/mfaService.js';
import { systemDataRouter, REAUTH_MS, _testing } from '../src/routes/systemData.js';
import { passwordFingerprint } from '../src/services/mfaService.js';

const { EJSON, ObjectId, Long } = mongoose.mongo.BSON;
const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'chounaikai-backup-test-'));
const makeZip = async (file, entries) => {
  const archive = archiver('zip');
  const out = fs.createWriteStream(file);
  const done = new Promise((resolve, reject) => { out.on('close', resolve); archive.on('error', reject); });
  archive.pipe(out);
  for (const [name, content] of Object.entries(entries)) archive.append(typeof content === 'string' ? content : EJSON.stringify(content, { relaxed: false }), { name });
  await archive.finalize(); await done;
};
const meta = (collections, extra = {}) => ({ format: BACKUP_FORMAT, database: BACKUP_DATABASE, createdAt: new Date('2026-12-02T00:00:00Z'), collections, ...extra });
const chunked = (text, size) => { const bytes = Buffer.from(text); const parts = []; for (let i = 0; i < bytes.length; i += size) parts.push(bytes.subarray(i, i + size)); return parts; };
const collect = async (entry, name = 'users') => { const out = []; for await (const doc of readBackupDocuments(entry, name)) out.push(doc); return out; };

test('streamed parsing keeps types and handles tricky strings at any chunk boundary (including split UTF-8)', async () => {
  const docs = [
    { _id: new ObjectId(), memo: '町内会 { [ ] } "引用" \\ 円記号', at: new Date('2026-12-02T03:00:00Z') },
    { _id: new ObjectId(), memo: '改行\nタブ\t}]', nested: { list: [{ a: '}' }, [1, 2, { b: ']' }]] } },
    { _id: new ObjectId(), amount: Long.fromString('123456789012345') }
  ];
  const text = EJSON.stringify(docs, null, 2, { relaxed: false });
  for (const size of [1, 2, 3, 7, 64, 100000]) {
    const out = await collect({ stream: () => chunked(text, size) });
    assert.equal(out.length, 3, `chunk ${size}`);
    assert.equal(out[0].memo, docs[0].memo);
    assert.equal(out[0].at.toISOString(), docs[0].at.toISOString());
    assert.ok(out[0]._id.equals(docs[0]._id));
    assert.equal(out[1].nested.list[1][2].b, ']');
    assert.ok(Long.isLong(out[2].amount));
  }
  assert.deepEqual(await collect({ buffer: async () => Buffer.from('[]') }), []);
});

test('broken or non-array collection files are rejected', async () => {
  const good = EJSON.stringify([{ a: 1 }, { b: 2 }]);
  for (const text of [good.slice(0, -1), good.slice(0, -4), '[{"a":1}] tail', '[1, 2]', '[{"a":1}, "x"]']) {
    await assert.rejects(collect({ buffer: async () => Buffer.from(text) }), /形式が正しくありません/, text);
  }
  await assert.rejects(collect({ buffer: async () => Buffer.from('{"a":1}') }), /配列ではありません/);
  await assert.rejects(collect({ buffer: async () => Buffer.from([0x5b, 0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d, 0x5d]) }), /形式が正しくありません/);
});

test('file names are in Japan time and operational collections are excluded', () => {
  assert.equal(backupFileName(new Date('2026-12-01T18:30:05.123Z')), 'chounaikai-2026-12-02T03-30-05-JST.zip');
  for (const name of ['chounaikai_sessions', 'chounaikai_backups.files', 'chounaikai_backups.chunks', 'chounaikai_backup_log', 'chounaikai_system_audit_logs', 'chounaikai_system_locks', 'chounaikai_auth_rate_limits', 'chounaikai_line_flows', 'chounaikai_passkey_flows', 'system.views']) assert.ok(isExcludedCollection(name), name);
  for (const name of ['users', 'households', 'chounaikai_mfa_credentials', 'chounaikai_privacy_access_logs', 'neighborhood_associations', 'finances']) assert.ok(!isExcludedCollection(name), name);
});

test('key checkers detect data encrypted with a different key', () => {
  const ringA = { version: '1', keys: new Map([['1', crypto.randomBytes(32)]]) };
  const ringB = { version: '1', keys: new Map([['1', crypto.randomBytes(32)]]) };
  const id = new ObjectId();
  const household = { _id: id, phone: encryptPersonalData('090-0000-0000', 'households', id, 'phone', ringA), address: { street: '' } };
  createKeyCheckers({ ring: ringA, driveKeyConfigured: false }).households.check(household);
  assert.throws(() => createKeyCheckers({ ring: ringB, driveKeyConfigured: false }).households.check(household));
  const keyA = crypto.randomBytes(32), keyB = crypto.randomBytes(32), user = new ObjectId();
  const credential = { user, encryptedSecret: encryptMfaSecret('JBSWY3DPEHPK3PXP', user, keyA) };
  createKeyCheckers({ ring: ringA, mfaKey: keyA, driveKeyConfigured: false }).chounaikai_mfa_credentials.check(credential);
  assert.throws(() => createKeyCheckers({ ring: ringA, mfaKey: keyB, driveKeyConfigured: false }).chounaikai_mfa_credentials.check(credential));
});

// DB を使わずに「検査で止まったら何も書き換えない」ことを確かめる
const fakeService = keyCheckers => {
  const writes = [];
  const collection = name => ({
    findOneAndUpdate: async () => null, deleteOne: async () => ({}),
    deleteMany: async () => { if (name !== LOCK_COLLECTION) writes.push(['deleteMany', name]); return { deletedCount: 0 }; },
    insertMany: async () => { writes.push(['insertMany', name]); }, insertOne: async () => { writes.push(['insertOne', name]); }
  });
  const service = createSystemBackupService({ getDb: () => ({ collection, listCollections: () => ({ toArray: async () => [] }) }), keyCheckers: keyCheckers || (() => ({})), logger: { log() {}, error() {} } });
  return { service, writes };
};
test('restore refuses other apps, pre-split backups, tampered or incomplete files before writing anything', async () => {
  const dir = await tmp();
  try {
    const cases = {
      'no meta (menu-service / pre-split finance backup)': [{ 'users.json': [], 'groups.json': [] }, /町内会のバックアップではありません/],
      'finance meta': [{ 'BACKUP_META.json': meta(['users'], { database: 'finance' }), 'users.json': [] }, /町内会のバックアップではありません/],
      'menu-service meta format': [{ 'BACKUP_META.json': { createdAt: new Date(), database: 'finance', format: 'mongo-ejson-v1' }, 'users.json': [] }, /町内会のバックアップではありません/],
      'sessions inside': [{ 'BACKUP_META.json': meta(['users', 'chounaikai_sessions']), 'users.json': [], 'chounaikai_sessions.json': [] }, /復元できないデータ/],
      'backup storage inside': [{ 'BACKUP_META.json': meta(['users', 'chounaikai_backups.files']), 'users.json': [], 'chounaikai_backups.files.json': [] }, /復元できないデータ/],
      'path traversal': [{ 'BACKUP_META.json': meta(['users']), 'users.json': [], 'x/../users2.json': [] }, /不正なファイル/],
      'missing collection': [{ 'BACKUP_META.json': meta(['users', 'households']), 'users.json': [] }, /一部が欠けています/],
      'no users': [{ 'BACKUP_META.json': meta(['households']), 'households.json': [] }, /ユーザーのデータが含まれていない/],
      'broken collection': [{ 'BACKUP_META.json': meta(['users', 'households']), 'users.json': [{ a: 1 }], 'households.json': '[{"a":' }, /households\.json の形式/]
    };
    for (const [label, [entries, pattern]] of Object.entries(cases)) {
      const file = path.join(dir, `${label.replace(/\W+/g, '_')}.zip`);
      await makeZip(file, entries);
      const { service, writes } = fakeService();
      await assert.rejects(service.restore(file), pattern, label);
      assert.deepEqual(writes, [], label);
    }
    // 暗号鍵が違う
    const file = path.join(dir, 'keys.zip');
    await makeZip(file, { 'BACKUP_META.json': meta(['users', 'households']), 'users.json': [{ a: 1 }], 'households.json': [{ _id: new ObjectId(), phone: 'pii:v1:1:x:y:z' }] });
    const { service, writes } = fakeService(() => ({ households: { label: '住所・電話番号などの個人情報', check: () => { throw new Error('bad key'); } } }));
    await assert.rejects(service.restore(file), /暗号鍵では読めないデータ.*個人情報 1 件.*データは変更していません/);
    assert.deepEqual(writes, []);
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

// 画面の API: 進捗は ID だけで見られる／ダウンロード・復元は本人確認が必要
const startRouterApp = async user => {
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => { res.render = view => res.json({ view }); next(); });
  app.use((req, _res, next) => { req.session = { csrfToken: 'token', ...(user?.reauth ? { systemReauth: user.reauth } : {}) }; req.user = user?.user; req.isAuthenticated = () => Boolean(user?.user); next(); });
  app.locals.systemBackupService = { openDownload: async () => { throw Object.assign(new Error('x'), { status: 404, expose: true }); } };
  app.use(systemDataRouter);
  app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
};
test('job progress is readable by unguessable id only; dangerous actions need a fresh re-authentication', async () => {
  const id = crypto.randomUUID();
  _testing.jobs.set(id, { id, kind: 'restore', status: 'running', startedAt: Date.now(), done: 3, total: 10 });
  const admin = { _id: new ObjectId(), isAdmin: true, hash: 'h' };
  const anonymous = await startRouterApp(null);
  try {
    const job = await fetch(`${anonymous.base}/admin/data/api/jobs/${id}`);
    assert.equal(job.status, 200);
    const body = await job.json();
    const allowed = ['collection', 'done', 'error', 'id', 'kind', 'phase', 'result', 'status', 'total'];
    assert.ok(Object.keys(body).every(key => allowed.includes(key)), Object.keys(body).join(','));
    assert.equal(body.done, 3);
    assert.equal((await fetch(`${anonymous.base}/admin/data/api/jobs/not-a-uuid`)).status, 404);
    assert.equal((await fetch(`${anonymous.base}/admin/data/api/jobs/${crypto.randomUUID()}`)).status, 404);
    const status = await fetch(`${anonymous.base}/admin/data/api/status`, { redirect: 'manual' });
    assert.equal(status.status, 302);
    assert.equal(status.headers.get('location'), '/login');
  } finally { await anonymous.close(); _testing.jobs.delete(id); }

  const noReauth = await startRouterApp({ user: admin });
  try {
    const download = await fetch(`${noReauth.base}/admin/data/api/backups/${new ObjectId()}/download`);
    assert.equal(download.status, 403);
    assert.equal((await download.json()).reauthRequired, true);
    const restore = await fetch(`${noReauth.base}/admin/data/api/restore`, { method: 'POST', headers: { 'x-csrf-token': 'token' } });
    assert.equal(restore.status, 403);
    const noCsrf = await fetch(`${noReauth.base}/admin/data/api/restore`, { method: 'POST' });
    assert.equal(noCsrf.status, 403);
  } finally { await noReauth.close(); }

  const expired = await startRouterApp({ user: admin, reauth: { userId: String(admin._id), passwordFingerprint: passwordFingerprint(admin), at: Date.now() - REAUTH_MS - 1000 } });
  try { assert.equal((await fetch(`${expired.base}/admin/data/api/backups/${new ObjectId()}/download`)).status, 403); }
  finally { await expired.close(); }

  const changedPassword = await startRouterApp({ user: { ...admin, hash: 'new' }, reauth: { userId: String(admin._id), passwordFingerprint: passwordFingerprint(admin), at: Date.now() } });
  try { assert.equal((await fetch(`${changedPassword.base}/admin/data/api/backups/${new ObjectId()}/download`)).status, 403); }
  finally { await changedPassword.close(); }

  const fresh = await startRouterApp({ user: admin, reauth: { userId: String(admin._id), passwordFingerprint: passwordFingerprint(admin), at: Date.now() } });
  try {
    const download = await fetch(`${fresh.base}/admin/data/api/backups/${new ObjectId()}/download`);
    assert.equal(download.status, 404); // 本人確認は通過し、サービスまで届いている
    const form = new FormData(); form.append('confirm', 'wrong'); form.append('backup', new Blob(['x']), 'x.zip');
    const restore = await fetch(`${fresh.base}/admin/data/api/restore`, { method: 'POST', headers: { 'x-csrf-token': 'token' }, body: form });
    assert.equal(restore.status, 400);
    assert.match((await restore.json()).error, /chounaikai/);
  } finally { await fresh.close(); }
});

// 実際の MongoDB（ループバックのみ）でバックアップ→変更→復元を通す
const uri = process.env.SYSTEM_BACKUP_TEST_MONGODB_URI;
test('real MongoDB: backup, retention, download, restore, session invalidation and locking', { skip: !uri }, async () => {
  const parsed = new mongoose.mongo.MongoClient(uri).options;
  assert.ok(parsed.hosts.length === 1 && ['127.0.0.1', 'localhost', '::1'].includes(parsed.hosts[0].host), 'loopback MongoDB only');
  const client = await mongoose.mongo.MongoClient.connect(uri);
  const db = client.db(`chounaikai_backup_test_${crypto.randomBytes(6).toString('hex')}`);
  const dir = await tmp();
  try {
    const userId = new ObjectId();
    await db.collection('users').insertMany([{ _id: userId, username: 'admin', createdAt: new Date('2026-01-01T00:00:00Z'), big: Long.fromString('9007199254740993') }]);
    await db.collection('households').insertMany(Array.from({ length: 2500 }, (_, i) => ({ n: i, note: `世帯 ${i} {"]` })));
    await db.collection('chounaikai_sessions').insertOne({ _id: 's1', session: '{}' });
    await db.collection('chounaikai_auth_rate_limits').insertOne({ _id: 'r1' });
    await db.collection('chounaikai_system_audit_logs').insertOne({ action: 'keep' });
    let clock = new Date('2026-12-02T03:30:00Z');
    const service = createSystemBackupService({ getDb: () => db, keyCheckers: () => ({}), now: () => clock, logger: { log() {}, error() {} } });

    const first = await service.createBackup({ trigger: 'automatic' });
    clock = new Date(clock.getTime() + 60000);
    const second = await service.createBackup({ trigger: 'manual' });
    assert.equal(await db.collection('chounaikai_backups.files').countDocuments(), 1, 'only the latest file is kept');
    assert.equal(String((await service.latestBackup()).fileId), String(second.fileId));
    assert.equal(await service.automaticDoneToday(clock), true);
    assert.ok(first.filename && second.filename !== first.filename);

    const zip = path.join(dir, 'download.zip');
    const download = await service.openDownload(second.fileId);
    await new Promise((resolve, reject) => download.stream.pipe(fs.createWriteStream(zip)).on('finish', resolve).on('error', reject));
    await assert.rejects(service.openDownload(first.fileId), /最新のバックアップだけ/);

    // 変更してから復元する
    await db.collection('users').updateOne({ _id: userId }, { $set: { username: 'changed' } });
    await db.collection('households').deleteMany({ n: { $gte: 100 } });
    await db.collection('extra_after_backup').insertOne({ x: 1 });
    clock = new Date(clock.getTime() + 60000);
    const progress = [];
    const result = await service.restore(zip, { onProgress: p => progress.push(p) });
    assert.equal((await db.collection('users').findOne({ _id: userId })).username, 'admin');
    assert.ok(Long.isLong((await db.collection('users').findOne({ _id: userId }, { promoteLongs: false })).big));
    assert.equal(await db.collection('households').countDocuments(), 2500);
    assert.equal(await db.collection('extra_after_backup').countDocuments(), 0, 'collections absent from the backup are emptied');
    assert.equal(await db.collection('chounaikai_sessions').countDocuments(), 0, 'all logins are invalidated');
    assert.equal(await db.collection('chounaikai_auth_rate_limits').countDocuments(), 1, 'excluded data is untouched');
    assert.equal(await db.collection('chounaikai_system_audit_logs').countDocuments(), 1, 'audit log is untouched');
    assert.ok(result.preRestoreBackup.startsWith('chounaikai-'));
    assert.equal((await service.latestBackup()).trigger, 'pre-restore', 'the state before restore is kept as the latest backup');
    assert.deepEqual(result.cleared, [{ collection: 'extra_after_backup', count: 1 }]);
    assert.equal(progress.at(-1).done, progress.at(-1).total);

    // 同時実行はロックで止まる
    await db.collection(LOCK_COLLECTION).insertOne({ _id: 'data-operation', owner: 'other', expiresAt: new Date(clock.getTime() + 60000) });
    await assert.rejects(service.createBackup(), error => error.status === 409);
    clock = new Date(clock.getTime() + 3 * 60 * 60 * 1000);
    await service.createBackup(); // 期限切れのロックは引き継げる
  } finally {
    await db.dropDatabase().catch(() => {});
    await client.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
