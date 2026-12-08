import mongoose from 'mongoose';
import Stripe from 'stripe';
import { NeighborhoodAssociation } from '../models/neighborhoodAssociation.js';
import { AssociationMembership } from '../models/associationMembership.js';
import { Household } from '../models/organization.js';
import { AssociationFeePayment } from '../models/associationFeePayment.js';
import { FeeCheckout, StripeWebhookEvent } from '../models/feeCheckout.js';
import { StripeConnection } from '../models/stripeConnection.js';
import { collectionStarted, dueDateEnd, feeEntryForYear } from '../lib/associationFee.js';
import { normalizePaymentMethods } from '../lib/feePaymentMethods.js';
import { feeFooterLinks } from './feeDisclosureService.js';
import { appUrl, decryptStripeSecret, describeStripeFailure, loadActiveConnection, stripeError, stripeForConnection } from './stripeConnectionService.js';

// 会費の年度は班長の納付管理（routes/households.js）と同じく4月始まり
export const currentFeeYear = (date = new Date()) => date.getMonth() < 3 ? date.getFullYear() - 1 : date.getFullYear();
// Stripe の Checkout は作成から30分以上先の期限が必要
const CHECKOUT_TTL_MS = 31 * 60 * 1000;
// Session 作成中（URL未保存）の試行を、別の操作が上書きしないよう待つ時間
const CREATING_GRACE_MS = 60 * 1000;
const same = (a, b) => String(a || '') === String(b || '');

// 利用者が会費を払う対象の世帯（班長の世帯台帳）。班長の納付管理と同じく、台帳の代表者・会費担当者・紐付いた会員を対象にする
export const findPayableHousehold = async ({ associationId, userId }) => {
  const memberships = await AssociationMembership.find({ association: associationId, user: userId, status: 'active' }).select('household').lean();
  if (!memberships.length) return null;
  const linked = memberships.map(item => item.household).filter(Boolean);
  return Household.findOne({
    association: associationId, active: true, districtLabel: { $exists: true, $nin: ['', null] },
    $or: [{ feeRepresentative: userId }, { representative: userId }, { _id: { $in: linked } }, { profileHousehold: { $in: linked } }]
  }).select('displayName').lean();
};

export const loadFeeOverview = async ({ associationId, userId, fiscalYear = currentFeeYear() }) => {
  const [association, connection, household] = await Promise.all([
    NeighborhoodAssociation.findOne({ _id: associationId, status: 'active', deletedAt: { $exists: false } }).select('name annualFees feeDisclosure').lean(),
    StripeConnection.findOne({ association: associationId, enabled: true }).select('mode paymentMethods').lean(),
    findPayableHousehold({ associationId, userId })
  ]);
  if (!association) throw stripeError('町内会を確認できません。', 404);
  const payments = household ? await AssociationFeePayment.find({ association: associationId, household: household._id }).sort({ fiscalYear: -1 }).lean() : [];
  const payment = payments.find(item => item.fiscalYear === fiscalYear) || null;
  const entry = feeEntryForYear(association, fiscalYear);
  const amount = Number(entry?.amount) || 0, started = collectionStarted(entry), dueDate = entry?.dueDate || '';
  return {
    association, household, fiscalYear, amount, payment, history: payments.filter(item => item.fiscalYear !== fiscalYear),
    collectionStarted: started, dueDate, overdue: Boolean(dueDate && !payment?.paid && new Date() > dueDateEnd(dueDate)),
    onlineEnabled: Boolean(connection), paymentMethods: normalizePaymentMethods(connection?.paymentMethods), footerLinks: feeFooterLinks(association), testMode: connection?.mode === 'test',
    canPay: Boolean(connection && household && started && !payment?.paid)
  };
};

