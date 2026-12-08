import test from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import fs from 'node:fs';
import mongoose from 'mongoose';
import Stripe from 'stripe';
import { encryptStripeSecret, stripeFactory, updatePaymentMethods } from '../src/services/stripeConnectionService.js';
import { receiveStripeWebhook, startFeeCheckout, currentFeeYear, loadFeeOverview, syncPendingCheckout } from '../src/services/feeCheckoutService.js';
import { loadHomeFeeStatuses, runKonbiniReminders } from '../src/services/feeCollectionService.js';
import { KONBINI_GRACE_MS, konbiniLocked, methodsForAmount, paymentButtonLabel } from '../src/lib/feePaymentMethods.js';
import { formatJstDeadline, konbiniReminderTime } from '../src/lib/associationFee.js';
import { notificationAction } from '../src/services/notificationDestination.js';
import { notificationCategory } from '../src/models/notificationSettings.js';
import { StripeConnection } from '../src/models/stripeConnection.js';
import { FeeCheckout, StripeWebhookEvent } from '../src/models/feeCheckout.js';
import { AssociationFeePayment } from '../src/models/associationFeePayment.js';
import { AssociationMembership } from '../src/models/associationMembership.js';
import { NeighborhoodAssociation } from '../src/models/neighborhoodAssociation.js';
import { Household } from '../src/models/organization.js';
import { Notification } from '../src/models/notification.js';
import { RoleAssignment, RoleDefinition } from '../src/models/role.js';

const id = () => new mongoose.Types.ObjectId();
const query = value => ({ populate() { return this; }, select() { return this; }, sort() { return this; }, distinct() { return Promise.resolve(value); }, lean() { return Promise.resolve(value); }, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } });
const withEnv = async (values, fn) => {
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try { return await fn(); } finally { for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
};
const KEY = 'cd'.repeat(32);
const WHSEC = 'whsec_testsecret0123456789';
const DAY = 24 * 60 * 60 * 1000;
const silence = t => t.mock.method(console, 'warn', () => {});
const secret = associationId => encryptStripeSecret('rk_test_ABCDEFGHIJ1234', associationId);

test('コンビニ払いは120円以上の年度だけ決済画面に出し、ボタンの文言に含める', () => {
  assert.deepEqual(methodsForAmount(['card', 'paypay', 'konbini'], 3300), ['card', 'paypay', 'konbini']);
  assert.deepEqual(methodsForAmount(['card', 'konbini'], 100), ['card']);
  assert.equal(paymentButtonLabel(['card', 'paypay', 'konbini']), 'クレジットカード・PayPay・コンビニで支払う');
});

test('払込票が有効なあいだ（期限＋1日）は支払いを止める', () => {
  const now = new Date('2026-12-10T00:00:00Z');
  const checkout = expiresAt => ({ status: 'awaiting_payment', voucherExpiresAt: new Date(expiresAt) });
  assert.equal(konbiniLocked(checkout(now.getTime() + DAY), now), true);
  assert.equal(konbiniLocked(checkout(now.getTime() - DAY + 1000), now), true);
  assert.equal(konbiniLocked(checkout(now.getTime() - KONBINI_GRACE_MS - 1000), now), false);
  assert.equal(konbiniLocked({ ...checkout(now.getTime() + DAY), status: 'expired' }, now), false);
  assert.equal(konbiniLocked(null, now), false);
});

test('払込期限は日本時間で表示し、前日9時に通知する', () => {
  const expiresAt = new Date('2026-12-15T14:59:59Z'); // 12/15 23:59:59 JST
  assert.equal(formatJstDeadline(expiresAt), '12月15日（火）23:59');
  assert.equal(konbiniReminderTime(expiresAt).toISOString(), '2026-12-14T00:00:00.000Z'); // 12/14 09:00 JST
  assert.equal(notificationCategory('association_fee_konbini'), 'association_fee');
  assert.equal(notificationCategory('association_fee_duplicate'), 'association_fee');
  const association = id();
  assert.equal(notificationAction({ association, type: 'association_fee_konbini' }).actionUrl, `/associations/${association}/fees`);
  assert.equal(notificationAction({ association, type: 'association_fee_duplicate' }).actionUrl, `/associations/${association}/manage/payments`);
});

test('コンビニ払いをオンにする前に、Stripeで使えるか確かめる', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  const associationId = id();
  t.mock.method(StripeConnection, 'findOne', () => query({ _id: id(), association: associationId, paymentMethods: ['card', 'paypay'], secretKey: secret(associationId) }));
  const saved = t.mock.method(StripeConnection, 'updateOne', async () => ({ modifiedCount: 1 }));
  const created = [];
  t.mock.method(stripeFactory, 'create', () => ({ checkout: { sessions: { create: async params => { created.push(params.allowed_payment_method_types); return { id: 'cs_test_check1234567890' }; }, expire: async () => ({}) } } }));
  assert.deepEqual(await updatePaymentMethods({ associationId, paypay: true, konbini: true }), ['card', 'paypay', 'konbini']);
  assert.deepEqual(created, [['konbini']]);
  assert.deepEqual(saved.mock.calls[0].arguments[1], { $set: { paymentMethods: ['card', 'paypay', 'konbini'] } });
}));

