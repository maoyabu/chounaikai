// システム管理者メニュー「ユーザー管理」: 一覧・詳細と、管理者による操作
//（パスワード再設定メール、強制ログアウト、多要素認証のリセット、管理者権限の変更、削除）。
import mongoose from 'mongoose';
import { User } from '../models/user.js';
import { AssociationMembership } from '../models/associationMembership.js';
import { RoleAssignment, RoleDefinition } from '../models/role.js';
import { NeighborhoodAssociation } from '../models/neighborhoodAssociation.js';
import { HouseholdMember } from '../models/organization.js';
import { ResidentRegistration } from '../models/residentRegistration.js';
import { MfaCredential, MfaEvent } from '../models/mfaCredential.js';
import { PasskeyAccount, PasskeyCredential } from '../models/passkey.js';
import { LineIdentity } from '../models/lineIdentity.js';
import { PushSubscription } from '../models/pushSubscription.js';
import { ApnsSubscription } from '../models/apnsSubscription.js';
import { AndroidFcmSubscription } from '../models/androidFcmSubscription.js';
import { Notification } from '../models/notification.js';
import { PasswordReset } from '../models/passwordReset.js';
import { AuditLog } from '../models/auditLog.js';
import { requestPasswordReset } from './passwordResetService.js';
import { SESSION_COLLECTION, SYSTEM_AUDIT_LOG } from './systemBackupService.js';

const fail = (message, status = 400) => Object.assign(new Error(message), { status, expose: true });
const notFound = () => fail('ユーザーが見つかりません。画面を再読み込みしてください。', 404);
export const USER_STATUSES = { active: '有効', unverified: 'メール未確認', withdrawn: '利用停止' };
export const MEMBERSHIP_LABELS = { pending: '参加申請中', active: '会員', withdrawal_pending: '退会手続き中', inactive: '退会済み', rejected: '申請却下' };

export const userStatus = user => user.unsubscribe_date ? 'withdrawn' : user.emailVerificationRequired && !user.emailVerifiedAt ? 'unverified' : 'active';
const createdAt = user => user.entry_date || (user._id?.getTimestamp ? user._id.getTimestamp() : null);
export const roleIsActive = (assignment, now = new Date()) => assignment.startsAt <= now && (!assignment.endsAt || assignment.endsAt >= now);
const toId = value => {
  if (!mongoose.isValidObjectId(value)) throw notFound();
  return new mongoose.Types.ObjectId(String(value));
};
const sessionFilter = userId => ({ session: { $regex: `"passport":\\{"user":"${String(userId)}"` } });