const reuseOrRetire = async ({ checkout, stripe }) => {
  if (!checkout) return null;
  const now = Date.now();
  if (!checkout.checkoutSessionId) {
    if (now - checkout.createdAt.getTime() < CREATING_GRACE_MS) throw stripeError('お支払い画面を準備しています。少し待ってから再度お試しください。', 409);
    await FeeCheckout.updateOne({ _id: checkout._id, status: 'open' }, { $set: { status: 'failed' } });
    return null;
  }
  if (checkout.expiresAt && checkout.expiresAt.getTime() - now > 5 * 60 * 1000 && checkout.checkoutUrl) return checkout.checkoutUrl;
  // 期限が近い・切れた Session は Stripe に状態を確かめてから閉じる（Webhook が遅れて支払い済みのことがある）
  const session = await stripe.checkout.sessions.retrieve(checkout.checkoutSessionId);
  const result = await applyCheckoutSession({ associationId: checkout.association, session });
  if (result === 'paid') throw stripeError('今年度の町内会費はお支払い済みです。', 409);
  if (session.status === 'open') { try { await stripe.checkout.sessions.expire(session.id); } catch { /* 期限切れ直前など */ } }
  await FeeCheckout.updateOne({ _id: checkout._id, status: 'open' }, { $set: { status: 'expired' } });
  return null;
};

// Checkout Session を作成して URL を返す。金額・世帯・年度はすべてサーバー側で決める
export const startFeeCheckout = async ({ associationId, user }) => {
  if (!mongoose.isValidObjectId(associationId)) throw stripeError('町内会を確認してください。', 404);
  const fiscalYear = currentFeeYear();
  const overview = await loadFeeOverview({ associationId, userId: user._id, fiscalYear });
  if (!overview.onlineEnabled) throw stripeError('この町内会ではオンライン決済を利用していません。', 404);
  if (!overview.household) throw stripeError('会費を支払う世帯を確認できません。班長に世帯台帳への登録・紐付けを依頼してください。', 403);
  if (overview.payment?.paid) throw stripeError('今年度の町内会費はお支払い済みです。', 409);
  if (!(overview.amount > 0)) throw stripeError(`${fiscalYear}年度の町内会費が設定されていません。町内会管理者にお問い合わせください。`, 409);
  if (!overview.collectionStarted) throw stripeError(`${fiscalYear}年度の町内会費の納入はまだ始まっていません。町内会からのお知らせをお待ちください。`, 409);
  const connection = await loadActiveConnection(associationId);
  try {
    const stripe = stripeForConnection(connection);
    const existing = await FeeCheckout.findOne({ association: associationId, household: overview.household._id, fiscalYear, status: 'open' });
    const reused = await reuseOrRetire({ checkout: existing, stripe });
    if (reused) return reused;
    let checkout;
    try {
      checkout = await FeeCheckout.create({ association: associationId, household: overview.household._id, fiscalYear, user: user._id, amount: overview.amount, livemode: connection.mode === 'live' });
    } catch (error) {
      if (error.code === 11000) throw stripeError('同じ世帯のお支払いが手続き中です。少し待ってから再度お試しください。', 409);
      throw error;
    }
    const metadata = { associationId: String(associationId), householdId: String(overview.household._id), fiscalYear: String(fiscalYear), feeCheckoutId: String(checkout._id) };
    const base = `/associations/${associationId}/fees`;
    try {
      // 個人情報（氏名・住所など）は Stripe に送らない。識別子だけをメタデータに入れる
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        // 2026-09-30 の API 変更で payment_method_types は廃止。支払い方法の限定は allowed_payment_method_types で行う
        allowed_payment_method_types: normalizePaymentMethods(connection.paymentMethods),
        // Managed Payments（追加手数料3.5%）は使わない方針。アカウントの既定で有効になっていても、この決済では無効にする
        managed_payments: { enabled: false },
        line_items: [{ quantity: 1, price_data: { currency: 'jpy', unit_amount: overview.amount, product_data: { name: `${overview.association.name} ${fiscalYear}年度 町内会費` } } }],
        client_reference_id: `${overview.household._id}:${fiscalYear}`,
        metadata,
        payment_intent_data: { metadata },
        locale: 'ja',
        expires_at: Math.floor((Date.now() + CHECKOUT_TTL_MS) / 1000),
        success_url: appUrl(`${base}?session_id={CHECKOUT_SESSION_ID}`),
        cancel_url: appUrl(`${base}?canceled=1`)
      }, { idempotencyKey: `fee-checkout-${checkout._id}` });
      await FeeCheckout.updateOne({ _id: checkout._id }, { $set: { checkoutSessionId: session.id, checkoutUrl: session.url, expiresAt: new Date(session.expires_at * 1000) } });
      return session.url;
    } catch (error) {
      await FeeCheckout.updateOne({ _id: checkout._id, status: 'open' }, { $set: { status: 'failed' } });
      throw error;
    }
  } catch (error) { throw describeStripeFailure(error); }
};

