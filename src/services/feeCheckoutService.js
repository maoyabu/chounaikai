import mongoose from 'mongoose';
import Stripe from 'stripe';
import { NeighborhoodAssociation } from '../models/neighborhoodAssociation.js';
import { AssociationMembership } from '../models/associationMembership.js';
import { Household } from '../models/organization.js';
import { AssociationFeePayment } from '../models/associationFeePayment.js';
import { FeeCheckout, StripeWebhookEvent } from '../models/feeCheckout.js';
import { StripeConnection } from '../models/stripeConnection.js';
import { collectionStarted, dueDateEnd, feeEntryForYear, formatJstDeadline } from '../lib/associationFee.js';
import { KONBINI_EXPIRES_AFTER_DAYS, konbiniLocked, methodsForAmount, paymentButtonLabel } from '../lib/feePaymentMethods.js';
import { notifyFeeManagers, notifyFeeUser } from './feeNotificationService.js';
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
  const [payments, awaitingCheckout] = household ? await Promise.all([
    AssociationFeePayment.find({ association: associationId, household: household._id }).sort({ fiscalYear: -1 }).lean(),
    FeeCheckout.findOne({ association: associationId, household: household._id, fiscalYear, status: 'awaiting_payment' })
  ]) : [[], null];
  const payment = payments.find(item => item.fiscalYear === fiscalYear) || null;
  const entry = feeEntryForYear(association, fiscalYear);
  const amount = Number(entry?.amount) || 0, started = collectionStarted(entry), dueDate = entry?.dueDate || '';
  const paymentMethods = methodsForAmount(connection?.paymentMethods, amount);
  // コンビニ払いの払込票が有効なあいだは、二重払いを防ぐため新しい支払いを受け付けない
  const awaiting = !payment?.paid && konbiniLocked(awaitingCheckout) ? { voucherUrl: awaitingCheckout.voucherUrl, voucherExpiresAt: awaitingCheckout.voucherExpiresAt, deadlineText: formatJstDeadline(awaitingCheckout.voucherExpiresAt) } : null;
  return {
    awaiting, awaitingCheckout: awaitingCheckout && !awaiting ? awaitingCheckout : null, paymentButtonText: paymentButtonLabel(paymentMethods),
    association, household, fiscalYear, amount, payment, history: payments.filter(item => item.fiscalYear !== fiscalYear),
    collectionStarted: started, dueDate, overdue: Boolean(dueDate && !payment?.paid && new Date() > dueDateEnd(dueDate)),
    onlineEnabled: Boolean(connection), paymentMethods, footerLinks: feeFooterLinks(association), testMode: connection?.mode === 'test',
    canPay: Boolean(connection && household && started && !payment?.paid && !awaiting)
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
  // 再利用の前に必ず Stripe に状態を確かめる。コンビニ払いは手続き後にこちらの画面へ戻らないため、
  // Webhook が届かないと、完了済みの Session の URL へ案内してしまう
  const session = await stripe.checkout.sessions.retrieve(checkout.checkoutSessionId);
  if (session.status === 'open' && checkout.checkoutUrl && checkout.expiresAt && checkout.expiresAt.getTime() - now > 5 * 60 * 1000) return checkout.checkoutUrl;
  // 期限が近い・切れた・完了した Session は、状態を反映してから閉じる（Webhook が遅れて支払い済みのことがある）
  const result = await applyCheckoutSession({ associationId: checkout.association, session });
  if (result === 'paid') throw stripeError('今年度の町内会費はお支払い済みです。', 409);
  if (result === 'awaiting') throw stripeError('コンビニでのお支払いを受け付けています。払込期限が過ぎるまで、別の方法ではお支払いいただけません。', 409);
  if (session.status === 'open') { try { await stripe.checkout.sessions.expire(session.id); } catch { /* 期限切れ直前など */ } }
  await FeeCheckout.updateOne({ _id: checkout._id, status: 'open' }, { $set: { status: 'expired' } });
  return null;
};

const retireAwaiting = async ({ checkout, stripe }) => {
  if (checkout.checkoutSessionId) {
    const session = await stripe.checkout.sessions.retrieve(checkout.checkoutSessionId);
    if (await applyCheckoutSession({ associationId: checkout.association, session }) === 'paid') throw stripeError('今年度の町内会費はお支払い済みです。', 409);
  }
  await FeeCheckout.updateOne({ _id: checkout._id, status: 'awaiting_payment' }, { $set: { status: 'expired' } });
};

