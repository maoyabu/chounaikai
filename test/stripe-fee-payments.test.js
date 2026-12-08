import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import ejs from 'ejs';
import fs from 'node:fs';
import mongoose from 'mongoose';
import Stripe from 'stripe';
import { encryptStripeSecret, decryptStripeSecret, parseRestrictedKey, parseWebhookSecret, stripeFactory, saveStripeConnection } from '../src/services/stripeConnectionService.js';
import { receiveStripeWebhook, startFeeCheckout, confirmReturnedSession, currentFeeYear } from '../src/services/feeCheckoutService.js';
import { stripeWebhooksRouter } from '../src/routes/stripeWebhooks.js';
import { StripeConnection } from '../src/models/stripeConnection.js';
import { FeeCheckout, StripeWebhookEvent } from '../src/models/feeCheckout.js';
import { AssociationFeePayment } from '../src/models/associationFeePayment.js';
import { AssociationMembership } from '../src/models/associationMembership.js';
import { NeighborhoodAssociation } from '../src/models/neighborhoodAssociation.js';
import { Household } from '../src/models/organization.js';

const id = () => new mongoose.Types.ObjectId();
const query = value => ({ populate() { return this; }, select() { return this; }, sort() { return this; }, lean() { return Promise.resolve(value); }, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } });
const withEnv = async (values, fn) => {
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try { return await fn(); } finally { for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
};
const KEY = 'cd'.repeat(32);
const WHSEC = 'whsec_testsecret0123456789';

test('接続情報は町内会IDに結び付けて暗号化する', () => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, () => {
  const encrypted = encryptStripeSecret('rk_test_abcdefghijklmnop', 'tenant-a');
  assert.ok(!encrypted.includes('rk_test'));
  assert.equal(decryptStripeSecret(encrypted, 'tenant-a'), 'rk_test_abcdefghijklmnop');
  assert.throws(() => decryptStripeSecret(encrypted, 'tenant-b'));
}));

test('暗号化キー未設定では保存できない', () => withEnv({ STRIPE_ENCRYPTION_KEY: '' }, () => {
  assert.throws(() => encryptStripeSecret('x', 'a'), error => error.status === 503);
}));

test('制限付きキーだけを受け付け、開発環境では本番キーを拒否する', () => {
  assert.equal(parseRestrictedKey('rk_test_ABCDEFGHIJ1234', 'development').mode, 'test');
  assert.equal(parseRestrictedKey('rk_live_ABCDEFGHIJ1234', 'production').mode, 'live');
  assert.equal(parseRestrictedKey('  rk_test_ABCDEFGHIJ1234 ', 'production').last4, '1234');
  assert.throws(() => parseRestrictedKey('rk_live_ABCDEFGHIJ1234', 'development'), /本番キー/);
  assert.throws(() => parseRestrictedKey('sk_test_ABCDEFGHIJ1234', 'development'), /シークレットキー/);
  for (const value of ['', 'pk_test_ABCDEFGHIJ1234', 'rk_test_short', 'rk_test_ABC DEF GHIJ', ['rk_test_ABCDEFGHIJ1234']]) assert.throws(() => parseRestrictedKey(value, 'development'));
  assert.equal(parseWebhookSecret(''), '');
  assert.equal(parseWebhookSecret(WHSEC), WHSEC);
  assert.throws(() => parseWebhookSecret('whsec_bad value'));
});