// 支払い方法が1つに限られていれば、その種類を記録する（新旧どちらの API の項目名にも対応）
const singleMethod = session => { const types = session.allowed_payment_method_types || session.payment_method_types || []; return types.length === 1 ? types[0] : undefined; };
const KNOWN_METHODS = ['card', 'paypay'];
const paymentIntentId = session => typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;

const knownMethod = type => KNOWN_METHODS.includes(type) ? type : undefined;

// カードと PayPay の両方を許可した決済では、Session からは使われた方法が分からないので、決済（Charge）の記録から読む。
// 読めなくても納付の記録は変えない（支払い方法の表示が空になるだけ）
const detectPaymentMethod = async ({ associationId, session }) => {
  const id = paymentIntentId(session);
  if (!id) return undefined;
  try {
    const connection = await StripeConnection.findOne({ association: associationId }).select('+secretKey');
    if (!connection) return undefined;
    const intent = await stripeForConnection(connection).paymentIntents.retrieve(id, { expand: ['latest_charge'] });
    return knownMethod(intent?.latest_charge?.payment_method_details?.type || (intent?.payment_method_types?.length === 1 ? intent.payment_method_types[0] : undefined));
  } catch (error) {
    console.warn('[stripe] 支払い方法を確認できませんでした', { type: error?.type || error?.name });
    return undefined;
  }
};

const markPaid = async ({ checkout, session }) => {
  const paidAt = new Date();
  // 支払い方法が1つに限られた決済なら、Stripe に問い合わせずに分かる
  const single = knownMethod(singleMethod(session));
  const methodField = single ? { paymentMethodType: single } : {};
  const updated = await FeeCheckout.findOneAndUpdate(
    { _id: checkout._id, status: { $in: ['open', 'expired', 'failed'] } },
    { $set: { status: 'paid', paidAt, amountReceived: session.amount_total, paymentIntentId: paymentIntentId(session), ...methodField } },
    { new: true }
  );
  if (!updated) return checkout.status === 'paid' ? 'paid' : 'ignored';
  if (session.amount_total !== checkout.amount) console.warn('[stripe] 会費の金額と決済額が一致しません', { feeCheckout: String(checkout._id), expected: checkout.amount, received: session.amount_total });
  // オンライン決済は Stripe の記録が根拠になるため、手動チェック済みの行も 'stripe' に置き換える（checkedBy は残す）
  await AssociationFeePayment.findOneAndUpdate(
    { association: checkout.association, household: checkout.household, fiscalYear: checkout.fiscalYear },
    { $set: { paid: true, paidAt, method: 'stripe', amount: session.amount_total, paidByUser: checkout.user, feeCheckout: checkout._id, ...methodField, refundedAt: null }, ...(single ? {} : { $unset: { paymentMethodType: 1 } }) },
    { upsert: true, setDefaultsOnInsert: true, runValidators: true }
  );
  if (!single) {
    const method = await detectPaymentMethod({ associationId: checkout.association, session });
    if (method) await Promise.all([
      FeeCheckout.updateOne({ _id: checkout._id }, { $set: { paymentMethodType: method } }),
      AssociationFeePayment.updateOne({ association: checkout.association, feeCheckout: checkout._id }, { $set: { paymentMethodType: method } })
    ]);
  }
  return 'paid';
};

// Checkout Session の状態を反映する。Webhook と、支払い後の戻り画面の両方から呼ぶ
export const applyCheckoutSession = async ({ associationId, session }) => {
  const meta = session?.metadata || {};
  if (!same(meta.associationId, associationId) || !mongoose.isValidObjectId(meta.feeCheckoutId)) return 'ignored';
  const checkout = await FeeCheckout.findOne({ _id: meta.feeCheckoutId, association: associationId });
  if (!checkout) return 'ignored';
  // 作成直後に Webhook が先に届いた場合に備え、Session ID が未保存なら紐付ける
  if (!checkout.checkoutSessionId) await FeeCheckout.updateOne({ _id: checkout._id, checkoutSessionId: { $exists: false } }, { $set: { checkoutSessionId: session.id } });
  else if (checkout.checkoutSessionId !== session.id) return 'ignored';
  if (session.payment_status === 'paid') return markPaid({ checkout, session });
  return 'pending';
};

