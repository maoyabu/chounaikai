// 町内会費のオンライン決済で使える支払い方法。カードは常に有効で、PayPay は町内会ごとの審査後に追加する
export const PAYMENT_METHODS = Object.freeze(['card', 'paypay']);
export const PAYMENT_METHOD_LABELS = Object.freeze({ card: 'クレジットカード', paypay: 'PayPay' });

export const normalizePaymentMethods = methods => {
  const list = Array.isArray(methods) ? methods : [];
  return ['card', ...PAYMENT_METHODS.filter(item => item !== 'card' && list.includes(item))];
};
export const paymentMethodsText = methods => normalizePaymentMethods(methods).map(item => PAYMENT_METHOD_LABELS[item]).join('・');
export const paymentButtonLabel = methods => `${paymentMethodsText(methods)}で支払う`;
export const paymentMethodLabel = type => PAYMENT_METHOD_LABELS[type] || '';