const setup = (t, { amount = 3300, methods = ['card', 'konbini'], awaiting = null, open = null, payment = null } = {}) => {
  const associationId = id(), household = { _id: id(), displayName: '青木家' }, user = { _id: id() };
  t.mock.method(NeighborhoodAssociation, 'findOne', () => query({ _id: associationId, name: '桜町内会', annualFees: [{ fiscalYear: currentFeeYear(), amount, collectionStartedAt: new Date() }] }));
  t.mock.method(StripeConnection, 'findOne', () => query({ association: associationId, mode: 'test', enabled: true, paymentMethods: methods, secretKey: secret(associationId) }));
  t.mock.method(AssociationMembership, 'find', () => query([{ household: household._id }]));
  t.mock.method(Household, 'findOne', () => query(household));
  t.mock.method(AssociationFeePayment, 'find', () => query(payment ? [payment] : []));
  t.mock.method(FeeCheckout, 'findOne', async filter => filter.status === 'awaiting_payment' ? awaiting : filter.status === 'open' ? open : null);
  t.mock.method(FeeCheckout, 'create', async values => ({ _id: id(), ...values }));
  const updates = t.mock.method(FeeCheckout, 'updateOne', async () => ({ modifiedCount: 1 }));
  t.mock.method(FeeCheckout, 'findOneAndUpdate', async () => null);
  let params; const retrieved = [];
  t.mock.method(stripeFactory, 'create', () => ({ checkout: { sessions: {
    create: async value => { params = value; return { id: 'cs_test_new1234567890', url: 'https://checkout.stripe.com/c/pay/x', expires_at: Math.floor(Date.now() / 1000) + 1860 }; },
    retrieve: async sessionId => { retrieved.push(sessionId); return { id: sessionId, status: 'complete', payment_status: 'unpaid', metadata: {} }; }
  } } }));
  return { associationId, household, user, updates, params: () => params, retrieved };
};

test('コンビニ払いを含む決済画面は、払込期限を7日にする', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  const ctx = setup(t);
  await startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user });
  assert.deepEqual(ctx.params().allowed_payment_method_types, ['card', 'konbini']);
  assert.deepEqual(ctx.params().payment_method_options, { konbini: { expires_after_days: 7 } });
}));

test('年額が120円未満なら、コンビニ払いを決済画面に出さない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  const ctx = setup(t, { amount: 100 });
  await startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user });
  assert.deepEqual(ctx.params().allowed_payment_method_types, ['card']);
  assert.equal(ctx.params().payment_method_options, undefined);
}));

test('払込票が有効なあいだは、新しい支払いを受け付けない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  const voucherExpiresAt = new Date(Date.now() + 3 * DAY);
  const ctx = setup(t, { awaiting: { _id: id(), status: 'awaiting_payment', voucherExpiresAt, voucherUrl: 'https://payments.stripe.com/konbini/voucher/x' } });
  await assert.rejects(startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user }), error => error.status === 409 && error.message.includes(formatJstDeadline(voucherExpiresAt)));
  assert.equal(ctx.params(), undefined);
  const overview = await loadFeeOverview({ associationId: ctx.associationId, userId: ctx.user._id });
  assert.equal(overview.canPay, false);
  assert.equal(overview.awaiting.voucherUrl, 'https://payments.stripe.com/konbini/voucher/x');
}));