const setCheckoutStatus = async ({ associationId, session, status }) => {
  const meta = session?.metadata || {};
  if (!same(meta.associationId, associationId) || !mongoose.isValidObjectId(meta.feeCheckoutId)) return 'ignored';
  const result = await FeeCheckout.updateOne({ _id: meta.feeCheckoutId, association: associationId, status: 'open' }, { $set: { status } });
  return result.modifiedCount ? status : 'ignored';
};

// 全額返金で未納に戻す。一部返金は記録を変えない（町内会の判断で手動対応）
const applyRefund = async ({ associationId, charge }) => {
  if (!charge?.refunded) return 'ignored';
  const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
  if (!paymentIntentId) return 'ignored';
  const refundedAt = new Date();
  const checkout = await FeeCheckout.findOneAndUpdate({ association: associationId, paymentIntentId, status: 'paid' }, { $set: { status: 'refunded', refundedAt } }, { new: true });
  if (!checkout) return 'ignored';
  await AssociationFeePayment.updateOne({ association: associationId, feeCheckout: checkout._id }, { $set: { paid: false, paidAt: null, refundedAt } });
  return 'refunded';
};

export const handleStripeEvent = async ({ associationId, event }) => {
  const object = event.data?.object;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return applyCheckoutSession({ associationId, session: object });
    case 'checkout.session.async_payment_failed':
      return setCheckoutStatus({ associationId, session: object, status: 'failed' });
    case 'checkout.session.expired':
      return setCheckoutStatus({ associationId, session: object, status: 'expired' });
    case 'charge.refunded':
      return applyRefund({ associationId, charge: object });
    default:
      return 'ignored';
  }
};

// Webhook の受付。署名を町内会ごとのシークレットで検証し、同じイベントは一度だけ反映する
export const receiveStripeWebhook = async ({ associationId, rawBody, signature }) => {
  if (!mongoose.isValidObjectId(associationId) || !Buffer.isBuffer(rawBody) || typeof signature !== 'string' || !signature) return { status: 400 };
  const connection = await StripeConnection.findOne({ association: associationId }).select('+webhookSecret').lean();
  if (!connection?.webhookSecret) return { status: 404 };
  let event;
  try {
    event = Stripe.webhooks.constructEvent(rawBody, signature, decryptStripeSecret(connection.webhookSecret, associationId));
  } catch { return { status: 400 }; }
  // テストモードと本番モードの取り違えを受け付けない
  if (Boolean(event.livemode) !== (connection.mode === 'live')) return { status: 200, result: 'ignored' };
  if (await StripeWebhookEvent.exists({ eventId: event.id })) return { status: 200, result: 'duplicate' };
  const result = await handleStripeEvent({ associationId, event });
  try { await StripeWebhookEvent.create({ eventId: event.id, association: associationId, type: event.type }); } catch (error) { if (error.code !== 11000) throw error; }
  return { status: 200, result };
};

// 支払い後の戻り画面。Webhook より先に戻ってくることがあるため、Stripe に直接確認して反映する
export const confirmReturnedSession = async ({ associationId, sessionId, userId }) => {
  if (typeof sessionId !== 'string' || !/^cs_(test|live)_[A-Za-z0-9]{10,250}$/.test(sessionId)) return 'ignored';
  const checkout = await FeeCheckout.findOne({ association: associationId, checkoutSessionId: sessionId }).lean();
  if (!checkout) return 'ignored';
  if (checkout.status === 'paid') return 'paid';
  const household = await findPayableHousehold({ associationId, userId });
  if (!household || !same(household._id, checkout.household)) return 'ignored';
  try {
    const connection = await loadActiveConnection(associationId);
    if (!connection) return 'pending';
    const session = await stripeForConnection(connection).checkout.sessions.retrieve(sessionId);
    return applyCheckoutSession({ associationId, session });
  } catch (error) {
    console.warn('[stripe] 戻り画面での決済確認に失敗しました', { feeCheckout: String(checkout._id), type: error?.type });
    return 'pending';
  }
};
