import crypto from 'node:crypto';
import Stripe from 'stripe';
import { StripeConnection } from '../models/stripeConnection.js';

// 町内会ごとの Stripe 接続（制限付きキーと Webhook 署名シークレット）を扱う。設計: docs/STRIPE_PAYMENTS.md
export const STRIPE_WEBHOOK_EVENTS = Object.freeze([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
  'charge.refunded'
]);
export const stripeError = (message, status = 400) => Object.assign(new Error(message), { status, expose: true });

const encryptionKey = () => {
  const value = process.env.STRIPE_ENCRYPTION_KEY || '';
  if (!/^[a-f\d]{64}$/i.test(value)) throw stripeError('システム管理者がオンライン決済用の暗号化キーを設定してください。', 503);
  return Buffer.from(value, 'hex');
};
// AES-256-GCM。町内会IDを追加認証データにして、別の町内会の行へ暗号文を移しても復号できないようにする
export const encryptStripeSecret = (value, association) => {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(`stripe:${association}`));
  return [iv, Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]), cipher.getAuthTag()].map(b => b.toString('base64')).join('.');
};
export const decryptStripeSecret = (value, association) => {
  const [iv, encrypted, tag] = String(value || '').split('.').map(v => Buffer.from(v, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), iv);
  decipher.setAAD(Buffer.from(`stripe:${association}`)); decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
};

// 制限付きキー（rk_）だけを受け付ける。開発・検証環境では本番キーを拒否し、実際の課金を防ぐ
export const parseRestrictedKey = (input, nodeEnv = process.env.NODE_ENV) => {
  const key = typeof input === 'string' ? input.trim() : '';
  const match = key.match(/^rk_(test|live)_[A-Za-z0-9]{10,250}$/);
  if (!match) {
    if (/^sk_/.test(key)) throw stripeError('シークレットキー（sk_）は登録できません。Stripeで「制限付きのキー」（rk_ で始まるキー）を作成して入力してください。');
    throw stripeError('制限付きキー（rk_test_ または rk_live_ で始まるキー）を入力してください。');
  }
  const mode = match[1];
  if (mode === 'live' && nodeEnv !== 'production') throw stripeError('この環境では本番キー（rk_live_）は登録できません。テストキー（rk_test_）を使用してください。');
  return { key, mode, last4: key.slice(-4) };
};
export const parseWebhookSecret = input => {
  if (input !== undefined && input !== null && typeof input !== 'string') throw stripeError('Webhook署名シークレット（whsec_ で始まる値）を確認してください。');
  const secret = (input || '').trim();
  if (!secret) return '';
  if (!/^whsec_[A-Za-z0-9]{10,250}$/.test(secret)) throw stripeError('Webhook署名シークレット（whsec_ で始まる値）を確認してください。');
  return secret;
};

const publicOrigin = () => new URL(process.env.PUBLIC_BASE_URL || 'http://localhost:3003');
// Stripe は外部から到達できない localhost の Webhook を登録できない。ローカルでは Stripe CLI の転送を使う
export const webhookAutoCreatable = () => publicOrigin().protocol === 'https:';
export const stripeWebhookUrl = association => `${publicOrigin().origin}/webhooks/stripe/${association}`;
export const appUrl = path => `${publicOrigin().origin}${path}`;

// テストでは create を差し替える
export const stripeFactory = {
  create: key => new Stripe(key, { maxNetworkRetries: 2, timeout: 20000, appInfo: { name: 'chounaikai-fee-payments' } })
};
export const stripeForConnection = connection => {
  if (!connection?.secretKey) throw stripeError('オンライン決済の設定が完了していません。町内会管理者にお問い合わせください。', 409);
  return stripeFactory.create(decryptStripeSecret(connection.secretKey, connection.association));
};

// Stripe のエラー内容（キーの一部などを含むことがある）は画面に出さない
const redact = value => String(value || '').replace(/\b(rk|sk|pk|whsec)_(test|live)?_?[A-Za-z0-9*]+/g, '$1_***').slice(0, 500);
export const describeStripeFailure = error => {
  if (error?.expose) return error;
  // 原因調査のため、Stripe の理由（キーの値は伏せる）をサーバーのログにだけ残す
  if (error?.type?.startsWith?.('Stripe')) console.warn('[stripe] 要求が失敗しました', { type: error.type, code: error.code || null, param: error.param || null, statusCode: error.statusCode || null, requestId: error.requestId || null, message: redact(error.message) });
  if (error?.type === 'StripeAuthenticationError') return stripeError('Stripeのキーが無効です。Stripeのダッシュボードでキーを確認してください。');
  if (error?.type === 'StripePermissionError') return stripeError('制限付きキーの権限が不足しています。設定画面に記載の権限を付けたキーを作成してください。');
  if (error?.type === 'StripeConnectionError' || error?.type === 'StripeAPIError') return stripeError('Stripeに接続できませんでした。時間をおいて再度お試しください。', 502);
  if (error?.type === 'StripeInvalidRequestError') return stripeError('Stripeが要求を受け付けませんでした。設定を確認してください。');
  return error;
};

