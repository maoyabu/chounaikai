// システム管理者メニュー「町内会管理」: 町内会の一覧・詳細と、承認・非表示・再表示・完全削除。
// 承認などの処理そのものは既存の associationService を使う（ここでは集計と確認だけを足す）。
import mongoose from 'mongoose';
import { NeighborhoodAssociation } from '../models/neighborhoodAssociation.js';
import { AssociationMembership } from '../models/associationMembership.js';
import { RoleAssignment } from '../models/role.js';
import { DistrictGroup, Department } from '../models/organization.js';
import { Finance } from '../models/finance.js';
import { DriveConnection } from '../models/driveConnection.js';
import { AuditLog } from '../models/auditLog.js';
import { approveAssociation, hideAssociation, restoreAssociation, permanentlyDeleteAssociation } from './associationService.js';
import { roleIsActive } from './systemUserService.js';

const fail = (message, status = 400) => Object.assign(new Error(message), { status, expose: true });
const notFound = () => fail('町内会が見つかりません。画面を再読み込みしてください。', 404);
export const ASSOCIATION_STATUSES = { pending: '承認待ち', active: '公開中', inactive: '停止中', rejected: '却下', hidden: '非表示' };
export const associationStatus = association => association.deletedAt ? 'hidden' : association.status;
const personName = user => user ? (user.displayname || user.username || '') : '';
const toId = value => {
  if (!mongoose.isValidObjectId(value)) throw notFound();
  return new mongoose.Types.ObjectId(String(value));
};
const countBy = rows => new Map(rows.map(row => [String(row._id), row.count]));
const ERROR_MESSAGES = {
  applicant_must_be_non_system_admin: '申請者がシステム管理者になっているため承認できません。ユーザー管理で申請者の管理者権限を外してから承認してください。',
  association_not_pending: '承認待ちの町内会ではありません。画面を再読み込みしてください。',
  association_already_hidden: 'すでに非表示になっています。画面を再読み込みしてください。',
  association_not_hidden: '非表示になっていません。画面を再読み込みしてください。'
};
const friendly = error => {
  if (ERROR_MESSAGES[error.message]) return fail(ERROR_MESSAGES[error.message], error.status || 409);
  return error;
};

