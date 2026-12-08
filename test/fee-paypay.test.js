import test from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import mongoose from 'mongoose';
import Stripe from 'stripe';
import { encryptStripeSecret, stripeFactory, updatePaymentMethods } from '../src/services/stripeConnectionService.js';
import { receiveStripeWebhook, startFeeCheckout, currentFeeYear } from '../src/services/feeCheckoutService.js';
import { loadPublicFeePage, parseFeeDisclosure, associationPublicFooterLinks, DEFAULT_REFUND_POLICY } from '../src/services/feeDisclosureService.js';
import { normalizePaymentMethods, paymentButtonLabel } from '../src/lib/feePaymentMethods.js';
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
const silence = t => t.mock.method(console, 'warn', () => {});

test('支払い方法はカードを必ず含め、知らない方法は除く', () => {
  assert.deepEqual(normalizePaymentMethods(undefined), ['card']);
  assert.deepEqual(normalizePaymentMethods(['paypay']), ['card', 'paypay']);
  assert.deepEqual(normalizePaymentMethods(['paypay', 'bank_transfer', 'card']), ['card', 'paypay']);
  assert.equal(paymentButtonLabel(['card']), 'クレジットカードで支払う');
  assert.equal(paymentButtonLabel(['card', 'paypay']), 'クレジットカード・PayPayで支払う');
});

test('PayPayをオンにする前に、PayPayだけの決済画面を作って確かめ、すぐに無効にする', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  const associationId = id();
  t.mock.method(StripeConnection, 'findOne', () => query({ _id: id(), association: associationId, paymentMethods: ['card'], secretKey: encryptStripeSecret('rk_test_ABCDEFGHIJ1234', associationId) }));
  const saved = t.mock.method(StripeConnection, 'updateOne', async () => ({ modifiedCount: 1 }));
  let params; const expired = [];
  t.mock.method(stripeFactory, 'create', () => ({ checkout: { sessions: {
    create: async value => { params = value; return { id: 'cs_test_check1234567890' }; },
    expire: async sessionId => { expired.push(sessionId); return {}; }
  } } }));
  assert.deepEqual(await updatePaymentMethods({ associationId, paypay: true }), ['card', 'paypay']);
  assert.deepEqual(params.allowed_payment_method_types, ['paypay']);
  assert.deepEqual(params.managed_payments, { enabled: false });
  assert.equal(params.line_items[0].price_data.currency, 'jpy');
  assert.deepEqual(expired, ['cs_test_check1234567890']);
  assert.deepEqual(saved.mock.calls[0].arguments[1], { $set: { paymentMethods: ['card', 'paypay'] } });
}));

test('StripeでPayPayが使えないときは、オンにせず理由を伝える', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  silence(t);
  const associationId = id();
  t.mock.method(StripeConnection, 'findOne', () => query({ _id: id(), association: associationId, paymentMethods: ['card'], secretKey: encryptStripeSecret('rk_test_ABCDEFGHIJ1234', associationId) }));
  const saved = t.mock.method(StripeConnection, 'updateOne', async () => ({ modifiedCount: 1 }));
  t.mock.method(stripeFactory, 'create', () => ({ checkout: { sessions: { create: async () => { throw Object.assign(new Error('The payment method type "paypay" is invalid.'), { type: 'StripeInvalidRequestError', param: 'allowed_payment_method_types' }); } } } }));
  await assert.rejects(updatePaymentMethods({ associationId, paypay: true }), error => error.status === 409 && /PayPayの審査/.test(error.message));
  assert.equal(saved.mock.callCount(), 0);
}));

test('PayPayを止めるとき・すでにオンのときは、Stripeに確認しない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id();
  let current = ['card', 'paypay'];
  t.mock.method(StripeConnection, 'findOne', () => query({ _id: id(), association: associationId, paymentMethods: current, secretKey: encryptStripeSecret('rk_test_ABCDEFGHIJ1234', associationId) }));
  t.mock.method(StripeConnection, 'updateOne', async () => ({ modifiedCount: 1 }));
  const factory = t.mock.method(stripeFactory, 'create', () => { throw new Error('should not call Stripe'); });
  assert.deepEqual(await updatePaymentMethods({ associationId, paypay: true }), ['card', 'paypay']);
  current = ['card', 'paypay'];
  assert.deepEqual(await updatePaymentMethods({ associationId, paypay: false }), ['card']);
  assert.equal(factory.mock.callCount(), 0);
}));

test('キー未登録では支払い方法を変えられない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  t.mock.method(StripeConnection, 'findOne', () => query(null));
  await assert.rejects(updatePaymentMethods({ associationId: id(), paypay: true }), error => error.status === 409);
}));

