import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ejs from 'ejs';
import mongoose from 'mongoose';
import { managementRouter } from '../src/routes/management.js';
import { NeighborhoodAssociation } from '../src/models/neighborhoodAssociation.js';
import { AssociationMembership } from '../src/models/associationMembership.js';
import { AssociationFeePayment } from '../src/models/associationFeePayment.js';
import { Household } from '../src/models/organization.js';
import { Notification } from '../src/models/notification.js';
import { FeeCheckout } from '../src/models/feeCheckout.js';
import { AuditLog } from '../src/models/auditLog.js';
import { notificationCategory, defaultNotificationChannel, notificationCategories } from '../src/models/notificationSettings.js';
import { notificationAction } from '../src/services/notificationDestination.js';
import { parseDueDate, formatDueDate, reminderTime, dueDateEnd } from '../src/lib/associationFee.js';
import { currentFeeYear, findUnpaidMembers, loadHomeFeeStatuses, notifyCollectionStarted, resolveMemberHouseholds, runFeeReminders } from '../src/services/feeCollectionService.js';

const id = () => new mongoose.Types.ObjectId();
const query = value => ({ populate() { return this; }, select() { return this; }, sort() { return this; }, lean() { return Promise.resolve(value); }, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } });
const handler = path => managementRouter.stack.find(layer => layer.route?.path === path && layer.route.methods.post).route.stack.at(-1).handle;
const next = error => { throw error; };
const year = currentFeeYear();

test('納付期限は日本時間の日付として扱う', () => {
  assert.equal(parseDueDate('2027-01-31'), '2027-01-31');
  assert.equal(parseDueDate(''), '');
  for (const value of ['2027-02-30', '2027/01/31', '20270131', ['2027-01-31']]) assert.throws(() => parseDueDate(value), error => error.status === 400, String(value));
  assert.equal(formatDueDate('2027-01-31'), '2027年1月31日');
  assert.equal(reminderTime('2027-01-31').toISOString(), '2027-01-24T00:00:00.000Z');
  assert.equal(dueDateEnd('2027-01-31').toISOString(), '2027-01-31T14:59:59.999Z');
});

test('町内会費の通知は専用の項目で、既定でメールとPushの両方を送る', () => {
  assert.equal(notificationCategory('association_fee'), 'association_fee');
  assert.equal(notificationCategory('association_fee_reminder'), 'association_fee');
  assert.deepEqual(defaultNotificationChannel('association_fee'), { push: true, email: true });
  assert.ok(notificationCategories.some(([key]) => key === 'association_fee'));
  const associationId = String(id());
  assert.equal(notificationAction({ type: 'association_fee_reminder', association: associationId }).actionUrl, `/associations/${associationId}/fees`);
});

test('期限を保存しても納入開始の記録は残し、期限を変えたら期限前の通知を送り直せるようにする', async t => {
  const association = { _id: id(), annualFees: [{ fiscalYear: year, amount: 3000, dueDate: `${year + 1}-01-31`, collectionStartedAt: new Date('2026-05-01'), collectionStartedBy: id(), reminderSentAt: new Date('2027-01-24') }], save: t.mock.fn(async () => {}) };
  t.mock.method(NeighborhoodAssociation, 'findOne', async () => association);
  t.mock.method(AuditLog, 'create', async () => ({}));
  const req = { params: { associationId: String(association._id) }, body: { fiscalYear: String(year), amount: '3000', dueDate: `${year + 1}-02-28` }, user: { _id: id() }, session: {}, get: () => undefined, ip: '127.0.0.1' };
  await handler('/:associationId/manage/annual/fee')(req, { redirect() {} }, next);
  const [entry] = association.annualFees;
  assert.equal(entry.dueDate, `${year + 1}-02-28`);
  assert.ok(entry.collectionStartedAt);
  assert.equal(entry.reminderSentAt, undefined);
  assert.match(req.session.notice, /納付期限を\d+年2月28日/);
  // 開始後は期限を空にできない
  req.body.dueDate = '';
  await assert.rejects(handler('/:associationId/manage/annual/fee')(req, { redirect() {} }, next), /納入開始後/);
});

const startRequest = body => ({ params: { associationId: String(id()) }, body: { fiscalYear: String(year), ...body }, user: { _id: id() }, session: {}, get: () => undefined, ip: '127.0.0.1' });