test('期限（＋猶予）を過ぎた支払い待ちは、Stripeで確かめて閉じてから新しい支払いを受け付ける', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  const stale = { _id: id(), status: 'awaiting_payment', checkoutSessionId: 'cs_test_old1234567890', voucherExpiresAt: new Date(Date.now() - 2 * DAY) };
  const ctx = setup(t, { awaiting: stale });
  stale.association = ctx.associationId;
  const url = await startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user });
  assert.equal(url, 'https://checkout.stripe.com/c/pay/x');
  assert.deepEqual(ctx.retrieved, ['cs_test_old1234567890']);
  const closed = ctx.updates.mock.calls.find(call => call.arguments[0].status === 'awaiting_payment');
  assert.deepEqual(closed.arguments[1], { $set: { status: 'expired' } });
}));

// Webhook
const webhook = (t, { associationId, checkout, intent = {}, paymentError = null, managers = [] }) => {
  t.mock.method(StripeConnection, 'findOne', () => query({ association: associationId, mode: 'test', webhookSecret: encryptStripeSecret(WHSEC, associationId), secretKey: secret(associationId) }));
  t.mock.method(StripeWebhookEvent, 'exists', async () => false);
  t.mock.method(StripeWebhookEvent, 'create', async () => ({}));
  t.mock.method(FeeCheckout, 'findOne', async filter => (filter._id && String(filter._id) === String(checkout._id) ? checkout : null));
  const claims = t.mock.method(FeeCheckout, 'findOneAndUpdate', async (filter, update) => (filter.status === checkout.status || filter.status?.$in?.includes(checkout.status) ? { ...checkout, ...update.$set } : null));
  const checkoutUpdates = t.mock.method(FeeCheckout, 'updateOne', async () => ({ modifiedCount: 1, matchedCount: 1 }));
  const payments = t.mock.method(AssociationFeePayment, 'findOneAndUpdate', async () => { if (paymentError) throw paymentError; return {}; });
  const paymentUpdates = t.mock.method(AssociationFeePayment, 'updateOne', async () => ({ modifiedCount: 1 }));
  const notices = t.mock.method(Notification, 'insertMany', async records => records);
  t.mock.method(Household, 'findOne', () => query({ displayName: '青木家' }));
  t.mock.method(RoleDefinition, 'find', () => query([id()]));
  t.mock.method(RoleAssignment, 'find', () => query(managers));
  t.mock.method(AssociationMembership, 'find', () => query(managers));
  t.mock.method(stripeFactory, 'create', () => ({ paymentIntents: { retrieve: async () => intent } }));
  return { claims, checkoutUpdates, payments, paymentUpdates, notices };
};
const event = ({ associationId, checkout, type = 'checkout.session.completed', paymentStatus = 'unpaid', status = 'complete', methods = ['card', 'konbini'] }) => {
  const payload = JSON.stringify({ id: `evt_${id()}`, type, livemode: false, data: { object: { id: 'cs_test_session1234567', status, payment_status: paymentStatus, amount_total: 3300, payment_intent: 'pi_konbini1', allowed_payment_method_types: methods, metadata: { associationId: String(associationId), feeCheckoutId: String(checkout._id) } } } });
  return { rawBody: Buffer.from(payload), signature: Stripe.webhooks.generateTestHeaderString({ payload, secret: WHSEC }) };
};
const checkoutFor = (associationId, status = 'open') => ({ _id: id(), association: associationId, household: id(), fiscalYear: 2026, user: id(), amount: 3300, status, checkoutSessionId: 'cs_test_session1234567' });
const voucher = expiresAt => ({ next_action: { type: 'konbini_display_details', konbini_display_details: { hosted_voucher_url: 'https://payments.stripe.com/konbini/voucher/test_x', expires_at: Math.floor(expiresAt.getTime() / 1000), stores: { lawson: { payment_code: '123456' } } } } });

