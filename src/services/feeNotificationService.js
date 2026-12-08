import { Notification } from '../models/notification.js';
import { RoleAssignment, RoleDefinition } from '../models/role.js';
import { AssociationMembership } from '../models/associationMembership.js';

// 町内会費の決済に関する個別の通知（コンビニ払いの払込票・期限、二重払い）。設計: docs/KONBINI_PAYMENTS.md
// deliveryKey で同じ通知を二重に作らない（Webhook の再送や複数サーバーでの実行に備える）
const insertQuietly = async records => {
  if (!records.length) return 0;
  try {
    await Notification.insertMany(records, { ordered: false });
    return records.length;
  } catch (error) {
    if (error.code === 11000 || error.writeErrors?.every?.(item => item.code === 11000)) return records.length - (error.writeErrors?.length || 0);
    throw error;
  }
};

export const notifyFeeUser = ({ checkout, kind, title, body }) => insertQuietly([{
  association: checkout.association, recipient: checkout.user, type: 'association_fee_konbini', title, body,
  relatedType: 'NeighborhoodAssociation', relatedId: checkout.association,
  deliveryKey: `association_fee_konbini:${checkout._id}:${kind}`
}]);

export const feeManagers = async associationId => {
  const now = new Date();
  const roles = await RoleDefinition.find({ association: associationId, active: true, permissions: 'association.manage' }).distinct('_id');
  if (!roles.length) return [];
  const users = await RoleAssignment.find({ association: associationId, role: { $in: roles }, startsAt: { $lte: now }, $or: [{ endsAt: null }, { endsAt: { $gte: now } }] }).distinct('user');
  return AssociationMembership.find({ association: associationId, status: 'active', user: { $in: users } }).distinct('user');
};

export const notifyFeeManagers = async ({ associationId, key, title, body }) => {
  const recipients = await feeManagers(associationId);
  return insertQuietly(recipients.map(recipient => ({
    association: associationId, recipient, type: 'association_fee_duplicate', title, body,
    relatedType: 'NeighborhoodAssociation', relatedId: associationId,
    deliveryKey: `association_fee_duplicate:${key}:${recipient}`
  })));
};
