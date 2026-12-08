import mongoose from 'mongoose';

export const FEE_CHECKOUT_STATUSES = ['open', 'paid', 'expired', 'failed', 'refunded'];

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
  refundedAt: Date
}, { timestamps: true, collection: 'fee_checkouts' });
// 同じ世帯・年度で同時に進行できる決済は1件だけ
feeCheckoutSchema.index({ association: 1, household: 1, fiscalYear: 1 }, { unique: true, partialFilterExpression: { status: 'open' } });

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