test('コンビニ払いの手続きが終わったら支払い待ちにし、払込番号は保存せず本人に知らせる', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), checkout = checkoutFor(associationId), expiresAt = new Date('2026-12-15T14:59:59Z');
  const mocks = webhook(t, { associationId, checkout, intent: voucher(expiresAt) });
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...event({ associationId, checkout }) })).result, 'awaiting');
  const [filter, update] = mocks.claims.mock.calls[0].arguments;
  assert.deepEqual(filter.status, { $in: ['open', 'expired', 'failed'] });
  assert.equal(update.$set.status, 'awaiting_payment');
  assert.equal(update.$set.voucherUrl, 'https://payments.stripe.com/konbini/voucher/test_x');
  assert.equal(update.$set.voucherExpiresAt.toISOString(), expiresAt.toISOString());
  assert.equal(update.$set.paymentMethodType, 'konbini');
  assert.ok(!JSON.stringify(update).includes('123456'));
  assert.equal(mocks.payments.mock.callCount(), 0);
  const [records] = mocks.notices.mock.calls[0].arguments;
  assert.equal(records.length, 1);
  assert.equal(String(records[0].recipient), String(checkout.user));
  assert.equal(records[0].type, 'association_fee_konbini');
  assert.match(records[0].body, /12月15日（火）23:59/);
}));

test('払込票ではない未払いの手続き（判別できない場合）は支払い待ちにしない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), checkout = checkoutFor(associationId);
  const mocks = webhook(t, { associationId, checkout, intent: { next_action: null } });
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...event({ associationId, checkout }) })).result, 'pending');
  assert.equal(mocks.claims.mock.callCount(), 0);
  assert.equal(mocks.notices.mock.callCount(), 0);
}));

test('コンビニで支払われたら納付済みにし、支払い方法をコンビニとして残す', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), checkout = checkoutFor(associationId, 'awaiting_payment');
  const mocks = webhook(t, { associationId, checkout, intent: { latest_charge: { payment_method_details: { type: 'konbini' } } } });
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...event({ associationId, checkout, type: 'checkout.session.async_payment_succeeded', paymentStatus: 'paid' }) })).result, 'paid');
  assert.ok(mocks.claims.mock.calls[0].arguments[0].status.$in.includes('awaiting_payment'));
  assert.equal(mocks.payments.mock.calls[0].arguments[1].$set.paid, true);
  assert.deepEqual(mocks.paymentUpdates.mock.calls[0].arguments[1], { $set: { paymentMethodType: 'konbini' } });
}));

test('払込期限が過ぎたら期限切れにして本人に知らせ、カード等の失敗は従来どおり失敗にする', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id();
  let checkout = checkoutFor(associationId, 'awaiting_payment');
  let mocks = webhook(t, { associationId, checkout });
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...event({ associationId, checkout, type: 'checkout.session.async_payment_failed' }) })).result, 'expired');
  assert.deepEqual(mocks.claims.mock.calls[0].arguments[1], { $set: { status: 'expired' } });
  assert.match(mocks.notices.mock.calls[0].arguments[0][0].title, /期限が過ぎました/);
  t.mock.restoreAll();
  checkout = checkoutFor(associationId, 'open');
  mocks = webhook(t, { associationId, checkout });
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...event({ associationId, checkout, type: 'checkout.session.async_payment_failed' }) })).result, 'failed');
  assert.equal(mocks.notices.mock.callCount(), 0);
}));

test('すでに納付済みの世帯でコンビニ払いも支払われたら、上書きせず町内会管理者に返金を依頼する', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  silence(t);
  const associationId = id(), checkout = checkoutFor(associationId, 'awaiting_payment'), manager = id();
  const mocks = webhook(t, { associationId, checkout, intent: { latest_charge: { payment_method_details: { type: 'konbini' } } }, paymentError: Object.assign(new Error('E11000 duplicate key'), { code: 11000 }), managers: [manager] });
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...event({ associationId, checkout, type: 'checkout.session.async_payment_succeeded', paymentStatus: 'paid' }) })).result, 'duplicate');
  const flag = mocks.checkoutUpdates.mock.calls.find(call => call.arguments[1].$set?.duplicate);
  assert.deepEqual(flag.arguments[0], { _id: checkout._id, duplicate: { $ne: true } });
  const [records] = mocks.notices.mock.calls[0].arguments;
  assert.equal(records[0].type, 'association_fee_duplicate');
  assert.equal(String(records[0].recipient), String(manager));
  assert.match(records[0].body, /青木家.*コンビニ払い.*3,300円.*返金/);
}));