test('HTTPSの公開URLではWebhookを自動作成し、キーを変えたら受付を停止する', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  const associationId = id();
  let created;
  t.mock.method(stripeFactory, 'create', () => ({
    webhookEndpoints: { create: async params => { created = params; return { id: 'we_123', secret: WHSEC }; } },
    accounts: { retrieve: async () => { throw Object.assign(new Error('no permission'), { type: 'StripePermissionError' }); } }
  }));
  t.mock.method(StripeConnection, 'findOne', () => query(null));
  let saved;
  t.mock.method(StripeConnection, 'findOneAndUpdate', async (filter, update) => { saved = update.$set; return { ...update.$set }; });
  await saveStripeConnection({ associationId, userId: id(), keyInput: 'rk_test_ABCDEFGHIJ1234', nodeEnv: 'production' });
  assert.equal(created.url, `https://town.example/webhooks/stripe/${associationId}`);
  assert.ok(created.enabled_events.includes('checkout.session.completed'));
  assert.equal(saved.enabled, false);
  assert.equal(saved.mode, 'test');
  assert.equal(saved.webhookEndpointId, 'we_123');
  assert.equal(decryptStripeSecret(saved.webhookSecret, associationId), WHSEC);
  assert.ok(!JSON.stringify(saved).includes('rk_test_ABCDEFGHIJ1234'));
}));

test('Stripeのエラー詳細は画面に出さない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  t.mock.method(stripeFactory, 'create', () => ({ webhookEndpoints: { create: async () => { throw Object.assign(new Error('Invalid API Key provided: rk_test_****1234'), { type: 'StripeAuthenticationError' }); } } }));
  t.mock.method(StripeConnection, 'findOne', () => query(null));
  await assert.rejects(saveStripeConnection({ associationId: id(), userId: id(), keyInput: 'rk_test_ABCDEFGHIJ1234' }), error => error.status === 400 && /キーが無効/.test(error.message) && !error.message.includes('rk_test'));
}));

// --- Webhook ---
const webhookSetup = (t, { associationId, mode = 'test', checkout, processed = false }) => {
  t.mock.method(StripeConnection, 'findOne', () => query({ association: associationId, mode, webhookSecret: encryptStripeSecret(WHSEC, associationId) }));
  t.mock.method(StripeWebhookEvent, 'exists', async () => processed);
  const recorded = t.mock.method(StripeWebhookEvent, 'create', async () => ({}));
  t.mock.method(FeeCheckout, 'findOne', async filter => (checkout && String(filter._id) === String(checkout._id) ? checkout : null));
  const checkoutUpdates = t.mock.method(FeeCheckout, 'findOneAndUpdate', async (filter, update) => ({ ...checkout, ...update.$set }));
  t.mock.method(FeeCheckout, 'updateOne', async () => ({ modifiedCount: 1, matchedCount: 1 }));
  const payments = t.mock.method(AssociationFeePayment, 'findOneAndUpdate', async () => ({}));
  const paymentUpdates = t.mock.method(AssociationFeePayment, 'updateOne', async () => ({ modifiedCount: 1 }));
  return { recorded, checkoutUpdates, payments, paymentUpdates };
};
const signed = (event, secret = WHSEC) => {
  const payload = JSON.stringify(event);
  return { rawBody: Buffer.from(payload), signature: Stripe.webhooks.generateTestHeaderString({ payload, secret }) };
};
const sessionEvent = ({ associationId, checkout, type = 'checkout.session.completed', paymentStatus = 'paid', livemode = false, amount = 3000 }) => ({
  id: `evt_${new mongoose.Types.ObjectId()}`, type, livemode,
  data: { object: { id: 'cs_test_session1234567', payment_status: paymentStatus, amount_total: amount, payment_intent: 'pi_123', payment_method_types: ['card'], metadata: { associationId: String(associationId), feeCheckoutId: String(checkout._id) } } }
});

test('署名が正しい支払い完了の通知で納付済みにする', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), checkout = { _id: id(), association: associationId, household: id(), fiscalYear: 2026, user: id(), amount: 3000, status: 'open', checkoutSessionId: 'cs_test_session1234567' };
  const mocks = webhookSetup(t, { associationId, checkout });
  const result = await receiveStripeWebhook({ associationId: String(associationId), ...signed(sessionEvent({ associationId, checkout })) });
  assert.deepEqual(result, { status: 200, result: 'paid' });
  const [filter, update, options] = mocks.payments.mock.calls[0].arguments;
  assert.deepEqual(filter, { association: associationId, household: checkout.household, fiscalYear: 2026, $or: [{ paid: { $ne: true } }, { feeCheckout: checkout._id }] });
  assert.equal(update.$set.paid, true);
  assert.equal(update.$set.method, 'stripe');
  assert.equal(update.$set.amount, 3000);
  assert.equal(update.$set.paidByUser, checkout.user);
  assert.equal(options.upsert, true);
  assert.equal(mocks.recorded.mock.callCount(), 1);
}));

