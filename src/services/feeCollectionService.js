import mongoose from 'mongoose';
import { NeighborhoodAssociation } from '../models/neighborhoodAssociation.js';
import { AssociationMembership } from '../models/associationMembership.js';
import { Household } from '../models/organization.js';
import { AssociationFeePayment } from '../models/associationFeePayment.js';
import { Notification } from '../models/notification.js';
import { FeeCheckout } from '../models/feeCheckout.js';
import { collectionStarted, dueDateEnd, feeEntryForYear, formatDueDate, formatJstDeadline, konbiniReminderTime, reminderTime } from '../lib/associationFee.js';
import { konbiniLocked } from '../lib/feePaymentMethods.js';
import { notifyFeeUser } from './feeNotificationService.js';

// 町内会費の納入（納入開始の通知、ホームのボタン、期限前の未納者への通知）。設計: docs/STRIPE_PAYMENTS.md
export const currentFeeYear = (date = new Date()) => date.getMonth() < 3 ? date.getFullYear() - 1 : date.getFullYear();
const same = (a, b) => String(a || '') === String(b || '');

// 会員ごとの会費の対象世帯（班長の世帯台帳）。findPayableHousehold と同じ判定を、町内会単位でまとめて行う
export const resolveMemberHouseholds = ({ households, memberships }) => {
  const byUser = new Map();
  for (const membership of memberships) {
    const user = membership.user?._id || membership.user;
    const household = households.find(item => same(item.feeRepresentative, user) || same(item.representative, user) || (membership.household && (same(item._id, membership.household) || same(item.profileHousehold, membership.household))));
    if (household && !byUser.has(String(user))) byUser.set(String(user), household);
  }
  return byUser;
};

const loadLedger = async associationId => Household.find({ association: associationId, active: true, districtLabel: { $exists: true, $nin: ['', null] } }).select('displayName representative feeRepresentative profileHousehold').lean();
const loadMembers = async associationId => AssociationMembership.find({ association: associationId, status: 'active' }).select('user household').lean();

const noticeBody = ({ entry }) => `年額は${Number(entry.amount).toLocaleString('ja-JP')}円、納付期限は${formatDueDate(entry.dueDate)}です。町内会ホームの「町内会費納付のお願い」から、納付状況の確認とお支払いができます。`;

// 納入開始: 全会員に「納付のお願い」を送る（メール・Push は通知キューから順次配信される）
export const notifyCollectionStarted = async ({ associationId, fiscalYear, entry }) => {
  const members = await loadMembers(associationId);
  const recipients = [...new Set(members.map(item => String(item.user)).filter(Boolean))];
  if (!recipients.length) return 0;
  const records = recipients.map(recipient => ({
    association: associationId, recipient, type: 'association_fee',
    title: `${fiscalYear}年度 町内会費納付のお願い`, body: noticeBody({ entry }),
    relatedType: 'NeighborhoodAssociation', relatedId: associationId,
    deliveryKey: `association_fee:${associationId}:${fiscalYear}:${recipient}`
  }));
  await Notification.insertMany(records, { ordered: false });
  return records.length;
};

// 未納の会員（会費の対象世帯が今年度まだ納付済みでない人）
export const findUnpaidMembers = async ({ associationId, fiscalYear }) => {
  const [households, members] = await Promise.all([loadLedger(associationId), loadMembers(associationId)]);
  const byUser = resolveMemberHouseholds({ households, memberships: members });
  if (!byUser.size) return [];
  const paid = await AssociationFeePayment.find({ association: associationId, fiscalYear, paid: true, household: { $in: [...byUser.values()].map(item => item._id) } }).select('household').lean();
  const paidIds = new Set(paid.map(item => String(item.household)));
  return [...byUser.entries()].filter(([, household]) => !paidIds.has(String(household._id))).map(([user]) => user);
};