test('二重払いのうち先の決済を返金したら、残った決済を納付の根拠に付け替える', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), household = id(), original = { _id: id(), association: associationId, household, fiscalYear: 2026, status: 'paid' };
  const remaining = { _id: id(), household, fiscalYear: 2026, status: 'paid', duplicate: true, amountReceived: 3300, user: id(), paymentMethodType: 'konbini', paidAt: new Date() };
  t.mock.method(StripeConnection, 'findOne', () => query({ association: associationId, mode: 'test', webhookSecret: encryptStripeSecret(WHSEC, associationId) }));
  t.mock.method(StripeWebhookEvent, 'exists', async () => false);
  t.mock.method(StripeWebhookEvent, 'create', async () => ({}));
  t.mock.method(FeeCheckout, 'findOneAndUpdate', async () => ({ ...original, status: 'refunded' }));
  t.mock.method(FeeCheckout, 'findOne', async filter => (filter.duplicate ? remaining : null));
  const checkoutUpdates = t.mock.method(FeeCheckout, 'updateOne', async () => ({ modifiedCount: 1 }));
  const paymentUpdates = t.mock.method(AssociationFeePayment, 'updateOne', async () => ({ modifiedCount: 1 }));
  const payload = JSON.stringify({ id: 'evt_refund_dup', type: 'charge.refunded', livemode: false, data: { object: { refunded: true, payment_intent: 'pi_card1' } } });
  const result = await receiveStripeWebhook({ associationId: String(associationId), rawBody: Buffer.from(payload), signature: Stripe.webhooks.generateTestHeaderString({ payload, secret: WHSEC }) });
  assert.equal(result.result, 'refunded');
  const [filter, update] = paymentUpdates.mock.calls[0].arguments;
  assert.equal(String(filter.feeCheckout), String(original._id));
  assert.equal(update.$set.paid, true);
  assert.equal(String(update.$set.feeCheckout), String(remaining._id));
  assert.equal(update.$set.paymentMethodType, 'konbini');
  assert.deepEqual(checkoutUpdates.mock.calls[0].arguments, [{ _id: remaining._id }, { $unset: { duplicate: 1 } }]);
}));

test('払込期限の前日9時に、未払いの本人へ1回だけ知らせる', async t => {
  const expiresAt = new Date('2026-12-15T14:59:59Z');
  const pending = { _id: id(), association: id(), household: id(), fiscalYear: 2026, user: id(), voucherExpiresAt: expiresAt, awaitingSince: new Date('2026-12-08T03:00:00Z') };
  const late = { ...pending, _id: id(), awaitingSince: new Date('2026-12-14T05:00:00Z') };
  t.mock.method(FeeCheckout, 'find', () => query([pending, late]));
  const claims = t.mock.method(FeeCheckout, 'updateOne', async () => ({ modifiedCount: 1 }));
  const notices = t.mock.method(Notification, 'insertMany', async records => records);
  assert.equal(await runKonbiniReminders({ now: new Date('2026-12-13T23:59:00Z') }), 0);
  assert.equal(claims.mock.callCount(), 0);
  assert.equal(await runKonbiniReminders({ now: new Date('2026-12-14T06:00:00Z') }), 1);
  assert.equal(claims.mock.callCount(), 2);
  assert.equal(notices.mock.callCount(), 1);
  assert.match(notices.mock.calls[0].arguments[0][0].title, /期限は明日です/);
  assert.equal(notices.mock.calls[0].arguments[0][0].deliveryKey, `association_fee_konbini:${pending._id}:reminder`);
});

