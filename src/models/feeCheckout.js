import mongoose from 'mongoose';

// awaiting_payment: コンビニ払いの払込票を発行済みで、住民の支払いを待っている（設計: docs/KONBINI_PAYMENTS.md）
export const FEE_CHECKOUT_STATUSES = ['open', 'awaiting_payment', 'paid', 'expired', 'failed', 'refunded'];

// オンライン決済の試行1回分。二重払いの防止と監査に使う。
const feeCheckoutSchema = new mongoose.Schema({
  association: { type: mongoose.Schema.Types.ObjectId, ref: 'NeighborhoodAssociation', required: true, index: true },
  household: { type: mongoose.Schema.Types.ObjectId, ref: 'Household', required: true, index: true },
  fiscalYear: { type: Number, required: true, min: 2000, max: 2200 },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  amount: { type: Number, required: true, min: 1 },
  currency: { type: String, default: 'jpy' },
  checkoutSessionId: { type: String, unique: true, sparse: true },
  checkoutUrl: String,
  paymentIntentId: String,
  paymentMethodType: String,
  amountReceived: Number,
  status: { type: String, enum: FEE_CHECKOUT_STATUSES, default: 'open', index: true },
  livemode: Boolean,
  expiresAt: Date,
  paidAt: Date,
  refundedAt: Date,
  // コンビニ払い: 払込票のページと払込期限。払込番号は保存しない（払込票のページで見られる）
  voucherUrl: String,
  voucherExpiresAt: Date,
  awaitingSince: Date,
  voucherReminderSentAt: Date,
  // 世帯がすでに別の方法で納付済みだったのに、この決済でも支払われた（町内会管理者が返金する）
  duplicate: Boolean
}, { timestamps: true, collection: 'fee_checkouts' });
// 同じ世帯・年度で同時に進行できる決済は1件だけ
feeCheckoutSchema.index({ association: 1, household: 1, fiscalYear: 1 }, { unique: true, partialFilterExpression: { status: 'open' } });
// コンビニ払いの支払い待ちも、同じ世帯・年度で1件だけ（期限まで新しい支払いを受け付けない）
feeCheckoutSchema.index({ association: 1, household: 1, fiscalYear: 1 }, { name: 'one_awaiting_payment_per_household', unique: true, partialFilterExpression: { status: 'awaiting_payment' } });
feeCheckoutSchema.index({ status: 1, voucherExpiresAt: 1 });

// 処理済みの Webhook イベント。Stripe の再送で二重に反映しないために記録する。
const stripeWebhookEventSchema = new mongoose.Schema({
  eventId: { type: String, required: true, unique: true },
  association: { type: mongoose.Schema.Types.ObjectId, ref: 'NeighborhoodAssociation', required: true },
  type: String,
  // 90日で自動削除（Stripe の再送期間は最大3日）
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 90 }
}, { collection: 'stripe_webhook_events' });

export const FeeCheckout = mongoose.model('FeeCheckout', feeCheckoutSchema);
export const StripeWebhookEvent = mongoose.model('StripeWebhookEvent', stripeWebhookEventSchema);