test('PayPayがオンの町内会では、決済画面でカードとPayPayを選べる', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY, PUBLIC_BASE_URL: 'https://town.example' }, async () => {
  const associationId = id(), household = { _id: id(), displayName: '青木家' };
  t.mock.method(NeighborhoodAssociation, 'findOne', () => query({ _id: associationId, name: '桜町内会', annualFees: [{ fiscalYear: currentFeeYear(), amount: 3300, collectionStartedAt: new Date() }] }));
  t.mock.method(StripeConnection, 'findOne', () => query({ association: associationId, mode: 'test', enabled: true, paymentMethods: ['card', 'paypay'], secretKey: encryptStripeSecret('rk_test_ABCDEFGHIJ1234', associationId) }));
  t.mock.method(AssociationMembership, 'find', () => query([{ household: household._id }]));
  t.mock.method(Household, 'findOne', () => query(household));
  t.mock.method(AssociationFeePayment, 'find', () => query([]));
  t.mock.method(FeeCheckout, 'findOne', async () => null);
  t.mock.method(FeeCheckout, 'create', async values => ({ _id: id(), ...values }));
  t.mock.method(FeeCheckout, 'updateOne', async () => ({ modifiedCount: 1 }));
  let params;
  t.mock.method(stripeFactory, 'create', () => ({ checkout: { sessions: { create: async value => { params = value; return { id: 'cs_test_new1234567890', url: 'https://checkout.stripe.com/c/pay/x', expires_at: Math.floor(Date.now() / 1000) + 1860 }; } } } }));
  await startFeeCheckout({ associationId: String(associationId), user: { _id: id() } });
  assert.deepEqual(params.allowed_payment_method_types, ['card', 'paypay']);
}));

const webhookFor = (t, { associationId, checkout, intent }) => {
  t.mock.method(StripeConnection, 'findOne', () => query({ association: associationId, mode: 'test', webhookSecret: encryptStripeSecret(WHSEC, associationId), secretKey: encryptStripeSecret('rk_test_ABCDEFGHIJ1234', associationId) }));
  t.mock.method(StripeWebhookEvent, 'exists', async () => false);
  t.mock.method(StripeWebhookEvent, 'create', async () => ({}));
  t.mock.method(FeeCheckout, 'findOne', async () => checkout);
  const checkoutClaims = t.mock.method(FeeCheckout, 'findOneAndUpdate', async (filter, update) => ({ ...checkout, ...update.$set }));
  const checkoutUpdates = t.mock.method(FeeCheckout, 'updateOne', async () => ({ modifiedCount: 1 }));
  const payments = t.mock.method(AssociationFeePayment, 'findOneAndUpdate', async () => ({}));
  const paymentUpdates = t.mock.method(AssociationFeePayment, 'updateOne', async () => ({ modifiedCount: 1 }));
  const retrieves = [];
  t.mock.method(stripeFactory, 'create', () => ({ paymentIntents: { retrieve: async (...args) => { retrieves.push(args); if (intent instanceof Error) throw intent; return intent; } } }));
  return { checkoutClaims, checkoutUpdates, payments, paymentUpdates, retrieves };
};
const completed = ({ associationId, checkout, methods }) => {
  const event = { id: `evt_${id()}`, type: 'checkout.session.completed', livemode: false, data: { object: { id: 'cs_test_session1234567', payment_status: 'paid', amount_total: 3300, payment_intent: 'pi_paypay1', allowed_payment_method_types: methods, metadata: { associationId: String(associationId), feeCheckoutId: String(checkout._id) } } } };
  const payload = JSON.stringify(event);
  return { rawBody: Buffer.from(payload), signature: Stripe.webhooks.generateTestHeaderString({ payload, secret: WHSEC }) };
};

test('カードとPayPayを選べる決済では、決済の記録から支払い方法を読んで残す', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), checkout = { _id: id(), association: associationId, household: id(), fiscalYear: 2026, user: id(), amount: 3300, status: 'open', checkoutSessionId: 'cs_test_session1234567' };
  const mocks = webhookFor(t, { associationId, checkout, intent: { latest_charge: { payment_method_details: { type: 'paypay' } } } });
  const result = await receiveStripeWebhook({ associationId: String(associationId), ...completed({ associationId, checkout, methods: ['card', 'paypay'] }) });
  assert.equal(result.result, 'paid');
  assert.deepEqual(mocks.retrieves[0], ['pi_paypay1', { expand: ['latest_charge'] }]);
  assert.equal(mocks.payments.mock.calls[0].arguments[1].$set.paid, true);
  assert.deepEqual(mocks.payments.mock.calls[0].arguments[1].$unset, { paymentMethodType: 1 });
  assert.deepEqual(mocks.paymentUpdates.mock.calls[0].arguments[1], { $set: { paymentMethodType: 'paypay' } });
  assert.deepEqual(mocks.checkoutUpdates.mock.calls.at(-1).arguments[1], { $set: { paymentMethodType: 'paypay' } });
}));