test('ホームのボタンは、支払い待ちのあいだ2行目を「コンビニ払い待ち」にする', async t => {
  const user = id(), associationId = id(), year = currentFeeYear();
  t.mock.method(NeighborhoodAssociation, 'find', () => query([{ _id: associationId, annualFees: [{ fiscalYear: year, amount: 3300, dueDate: `${year + 1}-03-31`, collectionStartedAt: new Date() }] }]));
  t.mock.method(Household, 'find', () => query([{ _id: id(), feeRepresentative: user }]));
  t.mock.method(AssociationMembership, 'find', () => query([{ user }]));
  t.mock.method(AssociationFeePayment, 'exists', async () => null);
  t.mock.method(FeeCheckout, 'findOne', () => query({ status: 'awaiting_payment', voucherExpiresAt: new Date(Date.now() + DAY) }));
  const status = (await loadHomeFeeStatuses({ userId: user, memberships: [{ association: { _id: associationId } }] })).get(String(associationId));
  assert.equal(status.paid, false);
  assert.equal(status.awaiting, true);
  const template = fs.readFileSync('src/views/partials/hazard-map-home.ejs', 'utf8');
  assert.match(template, /fee\.awaiting \? 'コンビニ払い待ち'/);
});

test('住民の画面: 支払い待ちのあいだは払込票のボタンだけを出し、支払いボタンは出さない', async () => {
  const base = { title: '町内会費のお支払い', association: { _id: id(), name: '桜町内会' }, household: { _id: id(), displayName: '青木家' }, fiscalYear: 2026, amount: 3300, history: [], collectionStarted: true, dueDate: '', overdue: false, onlineEnabled: true, testMode: false, returned: null, confirming: false, canceled: false, paymentMethods: ['card', 'konbini'], paymentButtonText: 'クレジットカード・コンビニで支払う', guidePath: '', csrfToken: 'token', assetVersion: 'test', currentUser: null, currentPath: '/', hideDangerCompose: true, payment: null };
  const awaiting = await ejs.renderFile('src/views/fee-payment.ejs', { ...base, canPay: false, awaiting: { voucherUrl: 'https://payments.stripe.com/konbini/voucher/x', deadlineText: '12月15日（火）23:59' } });
  assert.match(awaiting, /コンビニでのお支払いを受け付けています/);
  assert.match(awaiting, /12月15日（火）23:59/);
  assert.match(awaiting, /href="https:\/\/payments\.stripe\.com\/konbini\/voucher\/x"[^>]*>払込票を表示/);
  assert.match(awaiting, /コンビニ払い待ち/);
  assert.ok(!awaiting.includes('fees/checkout'));
  const before = await ejs.renderFile('src/views/fee-payment.ejs', { ...base, canPay: true, awaiting: null });
  assert.match(before, />クレジットカード・コンビニで支払う</);
  assert.match(before, /払込票の期限まで、ほかの方法では支払えなくなります/);
  const paid = await ejs.renderFile('src/views/fee-payment.ejs', { ...base, canPay: false, awaiting: null, payment: { paid: true, paidAt: new Date(), method: 'stripe', paymentMethodType: 'konbini' } });
  assert.match(paid, /（コンビニ払い）/);
});

