import express from 'express';
import mongoose from 'mongoose';
import { requireLogin, requirePermission } from '../middleware/auth.js';
import { provideCsrfToken, verifyCsrfToken } from '../middleware/csrf.js';
import { NeighborhoodAssociation } from '../models/neighborhoodAssociation.js';
import { feeEntryForYear } from '../lib/associationFee.js';
import { StripeConnection } from '../models/stripeConnection.js';
import { AuditLog } from '../models/auditLog.js';
import { confirmReturnedSession, currentFeeYear, loadFeeOverview, startFeeCheckout, syncPendingCheckout } from '../services/feeCheckoutService.js';
import { appUrl, disconnectStripe, saveStripeConnection, stripeWebhookUrl, updatePaymentMethods, webhookAutoCreatable, STRIPE_WEBHOOK_EVENTS } from '../services/stripeConnectionService.js';
import { DEFAULT_REFUND_POLICY, disclosurePublished, feeGuidePath, feeLegalPath, parseFeeDisclosure } from '../services/feeDisclosureService.js';
import { KONBINI_EXPIRES_AFTER_DAYS, KONBINI_MIN_AMOUNT, normalizePaymentMethods, paymentMethodsText } from '../lib/feePaymentMethods.js';

// 町内会費のオンライン決済（住民の支払い画面と、町内会管理者の接続設定）。設計: docs/STRIPE_PAYMENTS.md
export const feePaymentsRouter = express.Router();
feePaymentsRouter.use(requireLogin, provideCsrfToken);

const validAssociation = (req, res, next) => mongoose.isValidObjectId(req.params.associationId) ? next() : res.status(404).render('error', { title: '町内会費のお支払い', message: '町内会を確認できません。' });
const handler = (title, fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (error) {
    if (!res.headersSent && error.expose && error.status) return res.status(error.status).render('error', { title, message: error.message });
    next(error);
  }
};
const audit = (req, action, after) => AuditLog.create({ association: req.params.associationId, actor: req.user._id, action, targetType: 'StripeConnection', targetId: req.params.associationId, after, requestId: req.get('x-request-id'), ip: req.ip });

// 住民: 今年度の会費と納付状況、支払いボタン
feePaymentsRouter.get('/:associationId/fees', validAssociation, handler('町内会費のお支払い', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const returned = typeof req.query.session_id === 'string' ? await confirmReturnedSession({ associationId: req.params.associationId, sessionId: req.query.session_id, userId: req.user._id }) : null;
  if (!returned) await syncPendingCheckout({ associationId: req.params.associationId, userId: req.user._id });
  const overview = await loadFeeOverview({ associationId: req.params.associationId, userId: req.user._id });
  res.render('fee-payment', { title: '町内会費のお支払い', ...overview, guidePath: disclosurePublished(overview.association) ? feeGuidePath(overview.association._id) : '', returned, confirming: returned === 'pending' && !overview.payment?.paid, canceled: req.query.canceled === '1' });
}));

// 住民: 確認中画面のポーリング用
feePaymentsRouter.get('/:associationId/fees/status', validAssociation, handler('町内会費のお支払い', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const overview = await loadFeeOverview({ associationId: req.params.associationId, userId: req.user._id });
  res.json({ paid: Boolean(overview.payment?.paid) });
}));

feePaymentsRouter.post('/:associationId/fees/checkout', validAssociation, verifyCsrfToken, handler('町内会費のお支払い', async (req, res) => {
  const url = await startFeeCheckout({ associationId: req.params.associationId, user: req.user });
  res.redirect(303, url);
}));

// 町内会管理者: Stripe 接続設定
const settingsPath = id => `/associations/${id}/manage/payments`;
const renderSettings = async (req, res) => {
  const [association, connection] = await Promise.all([
    NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).select('name annualFees feeDisclosure address').lean(),
    StripeConnection.findOne({ association: req.params.associationId }).lean()
  ]);
  if (!association) return res.status(404).render('error', { title: 'オンライン決済設定', message: '町内会を確認できません。' });
  res.set('Cache-Control', 'no-store');
  const fiscalYear = currentFeeYear();
  return res.render('association-payment-settings', { title: 'オンライン決済設定', association, connection, fiscalYear, feeEntry: feeEntryForYear(association, fiscalYear), webhookUrl: stripeWebhookUrl(association._id), autoWebhook: webhookAutoCreatable(), webhookEvents: STRIPE_WEBHOOK_EVENTS, base: settingsPath(association._id),
    paymentMethods: normalizePaymentMethods(connection?.paymentMethods), konbiniDays: KONBINI_EXPIRES_AFTER_DAYS, konbiniMinAmount: KONBINI_MIN_AMOUNT,
    disclosure: association.feeDisclosure || {}, disclosurePublished: disclosurePublished(association), defaultRefundPolicy: DEFAULT_REFUND_POLICY,
    associationAddress: [association.address?.prefecture, association.address?.city, association.address?.street].filter(Boolean).join(''),
    guideUrl: appUrl(feeGuidePath(association._id)), legalUrl: appUrl(feeLegalPath(association._id)) });
};
feePaymentsRouter.get('/:associationId/manage/payments', requirePermission('association.manage'), handler('オンライン決済設定', renderSettings));