test('署名が不正な通知は受け付けない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), checkout = { _id: id() };
  const mocks = webhookSetup(t, { associationId, checkout });
  const result = await receiveStripeWebhook({ associationId: String(associationId), ...signed(sessionEvent({ associationId, checkout }), 'whsec_othersecret0123456789') });
  assert.equal(result.status, 400);
  assert.equal(mocks.payments.mock.callCount(), 0);
  assert.equal((await receiveStripeWebhook({ associationId: 'bad', rawBody: Buffer.from('{}'), signature: 'x' })).status, 400);
}));

test('別の町内会あて・処理済み・モード違いの通知は反映しない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), checkout = { _id: id(), association: associationId, status: 'open', checkoutSessionId: 'cs_test_session1234567', amount: 3000 };
  let mocks = webhookSetup(t, { associationId, checkout });
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...signed(sessionEvent({ associationId: id(), checkout })) })).result, 'ignored');
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...signed(sessionEvent({ associationId, checkout, livemode: true })) })).result, 'ignored');
  assert.equal(mocks.payments.mock.callCount(), 0);
  t.mock.restoreAll();
  mocks = webhookSetup(t, { associationId, checkout, processed: true });
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...signed(sessionEvent({ associationId, checkout })) })).result, 'duplicate');
  assert.equal(mocks.payments.mock.callCount(), 0);
}));

test('未完了の支払い（コンビニ等の入金待ち）は納付済みにしない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), checkout = { _id: id(), association: associationId, status: 'open', checkoutSessionId: 'cs_test_session1234567', amount: 3000 };
  const mocks = webhookSetup(t, { associationId, checkout });
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...signed(sessionEvent({ associationId, checkout, paymentStatus: 'unpaid' })) })).result, 'pending');
  assert.equal(mocks.payments.mock.callCount(), 0);
}));

test('全額返金で未納に戻す', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), checkout = { _id: id(), association: associationId, status: 'paid' };
  const mocks = webhookSetup(t, { associationId, checkout });
  const event = { id: 'evt_refund_1', type: 'charge.refunded', livemode: false, data: { object: { refunded: true, payment_intent: 'pi_123' } } };
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...signed(event) })).result, 'refunded');
  assert.equal(mocks.checkoutUpdates.mock.calls[0].arguments[0].paymentIntentId, 'pi_123');
  const [filter, update] = mocks.paymentUpdates.mock.calls[0].arguments;
  assert.equal(String(filter.feeCheckout), String(checkout._id));
  assert.equal(update.$set.paid, false);
  const partial = { ...event, id: 'evt_refund_2', data: { object: { refunded: false, payment_intent: 'pi_123' } } };
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...signed(partial) })).result, 'ignored');
}));

test('Webhookのルートは加工前の本文で署名を検証する', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), checkout = { _id: id(), association: associationId, household: id(), fiscalYear: 2026, user: id(), amount: 3000, status: 'open', checkoutSessionId: 'cs_test_session1234567' };
  const mocks = webhookSetup(t, { associationId, checkout });
  const app = express();
  app.use('/', stripeWebhooksRouter);
  app.use(express.json());
  const server = http.createServer(app).listen(0);
  try {
    const { rawBody, signature } = signed(sessionEvent({ associationId, checkout }));
    const url = `http://127.0.0.1:${server.address().port}/webhooks/stripe/${associationId}`;
    const ok = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: rawBody });
    assert.equal(ok.status, 200);
    assert.equal(mocks.payments.mock.callCount(), 1);
    const reformatted = JSON.stringify(JSON.parse(rawBody.toString()), null, 2);
    const ng = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: reformatted });
    assert.equal(ng.status, 400);
  } finally { server.close(); }
}));