// キーを検証して保存する。公開URLが HTTPS なら Webhook を自動作成し、そうでなければ手入力の署名シークレットを使う
export const saveStripeConnection = async ({ associationId, userId, keyInput, webhookSecretInput, nodeEnv = process.env.NODE_ENV }) => {
  const { key, mode, last4 } = parseRestrictedKey(keyInput, nodeEnv);
  const manualSecret = parseWebhookSecret(webhookSecretInput);
  const current = await StripeConnection.findOne({ association: associationId }).select('+secretKey +webhookSecret');
  const stripe = stripeFactory.create(key);
  let webhookSecret = manualSecret, webhookEndpointId = '';
  try {
    if (webhookAutoCreatable()) {
      const endpoint = await stripe.webhookEndpoints.create({
        url: stripeWebhookUrl(associationId),
        enabled_events: [...STRIPE_WEBHOOK_EVENTS],
        description: '町内会費オンライン決済（自動作成）',
        metadata: { associationId: String(associationId) }
      });
      webhookSecret = endpoint.secret; webhookEndpointId = endpoint.id;
    } else {
      if (!manualSecret) throw stripeError('この環境ではWebhookを自動作成できません。Stripe CLIの「stripe listen」で表示される署名シークレット（whsec_）を入力してください。');
      await stripe.webhookEndpoints.list({ limit: 1 });
    }
  } catch (error) { throw describeStripeFailure(error); }
  let accountId = '', accountDisplayName = '';
  try {
    const account = await stripe.accounts.retrieve();
    accountId = account.id || ''; accountDisplayName = account.settings?.dashboard?.display_name || account.business_profile?.name || '';
  } catch { /* アカウント情報の読み取り権限は任意 */ }
  // 古い Webhook は新しい接続の保存前に消さない（保存に失敗したとき決済の通知が届かなくなるため）
  const previous = current?.webhookEndpointId && current.secretKey ? { endpointId: current.webhookEndpointId, connection: current } : null;
  const values = {
    mode, secretKey: encryptStripeSecret(key, associationId), secretKeyLast4: last4,
    webhookSecret: encryptStripeSecret(webhookSecret, associationId), webhookEndpointId,
    accountId, accountDisplayName, paymentMethods: ['card'], verifiedAt: new Date(), connectedBy: userId,
    // キーを変えたら、管理者が改めて有効にするまで住民には表示しない
    enabled: false
  };
  const saved = await StripeConnection.findOneAndUpdate({ association: associationId }, { $set: values }, { upsert: true, new: true, runValidators: true });
  if (previous && previous.endpointId !== webhookEndpointId) await deleteWebhookQuietly(previous.connection, previous.endpointId);
  return saved;
};

const deleteWebhookQuietly = async (connection, endpointId) => {
  try { await stripeForConnection(connection).webhookEndpoints.del(endpointId); } catch { /* 手動で削除済み、またはキー失効。Stripe 側に残っても署名シークレットが変わるため受け付けない */ }
};

export const disconnectStripe = async ({ associationId }) => {
  const current = await StripeConnection.findOne({ association: associationId }).select('+secretKey');
  if (!current) return null;
  if (current.webhookEndpointId) await deleteWebhookQuietly(current, current.webhookEndpointId);
  await StripeConnection.deleteOne({ _id: current._id });
  return current;
};

export const loadActiveConnection = associationId => StripeConnection.findOne({ association: associationId, enabled: true }).select('+secretKey');

const UNAVAILABLE_MESSAGES = {
  paypay: 'StripeでPayPayがまだ使える状態になっていません。Stripeの「設定」→「決済手段」で、PayPayの審査が完了しているか確認してください。',
  konbini: 'Stripeでコンビニ払いがまだ使える状態になっていません。Stripeの「設定」→「決済手段」で、コンビニ払いが有効になっているか確認してください。'
};
const METHOD_NAMES = { paypay: 'PayPay', konbini: 'コンビニ払い' };

// PayPay やコンビニ払いは Stripe で有効にする（PayPay は審査がある）まで使えない。オンにする前に、その方法だけの Checkout を実際に作って確かめ、すぐに無効にする
export const verifyPaymentMethodAvailable = async (connection, type) => {
  if (!UNAVAILABLE_MESSAGES[type]) throw stripeError('支払い方法を確認してください。');
  const stripe = stripeForConnection(connection);
  let session;
  try {
    session = await stripe.checkout.sessions.create({
      mode: 'payment',
      allowed_payment_method_types: [type],
      managed_payments: { enabled: false },
      line_items: [{ quantity: 1, price_data: { currency: 'jpy', unit_amount: 1000, product_data: { name: `${METHOD_NAMES[type]} 利用確認（決済されません）` } } }],
      metadata: { purpose: `${type}_check`, associationId: String(connection.association) },
      success_url: appUrl(`/associations/${connection.association}/manage/payments`),
      cancel_url: appUrl(`/associations/${connection.association}/manage/payments`)
    });
  } catch (error) {
    if (error?.type === 'StripeInvalidRequestError') {
      describeStripeFailure(error);
      throw stripeError(UNAVAILABLE_MESSAGES[type], 409);
    }
    throw describeStripeFailure(error);
  }
  try { await stripe.checkout.sessions.expire(session.id); } catch { /* 30分後に自動で期限切れになる */ }
  return true;
};
export const verifyPaypayAvailable = connection => verifyPaymentMethodAvailable(connection, 'paypay');

// 支払い方法を変える。新しく追加する方法だけ Stripe で利用できるか確かめる
export const updatePaymentMethods = async ({ associationId, paypay = false, konbini = false }) => {
  const connection = await StripeConnection.findOne({ association: associationId }).select('+secretKey');
  if (!connection) throw stripeError('先にStripeのキーを登録してください。', 409);
  const methods = ['card', ...(paypay ? ['paypay'] : []), ...(konbini ? ['konbini'] : [])];
  for (const type of methods.filter(item => item !== 'card' && !connection.paymentMethods?.includes(item))) await verifyPaymentMethodAvailable(connection, type);
  await StripeConnection.updateOne({ _id: connection._id }, { $set: { paymentMethods: methods } });
  return methods;
};