test('班長メニュー: 支払い待ちの世帯にラベルを付け、手動で納付済みにするときは確認する', async () => {
  const household = { _id: id(), displayName: '青木家', districtLabel: '01', isLinked: true, roleTags: [], linkedMemberNames: [], history: [], payment: null, currentPayment: null, konbiniDeadline: '12月15日（火）23:59' };
  const html = await ejs.renderFile('src/views/leader-payments.ejs', { title: '町内会費納付管理', association: { _id: id(), name: '桜町内会' }, districtGroups: [], fiscalYear: currentFeeYear(), currentYear: currentFeeYear(), years: [currentFeeYear()], households: [household], csrfToken: 'token', assetVersion: 'test', currentUser: null, currentPath: '/', hideDangerCompose: true, notice: '' });
  assert.match(html, /コンビニ払い待ち（期限 12月15日（火）23:59）/);
  assert.match(html, /data-konbini-confirm="この世帯はコンビニ払いの払込票を発行済みです/);
});

// Webhook が届かなかった場合（ローカルで stripe listen の転送先が別の町内会だった、本番で通知が遅れた）
const noWebhookSetup = (t, { session }) => {
  const associationId = id(), household = { _id: id(), displayName: '青木家' }, user = { _id: id() };
  const checkout = { _id: id(), association: associationId, household: household._id, fiscalYear: currentFeeYear(), user: user._id, amount: 3300, status: 'open', checkoutSessionId: 'cs_test_done1234567890', checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_done', expiresAt: new Date(Date.now() + 25 * 60 * 1000), createdAt: new Date() };
  const stripeSession = { id: checkout.checkoutSessionId, amount_total: 3300, payment_intent: 'pi_done1', allowed_payment_method_types: ['konbini'], metadata: { associationId: String(associationId), feeCheckoutId: String(checkout._id) }, ...session };
  t.mock.method(NeighborhoodAssociation, 'findOne', () => query({ _id: associationId, name: '桜町内会', annualFees: [{ fiscalYear: currentFeeYear(), amount: 3300, collectionStartedAt: new Date() }] }));
  t.mock.method(StripeConnection, 'findOne', () => query({ association: associationId, mode: 'test', enabled: true, paymentMethods: ['card', 'konbini'], secretKey: secret(associationId) }));
  t.mock.method(AssociationMembership, 'find', () => query([{ household: household._id }]));
  t.mock.method(Household, 'findOne', () => query(household));
  t.mock.method(AssociationFeePayment, 'find', () => query([]));
  t.mock.method(FeeCheckout, 'findOne', filter => {
    const found = filter._id ? (String(filter._id) === String(checkout._id) ? checkout : null) : (filter.status === 'open' || filter.status?.$in?.includes('open') ? checkout : null);
    return Object.assign(Promise.resolve(found), { sort() { return Promise.resolve(found); } });
  });
  const claims = t.mock.method(FeeCheckout, 'findOneAndUpdate', async (filter, update) => ({ ...checkout, ...update.$set }));
  t.mock.method(FeeCheckout, 'updateOne', async () => ({ modifiedCount: 1 }));
  const created = t.mock.method(FeeCheckout, 'create', async values => ({ _id: id(), ...values }));
  const payments = t.mock.method(AssociationFeePayment, 'findOneAndUpdate', async () => ({}));
  t.mock.method(Notification, 'insertMany', async records => records);
  t.mock.method(stripeFactory, 'create', () => ({ checkout: { sessions: { retrieve: async () => stripeSession } }, paymentIntents: { retrieve: async () => voucher(new Date(Date.now() + 7 * DAY)) } }));
  return { associationId, user, claims, payments, created, checkout };
};

test('Webhookが届かなくても、支払いボタンを押したときに完了済みの決済を反映し、完了済みの画面へは案内しない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  const ctx = noWebhookSetup(t, { session: { status: 'complete', payment_status: 'paid' } });
  await assert.rejects(startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user }), error => error.status === 409 && /お支払い済み/.test(error.message));
  assert.equal(ctx.payments.mock.callCount(), 1);
  assert.equal(ctx.created.mock.callCount(), 0);
}));

test('Webhookが届かなくても、町内会費の画面を開いたときにコンビニ払いの支払い待ち・支払い済みを反映する', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  let ctx = noWebhookSetup(t, { session: { status: 'complete', payment_status: 'unpaid' } });
  assert.equal(await syncPendingCheckout({ associationId: ctx.associationId, userId: ctx.user._id }), 'awaiting');
  assert.equal(ctx.claims.mock.calls[0].arguments[1].$set.status, 'awaiting_payment');
  t.mock.restoreAll();
  ctx = noWebhookSetup(t, { session: { status: 'complete', payment_status: 'paid' } });
  assert.equal(await syncPendingCheckout({ associationId: ctx.associationId, userId: ctx.user._id }), 'paid');
  assert.equal(ctx.payments.mock.calls[0].arguments[1].$set.paid, true);
}));

test('町内会費の画面での確認に失敗しても、画面の表示は続ける', async t => {
  silence(t);
  t.mock.method(AssociationMembership, 'find', () => { throw new Error('db down'); });
  assert.equal(await syncPendingCheckout({ associationId: id(), userId: id() }), 'ignored');
});