// --- Checkout の開始 ---
const checkoutSetup = (t, { amount = 3000, paid = false, household = { _id: id(), displayName: '青木家' }, open = null, started = true, sessionStatus = 'expired' } = {}) => {
  const associationId = id(), user = { _id: id(), displayname: '青木 太郎', email: 'aoki@example.invalid' };
  t.mock.method(NeighborhoodAssociation, 'findOne', () => query({ _id: associationId, name: '桜町内会', annualFees: amount === null ? [] : [{ fiscalYear: currentFeeYear(), amount, dueDate: `${currentFeeYear() + 1}-03-31`, ...(started ? { collectionStartedAt: new Date() } : {}) }, { fiscalYear: currentFeeYear() - 1, amount: 99999, collectionStartedAt: new Date() }] }));
  t.mock.method(StripeConnection, 'findOne', () => query({ association: associationId, mode: 'test', enabled: true, paymentMethods: ['card'], secretKey: encryptStripeSecret('rk_test_ABCDEFGHIJ1234', associationId) }));
  t.mock.method(AssociationMembership, 'find', () => query(household ? [{ household: household._id }] : []));
  t.mock.method(Household, 'findOne', () => query(household));
  t.mock.method(AssociationFeePayment, 'find', () => query(paid ? [{ fiscalYear: currentFeeYear(), paid: true }] : []));
  t.mock.method(FeeCheckout, 'findOne', async () => open);
  const created = t.mock.method(FeeCheckout, 'create', async values => ({ _id: id(), ...values }));
  const updated = t.mock.method(FeeCheckout, 'updateOne', async () => ({ modifiedCount: 1 }));
  let sessionParams, options;
  t.mock.method(stripeFactory, 'create', () => ({ checkout: { sessions: {
    create: async (params, opts) => { sessionParams = params; options = opts; return { id: 'cs_test_new1234567890', url: 'https://checkout.stripe.com/c/pay/cs_test_new', expires_at: Math.floor(Date.now() / 1000) + 1860 }; },
    retrieve: async () => ({ id: 'cs_test_old1234567890', status: sessionStatus, payment_status: 'unpaid', metadata: {} }),
    expire: async () => ({})
  } } }));
  return { associationId, user, household, created, updated, params: () => sessionParams, options: () => options };
};

test('金額・世帯・年度をサーバー側で決め、個人情報を送らずに決済画面を作る', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  const ctx = checkoutSetup(t);
  const url = await startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user });
  assert.equal(url, 'https://checkout.stripe.com/c/pay/cs_test_new');
  const params = ctx.params();
  assert.equal(params.line_items[0].price_data.unit_amount, 3000);
  assert.equal(params.line_items[0].price_data.currency, 'jpy');
  assert.deepEqual(params.allowed_payment_method_types, ['card']);
  assert.equal(params.payment_method_types, undefined);
  assert.deepEqual(params.managed_payments, { enabled: false });
  assert.equal(params.metadata.householdId, String(ctx.household._id));
  assert.equal(params.metadata.fiscalYear, String(currentFeeYear()));
  assert.ok(params.success_url.startsWith(`https://town.example/associations/${ctx.associationId}/fees?session_id=`));
  assert.ok(params.expires_at - Date.now() / 1000 >= 30 * 60);
  const sent = JSON.stringify(params);
  for (const pii of ['青木', 'aoki@example.invalid']) assert.ok(!sent.includes(pii), pii);
  assert.match(ctx.options().idempotencyKey, /^fee-checkout-/);
  assert.equal(ctx.created.mock.calls[0].arguments[0].amount, 3000);
}));

