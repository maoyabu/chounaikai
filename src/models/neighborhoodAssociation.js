import mongoose from 'mongoose';
import { benefitColors, benefitIcons } from '../public/join-benefit-options.js';

const neighborhoodAssociationSchema = new mongoose.Schema({
  // The legacy group is created only after approval. Sparse uniqueness lets
  // multiple applications wait without a group reference.
  group: { type: mongoose.Schema.Types.ObjectId, ref: 'Group', unique: true, sparse: true, index: true },
  publicSlug: { type: String, required: true, unique: true, trim: true, lowercase: true },
  name: { type: String, required: true, trim: true },
  requestedGroupName: { type: String, required: true, trim: true },
  status: { type: String, enum: ['pending', 'active', 'inactive', 'rejected'], default: 'pending', index: true },
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  approvedAt: Date,
  deletedAt: { type: Date, index: true },
  deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  statusBeforeDeletion: { type: String, enum: ['pending', 'active', 'inactive', 'rejected'] },
  address: {
    postalCode: String,
    prefecture: String,
    city: String,
    street: String
  },
  alertLevel: { type: Number, enum: [0, 1, 2, 3, 4, 5], default: 0 },
  safetyEventKey: String,
  alertRevision: { type: Number, default: 0 },
  safetyRevision: { type: Number, default: 0 },
  alertLevelUpdatedAt: Date,
  alertLevelUpdatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  shelterInformation: { type: new mongoose.Schema({ name: { type: String, maxlength: 200 }, url: { type: String, maxlength: 2048 } }, { _id: false }), default: undefined },
  districtMapUrl: { type: String, default: '', maxlength: 2048 },
  hazardMapUrl: { type: String, default: '', maxlength: 2048 },
  serviceArea: { type: String, default: '' },
  contact: {
    name: String,
    email: String,
    phone: String
  },
  introduction: { type: String, default: '' },
  publicPageTitle: { type: String, trim: true, maxlength: 120, default: '' },
  publicMetaDescription: { type: String, trim: true, maxlength: 300, default: '' },
  joinBenefits: { type: [{ title: { type: String, required: true, maxlength: 100 }, content: { type: String, required: true, maxlength: 2000 }, color: { type: String, enum: benefitColors.map(([value]) => value), default: 'green' }, icon: { type: String, enum: benefitIcons.map(([value]) => value), default: 'town' } }], default: [], validate: { validator: values => values.length <= 10, message: 'メリットは10件以内で登録してください。' } },
  publicPhotos: { type: [{ url: String, publicId: String }], default: [] },
  optionalFeatures: {
    goodPlaces: { type: Boolean, default: false },
    events: { type: Boolean, default: false },
    groups: { type: Boolean, default: false },
    equipment: { type: Boolean, default: false },
    finance: { type: Boolean, default: false }
  },
  residentDisplay: {
    departmentPlans: { type: Boolean, default: true },
    officers: { type: Boolean, default: true },
    leaders: { type: Boolean, default: true },
    districts: { type: Boolean, default: true }
  },
  eventCategories: { type: [String], default: [] },
  socialLinks: { instagram: String, x: String, youtube: String },
  symbolImage: { url: String, publicId: String },
  officerDisclosurePolicy: { photo: { type: String, enum: ['private', 'officers', 'residents', 'open'], default: 'officers' }, name: { type: String, enum: ['private', 'officers', 'residents'], default: 'officers' }, address: { type: String, enum: ['private', 'officers', 'residents'], default: 'private' }, phone: { type: String, enum: ['private', 'officers', 'residents'], default: 'private' }, email: { type: String, enum: ['private', 'officers', 'residents'], default: 'private' } },
  officerDisclosureHistory: { type: [{ actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, at: Date, before: mongoose.Schema.Types.Mixed, after: mongoose.Schema.Types.Mixed }], default: [] },
  financePublic: { type: Boolean, default: false },
  financeFiscalStartMonth: { type: Number, default: 4, min: 1, max: 12 },
  financePaymentTypes: { type: [String], default: ['現金', '銀行引き落とし', 'クレジットカード'] },
  // 旧仕様（基本設定の年額）。現在は年度ごとの annualFees を使い、この値は年度設定の初期値にだけ使う
  annualAssociationFee: { type: Number, default: 0, min: 0 },
  annualFees: { type: [new mongoose.Schema({
    fiscalYear: { type: Number, required: true, min: 2000, max: 2200 },
    amount: { type: Number, required: true, min: 0, max: 1000000 },
    // 納付期限（日本時間の日付 YYYY-MM-DD）
    dueDate: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedAt: Date,
    // 町内会管理者が「納入開始」を押した日時。これ以降、住民のホームにボタンを出し、支払いを受け付ける
    collectionStartedAt: Date,
    collectionStartedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    // 納付期限1週間前の未納者への通知を送った（または送らないと決めた）日時
    reminderSentAt: Date
  }, { _id: false })], default: [] },
  // 町内会費の公開ページ（会費のご案内・特定商取引法に基づく表記）。PayPay の審査で、公開ページと表記ページが求められる
  feeDisclosure: { type: new mongoose.Schema({
    published: { type: Boolean, default: false },
    representativeName: { type: String, trim: true, maxlength: 100 },
    contactEmail: { type: String, trim: true, maxlength: 254 },
    // 空欄なら「請求があった場合は遅滞なく開示します」と表示する
    contactPhone: { type: String, trim: true, maxlength: 30 },
    address: { type: String, trim: true, maxlength: 200 },
    refundPolicy: { type: String, trim: true, maxlength: 1000 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedAt: Date
  }, { _id: false }), default: undefined }
  ,financePaymentMethods: { type: [{ name: String, order: Number, active: Boolean }], default: [] }
}, { timestamps: true, collection: 'neighborhood_associations' });

export const NeighborhoodAssociation = mongoose.model('NeighborhoodAssociation', neighborhoodAssociationSchema);
