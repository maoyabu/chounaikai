import mongoose from 'mongoose';

// 町内会ごとの Stripe 接続情報。キーと Webhook 署名シークレットは暗号化して保存し、通常のクエリでは取得しない。
const schema = new mongoose.Schema({
  association: { type: mongoose.Schema.Types.ObjectId, ref: 'NeighborhoodAssociation', required: true, unique: true },
  mode: { type: String, enum: ['test', 'live'], required: true },
  secretKey: { type: String, select: false },
  secretKeyLast4: String,
  webhookSecret: { type: String, select: false },
  webhookEndpointId: String,
  accountId: String,
  accountDisplayName: String,
  paymentMethods: { type: [{ type: String, enum: ['card', 'paypay', 'konbini'] }], default: ['card'] },
  enabled: { type: Boolean, default: false },
  verifiedAt: Date,
  connectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true, collection: 'stripe_connections' });

export const StripeConnection = mongoose.model('StripeConnection', schema);