test('納入開始で全会員に「町内会費納付のお願い」を1回だけ送る', async t => {
  const associationId = id(), users = [id(), id(), id()];
  t.mock.method(NeighborhoodAssociation, 'findOne', () => query({ _id: associationId, annualFees: [{ fiscalYear: year, amount: 3300, dueDate: `${year + 1}-03-31` }] }));
  const claim = t.mock.method(NeighborhoodAssociation, 'updateOne', async () => ({ modifiedCount: 1 }));
  t.mock.method(AssociationMembership, 'find', () => query([{ user: users[0] }, { user: users[1] }, { user: users[2] }, { user: users[0] }]));
  const inserted = t.mock.method(Notification, 'insertMany', async records => records);
  t.mock.method(AuditLog, 'create', async () => ({}));
  const req = startRequest({});
  await handler('/:associationId/manage/annual/fee/start')(req, { redirect() {} }, next);
  const [filter, update] = claim.mock.calls[0].arguments;
  assert.deepEqual(filter.annualFees.$elemMatch.collectionStartedAt, { $exists: false });
  assert.ok(update.$set['annualFees.$[fee].collectionStartedAt']);
  const records = inserted.mock.calls[0].arguments[0];
  assert.equal(records.length, 3);
  assert.equal(records[0].type, 'association_fee');
  assert.equal(records[0].title, `${year}年度 町内会費納付のお願い`);
  assert.match(records[0].body, /3,300円/);
  assert.match(req.session.notice, /会員3人/);
  // すでに開始済みなら通知しない
  t.mock.restoreAll();
  t.mock.method(NeighborhoodAssociation, 'findOne', () => query({ _id: associationId, annualFees: [{ fiscalYear: year, amount: 3300, dueDate: `${year + 1}-03-31` }] }));
  t.mock.method(NeighborhoodAssociation, 'updateOne', async () => ({ modifiedCount: 0 }));
  const again = t.mock.method(Notification, 'insertMany', async records => records);
  const second = startRequest({});
  await handler('/:associationId/manage/annual/fee/start')(second, { redirect() {} }, next);
  assert.equal(again.mock.callCount(), 0);
  assert.match(second.session.notice, /すでに開始/);
});

test('金額・期限が未設定、期限切れ、今年度以外は納入を開始できない', async t => {
  for (const entry of [{ fiscalYear: year, amount: 3000 }, { fiscalYear: year, amount: 0, dueDate: `${year + 1}-03-31` }, { fiscalYear: year, amount: 3000, dueDate: '2001-04-01' }]) {
    t.mock.method(NeighborhoodAssociation, 'findOne', () => query({ _id: id(), annualFees: [entry] }));
    const claim = t.mock.method(NeighborhoodAssociation, 'updateOne', async () => ({ modifiedCount: 1 }));
    await assert.rejects(handler('/:associationId/manage/annual/fee/start')(startRequest({}), {}, next), error => error.status === 400);
    assert.equal(claim.mock.callCount(), 0);
    t.mock.restoreAll();
  }
  await assert.rejects(handler('/:associationId/manage/annual/fee/start')(startRequest({ fiscalYear: String(year + 1) }), {}, next), /今年度/);
});

test('会費の対象世帯は台帳の代表者・会費担当者・紐付けで判定する', () => {
  const [a, b, c, d] = [id(), id(), id(), id()];
  const ledgerA = { _id: id(), feeRepresentative: a }, ledgerB = { _id: id(), profileHousehold: id() }, ledgerC = { _id: id() };
  const map = resolveMemberHouseholds({ households: [ledgerA, ledgerB, ledgerC], memberships: [{ user: a }, { user: b, household: ledgerB.profileHousehold }, { user: c, household: ledgerC._id }, { user: d, household: id() }] });
  assert.equal(map.get(String(a)), ledgerA);
  assert.equal(map.get(String(b)), ledgerB);
  assert.equal(map.get(String(c)), ledgerC);
  assert.equal(map.has(String(d)), false);
});

const reminderFixture = (t, { now, entry, paidHouseholds = [] }) => {
  const associationId = id(), ledger = [{ _id: id(), feeRepresentative: id() }, { _id: id(), feeRepresentative: id() }];
  t.mock.method(NeighborhoodAssociation, 'find', () => query([{ _id: associationId, annualFees: [entry] }]));
  const claim = t.mock.method(NeighborhoodAssociation, 'updateOne', async () => ({ modifiedCount: 1 }));
  t.mock.method(Household, 'find', () => query(ledger));
  t.mock.method(AssociationMembership, 'find', () => query([{ user: ledger[0].feeRepresentative }, { user: ledger[1].feeRepresentative }, { user: id() }]));
  t.mock.method(AssociationFeePayment, 'find', () => query(paidHouseholds.map(index => ({ household: ledger[index]._id }))));
  const inserted = t.mock.method(Notification, 'insertMany', async records => records);
  return { ledger, claim, inserted, run: () => runFeeReminders({ now }) };
};

test('納付期限の1週間前に、未納の会員だけへ1回通知する', async t => {
  const dueDate = `${year + 1}-01-31`, now = new Date(reminderTime(dueDate).getTime() + 60 * 1000);
  const fixture = reminderFixture(t, { now, entry: { fiscalYear: currentFeeYear(now), amount: 3000, dueDate, collectionStartedAt: new Date(`${year}-05-01T00:00:00Z`) }, paidHouseholds: [0] });
  assert.equal(await fixture.run(), 1);
  const records = fixture.inserted.mock.calls[0].arguments[0];
  assert.deepEqual(records.map(item => String(item.recipient)), [String(fixture.ledger[1].feeRepresentative)]);
  assert.equal(records[0].type, 'association_fee_reminder');
  assert.match(records[0].body, /納付期限は\d+年1月31日/);
  assert.deepEqual(fixture.claim.mock.calls[0].arguments[1], { $set: { 'annualFees.$[fee].reminderSentAt': now } });
});