// 期限1週間前の未納者への通知。複数のサーバーで動いても1回だけ送るよう、送信前に記録を確保する
export const runFeeReminders = async ({ now = new Date() } = {}) => {
  const fiscalYear = currentFeeYear(now);
  const associations = await NeighborhoodAssociation.find({ status: 'active', deletedAt: { $exists: false }, annualFees: { $elemMatch: { fiscalYear, collectionStartedAt: { $exists: true }, dueDate: { $exists: true }, reminderSentAt: { $exists: false } } } }).select('annualFees').lean();
  let sent = 0;
  for (const association of associations) {
    const entry = feeEntryForYear(association, fiscalYear);
    if (!collectionStarted(entry) || !entry.dueDate || entry.reminderSentAt) continue;
    const remindAt = reminderTime(entry.dueDate);
    if (now < remindAt) continue;
    const claimed = await NeighborhoodAssociation.updateOne(
      { _id: association._id, annualFees: { $elemMatch: { fiscalYear, dueDate: entry.dueDate, reminderSentAt: { $exists: false } } } },
      { $set: { 'annualFees.$[fee].reminderSentAt': now } },
      { arrayFilters: [{ 'fee.fiscalYear': fiscalYear, 'fee.reminderSentAt': { $exists: false } }] }
    );
    if (!claimed.modifiedCount) continue;
    // 期限後、または通知時刻より後に納入を開始した場合は送らない（開始の通知と重なるため）
    if (now > dueDateEnd(entry.dueDate) || new Date(entry.collectionStartedAt) >= remindAt) continue;
    const unpaid = await findUnpaidMembers({ associationId: association._id, fiscalYear });
    if (!unpaid.length) continue;
    await Notification.insertMany(unpaid.map(recipient => ({
      association: association._id, recipient, type: 'association_fee_reminder',
      title: `${fiscalYear}年度 町内会費の納付期限が近づいています`,
      body: `納付期限は${formatDueDate(entry.dueDate)}です。まだ納付が確認できていません。${noticeBody({ entry })}`,
      relatedType: 'NeighborhoodAssociation', relatedId: association._id,
      deliveryKey: `association_fee_reminder:${association._id}:${fiscalYear}:${entry.dueDate}:${recipient}`
    })), { ordered: false });
    sent += unpaid.length;
  }
  return sent;
};

// 町内会ホームのボタン。納入開始済みの町内会で、会費の対象世帯がある会員にだけ表示する
export const loadHomeFeeStatuses = async ({ userId, memberships, now = new Date() }) => {
  const fiscalYear = currentFeeYear(now);
  const ids = memberships.map(item => item.association?._id).filter(Boolean);
  if (!ids.length) return new Map();
  const associations = await NeighborhoodAssociation.find({ _id: { $in: ids }, annualFees: { $elemMatch: { fiscalYear, collectionStartedAt: { $exists: true } } } }).select('annualFees').lean();
  const statuses = new Map();
  for (const association of associations) {
    const entry = feeEntryForYear(association, fiscalYear);
    if (!collectionStarted(entry)) continue;
    const [households, members] = await Promise.all([loadLedger(association._id), AssociationMembership.find({ association: association._id, user: userId, status: 'active' }).select('user household').lean()]);
    const household = resolveMemberHouseholds({ households, memberships: members }).get(String(userId));
    if (!household) continue;
    const paid = await AssociationFeePayment.exists({ association: association._id, household: household._id, fiscalYear, paid: true });
    // 未納のうち、コンビニ払いの払込票を発行済みの世帯は2行目を「コンビニ払い待ち」にする
    const awaiting = !paid && konbiniLocked(await FeeCheckout.findOne({ association: association._id, household: household._id, fiscalYear, status: 'awaiting_payment' }).select('status voucherExpiresAt').lean(), now);
    statuses.set(String(association._id), { fiscalYear, paid: Boolean(paid), dueDate: entry.dueDate, overdue: !paid && entry.dueDate && now > dueDateEnd(entry.dueDate), ...(awaiting ? { awaiting: true } : {}) });
  }
  return statuses;
};

// コンビニ払いの払込期限の前日 9:00 に、まだ支払っていない本人へ知らせる。送る前に記録を確保し、1回だけ送る
export const runKonbiniReminders = async ({ now = new Date() } = {}) => {
  const candidates = await FeeCheckout.find({ status: 'awaiting_payment', voucherReminderSentAt: { $exists: false }, voucherExpiresAt: { $gt: now } }).select('association household fiscalYear user voucherExpiresAt awaitingSince').lean();
  let sent = 0;
  for (const checkout of candidates) {
    if (now < konbiniReminderTime(checkout.voucherExpiresAt)) continue;
    const claimed = await FeeCheckout.updateOne({ _id: checkout._id, status: 'awaiting_payment', voucherReminderSentAt: { $exists: false } }, { $set: { voucherReminderSentAt: now } });
    if (!claimed.modifiedCount) continue;
    // 払込票の発行が前日9時より後だった場合は、発行時の通知と重なるので送らない
    const issuedLate = checkout.awaitingSince && new Date(checkout.awaitingSince) >= konbiniReminderTime(checkout.voucherExpiresAt);
    if (issuedLate) continue;
    await notifyFeeUser({
      checkout, kind: 'reminder',
      title: `${checkout.fiscalYear}年度 町内会費 コンビニ払いの期限は明日です`,
      body: `コンビニ払いのお支払い期限は${formatJstDeadline(checkout.voucherExpiresAt)}です。払込票は、町内会費の画面の「払込票を表示」から確認できます。`
    });
    sent += 1;
  }
  return sent;
};

export const isValidAssociationId = value => mongoose.isValidObjectId(value);