export const createSystemAssociationService = ({ db = () => mongoose.connection.db, now = () => new Date() } = {}) => {
  // 町内会管理者（association.manage の権限を持つ役職に今ついている人）
  const managersByAssociation = async (filter = {}) => {
    const at = now();
    const assignments = await RoleAssignment.find(filter).select('association user role startsAt endsAt')
      .populate({ path: 'role', select: 'name permissions active' }).populate('user', 'displayname username').lean();
    const map = new Map();
    for (const item of assignments) {
      if (!roleIsActive(item, at) || !item.role?.active || !item.role.permissions?.includes('association.manage')) continue;
      const key = String(item.association);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push({ id: String(item.user?._id || ''), name: personName(item.user) || '（削除されたユーザー）' });
    }
    return map;
  };

  const listAssociations = async ({ status = '', q = '' } = {}) => {
    const [associations, members, households, districts, managers] = await Promise.all([
      NeighborhoodAssociation.find({}).select('name status deletedAt serviceArea requestedBy createdAt updatedAt approvedAt').populate('requestedBy', 'displayname username').sort({ createdAt: -1 }).lean(),
      AssociationMembership.aggregate([{ $match: { status: 'active' } }, { $group: { _id: '$association', count: { $sum: 1 } } }]),
      // 住所・電話番号は使わないので、暗号化された項目は読まずに件数だけ数える
      db().collection('households').aggregate([{ $match: { active: { $ne: false }, deletedAt: { $exists: false } } }, { $group: { _id: '$association', count: { $sum: 1 } } }]).toArray(),
      DistrictGroup.aggregate([{ $match: { active: { $ne: false } } }, { $group: { _id: '$association', count: { $sum: 1 } } }]),
      managersByAssociation()
    ]);
    const memberCount = countBy(members), householdCount = countBy(households), districtCount = countBy(districts);
    const keyword = String(q || '').trim().toLowerCase().slice(0, 100);
    const rows = associations.map(item => ({
      id: String(item._id), name: item.name, status: associationStatus(item), serviceArea: item.serviceArea || '',
      requestedBy: personName(item.requestedBy), managers: managers.get(String(item._id)) || [],
      members: memberCount.get(String(item._id)) || 0, households: householdCount.get(String(item._id)) || 0, districts: districtCount.get(String(item._id)) || 0,
      createdAt: item.createdAt, updatedAt: item.updatedAt, approvedAt: item.approvedAt || null
    })).filter(row => (!status || row.status === status)
      && (!keyword || [row.name, row.serviceArea, row.requestedBy, ...row.managers.map(m => m.name)].some(value => String(value || '').toLowerCase().includes(keyword))));
    return { associations: rows, total: associations.length };
  };

  const load = async id => {
    const association = await NeighborhoodAssociation.findById(toId(id));
    if (!association) throw notFound();
    return association;
  };

  const associationDetail = async id => {
    const associationId = toId(id);
    const association = await NeighborhoodAssociation.findById(associationId)
      .populate('requestedBy', 'displayname username').populate('approvedBy', 'displayname username').populate('deletedBy', 'displayname username').lean();
    if (!association) throw notFound();
    const at = now();
    const [memberships, assignments, households, districts, departments, finances, drive, logs] = await Promise.all([
      AssociationMembership.find({ association: associationId }).populate('user', 'displayname username').select('user status createdAt').sort({ createdAt: 1 }).lean(),
      RoleAssignment.find({ association: associationId }).populate('role', 'name sortOrder').populate('user', 'displayname username').select('user role startsAt endsAt').lean(),
      db().collection('households').countDocuments({ association: associationId, active: { $ne: false }, deletedAt: { $exists: false } }),
      DistrictGroup.countDocuments({ association: associationId, active: { $ne: false } }),
      Department.countDocuments({ association: associationId, active: { $ne: false } }),
      association.group ? Finance.countDocuments({ group: association.group }) : 0,
      DriveConnection.findOne({ association: associationId }).select('connectedAt accountEmail').lean(),
      AuditLog.find({ association: associationId }).populate('actor', 'displayname username').sort({ createdAt: -1 }).limit(20).lean()
    ]);
    const statusCounts = memberships.reduce((acc, item) => { acc[item.status] = (acc[item.status] || 0) + 1; return acc; }, {});
    const officers = assignments.filter(item => roleIsActive(item, at))
      .sort((a, b) => (a.role?.sortOrder ?? 0) - (b.role?.sortOrder ?? 0) || String(a.role?.name).localeCompare(String(b.role?.name), 'ja'))
      .map(item => ({ role: item.role?.name || '（削除された役職）', name: personName(item.user) || '（削除されたユーザー）', userId: item.user?._id ? String(item.user._id) : null, since: item.startsAt }));
    return {
      id: String(association._id), name: association.name, status: associationStatus(association), serviceArea: association.serviceArea || '',
      requestedGroupName: association.requestedGroupName || '', requestedBy: { name: personName(association.requestedBy), id: association.requestedBy?._id ? String(association.requestedBy._id) : null },
      approvedBy: personName(association.approvedBy), approvedAt: association.approvedAt || null,
      deletedBy: personName(association.deletedBy), deletedAt: association.deletedAt || null,
      createdAt: association.createdAt, updatedAt: association.updatedAt,
      counts: { members: statusCounts.active || 0, pending: statusCounts.pending || 0, withdrawing: statusCounts.withdrawal_pending || 0, households, districts, departments, finances },
      officers,
      members: memberships.filter(item => item.status === 'active').map(item => ({ name: personName(item.user) || '（削除されたユーザー）', userId: item.user?._id ? String(item.user._id) : null, since: item.createdAt })),
      drive: { connected: Boolean(drive?.connectedAt), connectedAt: drive?.connectedAt || null, accountEmail: drive?.accountEmail || '' },
      logs: logs.map(item => ({ at: item.createdAt, action: item.action, actor: personName(item.actor) }))
    };
  };

  const approve = async (id, actor, requestMeta) => {
    const association = await load(id);
    try { await approveAssociation({ association, actor, requestMeta }); } catch (error) { throw friendly(error); }
    return { name: association.name };
  };
  const hide = async (id, actor, requestMeta) => {
    const association = await load(id);
    try { await hideAssociation({ association, actor, requestMeta }); } catch (error) { throw friendly(error); }
    return { name: association.name };
  };
  const restore = async (id, actor, requestMeta) => {
    const association = await load(id);
    try { await restoreAssociation({ association, actor, requestMeta }); } catch (error) { throw friendly(error); }
    return { name: association.name };
  };
  // 完全削除は元に戻せないので、町内会名の入力を求める（本人確認はルート側）
  const permanentlyDelete = async (id, confirmName) => {
    const association = await load(id);
    if (String(confirmName || '').trim() !== association.name) throw fail('確認のため、町内会名を正確に入力してください。');
    await permanentlyDeleteAssociation({ association });
    return { name: association.name };
  };

  return { listAssociations, associationDetail, approve, hide, restore, permanentlyDelete };
};