test('支払い方法を読めなくても、納付済みの記録は変えない', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  silence(t);
  const associationId = id(), checkout = { _id: id(), association: associationId, household: id(), fiscalYear: 2026, user: id(), amount: 3300, status: 'open', checkoutSessionId: 'cs_test_session1234567' };
  const mocks = webhookFor(t, { associationId, checkout, intent: Object.assign(new Error('permission'), { type: 'StripePermissionError' }) });
  assert.equal((await receiveStripeWebhook({ associationId: String(associationId), ...completed({ associationId, checkout, methods: ['card', 'paypay'] }) })).result, 'paid');
  assert.equal(mocks.payments.mock.callCount(), 1);
  assert.equal(mocks.paymentUpdates.mock.callCount(), 0);
}));

test('カードだけの決済では、Stripeに問い合わせずに支払い方法を残す', t => withEnv({ STRIPE_ENCRYPTION_KEY: KEY }, async () => {
  const associationId = id(), checkout = { _id: id(), association: associationId, household: id(), fiscalYear: 2026, user: id(), amount: 3300, status: 'open', checkoutSessionId: 'cs_test_session1234567' };
  const mocks = webhookFor(t, { associationId, checkout, intent: {} });
  await receiveStripeWebhook({ associationId: String(associationId), ...completed({ associationId, checkout, methods: ['card'] }) });
  assert.equal(mocks.retrieves.length, 0);
  assert.equal(mocks.payments.mock.calls[0].arguments[1].$set.paymentMethodType, 'card');
  assert.equal(mocks.checkoutClaims.mock.calls[0].arguments[1].$set.paymentMethodType, 'card');
}));

test('公開ページの入力: 公開には運営責任者とメールが必要で、形式を確かめる', () => {
  assert.throws(() => parseFeeDisclosure({ published: 'on', representativeName: '山田 太郎' }), /運営責任者と連絡先メールアドレス/);
  assert.throws(() => parseFeeDisclosure({ contactEmail: 'not-an-email' }), /形式/);
  assert.throws(() => parseFeeDisclosure({ contactPhone: '電話して' }), /電話番号/);
  assert.throws(() => parseFeeDisclosure({ representativeName: ['a', 'b'] }), error => error.status === 400);
  assert.throws(() => parseFeeDisclosure({ representativeName: 'あ'.repeat(101) }), /100文字/);
  const values = parseFeeDisclosure({ published: 'on', representativeName: ' 山田　太郎 ', contactEmail: 'town@example.jp', contactPhone: '045-000-0000', address: '', refundPolicy: 'a\r\n\r\n\r\nb' });
  assert.deepEqual(values, { published: true, representativeName: '山田 太郎', contactEmail: 'town@example.jp', contactPhone: '045-000-0000', address: '', refundPolicy: 'a\n\nb' });
  assert.equal(parseFeeDisclosure({}).published, false);
});

test('公開ページは公開設定がオンの町内会だけ表示し、公開用の項目だけを返す', async t => {
  const associationId = id();
  let association = { _id: associationId, name: '桜町内会', annualFees: [{ fiscalYear: 2026, amount: 3300, dueDate: '2027-03-31' }], feeDisclosure: { published: false, representativeName: '山田 太郎', contactEmail: 'town@example.jp' } };
  t.mock.method(NeighborhoodAssociation, 'findOne', () => query(association));
  t.mock.method(StripeConnection, 'findOne', () => query({ paymentMethods: ['card', 'paypay'] }));
  await assert.rejects(loadPublicFeePage({ associationId, fiscalYear: 2026 }), error => error.status === 404);
  await assert.rejects(loadPublicFeePage({ associationId: 'bad', fiscalYear: 2026 }), error => error.status === 404);
  association = { ...association, feeDisclosure: { ...association.feeDisclosure, published: true } };
  const page = await loadPublicFeePage({ associationId, fiscalYear: 2026 });
  assert.deepEqual(Object.keys(page.association).sort(), ['_id', 'name']);
  assert.equal(page.amount, 3300);
  assert.equal(page.dueDateText, '2027年3月31日');
  assert.deepEqual(page.paymentMethods, ['card', 'paypay']);
  assert.equal(page.refundPolicy, DEFAULT_REFUND_POLICY);
  assert.deepEqual(associationPublicFooterLinks(association).map(link => link.label), ['町内会費のご案内', '特定商取引法に基づく表記']);
  assert.deepEqual(associationPublicFooterLinks({ ...association, feeDisclosure: { published: true } }), []);
});