test('通知時刻より前、または通知時刻より後に納入を開始した場合は送らない', async t => {
  const dueDate = `${year + 1}-01-31`;
  let fixture = reminderFixture(t, { now: new Date(reminderTime(dueDate).getTime() - 60 * 1000), entry: { fiscalYear: year, amount: 3000, dueDate, collectionStartedAt: new Date(`${year}-05-01T00:00:00Z`) } });
  assert.equal(await fixture.run(), 0);
  assert.equal(fixture.claim.mock.callCount(), 0);
  t.mock.restoreAll();
  const now = new Date(reminderTime(dueDate).getTime() + 2 * 60 * 60 * 1000);
  fixture = reminderFixture(t, { now, entry: { fiscalYear: currentFeeYear(now), amount: 3000, dueDate, collectionStartedAt: new Date(reminderTime(dueDate).getTime() + 60 * 60 * 1000) } });
  assert.equal(await fixture.run(), 0);
  assert.equal(fixture.claim.mock.callCount(), 1);
  assert.equal(fixture.inserted.mock.callCount(), 0);
});

test('ホームのボタンは、納入開始後に未納・納付済み（現金の手動チェックを含む）を表示する', async t => {
  const user = id(), associationId = id(), ledger = { _id: id(), feeRepresentative: user };
  t.mock.method(NeighborhoodAssociation, 'find', () => query([{ _id: associationId, annualFees: [{ fiscalYear: year, amount: 3000, dueDate: `${year + 1}-03-31`, collectionStartedAt: new Date() }] }]));
  t.mock.method(Household, 'find', () => query([ledger]));
  t.mock.method(AssociationMembership, 'find', () => query([{ user }]));
  t.mock.method(FeeCheckout, 'findOne', () => query(null));
  let paid = null;
  t.mock.method(AssociationFeePayment, 'exists', async filter => { assert.equal(filter.paid, true); assert.equal(filter.method, undefined); return paid; });
  const memberships = [{ association: { _id: associationId } }];
  assert.deepEqual((await loadHomeFeeStatuses({ userId: user, memberships })).get(String(associationId)), { fiscalYear: year, paid: false, dueDate: `${year + 1}-03-31`, overdue: false });
  paid = { _id: id() };
  assert.equal((await loadHomeFeeStatuses({ userId: user, memberships })).get(String(associationId)).paid, true);
});

test('ホームのボタンは防災情報の左に2行で表示し、未納は赤・納付済みは青', async () => {
  const template = fs.readFileSync('src/views/partials/hazard-map-home.ejs', 'utf8');
  const association = { _id: String(id()), name: '桜町内会', alertLevel: 0 };
  const render = feeStatus => ejs.render(template, { memberships: [{ association, feeStatus }] });
  const unpaid = render({ fiscalYear: 2026, paid: false });
  assert.match(unpaid, /fee-home-button fee-home-unpaid[^>]*><span>2026年度町内会費<\/span><span>納付のお願い<\/span><\/a>/);
  assert.ok(unpaid.indexOf('fee-home-button') < unpaid.indexOf('disaster-home-button'));
  assert.match(render({ fiscalYear: 2026, paid: true }), /fee-home-paid[^>]*><span>2026年度町内会費<\/span><span>納付済<\/span>/);
  assert.ok(!render(null).includes('fee-home-button'));
  const css = fs.readFileSync('src/public/shelters.css', 'utf8');
  assert.match(css, /\.fee-home-unpaid \{ background: #c8372d/);
  assert.match(css, /\.fee-home-paid \{ background: #2f6fb5/);
});

test('ホームから以前の「町内会費のお支払い」欄を削除した', () => {
  assert.ok(!fs.readFileSync('src/views/dashboard.ejs', 'utf8').includes('feePaymentBoxes'));
});

test('未納者の判定は今年度の納付済み記録を見る', async t => {
  const associationId = id(), ledger = [{ _id: id(), representative: id() }];
  t.mock.method(Household, 'find', () => query(ledger));
  t.mock.method(AssociationMembership, 'find', () => query([{ user: ledger[0].representative }]));
  t.mock.method(AssociationFeePayment, 'find', filter => { assert.equal(filter.fiscalYear, 2026); assert.equal(filter.paid, true); return query([]); });
  assert.deepEqual(await findUnpaidMembers({ associationId, fiscalYear: 2026 }), [String(ledger[0].representative)]);
});

test('納入開始の通知は重複配信を防ぐキーを付ける', async t => {
  const associationId = id(), user = id();
  t.mock.method(AssociationMembership, 'find', () => query([{ user }]));
  const inserted = t.mock.method(Notification, 'insertMany', async records => records);
  await notifyCollectionStarted({ associationId, fiscalYear: 2026, entry: { amount: 3000, dueDate: '2027-01-31' } });
  assert.equal(inserted.mock.calls[0].arguments[0][0].deliveryKey, `association_fee:${associationId}:2026:${user}`);
});