// 町内会費の画面を開いたときに、手続き中・支払い待ちの決済を Stripe と突き合わせる。
// Webhook が遅れた・届かなかった場合でも、コンビニ払いの払込票の発行や支払いを画面に反映する。失敗しても画面は表示する
export const syncPendingCheckout = async ({ associationId, userId, fiscalYear = currentFeeYear() }) => {
  try {
    const household = await findPayableHousehold({ associationId, userId });
    if (!household) return 'ignored';
    const checkout = await FeeCheckout.findOne({ association: associationId, household: household._id, fiscalYear, status: { $in: ['open', 'awaiting_payment'] }, checkoutSessionId: { $exists: true } }).sort({ createdAt: -1 });
    if (!checkout) return 'ignored';
    const connection = await loadActiveConnection(associationId);
    if (!connection) return 'ignored';
    const session = await stripeForConnection(connection).checkout.sessions.retrieve(checkout.checkoutSessionId);
    return await applyCheckoutSession({ associationId, session });
  } catch (error) {
    console.warn('[stripe] 手続き中の決済の確認に失敗しました', { type: error?.type || error?.name });
    return 'ignored';
  }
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
  if (overview.awaiting) throw stripeError(`コンビニでのお支払いを受け付けています（お支払い期限：${overview.awaiting.deadlineText}）。期限が過ぎるまで、別の方法ではお支払いいただけません。`, 409);
  const connection = await loadActiveConnection(associationId);
  try {
    const stripe = stripeForConnection(connection);
    // 払込期限（＋猶予）を過ぎた支払い待ちは、Stripe に状態を確かめてから閉じる（Webhook が届かなかった場合の保険）
    if (overview.awaitingCheckout) await retireAwaiting({ checkout: overview.awaitingCheckout, stripe });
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
        allowed_payment_method_types: overview.paymentMethods,
        ...(overview.paymentMethods.includes('konbini') ? { payment_method_options: { konbini: { expires_after_days: KONBINI_EXPIRES_AFTER_DAYS } } } : {}),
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
const KNOWN_METHODS = ['card', 'paypay', 'konbini'];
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
    { _id: checkout._id, status: { $in: ['open', 'awaiting_payment', 'expired', 'failed'] } },
    { $set: { status: 'paid', paidAt, amountReceived: session.amount_total, paymentIntentId: paymentIntentId(session), ...methodField } },
    { new: true }
  );
  if (!updated) return checkout.status === 'paid' ? 'paid' : 'ignored';
  if (session.amount_total !== checkout.amount) console.warn('[stripe] 会費の金額と決済額が一致しません', { feeCheckout: String(checkout._id), expected: checkout.amount, received: session.amount_total });
  // すでに別の方法（現金・別の決済）で納付済みなら上書きしない。コンビニ払いは払込票の発行後に支払われるため、
  // その間に班長が現金で納付済みにした場合などに二重になる。納付記録の一意インデックスで、納付済みの行への更新を挿入の衝突として検出する
  try {
    await AssociationFeePayment.findOneAndUpdate(
      { association: checkout.association, household: checkout.household, fiscalYear: checkout.fiscalYear, $or: [{ paid: { $ne: true } }, { feeCheckout: checkout._id }] },
      { $set: { paid: true, paidAt, method: 'stripe', amount: session.amount_total, paidByUser: checkout.user, feeCheckout: checkout._id, ...methodField, refundedAt: null }, ...(single ? {} : { $unset: { paymentMethodType: 1 } }) },
      { upsert: true, setDefaultsOnInsert: true, runValidators: true }
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
    return flagDuplicate({ checkout, session });
  }
  if (!single) {
    const method = await detectPaymentMethod({ associationId: checkout.association, session });
    if (method) await Promise.all([
      FeeCheckout.updateOne({ _id: checkout._id }, { $set: { paymentMethodType: method } }),
      AssociationFeePayment.updateOne({ association: checkout.association, feeCheckout: checkout._id }, { $set: { paymentMethodType: method } })
    ]);
  }
  return 'paid';
};

// 二重払い: 決済は成立しているので記録は残し、町内会管理者に返金を依頼する
const flagDuplicate = async ({ checkout, session }) => {
  const flagged = await FeeCheckout.updateOne({ _id: checkout._id, duplicate: { $ne: true } }, { $set: { duplicate: true } });
  console.warn('[stripe] 納付済みの世帯から二重に支払われました', { feeCheckout: String(checkout._id) });
  if (flagged.modifiedCount) {
    const [household, method] = await Promise.all([
      Household.findOne({ _id: checkout.household }).select('displayName').lean(),
      detectPaymentMethod({ associationId: checkout.association, session })
    ]);
    await notifyFeeManagers({
      associationId: checkout.association, key: String(checkout._id),
      title: `${checkout.fiscalYear}年度 町内会費が二重に納付されました`,
      body: `${household?.displayName || '世帯'}の${checkout.fiscalYear}年度の町内会費は納付済みでしたが、オンライン決済${method === 'konbini' ? '（コンビニ払い）' : ''}でも${Number(session.amount_total || checkout.amount).toLocaleString('ja-JP')}円が支払われました。Stripeのダッシュボードの「支払い」から、どちらかを返金してください。`
    });
  }
  return 'duplicate';
};

// コンビニ払い: Checkout の手続きが終わり、払込票が発行された（まだ支払われていない）
const markAwaiting = async ({ checkout, session }) => {
  if (checkout.status === 'awaiting_payment') return 'awaiting';
  const id = paymentIntentId(session);
  if (!id) return 'pending';
  let details;
  try {
    const connection = await StripeConnection.findOne({ association: checkout.association }).select('+secretKey');
    const intent = await stripeForConnection(connection).paymentIntents.retrieve(id);
    details = intent?.next_action?.type === 'konbini_display_details' ? intent.next_action.konbini_display_details : null;
  } catch (error) {
    console.warn('[stripe] コンビニ払いの払込票を確認できませんでした', { feeCheckout: String(checkout._id), type: error?.type || error?.name });
    return 'pending';
  }
  if (!details?.expires_at) return 'pending';
  const voucherExpiresAt = new Date(details.expires_at * 1000);
  let updated;
  try {
    updated = await FeeCheckout.findOneAndUpdate(
      { _id: checkout._id, status: { $in: ['open', 'expired', 'failed'] } },
      { $set: { status: 'awaiting_payment', voucherUrl: details.hosted_voucher_url, voucherExpiresAt, awaitingSince: new Date(), paymentIntentId: id, paymentMethodType: 'konbini' } },
      { new: true }
    );
  } catch (error) {
    // 同じ世帯で別の払込票が有効（通常は起きない）。この払込票で支払われた場合は二重払いとして検出する
    if (error.code === 11000) { console.warn('[stripe] 同じ世帯の支払い待ちがすでにあります', { feeCheckout: String(checkout._id) }); return 'ignored'; }
    throw error;
  }
  if (!updated) return 'ignored';
  await notifyFeeUser({
    checkout, kind: 'issued',
    title: `${checkout.fiscalYear}年度 町内会費 コンビニ払いの払込票を発行しました`,
    body: `お支払い期限は${formatJstDeadline(voucherExpiresAt)}です。ファミリーマート・ローソン・ミニストップ・セイコーマートでお支払いいただけます。払込票は、町内会費の画面の「払込票を表示」からいつでも確認できます。`
  });
  return 'awaiting';
};

// 払込期限が過ぎた（コンビニで支払われなかった）。新しい支払いを受け付けられるようにして、本人に知らせる
const expireAwaiting = async ({ associationId, session }) => {
  const meta = session?.metadata || {};
  if (!same(meta.associationId, associationId) || !mongoose.isValidObjectId(meta.feeCheckoutId)) return 'ignored';
  const checkout = await FeeCheckout.findOneAndUpdate({ _id: meta.feeCheckoutId, association: associationId, status: 'awaiting_payment' }, { $set: { status: 'expired' } }, { new: true });
  if (!checkout) return setCheckoutStatus({ associationId, session, status: 'failed' });
  await notifyFeeUser({
    checkout, kind: 'expired',
    title: `${checkout.fiscalYear}年度 町内会費 コンビニ払いの期限が過ぎました`,
    body: 'コンビニ払いのお支払い期限が過ぎたため、払込票は使えなくなりました。お手数ですが、町内会費の画面からもう一度お手続きください。'
  });
  return 'expired';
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
  // 手続きは終わったが未払い（コンビニ払いの払込票を発行した）
  if (session.status === 'complete') return markAwaiting({ checkout, session });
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
  // 二重払いのうち先の決済を返金した場合は、残っている方の決済を納付の根拠に付け替える（未納にはしない）
  const remaining = await FeeCheckout.findOne({ association: associationId, household: checkout.household, fiscalYear: checkout.fiscalYear, status: 'paid', duplicate: true, _id: { $ne: checkout._id } });
  if (remaining) {
    const moved = await AssociationFeePayment.updateOne(
      { association: associationId, feeCheckout: checkout._id },
      { $set: { paid: true, paidAt: remaining.paidAt || refundedAt, method: 'stripe', amount: remaining.amountReceived, paidByUser: remaining.user, feeCheckout: remaining._id, refundedAt: null, ...(remaining.paymentMethodType ? { paymentMethodType: remaining.paymentMethodType } : {}) }, ...(remaining.paymentMethodType ? {} : { $unset: { paymentMethodType: 1 } }) }
    );
    if (moved.modifiedCount) { await FeeCheckout.updateOne({ _id: remaining._id }, { $unset: { duplicate: 1 } }); return 'refunded'; }
  }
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
      return expireAwaiting({ associationId, session: object });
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