test('会費のご案内と特定商取引法の表記を表示し、フッターから表記ページへたどれる', async () => {
  const association = { _id: id(), name: '桜町内会' };
  const base = { association, disclosure: { representativeName: '山田 太郎', contactEmail: 'town@example.jp', contactPhone: '', address: '' }, refundPolicy: DEFAULT_REFUND_POLICY, fiscalYear: 2026, amount: 3300, dueDate: '2027-03-31', dueDateText: '2027年3月31日', onlineEnabled: true, paymentMethods: ['card', 'paypay'], methodsText: 'クレジットカード・PayPay', paymentButtonText: 'クレジットカード・PayPayで支払う', konbiniDays: 7, guidePath: `/associations/${association._id}/fees/guide`, legalPath: `/associations/${association._id}/fees/legal`, footerLinks: [{ href: `/associations/${association._id}/fees/legal`, label: '特定商取引法に基づく表記' }], assetVersion: 'test', currentUser: null, currentPath: '/', hideDangerCompose: true };
  const guide = await ejs.renderFile('src/views/fee-guide.ejs', { ...base, title: '桜町内会 町内会費のご案内' });
  assert.match(guide, /年額 3,300円（1世帯あたり）/);
  assert.match(guide, /クレジットカード・PayPay（オンライン）/);
  assert.match(guide, /QRコード/);
  assert.match(guide, new RegExp(`href="/associations/${association._id}/fees">お支払い画面へ`));
  assert.match(guide, new RegExp(`<a href="/associations/${association._id}/fees/legal">特定商取引法に基づく表記</a>`));
  const legal = await ejs.renderFile('src/views/fee-legal.ejs', { ...base, title: '特定商取引法に基づく表記' });
  assert.match(legal, /販売事業者（団体名）<\/dt><dd>桜町内会/);
  assert.match(legal, /運営責任者<\/dt><dd>山田 太郎/);
  assert.match(legal, /所在地<\/dt><dd>請求があった場合は、遅滞なく開示します。/);
  assert.match(legal, /2026年度 町内会費 年額3,300円/);
  assert.match(legal, /お支払い方法<\/dt><dd>クレジットカード・PayPay/);
  const escaped = await ejs.renderFile('src/views/fee-legal.ejs', { ...base, title: 't', disclosure: { ...base.disclosure, representativeName: '<script>x</script>' } });
  assert.ok(!escaped.includes('<script>x</script>'));
});

test('公開ページはログインしていなくても開け、非公開の町内会では404を返す', async t => {
  const [{ createApp }, { default: session }, { default: MongoStore }] = await Promise.all([import('../src/app.js'), import('express-session'), import('connect-mongo')]);
  const originalCreate = MongoStore.create;
  MongoStore.create = () => new session.MemoryStore();
  t.after(() => { MongoStore.create = originalCreate; });
  const associationId = id();
  let published = true;
  t.mock.method(NeighborhoodAssociation, 'findOne', () => query({ _id: associationId, name: '桜町内会', annualFees: [{ fiscalYear: currentFeeYear(), amount: 3300 }], feeDisclosure: { published, representativeName: '山田 太郎', contactEmail: 'town@example.jp' } }));
  t.mock.method(StripeConnection, 'findOne', () => query({ paymentMethods: ['card', 'paypay'] }));
  const app = createApp({ mongoUri: 'mongodb://127.0.0.1:27017/unused', sessionSecret: 'fee-public-test', privacyAuditWriter: async () => {}, rateLimitStore: { async increment() { return 1; } } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const guide = await fetch(`${origin}/associations/${associationId}/fees/guide`, { redirect: 'manual' });
  assert.equal(guide.status, 200);
  const html = await guide.text();
  assert.match(html, /町内会費のご案内/);
  assert.match(html, /特定商取引法に基づく表記<\/a>/);
  const legal = await fetch(`${origin}/associations/${associationId}/fees/legal`, { redirect: 'manual' });
  assert.equal(legal.status, 200);
  published = false;
  assert.equal((await fetch(`${origin}/associations/${associationId}/fees/guide`, { redirect: 'manual' })).status, 404);
  // お支払い画面そのものはログインが必要
  const pay = await fetch(`${origin}/associations/${associationId}/fees`, { redirect: 'manual' });
  assert.equal(pay.status, 302);
  assert.equal(pay.headers.get('location'), '/login');
});