test('納付済み・世帯未確認・金額未設定では決済画面を作らない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  let ctx = checkoutSetup(t, { paid: true });
  await assert.rejects(startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user }), error => error.status === 409);
  t.mock.restoreAll(); ctx = checkoutSetup(t, { household: null });
  await assert.rejects(startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user }), error => error.status === 403);
  t.mock.restoreAll(); ctx = checkoutSetup(t, { amount: null });
  await assert.rejects(startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user }), error => error.status === 409 && /年度の町内会費が設定されていません/.test(error.message));
  t.mock.restoreAll(); ctx = checkoutSetup(t, { started: false });
  await assert.rejects(startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user }), error => error.status === 409 && /納入はまだ始まっていません/.test(error.message));
  t.mock.restoreAll(); ctx = checkoutSetup(t, { amount: 0 });
  await assert.rejects(startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user }), error => error.status === 409);
  assert.equal(ctx.created.mock.callCount(), 0);
}));

test('手続き中の決済があれば同じ画面を再利用する', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const open = { _id: id(), status: 'open', checkoutSessionId: 'cs_test_old1234567890', checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_old', expiresAt: new Date(Date.now() + 20 * 60 * 1000), createdAt: new Date() };
  const ctx = checkoutSetup(t, { open, sessionStatus: 'open' });
  assert.equal(await startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user }), open.checkoutUrl);
  assert.equal(ctx.created.mock.callCount(), 0);
}));

test('期限切れの手続きは閉じてから新しい決済画面を作る', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const open = { _id: id(), status: 'open', checkoutSessionId: 'cs_test_old1234567890', checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_old', expiresAt: new Date(Date.now() - 1000), createdAt: new Date(Date.now() - 3600000) };
  const ctx = checkoutSetup(t, { open });
  assert.equal(await startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user }), 'https://checkout.stripe.com/c/pay/cs_test_new');
  assert.ok(ctx.updated.mock.calls.some(call => call.arguments[1].$set?.status === 'expired'));
}));

test('戻り画面では本人の世帯の決済だけを確認する', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), household = { _id: id() };
  t.mock.method(FeeCheckout, 'findOne', () => query({ _id: id(), association: associationId, household: id(), status: 'open' }));
  t.mock.method(AssociationMembership, 'find', () => query([{ household: household._id }]));
  t.mock.method(Household, 'findOne', () => query(household));
  const factory = t.mock.method(stripeFactory, 'create', () => ({}));
  assert.equal(await confirmReturnedSession({ associationId, sessionId: 'cs_test_session1234567', userId: id() }), 'ignored');
  assert.equal(await confirmReturnedSession({ associationId, sessionId: '../etc', userId: id() }), 'ignored');
  assert.equal(factory.mock.callCount(), 0);
}));