export const createSystemUserService = ({ sendResetMail = requestPasswordReset, db = () => mongoose.connection.db, now = () => new Date() } = {}) => {
  const listUsers = async ({ association = '', role = '', status = '', q = '' } = {}, actorId) => {
    const [users, memberships, assignments, associations, mfa, passkeys, lines] = await Promise.all([
      User.find({}).select('username displayname email isAdmin unsubscribe_date emailVerificationRequired emailVerifiedAt entry_date').sort({ _id: 1 }).lean(),
      AssociationMembership.find({}).select('association user status').lean(),
      RoleAssignment.find({}).select('association user role startsAt endsAt').populate('role', 'name').lean(),
      NeighborhoodAssociation.find({}).select('name status deletedAt').sort({ name: 1 }).lean(),
      MfaCredential.find({ enabledAt: { $ne: null } }).select('user').lean(),
      PasskeyCredential.aggregate([{ $group: { _id: '$user', count: { $sum: 1 } } }]),
      LineIdentity.find({}).select('user').lean()
    ]);
    const at = now();
    const associationName = new Map(associations.map(item => [String(item._id), item.name]));
    const byUser = new Map(users.map(user => [String(user._id), { memberships: [], roles: [] }]));
    for (const membership of memberships) byUser.get(String(membership.user))?.memberships.push(membership);
    for (const assignment of assignments) if (roleIsActive(assignment, at)) byUser.get(String(assignment.user))?.roles.push(assignment);
    const mfaUsers = new Set(mfa.map(item => String(item.user)));
    const passkeyCount = new Map(passkeys.map(item => [String(item._id), item.count]));
    const lineUsers = new Set(lines.map(item => String(item.user)));
    const keyword = String(q || '').trim().toLowerCase().slice(0, 100);
    const roleNames = [...new Set(assignments.filter(item => roleIsActive(item, at)).map(item => item.role?.name).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja'));

    const rows = users.map(user => {
      const links = byUser.get(String(user._id));
      const perAssociation = new Map();
      for (const membership of links.memberships) perAssociation.set(String(membership.association), { id: String(membership.association), name: associationName.get(String(membership.association)) || '（削除された町内会）', status: membership.status, roles: [] });
      for (const assignment of links.roles) {
        const key = String(assignment.association);
        if (!perAssociation.has(key)) perAssociation.set(key, { id: key, name: associationName.get(key) || '（削除された町内会）', status: null, roles: [] });
        if (assignment.role?.name) perAssociation.get(key).roles.push(assignment.role.name);
      }
      return {
        id: String(user._id), username: user.username, displayname: user.displayname || '', email: user.email, isAdmin: Boolean(user.isAdmin),
        status: userStatus(user), createdAt: createdAt(user), associations: [...perAssociation.values()],
        mfa: mfaUsers.has(String(user._id)), passkeys: passkeyCount.get(String(user._id)) || 0, line: lineUsers.has(String(user._id)),
        self: actorId ? String(user._id) === String(actorId) : false
      };
    }).filter(row => {
      if (status && row.status !== status) return false;
      if (association === 'none' && row.associations.some(item => item.status === 'active')) return false;
      if (association && association !== 'none' && !row.associations.some(item => item.id === association)) return false;
      if (role === 'admin' && !row.isAdmin) return false;
      if (role === 'none' && (row.isAdmin || row.associations.some(item => item.roles.length))) return false;
      if (role && !['admin', 'none'].includes(role) && !row.associations.some(item => item.roles.includes(role))) return false;
      if (keyword && ![row.username, row.displayname, row.email].some(value => String(value || '').toLowerCase().includes(keyword))) return false;
      return true;
    });
    return {
      users: rows,
      total: users.length,
      associations: associations.filter(item => !item.deletedAt).map(item => ({ id: String(item._id), name: item.name })),
      roles: roleNames
    };
  };

  const deletionBlockers = async userId => {
    const [membership, role, household, representative, requested] = await Promise.all([
      AssociationMembership.exists({ user: userId }), RoleAssignment.exists({ user: userId }),
      HouseholdMember.exists({ user: userId }), db().collection('households').findOne({ representative: userId }, { projection: { _id: 1 } }),
      NeighborhoodAssociation.exists({ requestedBy: userId })
    ]);
    return [
      membership && '町内会の会員・参加申請の記録があります（退会は町内会の退会手続きで行います）',
      role && '役職の記録があります',
      (household || representative) && '世帯の記録があります',
      requested && '町内会の作成申請の記録があります'
    ].filter(Boolean);
  };

  const userDetail = async (id, actorId) => {
    const userId = toId(id);
    const user = await User.findById(userId).select('username displayname email isAdmin unsubscribe_date emailVerificationRequired emailVerifiedAt entry_date update_date').lean();
    if (!user) throw notFound();
    const [memberships, assignments, memberOf, represented, credential, passkeys, line, sessions, associationLogs, systemLogs, blockers] = await Promise.all([
      AssociationMembership.find({ user: userId }).populate('association', 'name').sort({ createdAt: -1 }).lean(),
      RoleAssignment.find({ user: userId }).populate('association', 'name').populate('role', 'name').sort({ startsAt: -1 }).lean(),
      HouseholdMember.find({ user: userId }).populate('association', 'name').select('association household isRepresentative relationship startsAt endsAt').lean(),
      // 住所・電話番号は使わないので、暗号化された項目を読まずに世帯名だけ取る
      db().collection('households').find({ representative: userId }, { projection: { association: 1, displayName: 1, active: 1, deletedAt: 1 } }).toArray(),
      MfaCredential.findOne({ user: userId }).select('enabledAt').lean(),
      PasskeyCredential.find({ user: userId }).select('createdAt lastUsedAt').sort({ createdAt: -1 }).lean(),
      LineIdentity.findOne({ user: userId }).select('createdAt').lean(),
      db().collection(SESSION_COLLECTION).countDocuments({ ...sessionFilter(userId), expires: { $gt: now() } }),
      AuditLog.find({ $or: [{ actor: userId }, { targetId: userId }] }).populate('association', 'name').sort({ createdAt: -1 }).limit(20).lean(),
      db().collection(SYSTEM_AUDIT_LOG).find({ 'detail.userId': String(userId) }).sort({ at: -1 }).limit(20).toArray(),
      deletionBlockers(userId)
    ]);
    const at = now();
    const householdNames = new Map((await db().collection('households').find({ _id: { $in: memberOf.map(item => item.household) } }, { projection: { displayName: 1 } }).toArray()).map(item => [String(item._id), item.displayName]));
    const representedNames = new Map((await NeighborhoodAssociation.find({ _id: { $in: represented.map(item => item.association) } }).select('name').lean()).map(item => [String(item._id), item.name]));
    const households = [
      ...represented.map(item => ({ association: representedNames.get(String(item.association)) || '', household: item.displayName, kind: '代表者', current: item.active !== false && !item.deletedAt })),
      ...memberOf.filter(item => !represented.some(rep => String(rep._id) === String(item.household))).map(item => ({ association: item.association?.name || '', household: householdNames.get(String(item.household)) || '', kind: item.isRepresentative ? '代表者' : (item.relationship || '世帯員'), current: !item.endsAt || item.endsAt >= at }))
    ];
    const self = String(userId) === String(actorId);
    if (user.isAdmin) blockers.unshift('システム管理者です（先に管理者権限を外してください）');
    if (self) blockers.unshift('ご自身のアカウントは削除できません');
    return {
      id: String(user._id), username: user.username, displayname: user.displayname || '', email: user.email, isAdmin: Boolean(user.isAdmin),
      status: userStatus(user), createdAt: createdAt(user), updatedAt: user.update_date || null, emailVerifiedAt: user.emailVerifiedAt || null, withdrawnAt: user.unsubscribe_date || null, self,
      memberships: memberships.map(item => ({ association: item.association?.name || '（削除された町内会）', status: item.status, statusLabel: MEMBERSHIP_LABELS[item.status] || item.status, joinedBy: item.joinedBy, since: item.createdAt, updatedAt: item.updatedAt })),
      roles: assignments.map(item => ({ association: item.association?.name || '（削除された町内会）', role: item.role?.name || '（削除された役職）', startsAt: item.startsAt, endsAt: item.endsAt || null, current: roleIsActive(item, at) })),
      households,
      security: { mfaEnabledAt: credential?.enabledAt || null, passkeys: passkeys.length, lineLinkedAt: line?.createdAt || null, activeSessions: sessions },
      logs: [
        ...associationLogs.map(item => ({ at: item.createdAt, source: item.association?.name || '町内会', action: item.action, role: String(item.actor) === String(userId) ? '本人が操作' : '本人が対象' })),
        ...systemLogs.map(item => ({ at: item.at, source: 'システム管理', action: item.action, role: item.actorName ? `${item.actorName} が操作` : '' }))
      ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 20),
      deletion: { allowed: blockers.length === 0, reasons: blockers }
    };
  };

  const loadTarget = async (id, fields = 'username email isAdmin unsubscribe_date hash') => {
    const user = await User.findById(toId(id)).select(fields).lean();
    if (!user) throw notFound();
    return user;
  };

  const sendPasswordReset = async id => {
    const user = await loadTarget(id);
    if (user.unsubscribe_date) throw fail('利用停止中のユーザーには送信できません。');
    if (!user.hash) throw fail('このユーザーはパスワードを設定していません（LINE などでログインしています）。');
    try { await sendResetMail(user.email); }
    catch (error) {
      // メール未設定（mail_not_configured）や送信失敗は、画面に分かる言葉で返す
      console.error('パスワード再設定メールの送信に失敗:', error.code || error.message);
      throw fail(error.code === 'mail_not_configured' ? 'メールの送信設定がされていないため送信できません（SMTP の設定を確認してください）。' : '現在メールを送信できません。時間をおいて再度お試しください。', 503);
    }
    return { email: user.email };
  };

  const forceLogout = async (id, actorId) => {
    const user = await loadTarget(id);
    if (String(user._id) === String(actorId)) throw fail('ご自身は通常の「ログアウト」を使ってください。');
    const { deletedCount } = await db().collection(SESSION_COLLECTION).deleteMany(sessionFilter(user._id));
    return { sessions: deletedCount };
  };

  const resetMfa = async (id, actorId) => {
    const user = await loadTarget(id);
    if (String(user._id) === String(actorId)) throw fail('ご自身の多要素認証は「多要素認証の設定」から変更してください。');
    const { deletedCount } = await MfaCredential.deleteMany({ user: user._id });
    if (!deletedCount) throw fail('このユーザーは多要素認証を設定していません。');
    await MfaEvent.create({ user: user._id, action: 'reset_by_admin' });
    // 古い認証で続いているログインも終わらせる（次回ログイン時に認証アプリを登録し直す）
    const { deletedCount: sessions } = await db().collection(SESSION_COLLECTION).deleteMany(sessionFilter(user._id));
    return { sessions };
  };

  const setAdmin = async (id, makeAdmin, actorId) => {
    const user = await loadTarget(id, 'username isAdmin unsubscribe_date emailVerificationRequired emailVerifiedAt');
    if (String(user._id) === String(actorId)) throw fail('ご自身の管理者権限は変更できません。');
    if (makeAdmin) {
      if (user.isAdmin) throw fail('すでにシステム管理者です。');
      if (userStatus(user) !== 'active') throw fail('利用停止中やメール未確認のユーザーは管理者にできません。');
      await User.updateOne({ _id: user._id }, { $set: { isAdmin: true, update_date: now() } });
    } else {
      if (!user.isAdmin) throw fail('システム管理者ではありません。');
      const others = await User.countDocuments({ _id: { $ne: user._id }, isAdmin: true, unsubscribe_date: null });
      if (others < 1) throw fail('最後のシステム管理者の権限は外せません。');
      await User.updateOne({ _id: user._id }, { $set: { isAdmin: false, update_date: now() } });
    }
    return { isAdmin: Boolean(makeAdmin) };
  };

  const deleteUser = async (id, actorId) => {
    const user = await loadTarget(id);
    if (String(user._id) === String(actorId)) throw fail('ご自身のアカウントは削除できません。');
    if (user.isAdmin) throw fail('システム管理者は削除できません。先に管理者権限を外してください。');
    const blockers = await deletionBlockers(user._id);
    if (blockers.length) throw fail(`削除できません：${blockers.join('／')}`, 409);
    const userId = user._id;
    // ログイン・認証・通知まわりの、このユーザーだけのデータも一緒に消す
    await db().collection(SESSION_COLLECTION).deleteMany(sessionFilter(userId));
    await Promise.all([
      ResidentRegistration.deleteMany({ user: userId }), MfaCredential.deleteMany({ user: userId }), MfaEvent.deleteMany({ user: userId }),
      PasskeyAccount.deleteMany({ user: userId }), PasskeyCredential.deleteMany({ user: userId }), LineIdentity.deleteMany({ user: userId }),
      PushSubscription.deleteMany({ user: userId }), ApnsSubscription.deleteMany({ user: userId }), AndroidFcmSubscription.deleteMany({ user: userId }),
      Notification.deleteMany({ recipient: userId }), PasswordReset.deleteMany({ user: userId })
    ]);
    const { deletedCount } = await User.deleteOne({ _id: userId, isAdmin: { $ne: true } });
    if (!deletedCount) throw fail('削除できませんでした。画面を再読み込みしてください。', 409);
    return { username: user.username };
  };

  return { listUsers, userDetail, deletionBlockers, sendPasswordReset, forceLogout, resetMfa, setAdmin, deleteUser };
};
