import express from 'express';
import { receiveStripeWebhook } from '../services/feeCheckoutService.js';

// Stripe からの Webhook。署名検証に加工前の本文が必要なため、express.json より前・セッションより前に登録する。
// ログインや CSRF ではなく、町内会ごとの署名シークレットで送信元を確かめる。
export const stripeWebhooksRouter = express.Router();
stripeWebhooksRouter.post('/webhooks/stripe/:associationId', express.raw({ type: 'application/json', limit: '512kb' }), async (req, res) => {
  try {
    const { status, result } = await receiveStripeWebhook({ associationId: req.params.associationId, rawBody: req.body, signature: req.get('stripe-signature') });
    res.status(status).json(status === 200 ? { received: true, result } : { received: false });
  } catch (error) {
    // 500 を返すと Stripe が再送する（最大3日）
    console.error('[stripe] Webhook の処理に失敗しました', { association: req.params.associationId, message: error?.message });
    res.status(500).json({ received: false });
  }
});
