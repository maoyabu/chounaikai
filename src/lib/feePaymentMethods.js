// 町内会費のオンライン決済で使える支払い方法。カードは常に有効で、PayPay とコンビニ払いは町内会ごとに Stripe で有効にしてから追加する。
// 設計: docs/STRIPE_PAYMENTS.md、docs/KONBINI_PAYMENTS.md
export const PAYMENT_METHODS = Object.freeze(['card', 'paypay', 'konbini']);
export const PAYMENT_METHOD_LABELS = Object.freeze({ card: 'クレジットカード', paypay: 'PayPay', konbini: 'コンビニ払い' });
// ボタンや班長メニューのラベル用の短い名前
export const PAYMENT_METHOD_SHORT_LABELS = Object.freeze({ card: 'カード', paypay: 'PayPay', konbini: 'コンビニ' });
const BUTTON_NAMES = Object.freeze({ card: 'クレジットカード', paypay: 'PayPay', konbini: 'コンビニ' });

// Stripe のコンビニ払いは120円以上
export const KONBINI_MIN_AMOUNT = 120;
// 払込期限（手続きから7日後の 23:59:59 まで）
export const KONBINI_EXPIRES_AFTER_DAYS = 7;
// 期限前に発券した払込票は期限後もレジで払えるため、新しい支払いはその分だけ長く止める
export const KONBINI_GRACE_MS = 24 * 60 * 60 * 1000;

export const normalizePaymentMethods = methods => {
  const list = Array.isArray(methods) ? methods : [];
  return ['card', ...PAYMENT_METHODS.filter(item => item !== 'card' && list.includes(item))];
};
// 金額に応じて決済画面に出す方法（コンビニ払いは120円未満では使えない）
export const methodsForAmount = (methods, amount) => normalizePaymentMethods(methods).filter(item => item !== 'konbini' || Number(amount) >= KONBINI_MIN_AMOUNT);
export const paymentMethodsText = methods => normalizePaymentMethods(methods).map(item => PAYMENT_METHOD_LABELS[item]).join('・');
export const paymentButtonLabel = methods => `${normalizePaymentMethods(methods).map(item => BUTTON_NAMES[item]).join('・')}で支払う`;
export const paymentMethodLabel = type => PAYMENT_METHOD_LABELS[type] || '';
export const paymentMethodShortLabel = type => PAYMENT_METHOD_SHORT_LABELS[type] || '';
export const konbiniLocked = (checkout, now = new Date()) => Boolean(checkout?.status === 'awaiting_payment' && checkout.voucherExpiresAt && now.getTime() <= new Date(checkout.voucherExpiresAt).getTime() + KONBINI_GRACE_MS);