feePaymentsRouter.post('/:associationId/manage/payments', verifyCsrfToken, requirePermission('association.manage'), handler('オンライン決済設定', async (req, res) => {
  const saved = await saveStripeConnection({ associationId: req.params.associationId, userId: req.user._id, keyInput: req.body.secretKey, webhookSecretInput: req.body.webhookSecret });
  await audit(req, 'stripe_connection.saved', { mode: saved.mode, keyLast4: saved.secretKeyLast4, webhookEndpointId: saved.webhookEndpointId || null });
  req.session.notice = 'Stripeのキーを確認して保存しました。内容を確認し、「住民の支払いを受け付ける」をオンにしてください。';
  res.redirect(settingsPath(req.params.associationId));
}));

feePaymentsRouter.post('/:associationId/manage/payments/enabled', verifyCsrfToken, requirePermission('association.manage'), handler('オンライン決済設定', async (req, res) => {
  const enabled = req.body.enabled === 'on';
  const result = await StripeConnection.updateOne({ association: req.params.associationId }, { $set: { enabled } });
  if (!result.matchedCount) { req.session.notice = '先にStripeのキーを登録してください。'; return res.redirect(settingsPath(req.params.associationId)); }
  await audit(req, enabled ? 'stripe_connection.enabled' : 'stripe_connection.disabled', { enabled });
  req.session.notice = enabled ? '住民のオンライン決済の受け付けを開始しました。' : '住民のオンライン決済の受け付けを停止しました。';
  res.redirect(settingsPath(req.params.associationId));
}));

feePaymentsRouter.post('/:associationId/manage/payments/disconnect', verifyCsrfToken, requirePermission('association.manage'), handler('オンライン決済設定', async (req, res) => {
  const removed = await disconnectStripe({ associationId: req.params.associationId });
  if (removed) await audit(req, 'stripe_connection.disconnected', { mode: removed.mode, keyLast4: removed.secretKeyLast4 });
  req.session.notice = 'Stripeとの接続を解除しました。Stripe側のキーは、Stripeのダッシュボードで削除してください。';
  res.redirect(settingsPath(req.params.associationId));
}));

// 支払い方法（PayPay の追加・停止）
feePaymentsRouter.post('/:associationId/manage/payments/methods', verifyCsrfToken, requirePermission('association.manage'), handler('オンライン決済設定', async (req, res) => {
  const methods = await updatePaymentMethods({ associationId: req.params.associationId, paypay: req.body.paypay === 'on', konbini: req.body.konbini === 'on' });
  await audit(req, 'stripe_connection.payment_methods_updated', { paymentMethods: methods });
  req.session.notice = `支払い方法を保存しました（${paymentMethodsText(methods)}）。`;
  res.redirect(settingsPath(req.params.associationId));
}));

// 公開ページ（会費のご案内・特定商取引法に基づく表記）
feePaymentsRouter.post('/:associationId/manage/payments/disclosure', verifyCsrfToken, requirePermission('association.manage'), handler('オンライン決済設定', async (req, res) => {
  const values = parseFeeDisclosure(req.body);
  const result = await NeighborhoodAssociation.updateOne(
    { _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } },
    { $set: { feeDisclosure: { ...values, updatedBy: req.user._id, updatedAt: new Date() } } },
    { runValidators: true }
  );
  if (!result.matchedCount) return res.status(404).render('error', { title: 'オンライン決済設定', message: '町内会を確認できません。' });
  await AuditLog.create({ association: req.params.associationId, actor: req.user._id, action: 'association.fee_disclosure.updated', targetType: 'NeighborhoodAssociation', targetId: req.params.associationId, after: { published: values.published }, requestId: req.get('x-request-id'), ip: req.ip });
  req.session.notice = values.published ? '公開ページを保存し、公開しました。' : '公開ページの内容を保存しました（非公開）。';
  res.redirect(`${settingsPath(req.params.associationId)}#fee-disclosure`);
}));
