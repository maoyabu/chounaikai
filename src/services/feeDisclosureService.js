import mongoose from 'mongoose';
import { NeighborhoodAssociation } from '../models/neighborhoodAssociation.js';
import { StripeConnection } from '../models/stripeConnection.js';
import { feeEntryForYear, formatDueDate } from '../lib/associationFee.js';
import { KONBINI_EXPIRES_AFTER_DAYS, methodsForAmount, paymentButtonLabel, paymentMethodsText } from '../lib/feePaymentMethods.js';

// 町内会費の公開ページ（会費のご案内・特定商取引法に基づく表記）。PayPay の審査では、会費と価格を書いた公開ページと、
// ヘッダーかフッターからリンクされた表記ページが求められる。設計: docs/STRIPE_PAYMENTS.md
const invalid = message => Object.assign(new Error(message), { status: 400, expose: true });
const text = (input, max, label) => {
  if (input !== undefined && input !== null && typeof input !== 'string') throw invalid(`${label}を確認してください。`);
  const value = (input || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (value.length > max) throw invalid(`${label}は${max}文字以内で入力してください。`);
  return value;
};
const multiline = (input, max, label) => {
  if (input !== undefined && input !== null && typeof input !== 'string') throw invalid(`${label}を確認してください。`);
  const value = (input || '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (value.length > max) throw invalid(`${label}は${max}文字以内で入力してください。`);
  return value;
};

export const DEFAULT_REFUND_POLICY = '町内会費は、納付後の返金を原則としてお受けしていません。二重の納付や誤った納付があった場合は、町内会までご連絡ください。返金する場合は、お支払いに使われた決済サービスを通じて返金します。';

export const parseFeeDisclosure = body => {
  const values = {
    published: body?.published === 'on',
    representativeName: text(body?.representativeName, 100, '運営責任者'),
    contactEmail: text(body?.contactEmail, 254, '連絡先メールアドレス'),
    contactPhone: text(body?.contactPhone, 30, '電話番号'),
    address: text(body?.address, 200, '所在地'),
    refundPolicy: multiline(body?.refundPolicy, 1000, '返金・キャンセルの説明')
  };
  if (values.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.contactEmail)) throw invalid('連絡先メールアドレスの形式を確認してください。');
  if (values.contactPhone && !/^[0-9+\-() ]{6,30}$/.test(values.contactPhone)) throw invalid('電話番号は数字とハイフンで入力してください。');
  if (values.published && (!values.representativeName || !values.contactEmail)) throw invalid('公開するには、運営責任者と連絡先メールアドレスを入力してください。');
  return values;
};

export const disclosurePublished = association => Boolean(association?.feeDisclosure?.published && association.feeDisclosure.representativeName && association.feeDisclosure.contactEmail);
export const feeGuidePath = associationId => `/associations/${associationId}/fees/guide`;
export const feeLegalPath = associationId => `/associations/${associationId}/fees/legal`;
export const feeFooterLinks = association => disclosurePublished(association) ? [{ href: feeLegalPath(association._id), label: '特定商取引法に基づく表記' }] : [];
// 町内会の公開ページのフッター。会費のご案内からも表記ページへたどれるよう、両方を出す
export const associationPublicFooterLinks = association => disclosurePublished(association) ? [{ href: feeGuidePath(association._id), label: '町内会費のご案内' }, ...feeFooterLinks(association)] : [];

const notFound = () => Object.assign(new Error('このページは公開されていません。'), { status: 404, expose: true });

// 公開ページの表示内容。ログインしていない人も見るので、町内会名・会費・連絡先など公開用の項目だけを返す
export const loadPublicFeePage = async ({ associationId, fiscalYear }) => {
  if (!mongoose.isValidObjectId(associationId)) throw notFound();
  const association = await NeighborhoodAssociation.findOne({ _id: associationId, status: 'active', deletedAt: { $exists: false } }).select('name annualFees feeDisclosure').lean();
  if (!disclosurePublished(association)) throw notFound();
  const connection = await StripeConnection.findOne({ association: associationId, enabled: true }).select('paymentMethods').lean();
  const entry = feeEntryForYear(association, fiscalYear);
  const amount = Number(entry?.amount) || 0;
  const paymentMethods = methodsForAmount(connection?.paymentMethods, amount);
  return {
    association: { _id: association._id, name: association.name },
    disclosure: association.feeDisclosure,
    refundPolicy: association.feeDisclosure.refundPolicy || DEFAULT_REFUND_POLICY,
    fiscalYear, amount, dueDate: entry?.dueDate || '', dueDateText: entry?.dueDate ? formatDueDate(entry.dueDate) : '',
    onlineEnabled: Boolean(connection), paymentMethods, methodsText: paymentMethodsText(paymentMethods), paymentButtonText: paymentButtonLabel(paymentMethods), konbiniDays: KONBINI_EXPIRES_AFTER_DAYS
  };
};