test('住民の支払い画面はテストモードと納付状況を表示する', async () => {
  const base = { title: '町内会費のお支払い', association: { _id: id(), name: '桜町内会' }, household: { _id: id(), displayName: '青木家' }, fiscalYear: 2026, amount: 3000, history: [], collectionStarted: true, dueDate: '2027-01-31', overdue: false, onlineEnabled: true, testMode: true, returned: null, confirming: false, canceled: false, paymentMethods: ['card'], paymentButtonText: 'クレジットカードで支払う', awaiting: null, guidePath: '', csrfToken: 'token', assetVersion: 'test', currentUser: null, currentPath: '/', hideDangerCompose: true };
  const unpaid = await ejs.renderFile('src/views/fee-payment.ejs', { ...base, payment: null, canPay: true });
  assert.match(unpaid, /テスト決済モード/);
  assert.match(unpaid, /3,000円/);
  assert.match(unpaid, /fees\/checkout/);
  assert.match(unpaid, />クレジットカードで支払う</);
  const withPaypay = await ejs.renderFile('src/views/fee-payment.ejs', { ...base, payment: null, canPay: true, paymentMethods: ['card', 'paypay'], paymentButtonText: 'クレジットカード・PayPayで支払う', guidePath: '/associations/x/fees/guide', footerLinks: [{ href: '/associations/x/fees/legal', label: '特定商取引法に基づく表記' }] });
  assert.match(withPaypay, />クレジットカード・PayPayで支払う</);
  assert.match(withPaypay, /QRコード/);
  assert.match(withPaypay, /href="\/associations\/x\/fees\/legal">特定商取引法に基づく表記/);
  const paidByPaypay = await ejs.renderFile('src/views/fee-payment.ejs', { ...base, payment: { paid: true, paidAt: new Date(), method: 'stripe', paymentMethodType: 'paypay' }, canPay: false });
  assert.match(paidByPaypay, /（PayPay）/);
  assert.match(unpaid, /納付期限<\/dt><dd class="">2027年1月31日/);
  const overdue = await ejs.renderFile('src/views/fee-payment.ejs', { ...base, payment: null, canPay: true, overdue: true });
  assert.match(overdue, /期限を過ぎています/);
  const notStarted = await ejs.renderFile('src/views/fee-payment.ejs', { ...base, payment: null, canPay: false, collectionStarted: false, dueDate: '' });
  assert.match(notStarted, /納入はまだ始まっていません/);
  assert.ok(!notStarted.includes('fees/checkout'));
  const paid = await ejs.renderFile('src/views/fee-payment.ejs', { ...base, testMode: false, payment: { paid: true, paidAt: new Date(), method: 'stripe' }, canPay: false, returned: 'paid' });
  assert.match(paid, /お支払いが完了しました/);
  assert.ok(!paid.includes('fees/checkout'));
  const confirming = await ejs.renderFile('src/views/fee-payment.ejs', { ...base, payment: null, canPay: true, confirming: true });
  assert.match(confirming, /お支払いを確認しています/);
  assert.ok(!confirming.includes('fees/checkout'));
});

test('設定画面はキーの末尾だけを表示する', async () => {
  const html = await ejs.renderFile('src/views/association-payment-settings.ejs', { title: 'オンライン決済設定', association: { _id: id(), name: '桜町内会' }, fiscalYear: 2026, feeEntry: { fiscalYear: 2026, amount: 3000 }, connection: { mode: 'test', secretKeyLast4: 'WXYZ', enabled: true, verifiedAt: new Date() }, webhookUrl: 'http://localhost:3003/webhooks/stripe/x', autoWebhook: false, webhookEvents: ['checkout.session.completed'], base: '/associations/x/manage/payments', paymentMethods: ['card'], konbiniDays: 7, konbiniMinAmount: 120, disclosure: {}, disclosurePublished: false, defaultRefundPolicy: '返金の説明', associationAddress: '', guideUrl: 'https://town.example/associations/x/fees/guide', legalUrl: 'https://town.example/associations/x/fees/legal', csrfToken: 'token', assetVersion: 'test', currentUser: null, currentPath: '/', hideDangerCompose: true });
  assert.match(html, /rk_test_…WXYZ/);
  assert.match(html, /name="paypay" >/);
  assert.match(html, /manage\/payments\/disclosure/);
  assert.ok(!html.includes('（公開中）'));
  assert.match(html, /2\. キーを登録<span class="payment-registered-label">（登録済み）<\/span>/);
  assert.match(html, /stripe listen --forward-to/);
  assert.match(html, /入金スケジュール/);
  assert.match(html, /2026年度の町内会費<\/dt><dd>3,000円/);
  assert.ok(fs.readFileSync('src/views/association-payment-settings.ejs', 'utf8').includes('type="password" name="secretKey"'));
});

test('今年度の町内会費は年度設定の金額を使う（ほかの年度の金額は使わない）', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  const ctx = checkoutSetup(t, { amount: 4500 });
  await startFeeCheckout({ associationId: String(ctx.associationId), user: ctx.user });
  assert.equal(ctx.params().line_items[0].price_data.unit_amount, 4500);
}));
