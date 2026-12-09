import { parseDistrictMapUrl } from '../lib/districtMap.js';
import { dueDateEnd, feeEntryForYear, formatDueDate, parseAnnualFee, parseDueDate } from '../lib/associationFee.js';
import { currentFeeYear, notifyCollectionStarted } from '../services/feeCollectionService.js';
import { handleLocationLink } from './locationLinks.js';
import { loadMemberTags } from '../services/memberTagService.js';
import { parseHazardMapUrl } from '../lib/hazardMap.js';
import { optionalAssociationFeatures, parseAssociationFeatures, residentDisplayFeatures, parseResidentDisplay } from '../services/associationFeatureService.js';
import express from 'express';
import mongoose from 'mongoose';
import { requireLogin, requirePermission } from '../middleware/auth.js';
import { verifyCsrfToken } from '../middleware/csrf.js';
import { NeighborhoodAssociation } from '../models/neighborhoodAssociation.js';
import { AssociationMembership } from '../models/associationMembership.js';
import { Department, DistrictGroup, Household, HouseholdMember } from '../models/organization.js';
import { RoleAssignment, RoleDefinition } from '../models/role.js';
import { AnnualLeaderAssignment } from '../models/annualLeaderAssignment.js';
import { Notification } from '../models/notification.js';
import { NotificationSettings, notificationCategories, defaultNotificationChannel, reminderDayCategories, reminderDaysFor, reminderDaysValues, MAX_REMINDER_DAYS } from '../models/notificationSettings.js';
import { queueNotice, notifyDepartmentPlan } from '../services/notificationRecipients.js';
import { AnnualOfficer } from '../models/annualOfficer.js';
import { AnnualDepartmentPlan } from '../models/annualDepartmentPlan.js';
import { User } from '../models/user.js';
import { AuditLog } from '../models/auditLog.js';
import { AssociationGroupRequest } from '../models/associationGroup.js';
import { JoinApplication } from '../models/workflow.js';
import { decideJoinApplication } from '../services/householdParticipationService.js';
import { acceptSymbolImage, uploadPublicPhoto } from '../services/publicPageImageService.js';

export const managementRouter = express.Router();
managementRouter.use(requireLogin);

managementRouter.get('/:associationId/manage/notifications', requirePermission('association.manage'), async (req, res, next) => {
  try {
    const association = await NeighborhoodAssociation.findById(req.params.associationId).lean();
    if (!association) return res.sendStatus(404);
    const settings = await NotificationSettings.findOne({ association: association._id }).lean();
    res.render('notification-settings', notificationSettingsView(association, settings));
  } catch (error) { next(error); }
});
const notificationSettingsView = (association, settings, formError = null) => ({
  title: '通知設定', association, categories: notificationCategories, channels: settings?.channels || {}, defaultChannel: defaultNotificationChannel,
  reminderDayCategories, reminderDays: Object.fromEntries(Object.keys(reminderDayCategories).map(key => [key, reminderDaysFor(settings, key)])), maxReminderDays: MAX_REMINDER_DAYS, formError
});
managementRouter.post('/:associationId/manage/notifications', requirePermission('association.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const channels = Object.fromEntries(notificationCategories.map(([key]) => [key, { push: req.body[`${key}_push`] === 'on', email: req.body[`${key}_email`] === 'on' }]));
    const reminderDays = {};
    try { for (const key of Object.keys(reminderDayCategories)) { const days = reminderDaysValues(req.body, key); if (days) reminderDays[`reminderDays.${key}`] = days; } }
    catch (error) {
      if (error.status !== 400) throw error;
      const association = await NeighborhoodAssociation.findById(req.params.associationId).lean();
      if (!association) return res.sendStatus(404);
      return res.status(400).render('notification-settings', notificationSettingsView(association, { channels }, error.message));
    }
    await NotificationSettings.findOneAndUpdate({ association: req.params.associationId }, { $set: { channels, ...reminderDays } }, { upsert: true, runValidators: true });
    req.session.notice = '通知設定を保存しました。';
    res.redirect(`/associations/${req.params.associationId}/manage`);
  } catch (error) { next(error); }
});

const validId = (value) => mongoose.isValidObjectId(value);
const meta = (req) => ({ requestId: req.get('x-request-id'), ip: req.ip });
const redirectAnnualSettings = (res, associationId, fiscalYear) => res.redirect(`/associations/${associationId}/manage/annual?year=${fiscalYear}`);
const redirectBasicSettings = (res, associationId) => res.redirect(`/associations/${associationId}/manage/basic`);
const redirectRecordList = (req, res, fiscalYear, kind) => {
  const page = req.body.returnTo === kind ? kind : 'annual';
  return res.redirect(`/associations/${req.params.associationId}/manage${page ? `/${page}?year=${fiscalYear}` : ''}`);
};
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
// 年度設定の役員・班長フォームで起きた入力・競合エラーは、汎用エラーページ（本番では内容が伏せられ、入力も失われる）
// ではなく年度設定画面へ戻し、エラー内容と入力値を残したままダイアログを開き直す。
const annualFormFields = ['roleId', 'departmentId', 'districtId', 'groupId', 'districtGroupId', 'address', 'name', 'nameKana', 'phone', 'mobilePhone'];
const annualFormDuplicateMessages = {
  leader: '選択した地区・班には、この年度の班長がすでに登録されています。班長一覧から既存の班長を編集するか、別の地区・班を選択してください。',
  officer: 'この会員は、この年度の別の役員としてすでに登録されています。役員一覧を確認してください。'
};
const annualFormFailure = (req, res, next, error, { kind, fiscalYear, form, recordId }) => {
  const status = Number(error?.status) || (error?.code === 11000 ? 409 : 500);
  if (status >= 500 || !Number.isInteger(fiscalYear)) return next(error);
  const message = error?.code === 11000 ? annualFormDuplicateMessages[kind] : error.message;
  const lastValue = (value) => (Array.isArray(value) ? value.at(-1) : value);
  const values = Object.fromEntries(annualFormFields.map((field) => [field, lastValue(req.body?.[field])]).filter(([, value]) => typeof value === 'string').map(([field, value]) => [field, value.slice(0, 200)]));
  req.session.annualFormError = { message, kind, panel: kind === 'officer' ? 'officers' : 'leaders', form, recordId: recordId ? String(recordId) : undefined, values };
  return redirectAnnualSettings(res, req.params.associationId, fiscalYear);
};
const leaderFormFailure = (req, res, next, error, options) => annualFormFailure(req, res, next, error, { ...options, kind: 'leader' });
const officerFormFailure = (req, res, next, error, options) => annualFormFailure(req, res, next, error, { ...options, kind: 'officer' });
const recordFiscalYear = async (Model, req, recordId) => (mongoose.isValidObjectId(recordId) ? (await Model.findOne({ _id: recordId, association: req.params.associationId }).select('fiscalYear').lean().catch(() => null))?.fiscalYear : undefined);
const describeLocation = async (location) => {
  const ids = [location.district, location.group].filter(Boolean);
  const groups = await DistrictGroup.find({ _id: { $in: ids } }).select('name').lean();
  const name = (value) => groups.find((item) => String(item._id) === String(value))?.name || '';
  const district = name(location.district), group = name(location.group);
  return group ? (group.startsWith(district) ? group : `${district} ${group}`) : district || '選択した地区・班';
};
const ensureLeaderLocationAvailable = async ({ associationId, fiscalYear, location, exceptId }) => {
  const filter = { association: associationId, fiscalYear, districtGroup: location.districtGroup, ...(exceptId ? { _id: { $ne: exceptId } } : {}) };
  if (!await AnnualLeaderAssignment.exists(filter)) return;
  const existing = await AnnualLeaderAssignment.findOne(filter).populate('representative', 'displayname username').lean();
  const who = existing?.name || existing?.representative?.displayname || existing?.representative?.username || '氏名未登録の班長';
  throw fail(`${fiscalYear}年度の「${await describeLocation(location)}」には、すでに${who}さんが班長として登録されています。班長一覧から既存の班長を編集・削除するか、別の地区・班を選択してください。`, 409);
};
const resolveAnnualLocation = async ({ associationId, districtId, groupId, districtGroupId }) => {
  const legacyId = groupId || districtGroupId;
  if (!validId(legacyId)) return null;
  const selected = await DistrictGroup.findOne({ _id: legacyId, association: associationId, active: true });
  if (!selected) return null;
  if (groupId && selected.parentDistrict) {
    if (districtId && String(selected.parentDistrict) !== String(districtId)) return null;
    const district = await DistrictGroup.findOne({ _id: selected.parentDistrict, association: associationId, active: true });
    return district ? { district: district._id, group: selected._id, districtGroup: selected._id } : null;
  }
  if (selected.parentDistrict) {
    const district = await DistrictGroup.findOne({ _id: selected.parentDistrict, association: associationId, active: true });
    return district ? { district: district._id, group: selected._id, districtGroup: selected._id } : null;
  }
  return { district: selected._id, group: null, districtGroup: selected._id };
};

const audit = ({ association, actor, action, targetType, targetId, before, after, req }) => AuditLog.create({
  association, actor, action, targetType, targetId, before, after, ...meta(req)
});

managementRouter.get('/:associationId/manage', requirePermission('association.manage'), async (req, res, next) => {
  try {
    const now = new Date(), fiscalYear = now.getMonth() < 3 ? now.getFullYear() - 1 : now.getFullYear();
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) return res.status(404).render('error', { title: '町内会が見つかりません', message: '公開中の町内会を確認できませんでした。' });
    const [pendingApplicationCount, pendingGroupRequestCount] = await Promise.all([
      JoinApplication.countDocuments({ association: association._id, status: 'pending' }),
      AssociationGroupRequest.countDocuments({ association: association._id, status: 'pending' })
    ]);
    return res.render('association-manage', { title: `${association.name} 管理`, association, fiscalYear, pendingApplicationCount, pendingGroupRequestCount });
  } catch (error) { return next(error); }
});

managementRouter.get('/:associationId/manage/managers', requirePermission('role.manage'), async (req, res, next) => {
  try {
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) throw fail('町内会を確認できません。', 404);
    const [members, managerAssignments] = await Promise.all([
      AssociationMembership.find({ association: association._id, status: 'active' }).populate('user', 'displayname username email avatar').populate('districtGroup', 'name').sort({ startedAt: 1 }).lean(),
      RoleAssignment.find({ association: association._id, startsAt: { $lte: new Date() }, $or: [{ endsAt: null }, { endsAt: { $exists: false } }, { endsAt: { $gte: new Date() } }] }).populate({ path: 'role', match: { active: true, permissions: 'association.manage' }, select: 'name permissions' }).lean()
    ]);
    const managerIds = new Set(managerAssignments.filter((item) => item.role).map((item) => String(item.user)));
    return res.render('association-managers', { title: `${association.name} 町内会管理者`, association, members: members.filter((item) => item.user).map((item) => ({ ...item, isAssociationManager: managerIds.has(String(item.user._id)) })) });
  } catch (error) { return next(error); }
});

managementRouter.get('/:associationId/manage/applications', requirePermission('association.manage'), async (req, res, next) => {
  try {
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) throw fail('町内会を確認できません。', 404);
    const applications = await JoinApplication.find({ association: association._id, status: { $in: ['pending', 'awaiting_household'] } }).populate('applicant', 'displayname username email').populate('invitedBy', 'displayname username email').populate('districtGroup', 'name').populate({ path: 'household', populate: { path: 'representative', select: 'displayname username email' } }).sort({ source: 1, createdAt: 1 }).lean();
    return res.render('association-applications', { title: `${association.name} 参加申請`, association, applications });
  } catch (error) { return next(error); }
});

for (const decision of ['approve', 'reject']) managementRouter.post('/:associationId/manage/applications/:applicationId/' + decision, requirePermission('association.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    if (!validId(req.params.applicationId)) throw fail('参加申請を確認してください。');
    const application = await JoinApplication.findOne({ _id: req.params.applicationId, association: req.params.associationId, status: decision === 'approve' ? { $in: ['pending', 'awaiting_household'] } : 'pending' });
    if (!application) throw fail('承認できる参加申請がありません。', 409);
    await decideJoinApplication({ application, actor: req.user, approve: decision === 'approve', rejectionReason: req.body.rejectionReason, managerOverride: true });
    req.session.notice = decision === 'approve' ? '参加申請を承認しました。' : '参加申請を拒否しました。';
    return res.redirect(`/associations/${req.params.associationId}/manage/applications`);
  } catch (error) { return next(error); }
});

managementRouter.get('/:associationId/manage/basic', requirePermission('association.manage'), async (req, res, next) => {
  try {
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) throw fail('町内会を確認できません。', 404);
    const [roles, departments, districts, childGroups] = await Promise.all([
      RoleDefinition.find({ association: association._id, name: { $ne: '町内会管理者' } }).sort({ sortOrder: 1, name: 1 }).lean(),
      Department.find({ association: association._id }).sort({ sortOrder: 1, name: 1 }).lean(),
      DistrictGroup.find({ association: association._id, parentDistrict: { $exists: false } }).sort({ sortOrder: 1, createdAt: 1, name: 1 }).lean(),
      DistrictGroup.find({ association: association._id, parentDistrict: { $exists: true } }).sort({ sortOrder: 1, createdAt: 1, name: 1 }).lean()
    ]);
    const districtGroups = districts.map((district) => ({ ...district, groups: childGroups.filter((group) => String(group.parentDistrict) === String(district._id)) }));
    return res.render('association-basic-settings', { title: `${association.name} 基本設定`, association, roles, departments, districtGroups, optionalAssociationFeatures, residentDisplayFeatures });
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/features', requirePermission('association.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } });
    if (!association) throw fail('町内会を確認できません。', 404);
    const before = { optionalFeatures: association.optionalFeatures?.toObject?.() || association.optionalFeatures || {}, residentDisplay: association.residentDisplay?.toObject?.() || association.residentDisplay || {} };
    const after = parseAssociationFeatures(req.body);
    association.optionalFeatures = after;
    association.residentDisplay = parseResidentDisplay(req.body);
    await association.save();
    await audit({ association: association._id, actor: req.user._id, action: 'association.features.updated', targetType: 'NeighborhoodAssociation', targetId: association._id, before, after: { optionalFeatures: after, residentDisplay: association.residentDisplay }, req });
    req.session.notice = '利用する機能を保存しました。';
    return redirectBasicSettings(res, association._id);
  } catch (error) { return next(error); }
});

managementRouter.get('/:associationId/manage/annual', requirePermission('association.manage'), async (req, res, next) => {
  try {
    const now = new Date(), defaultYear = now.getMonth() < 3 ? now.getFullYear() - 1 : now.getFullYear();
    const fiscalYear = Number(req.query.year || defaultYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200) throw fail('年度を確認してください。');
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) throw fail('町内会を確認できません。', 404);
    const [memberships, officers, roles, departments, districtGroups, leaderAssignments, departmentPlans] = await Promise.all([
      AssociationMembership.find({ association: association._id, status: 'active', household: { $exists: true } }).populate('user', 'displayname username email avatar').populate('districtGroup', 'name').populate('household', 'displayName address representative').sort({ startedAt: 1 }).lean(),
      AnnualOfficer.find({ association: association._id, fiscalYear, cancelledAt: null }).populate('user', 'displayname username email').populate('role', 'name').populate('department', 'name').populate('districtGroup', 'name parentDistrict').populate('district', 'name').populate('group', 'name parentDistrict').sort({ createdAt: 1 }).lean(),
      RoleDefinition.find({ association: association._id, active: true, name: { $ne: '町内会管理者' } }).sort({ sortOrder: 1, name: 1 }).lean(), Department.find({ association: association._id, active: true }).sort({ sortOrder: 1, name: 1 }).lean(), DistrictGroup.find({ association: association._id, active: true, parentDistrict: { $exists: false } }).sort({ sortOrder: 1, createdAt: 1, name: 1 }).lean(),
      AnnualLeaderAssignment.find({ association: association._id, fiscalYear, cancelledAt: null }).populate('districtGroup', 'name parentDistrict').populate('district', 'name').populate('group', 'name parentDistrict').populate('representative', 'displayname username email').sort({ createdAt: 1 }).lean(),
      AnnualDepartmentPlan.find({ association: association._id, fiscalYear }).populate('department', 'name').sort({ 'department.sortOrder': 1, createdAt: 1 }).lean()
    ]);
    const candidateUserIds = memberships.map((membership) => membership.user?._id).filter(Boolean);
    const permanentAssignments = candidateUserIds.length ? await RoleAssignment.find({ association: association._id, user: { $in: candidateUserIds }, startsAt: { $lte: now }, $or: [{ endsAt: null }, { endsAt: { $exists: false } }, { endsAt: { $gte: now } }] }).populate({ path: 'role', match: { active: true }, select: 'name permissions' }).populate('department', 'name').lean() : [];
    const representativeProfiles = await HouseholdMember.find({ association: association._id, household: { $in: memberships.map((item) => item.household?._id).filter(Boolean) }, isRepresentative: true }).lean();
    const profilesByHousehold = new Map(representativeProfiles.map((profile) => [String(profile.household), profile]));
    const officersByUser = new Map(officers.map((officer) => [String(officer.user?._id || officer.user), officer]));
    const leadersByUser = new Map(leaderAssignments.map((assignment) => [String(assignment.representative?._id || assignment.representative), assignment]));
    const permanentByUser = permanentAssignments.reduce((result, assignment) => ((result[String(assignment.user)] ||= []).push(assignment), result), {});
    const householdRepresentatives = memberships.filter((item) => item.user && item.household && String(item.household.representative) === String(item.user._id)).map((membership) => {
      const officer = officersByUser.get(String(membership.user._id)), leaderAssignment = leadersByUser.get(String(membership.user._id));
      const attributeTags = [];
      (permanentByUser[String(membership.user._id)] || []).forEach((assignment) => {
        if (assignment.role?.permissions?.includes('association.manage')) attributeTags.push('町内会管理者');
      });
      if (officer) { attributeTags.push('役員'); if (officer.role?.name) attributeTags.push(officer.role.name); if (officer.department?.name) attributeTags.push(officer.department.name); }
      if (leaderAssignment) attributeTags.push('班長');
      if (!attributeTags.length) attributeTags.push('メンバー');
      return { ...membership, residentProfile: profilesByHousehold.get(String(membership.household._id)), officer, leaderAssignment, attributeTags: [...new Set(attributeTags)] };
    });
    const officerCandidates = memberships.filter((item) => item.user).map((item) => ({ _id: item.user._id, name: item.user.displayname || item.user.username, email: item.user.email || '', districtGroup: item.districtGroup }));
    const leaderCandidates = officerCandidates;
    const leaderRecords = await AnnualLeaderAssignment.find({ association: association._id, fiscalYear, cancelledAt: null }).populate('districtGroup', 'name parentDistrict').populate('district', 'name').populate('group', 'name parentDistrict').populate('representative', 'displayname username email').sort({ createdAt: 1 }).lean();
    const leaderChildren = await DistrictGroup.find({ association: association._id, parentDistrict: { $exists: true }, active: true }).sort({ sortOrder: 1, createdAt: 1, name: 1 }).lean();
    const leaderDistricts = districtGroups.map((district) => ({ ...district, groups: leaderChildren.filter((group) => String(group.parentDistrict) === String(district._id)) }));
    const annualFormError = req.session?.annualFormError || null;
    if (req.session) delete req.session.annualFormError;
    return res.render('association-annual-settings', { title: `${association.name}年度設定`, annualFormError, association, fiscalYear, memberships, householdRepresentatives, officers, officerRecords: officers, officerCandidates, leaderRecords, leaderCandidates, leaderDistricts, roles, departments, districtGroups, leaderAssignments, departmentPlans });
  } catch (error) { return next(error); }
});

managementRouter.get('/:associationId/manage/officers', requirePermission('association.manage'), async (req, res, next) => {
  try {
    const now = new Date(), defaultYear = now.getMonth() < 3 ? now.getFullYear() - 1 : now.getFullYear();
    const fiscalYear = Number(req.query.year || defaultYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200) throw fail('年度を確認してください。');
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) throw fail('町内会を確認できません。', 404);
    const [officers, roles, departments, districtGroups] = await Promise.all([
      AnnualOfficer.find({ association: association._id, fiscalYear, cancelledAt: null }).populate('user', 'displayname username email avatar').populate('role', 'name').populate('department', 'name').populate('districtGroup', 'name').sort({ createdAt: 1 }).lean(),
      RoleDefinition.find({ association: association._id, active: true, name: { $ne: '町内会管理者' } }).sort({ sortOrder: 1, name: 1 }).lean(),
      Department.find({ association: association._id, active: true }).sort({ sortOrder: 1, name: 1 }).lean(),
      DistrictGroup.find({ association: association._id, active: true, parentDistrict: { $exists: false } }).sort({ sortOrder: 1, createdAt: 1, name: 1 }).lean()
    ]);
    const memberships = await AssociationMembership.find({ association: association._id, user: { $in: officers.map((item) => item.user?._id).filter(Boolean) }, status: 'active' }).populate('household', 'displayName address').populate('districtGroup', 'name').lean();
    const membershipByUser = new Map(memberships.map((membership) => [String(membership.user), membership]));
    return res.render('association-officers', { title: `${fiscalYear}年度の役員一覧`, association, fiscalYear, roles, departments, districtGroups, officers: officers.map((officer) => ({ ...officer, membership: membershipByUser.get(String(officer.user?._id)) })) });
  } catch (error) { return next(error); }
});

managementRouter.get('/:associationId/manage/leaders', requirePermission('association.manage'), async (req, res, next) => {
  try {
    const now = new Date(), defaultYear = now.getMonth() < 3 ? now.getFullYear() - 1 : now.getFullYear();
    const fiscalYear = Number(req.query.year || defaultYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200) throw fail('年度を確認してください。');
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) throw fail('町内会を確認できません。', 404);
    const leaders = await AnnualLeaderAssignment.find({ association: association._id, fiscalYear, cancelledAt: null })
      .populate('representative', 'displayname username email avatar')
      .populate('districtGroup', 'name parentDistrict')
      .populate('district', 'name')
      .populate('group', 'name parentDistrict')
      .populate('household', 'displayName address')
      .sort({ createdAt: 1 }).lean();
    const [memberships, districtGroups] = await Promise.all([
      AssociationMembership.find({ association: association._id, user: { $in: leaders.map((item) => item.representative?._id).filter(Boolean) }, status: 'active' }).populate('districtGroup', 'name').lean(),
      DistrictGroup.find({ association: association._id, active: true, parentDistrict: { $exists: false } }).sort({ sortOrder: 1, createdAt: 1, name: 1 }).lean()
    ]);
    const membershipByUser = new Map(memberships.map((membership) => [String(membership.user), membership]));
    return res.render('association-leaders', { title: `${fiscalYear}年度の班長一覧`, association, fiscalYear, districtGroups, leaders: leaders.map((leader) => ({ ...leader, membership: membershipByUser.get(String(leader.representative?._id)) })) });
  } catch (error) { return next(error); }
});

managementRouter.get('/:associationId/manage/members', requirePermission('association.manage'), async (req, res, next) => {
  try {
    const now = new Date(), fiscalYear = now.getMonth() < 3 ? now.getFullYear() - 1 : now.getFullYear();
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) throw fail('町内会を確認できません。', 404);
    const memberships = await AssociationMembership.find({ association: association._id, status: 'active' }).populate('user', 'displayname username email avatar').populate('districtGroup', 'name parentDistrict').populate('household', 'displayName address').sort({ startedAt: 1 }).lean();
    const userIds = memberships.map((item) => item.user?._id).filter(Boolean);
    const [officers, leaders, managerAssignments, districtGroups, roles, departments, districtChildren] = await Promise.all([
      AnnualOfficer.find({ association: association._id, fiscalYear, user: { $in: userIds }, cancelledAt: null }).populate('role', 'name').populate('department', 'name').lean(),
      AnnualLeaderAssignment.find({ association: association._id, fiscalYear, representative: { $in: userIds }, cancelledAt: null }).select('representative').lean(),
      RoleAssignment.find({ association: association._id, user: { $in: userIds }, startsAt: { $lte: now }, $or: [{ endsAt: null }, { endsAt: { $exists: false } }, { endsAt: { $gte: now } }] }).populate({ path: 'role', match: { active: true, permissions: 'association.manage' }, select: 'name' }).lean(),
      DistrictGroup.find({ association: association._id, active: true, parentDistrict: { $exists: false } }).sort({ sortOrder: 1, createdAt: 1, name: 1 }).lean(),
      RoleDefinition.find({ association: association._id, active: true, name: { $ne: '町内会管理者' } }).sort({ sortOrder: 1, name: 1 }).lean(),
      Department.find({ association: association._id, active: true }).sort({ sortOrder: 1, name: 1 }).lean()
      ,DistrictGroup.find({ association: association._id, active: true, parentDistrict: { $exists: true } }).sort({ sortOrder: 1, createdAt: 1, name: 1 }).lean()
    ]);
    const locationOptions = districtGroups.flatMap((district) => [{ ...district, label: district.name }, ...districtChildren.filter((group) => String(group.parentDistrict) === String(district._id)).map((group) => ({ ...group, label: `${district.name} ${group.name.replace(district.name, '')}` }))]);
    const officerByUser = new Map(officers.map((item) => [String(item.user), item]));
    const leaderUserIds = new Set(leaders.map((item) => String(item.representative)));
    const managerUserIds = new Set(managerAssignments.filter((item) => item.role).map((item) => String(item.user)));
    const memberTags = await loadMemberTags(association._id);
    const members = memberships.filter((item) => item.user).map((membership) => ({ ...membership, isLedgerLinked: memberTags.isLinked(membership.user._id, membership.household), officer: officerByUser.get(String(membership.user._id)), isLeader: leaderUserIds.has(String(membership.user._id)), isAssociationManager: managerUserIds.has(String(membership.user._id)) }));
    return res.render('association-members', { title: `${association.name}住人一覧`, association, fiscalYear, members, districtGroups, locationOptions, roles, departments });
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/members/:membershipId/update', requirePermission('association.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const membership = await AssociationMembership.findOne({ _id: req.params.membershipId, association: req.params.associationId, status: 'active' }).populate('household');
    if (!membership) throw fail('住人情報を確認できません。', 404);
    const districtGroup = await DistrictGroup.findOne({ _id: req.body.districtGroupId, association: req.params.associationId, active: true });
    if (!districtGroup) throw fail('地区・班を確認できません。');
    const name = String(req.body.name || '').trim(), email = String(req.body.email || '').trim().toLowerCase();
    if (!name || !email) throw fail('氏名とメールアドレスを入力してください。');
    await User.updateOne({ _id: membership.user }, { $set: { displayname: name, email } });
    membership.districtGroup = districtGroup._id; await membership.save();
    if (membership.household) {
      membership.household.address = { postalCode: String(req.body.postalCode || '').trim(), street: String(req.body.address || '').trim(), building: String(req.body.building || '').trim() };
      membership.household.phone = String(req.body.phone || '').trim(); membership.household.email = email; membership.household.districtGroup = districtGroup._id; await membership.household.save();
    }
    req.session.notice = '住人情報を更新しました。'; return res.redirect(`/associations/${req.params.associationId}/manage/members`);
  } catch (error) { return next(error); }
});

managementRouter.get('/:associationId/manage/order', requirePermission('association.manage'), async (req, res, next) => {
  try {
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) throw fail('町内会を確認できません。', 404);
    const [roles, departments, districtGroups] = await Promise.all([
      RoleDefinition.find({ association: association._id, name: { $ne: '町内会管理者' } }).sort({ sortOrder: 1, name: 1 }).lean(),
      Department.find({ association: association._id }).sort({ sortOrder: 1, name: 1 }).lean(),
      DistrictGroup.find({ association: association._id, parentDistrict: { $exists: false } }).sort({ sortOrder: 1, createdAt: 1, name: 1 }).lean()
    ]);
    return res.render('association-order-settings', { title: '並び順設定', association, roles, departments, districtGroups, optionalAssociationFeatures });
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/members/:userId/manager', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    if (!validId(req.params.userId)) throw fail('住人を確認できません。');
    const membership = await AssociationMembership.findOne({ association: req.params.associationId, user: req.params.userId, status: 'active' });
    if (!membership) throw fail('参加中の住人を確認できません。', 404);
    const role = await RoleDefinition.findOne({ association: req.params.associationId, name: '町内会管理者', active: true, permissions: 'association.manage' });
    if (!role) throw fail('町内会管理者の役職を確認できません。', 409);
    const now = new Date();
    const filter = { association: req.params.associationId, role: role._id, startsAt: { $lte: now }, $or: [{ endsAt: null }, { endsAt: { $exists: false } }, { endsAt: { $gte: now } }] };
    const existing = await RoleAssignment.findOne({ ...filter, user: req.params.userId });
    if (req.body.action === 'remove') {
      if (!existing) throw fail('この住人は町内会管理者ではありません。');
      if (await RoleAssignment.countDocuments(filter) <= 1) throw fail('町内会管理者は最低1人必要です。');
      await RoleAssignment.updateOne({ _id: existing._id }, { $set: { endsAt: new Date(now.getTime() - 1) } });
      req.session.notice = String(req.user._id) === String(req.params.userId) ? '町内会管理者から外れました。' : '町内会管理者を解除しました。';
    } else {
      if (!existing) await RoleAssignment.create({ association: req.params.associationId, user: req.params.userId, role: role._id, startsAt: now });
      req.session.notice = '町内会管理者を追加しました。';
    }
    return res.redirect(`/associations/${req.params.associationId}/manage`);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/name', requirePermission('association.manage'), acceptSymbolImage, verifyCsrfToken, async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim(); if (!name) throw fail('町内会名を入力してください。');
    const districtMapUrl = parseDistrictMapUrl(req.body.districtMapUrl);
    const hazardMapUrl = parseHazardMapUrl(req.body.hazardMapUrl);
    const association = await NeighborhoodAssociation.findById(req.params.associationId); if (!association) throw fail('町内会を確認できません。', 404);
    association.districtMapUrl = districtMapUrl;
    association.hazardMapUrl = hazardMapUrl;
    const before = { name: association.name }; association.name = name;
    association.address = { postalCode: String(req.body.postalCode || '').replace(/[^0-9]/g, ''), prefecture: String(req.body.prefecture || '').trim(), city: String(req.body.city || '').trim(), street: String(req.body.street || '').trim() };
    association.serviceArea = String(req.body.serviceArea || '').trim(); association.introduction = String(req.body.introduction || '').trim();
    association.contact = { name: String(req.body.contactName || '').trim(), email: String(req.body.contactEmail || '').trim(), phone: String(req.body.contactPhone || '').trim() };
    association.socialLinks = { instagram: String(req.body.instagram || '').trim(), x: String(req.body.x || '').trim(), youtube: String(req.body.youtube || '').trim() };
    if (req.file) association.symbolImage = await uploadPublicPhoto(req.file, association._id, 'symbol');
    await association.save();
    await audit({ association: association._id, actor: req.user._id, action: 'association.name.updated', targetType: 'NeighborhoodAssociation', targetId: association._id, before, after: { name }, req });
    req.session.notice = '町内会名を更新しました。'; return redirectBasicSettings(res, association._id);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/symbol', requirePermission('association.manage'), acceptSymbolImage, verifyCsrfToken, async (req, res, next) => {
  try {
    const association = await NeighborhoodAssociation.findById(req.params.associationId);
    if (!association) throw fail('町内会を確認できません。', 404);
    if (req.file) association.symbolImage = await uploadPublicPhoto(req.file, association._id, 'symbol');
    await association.save(); req.session.notice = 'シンボル画像を更新しました。'; return redirectBasicSettings(res, association._id);
  } catch (error) { return next(error); }
});

const organizationRoutes = [
  { path: 'departments', Model: Department, label: '部', refs: () => [RoleAssignment, AnnualOfficer] },
  { path: 'district-groups', Model: DistrictGroup, label: '班', refs: () => [RoleAssignment, AssociationMembership, Household, AnnualLeaderAssignment] }
];

const orderTypes = {
  roles: { Model: RoleDefinition, label: '役職', extraFilter: { name: { $ne: '町内会管理者' } } },
  departments: { Model: Department, label: '部会', extraFilter: {} },
  // 基本設定の並び替え対象は地区のみ。配下の班は地区内で管理する。
  'district-groups': { Model: DistrictGroup, label: '地区', extraFilter: { parentDistrict: { $exists: false } } }
};

// 地区の配下に作成する班。班名は既存機能との互換性のため「地区名＋班名」で保存する。
managementRouter.post('/:associationId/manage/district-groups/:districtId/groups', requirePermission('organization.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const district = await DistrictGroup.findOne({ _id: req.params.districtId, association: req.params.associationId, parentDistrict: { $exists: false } });
    const childName = String(req.body.name || '').trim();
    if (!district || !childName) throw fail('地区または班名を確認できません。');
    const last = await DistrictGroup.findOne({ association: req.params.associationId, parentDistrict: district._id }).sort({ sortOrder: -1 });
    const item = await DistrictGroup.create({ association: district.association, parentDistrict: district._id, name: `${district.name}${childName}`, sortOrder: (last?.sortOrder ?? -1) + 1 });
    await audit({ association: district.association, actor: req.user._id, action: 'organization.district-groups.child.created', targetType: 'DistrictGroup', targetId: item._id, after: { district: district._id, name: item.name }, req });
    req.session.notice = '班を作成しました。'; return redirectBasicSettings(res, req.params.associationId);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/district-groups/:districtId/groups/:itemId/update', requirePermission('organization.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const item = await DistrictGroup.findOne({ _id: req.params.itemId, association: req.params.associationId, parentDistrict: req.params.districtId });
    const district = await DistrictGroup.findOne({ _id: req.params.districtId, association: req.params.associationId, parentDistrict: { $exists: false } });
    const childName = String(req.body.name || '').trim();
    if (!item || !district || !childName) throw fail('班を確認できません。', 404);
    const before = { name: item.name }; item.name = `${district.name}${childName}`; await item.save();
    await audit({ association: district.association, actor: req.user._id, action: 'organization.district-groups.child.updated', targetType: 'DistrictGroup', targetId: item._id, before, after: { name: item.name }, req });
    req.session.notice = '班名を更新しました。'; return redirectBasicSettings(res, req.params.associationId);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/district-groups/:districtId/groups/:itemId/delete', requirePermission('organization.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const item = await DistrictGroup.findOne({ _id: req.params.itemId, association: req.params.associationId, parentDistrict: req.params.districtId });
    if (!item) throw fail('班を確認できません。', 404);
    for (const RefModel of [RoleAssignment, AssociationMembership, Household, AnnualLeaderAssignment]) if (await RefModel.exists({ association: req.params.associationId, districtGroup: item._id })) throw fail('使用中の班は削除できません。', 409);
    await item.deleteOne(); req.session.notice = '班を削除しました。'; return redirectBasicSettings(res, req.params.associationId);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/order/:type', requirePermission('association.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const config = orderTypes[req.params.type];
    const order = Array.isArray(req.body.order) ? req.body.order.map(String) : [];
    if (!config || !order.length || order.some((id) => !validId(id)) || new Set(order).size !== order.length) throw fail('並び順データを確認してください。');
    const filter = { association: req.params.associationId, ...config.extraFilter };
    const existingIds = (await config.Model.find(filter).select('_id').lean()).map((item) => String(item._id));
    if (existingIds.length !== order.length || existingIds.some((id) => !order.includes(id))) throw fail('項目が更新されています。画面を再読み込みしてください。', 409);
    const updates = await Promise.all(order.map((id, sortOrder) => config.Model.updateOne(
      { _id: id, association: req.params.associationId, ...config.extraFilter },
      { $set: { sortOrder } },
      { runValidators: true }
    )));
    if (updates.some((result) => result.matchedCount !== 1)) throw fail('並び順を保存できませんでした。画面を再読み込みしてください。', 409);
    const savedOrder = (await config.Model.find(filter).sort({ sortOrder: 1, name: 1 }).select('_id').lean()).map((item) => String(item._id));
    if (savedOrder.some((id, index) => id !== order[index])) throw fail('保存後の並び順を確認できませんでした。', 409);
    await audit({ association: req.params.associationId, actor: req.user._id, action: `${req.params.type}.reordered`, targetType: config.Model.modelName, targetId: order[0], after: { order }, req });
    return res.json({ ok: true, order: savedOrder });
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/order/:type/move', requirePermission('association.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const config = orderTypes[req.params.type];
    const direction = req.body.direction;
    const itemId = req.body.itemId;
    if (!config || !validId(itemId) || !['up', 'down'].includes(direction)) throw fail('移動する行と方向を選択してください。');
    const filter = { association: req.params.associationId, ...config.extraFilter };
    const items = await config.Model.find(filter).sort({ sortOrder: 1, name: 1 });
    const index = items.findIndex((item) => String(item._id) === itemId);
    const targetIndex = index + (direction === 'up' ? -1 : 1);
    if (index < 0) throw fail(`${config.label}を確認できません。`, 404);
    if (targetIndex >= 0 && targetIndex < items.length) [items[index], items[targetIndex]] = [items[targetIndex], items[index]];
    if (items.length) await config.Model.bulkWrite(items.map((item, sortOrder) => ({ updateOne: { filter: { _id: item._id, association: req.params.associationId }, update: { $set: { sortOrder } } } })));
    await audit({ association: req.params.associationId, actor: req.user._id, action: `${req.params.type}.reordered`, targetType: config.Model.modelName, targetId: items[targetIndex]?._id || items[index]._id, after: { direction }, req });
    req.session.notice = `${config.label}の並び順を更新しました。`;
    return res.redirect(`/associations/${req.params.associationId}/manage/basic`);
  } catch (error) { return next(error); }
});

for (const config of organizationRoutes) {
  managementRouter.post(`/:associationId/manage/${config.path}`, requirePermission('organization.manage'), verifyCsrfToken, async (req, res, next) => {
    try {
      const name = String(req.body.name || '').trim();
      if (!name) throw fail(`${config.label}名を入力してください。`);
      const last = await config.Model.findOne({ association: req.params.associationId }).sort({ sortOrder: -1 });
      const item = await config.Model.create({ association: req.params.associationId, name, sortOrder: (last?.sortOrder ?? -1) + 1 });
      await audit({ association: req.params.associationId, actor: req.user._id, action: `organization.${config.path}.created`, targetType: config.Model.modelName, targetId: item._id, after: { name }, req });
      req.session.notice = `${config.label}を作成しました。`;
      return redirectBasicSettings(res, req.params.associationId);
    } catch (error) { return next(error); }
  });
  managementRouter.post(`/:associationId/manage/${config.path}/:itemId/update`, requirePermission('organization.manage'), verifyCsrfToken, async (req, res, next) => {
    try {
      if (!validId(req.params.itemId)) throw fail('invalid_id');
      const item = await config.Model.findOne({ _id: req.params.itemId, association: req.params.associationId });
      const name = String(req.body.name || '').trim();
      if (!item || !name) throw fail(`${config.label}を確認できません。`, 404);
      const before = { name: item.name }; item.name = name; await item.save();
      if (config.Model === DistrictGroup && !item.parentDistrict) {
        const children = await DistrictGroup.find({ association: item.association, parentDistrict: item._id });
        await Promise.all(children.map((child) => {
          const suffix = child.name.startsWith(before.name) ? child.name.slice(before.name.length) : child.name;
          return DistrictGroup.updateOne({ _id: child._id }, { $set: { name: `${name}${suffix}` } });
        }));
      }
      await audit({ association: req.params.associationId, actor: req.user._id, action: `organization.${config.path}.updated`, targetType: config.Model.modelName, targetId: item._id, before, after: { name }, req });
      req.session.notice = `${config.label}を更新しました。`; return redirectBasicSettings(res, req.params.associationId);
    } catch (error) { return next(error); }
  });
  managementRouter.post(`/:associationId/manage/${config.path}/:itemId/delete`, requirePermission('organization.manage'), verifyCsrfToken, async (req, res, next) => {
    try {
      const item = await config.Model.findOne({ _id: req.params.itemId, association: req.params.associationId });
      if (!item) throw fail(`${config.label}を確認できません。`, 404);
      for (const RefModel of config.refs()) if (await RefModel.exists({ association: req.params.associationId, [config.path === 'departments' ? 'department' : config.path === 'district-groups' && RefModel === AnnualLeaderAssignment ? 'districtGroup' : config.path === 'district-groups' ? 'districtGroup' : '_id']: item._id })) throw fail(`使用中の${config.label}は削除できません。`, 409);
      await config.Model.deleteOne({ _id: item._id });
      await audit({ association: req.params.associationId, actor: req.user._id, action: `organization.${config.path}.deleted`, targetType: config.Model.modelName, targetId: item._id, before: { name: item.name }, req });
      req.session.notice = `${config.label}を削除しました。`; return redirectBasicSettings(res, req.params.associationId);
    } catch (error) { return next(error); }
  });
}

const allowedPermissions = ['association.manage', 'organization.manage', 'role.manage', 'announcement.manage', 'audit.read'];
managementRouter.post('/:associationId/manage/roles', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) throw fail('役職名を入力してください。');
    const requested = Array.isArray(req.body.permissions) ? req.body.permissions : [req.body.permissions].filter(Boolean);
    const last = await RoleDefinition.findOne({ association: req.params.associationId }).sort({ sortOrder: -1 });
    const role = await RoleDefinition.create({ association: req.params.associationId, name, sortOrder: (last?.sortOrder ?? -1) + 1, permissions: requested.filter((item) => allowedPermissions.includes(item)) });
    await audit({ association: req.params.associationId, actor: req.user._id, action: 'role.created', targetType: 'RoleDefinition', targetId: role._id, after: { name, permissions: role.permissions }, req });
    req.session.notice = '役職を作成しました。'; return redirectBasicSettings(res, req.params.associationId);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/roles/:roleId/update', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const role = await RoleDefinition.findOne({ _id: req.params.roleId, association: req.params.associationId });
    if (!role) throw fail('役職を確認できません。', 404);
    const name = String(req.body.name || '').trim(); if (!name) throw fail('役職名を入力してください。');
    const requested = Array.isArray(req.body.permissions) ? req.body.permissions : [req.body.permissions].filter(Boolean);
    if (role.name === '町内会管理者') {
      req.session.notice = '町内会管理者の権限はシステムで保護されています。';
      return redirectBasicSettings(res, req.params.associationId);
    }
    const before = { name: role.name, permissions: role.permissions }; role.name = name; role.permissions = requested.filter((item) => allowedPermissions.includes(item)); await role.save();
    await audit({ association: req.params.associationId, actor: req.user._id, action: 'role.updated', targetType: 'RoleDefinition', targetId: role._id, before, after: { name, permissions: role.permissions }, req });
    req.session.notice = '役職を更新しました。'; return redirectBasicSettings(res, req.params.associationId);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/roles/:roleId/delete', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const role = await RoleDefinition.findOne({ _id: req.params.roleId, association: req.params.associationId });
    if (!role) throw fail('役職を確認できません。', 404);
    if (role.name === '町内会管理者' || await RoleAssignment.exists({ association: req.params.associationId, role: role._id }) || await AnnualOfficer.exists({ association: req.params.associationId, role: role._id })) throw fail('管理者役職または使用中の役職は削除できません。', 409);
    await role.deleteOne(); await audit({ association: req.params.associationId, actor: req.user._id, action: 'role.deleted', targetType: 'RoleDefinition', targetId: role._id, before: { name: role.name }, req });
    req.session.notice = '役職を削除しました。'; return redirectBasicSettings(res, req.params.associationId);
  } catch (error) { return next(error); }
});

// 町内会費（年額）と納付期限は年度ごとに設定する。オンライン決済の金額にも使う
managementRouter.post('/:associationId/manage/annual/fee', requirePermission('association.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const fiscalYear = Number(req.body.fiscalYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200) throw fail('年度を確認してください。');
    const amount = parseAnnualFee(req.body.amount);
    const dueDate = parseDueDate(req.body.dueDate);
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } });
    if (!association) throw fail('町内会を確認できません。', 404);
    const previous = feeEntryForYear(association, fiscalYear);
    if (previous?.collectionStartedAt && (!amount || !dueDate)) throw fail('納入開始後は、金額（1円以上）と納付期限を空にできません。');
    const before = previous ? { fiscalYear, amount: previous.amount, dueDate: previous.dueDate || null } : { fiscalYear, amount: null, dueDate: null };
    const entry = {
      fiscalYear, amount, updatedBy: req.user._id, updatedAt: new Date(),
      ...(dueDate ? { dueDate } : {}),
      ...(previous?.collectionStartedAt ? { collectionStartedAt: previous.collectionStartedAt, collectionStartedBy: previous.collectionStartedBy } : {}),
      // 期限を変えたら、期限前の通知を改めて送れるようにする
      ...(previous?.reminderSentAt && previous.dueDate === dueDate ? { reminderSentAt: previous.reminderSentAt } : {})
    };
    association.annualFees = [...(association.annualFees || []).filter(item => item.fiscalYear !== fiscalYear), entry].sort((a, b) => a.fiscalYear - b.fiscalYear);
    await association.save();
    await audit({ association: association._id, actor: req.user._id, action: 'association.annual_fee.updated', targetType: 'NeighborhoodAssociation', targetId: association._id, before, after: { fiscalYear, amount, dueDate: dueDate || null }, req });
    req.session.notice = amount ? `${fiscalYear}年度の町内会費を${amount.toLocaleString('ja-JP')}円${dueDate ? `、納付期限を${formatDueDate(dueDate)}` : ''}に設定しました。` : `${fiscalYear}年度は町内会費を集金しない設定にしました。`;
    return redirectAnnualSettings(res, association._id, fiscalYear);
  } catch (error) { return next(error); }
});

// 納入開始: 住民のホームにボタンを出し、全会員に「町内会費納付のお願い」をメール・Pushで送る
managementRouter.post('/:associationId/manage/annual/fee/start', requirePermission('association.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const fiscalYear = Number(req.body.fiscalYear);
    if (fiscalYear !== currentFeeYear()) throw fail('納入を開始できるのは今年度の町内会費だけです。');
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).select('annualFees').lean();
    if (!association) throw fail('町内会を確認できません。', 404);
    const entry = feeEntryForYear(association, fiscalYear);
    if (!(entry?.amount > 0) || !entry.dueDate) throw fail('先に町内会費（年額）と納付期限を保存してください。');
    if (dueDateEnd(entry.dueDate) < new Date()) throw fail('納付期限が過ぎています。納付期限を変更してから開始してください。');
    const startedAt = new Date();
    // 二重に押されても通知は1回だけにする
    const claimed = await NeighborhoodAssociation.updateOne(
      { _id: association._id, annualFees: { $elemMatch: { fiscalYear, collectionStartedAt: { $exists: false } } } },
      { $set: { 'annualFees.$[fee].collectionStartedAt': startedAt, 'annualFees.$[fee].collectionStartedBy': req.user._id } },
      { arrayFilters: [{ 'fee.fiscalYear': fiscalYear }] }
    );
    if (!claimed.modifiedCount) { req.session.notice = `${fiscalYear}年度の町内会費の納入はすでに開始しています。`; return redirectAnnualSettings(res, association._id, fiscalYear); }
    const count = await notifyCollectionStarted({ associationId: association._id, fiscalYear, entry });
    await audit({ association: association._id, actor: req.user._id, action: 'association.annual_fee.collection_started', targetType: 'NeighborhoodAssociation', targetId: association._id, after: { fiscalYear, amount: entry.amount, dueDate: entry.dueDate, notified: count }, req });
    req.session.notice = `${fiscalYear}年度の町内会費の納入を開始しました。会員${count}人に「町内会費納付のお願い」を送ります（メール・Push）。`;
    return redirectAnnualSettings(res, association._id, fiscalYear);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/annual/department-plans/create', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const fiscalYear = Number(req.body.fiscalYear);
    const departmentId = String(req.body.departmentId || '');
    const goal = String(req.body.goal || '').trim();
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200 || !validId(departmentId) || !goal) throw fail('部会と年度の目標を正しく入力してください。');
    const department = await Department.findOne({ _id: departmentId, association: req.params.associationId, active: true });
    if (!department) throw fail('部会を確認できません。');
    if (await AnnualDepartmentPlan.exists({ association: req.params.associationId, fiscalYear, department: department._id })) throw fail('選択した部会の事業計画はすでに登録されています。', 409);
    const plan = await AnnualDepartmentPlan.create({ association: req.params.associationId, fiscalYear, department: department._id, goal, createdBy: req.user._id, updatedBy: req.user._id });
    await notifyDepartmentPlan(plan);
    await audit({ association: req.params.associationId, actor: req.user._id, action: 'annual_department_plan.created', targetType: 'AnnualDepartmentPlan', targetId: plan._id, after: { fiscalYear, department: department._id }, req });
    req.session.notice = '部会の事業計画を登録しました。'; return redirectAnnualSettings(res, req.params.associationId, fiscalYear);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/annual/department-plans/:planId/update', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const plan = await AnnualDepartmentPlan.findOne({ _id: req.params.planId, association: req.params.associationId });
    const departmentId = String(req.body.departmentId || ''), goal = String(req.body.goal || '').trim();
    if (!plan) throw fail('部会の事業計画を確認できません。', 404);
    if (!validId(departmentId) || !goal) throw fail('部会と年度の目標を正しく入力してください。');
    const department = await Department.findOne({ _id: departmentId, association: req.params.associationId, active: true });
    if (!department) throw fail('部会を確認できません。');
    if (await AnnualDepartmentPlan.exists({ _id: { $ne: plan._id }, association: req.params.associationId, fiscalYear: plan.fiscalYear, department: department._id })) throw fail('選択した部会の事業計画はすでに登録されています。', 409);
    plan.department = department._id; plan.goal = goal; plan.updatedBy = req.user._id; await plan.save();
    await notifyDepartmentPlan(plan);
    req.session.notice = '部会の事業計画を更新しました。'; return redirectAnnualSettings(res, req.params.associationId, plan.fiscalYear);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/annual/officers/create', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  const fiscalYear = Number(req.body.fiscalYear);
  try {
    const name = String(req.body.name || '').trim(), nameKana = String(req.body.nameKana || '').trim();
    const roleId = Array.isArray(req.body.roleId) ? req.body.roleId.at(-1) : req.body.roleId;
    const departmentId = Array.isArray(req.body.departmentId) ? req.body.departmentId.at(-1) : req.body.departmentId;
    const districtGroupId = Array.isArray(req.body.districtGroupId) ? req.body.districtGroupId.at(-1) : req.body.districtGroupId;
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200) throw fail('年度を確認できません。画面を再読み込みしてからもう一度登録してください。');
    const location = await resolveAnnualLocation({ associationId: req.params.associationId, districtId: req.body.districtId, groupId: req.body.groupId, districtGroupId });
    const missing = [!validId(departmentId) && '部会', !name && '氏名', !nameKana && '氏名よみ', !location && '地区・班'].filter(Boolean);
    if (missing.length) throw fail(`未入力の項目があります：${missing.join('、')}${!location && (req.body.groupId || districtGroupId) ? '（選択した地区・班が見つかりません。地区と班を選び直してください）' : ''}`);
    const [role, department] = await Promise.all([
      roleId ? RoleDefinition.findOne({ _id: roleId, association: req.params.associationId, active: true, name: { $ne: '町内会管理者' } }) : null,
      Department.findOne({ _id: departmentId, association: req.params.associationId, active: true })
    ]);
    if (roleId && !role) throw fail('選択した役職が見つかりません。基本設定で役職が削除・無効化されていないか確認し、役職を選び直してください。');
    if (!department) throw fail('選択した部会が見つかりません。基本設定で部会が削除・無効化されていないか確認し、部会を選び直してください。');
    const officer = await AnnualOfficer.create({ association: req.params.associationId, fiscalYear, name, nameKana, role: role?._id, department: department._id, ...location, address: String(req.body.address || '').trim(), phone: String(req.body.phone || '').trim(), mobilePhone: String(req.body.mobilePhone || '').trim(), selectedBy: req.user._id });
    await audit({ association: req.params.associationId, actor: req.user._id, action: 'annual_officer.created', targetType: 'AnnualOfficer', targetId: officer._id, after: { fiscalYear, name }, req });
    req.session.notice = '役員を登録しました。'; return redirectAnnualSettings(res, req.params.associationId, fiscalYear);
  } catch (error) { return officerFormFailure(req, res, next, error, { fiscalYear, form: 'new-officer' }); }
});

managementRouter.post('/:associationId/manage/annual/officers/:officerId/link', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    return await handleLocationLink(req, res, { kind: 'officer', recordId: req.params.officerId, manager: true });
  } catch (error) {
    return officerFormFailure(req, res, next, error, { fiscalYear: await recordFiscalYear(AnnualOfficer, req, req.params.officerId), form: 'link-officer', recordId: req.params.officerId });
  }
});

managementRouter.post('/:associationId/manage/annual/officers/copy', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const fromYear = Number(req.body.fromYear), toYear = Number(req.body.toYear), overwrite = req.body.overwrite === '1';
    if (!Number.isInteger(fromYear) || !Number.isInteger(toYear) || fromYear === toYear) throw fail('コピー元とコピー先の年度を確認してください。');
    const association = req.params.associationId;
    const [officerSource, leaderSource, planSource] = await Promise.all([
      AnnualOfficer.find({ association, fiscalYear: fromYear, cancelledAt: null }).lean(),
      AnnualLeaderAssignment.find({ association, fiscalYear: fromYear, cancelledAt: null }).lean(),
      AnnualDepartmentPlan.find({ association, fiscalYear: fromYear }).lean()
    ]);
    const [officerExisting, leaderExisting, planExisting] = await Promise.all([
      AnnualOfficer.countDocuments({ association, fiscalYear: toYear, cancelledAt: null }),
      AnnualLeaderAssignment.countDocuments({ association, fiscalYear: toYear, cancelledAt: null }),
      AnnualDepartmentPlan.countDocuments({ association, fiscalYear: toYear })
    ]);
    const hasExisting = officerExisting || leaderExisting || planExisting;
    if (hasExisting && !overwrite) throw fail('コピー先に年度設定が登録されています。上書き確認をしてください。', 409);
    if (hasExisting) await Promise.all([
      AnnualOfficer.deleteMany({ association, fiscalYear: toYear }),
      AnnualLeaderAssignment.deleteMany({ association, fiscalYear: toYear }),
      AnnualDepartmentPlan.deleteMany({ association, fiscalYear: toYear })
    ]);
    if (officerSource.length) await AnnualOfficer.insertMany(officerSource.map(({ _id, createdAt, updatedAt, fiscalYear, ...item }) => ({ ...item, fiscalYear: toYear, selectedBy: req.user._id })));
    if (leaderSource.length) await AnnualLeaderAssignment.insertMany(leaderSource.map(({ _id, createdAt, updatedAt, fiscalYear, ...item }) => ({ ...item, fiscalYear: toYear, assignedBy: req.user._id })));
    if (planSource.length) await AnnualDepartmentPlan.insertMany(planSource.map(({ _id, createdAt, updatedAt, fiscalYear, report, reportUpdatedBy, ...item }) => ({ ...item, fiscalYear: toYear, createdBy: req.user._id, updatedBy: req.user._id, report: '' })));
    req.session.notice = `${fromYear}年度の役員・班長・部会の事業計画を${toYear}年度へ複製しました。`; return redirectAnnualSettings(res, req.params.associationId, toYear);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/annual/officers', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const fiscalYear = Number(req.body.fiscalYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200 || !validId(req.body.userId)) throw fail('年度と住人を選択してください。');
    const membership = await AssociationMembership.findOne({ association: req.params.associationId, user: req.body.userId, status: 'active', household: { $exists: true } });
    if (!membership) throw fail('住人登録を確認できません。');
    const officer = await AnnualOfficer.findOneAndUpdate({ association: req.params.associationId, fiscalYear, user: membership.user }, { $setOnInsert: { selectedBy: req.user._id }, $unset: { cancelledAt: '' } }, { upsert: true, new: true, setDefaultsOnInsert: true });
    await audit({ association: req.params.associationId, actor: req.user._id, action: 'annual_officer.selected', targetType: 'AnnualOfficer', targetId: officer._id, after: { fiscalYear, user: membership.user }, req });
    req.session.notice = `${fiscalYear}年度の役員を選定しました。`; return redirectAnnualSettings(res, req.params.associationId, fiscalYear);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/annual/officers/configure', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const fiscalYear = Number(req.body.fiscalYear), userId = String(req.body.userId || '');
    const redirectAfterSave = () => req.body.returnTo === 'officers' ? res.redirect(`/associations/${req.params.associationId}/manage/officers?year=${fiscalYear}`) : redirectAnnualSettings(res, req.params.associationId, fiscalYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200 || !validId(userId)) throw fail('年度と世帯主を確認してください。');
    const membership = await AssociationMembership.findOne({ association: req.params.associationId, user: userId, status: 'active', household: { $exists: true } });
    if (!membership) throw fail('世帯主の住民登録を確認できません。');
    const membershipDistrictGroupId = req.body.membershipDistrictGroupId || req.body.districtGroupId;
    if (membershipDistrictGroupId) {
      const districtGroup = await DistrictGroup.findOne({ _id: membershipDistrictGroupId, association: req.params.associationId, active: true });
      if (!districtGroup) throw fail('所属班を確認できません。');
      if (String(membership.districtGroup || '') !== String(districtGroup._id)) {
        await Promise.all([
          AssociationMembership.updateMany({ household: membership.household, association: req.params.associationId }, { $set: { districtGroup: districtGroup._id } }),
          Household.updateOne({ _id: membership.household, association: req.params.associationId }, { $set: { districtGroup: districtGroup._id } }),
          JoinApplication.updateMany({ household: membership.household, association: req.params.associationId, status: { $in: ['pending', 'awaiting_household'] } }, { $set: { districtGroup: districtGroup._id } })
        ]);
        await audit({ association: req.params.associationId, actor: req.user._id, action: 'membership.district.updated', targetType: 'AssociationMembership', targetId: membership._id, before: { districtGroup: membership.districtGroup }, after: { districtGroup: districtGroup._id }, req });
        membership.districtGroup = districtGroup._id;
      }
    }
    const existing = await AnnualOfficer.findOne({ association: req.params.associationId, fiscalYear, user: userId });
    if (!req.body.isOfficer) {
      if (existing) {
        await existing.deleteOne();
        await audit({ association: req.params.associationId, actor: req.user._id, action: 'annual_officer.deleted', targetType: 'AnnualOfficer', targetId: existing._id, before: { fiscalYear, user: userId }, req });
      }
      req.session.notice = existing ? '年度役員のフラグを解除しました。' : '変更はありません。';
      return redirectAfterSave();
    }
    const [role, department] = await Promise.all([
      req.body.roleId ? RoleDefinition.findOne({ _id: req.body.roleId, association: req.params.associationId, active: true, name: { $ne: '町内会管理者' } }) : null,
      req.body.departmentId ? Department.findOne({ _id: req.body.departmentId, association: req.params.associationId, active: true }) : null
    ]);
    if ((req.body.roleId && !role) || !department) throw fail('役職または部会を確認できません。');
    const officer = await AnnualOfficer.findOneAndUpdate(
      { association: req.params.associationId, fiscalYear, user: userId },
      { $set: { role: role?._id || null, department: department?._id || null }, $setOnInsert: { selectedBy: req.user._id }, $unset: { cancelledAt: '' } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    await audit({ association: req.params.associationId, actor: req.user._id, action: existing ? 'annual_officer.updated' : 'annual_officer.selected', targetType: 'AnnualOfficer', targetId: officer._id, before: existing ? { role: existing.role, department: existing.department } : undefined, after: { fiscalYear, user: userId, role: officer.role, department: officer.department }, req });
    req.session.notice = existing ? '役員の役職・所属部を更新しました。' : `${fiscalYear}年度の役員に選定しました。`;
    return redirectAfterSave();
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/annual/officers/:officerId/update', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  let fiscalYear;
  try {
    const officer = await AnnualOfficer.findOne({ _id: req.params.officerId, association: req.params.associationId });
    if (!officer) throw fail('年度役員を確認できません。', 404);
    fiscalYear = officer.fiscalYear;
    const [role, department] = await Promise.all([req.body.roleId ? RoleDefinition.findOne({ _id: req.body.roleId, association: req.params.associationId, active: true }) : null, req.body.departmentId ? Department.findOne({ _id: req.body.departmentId, association: req.params.associationId, active: true }) : null]);
    if (req.body.roleId && !role) throw fail('選択した役職が見つかりません。基本設定で役職が削除・無効化されていないか確認し、役職を選び直してください。');
    if (!req.body.departmentId) throw fail('未入力の項目があります：部会');
    if (!department) throw fail('選択した部会が見つかりません。基本設定で部会が削除・無効化されていないか確認し、部会を選び直してください。');
    const location = (req.body.groupId || req.body.districtGroupId) ? await resolveAnnualLocation({ associationId: req.params.associationId, districtId: req.body.districtId, groupId: req.body.groupId, districtGroupId: req.body.districtGroupId }) : null;
    if ((req.body.groupId || req.body.districtGroupId) && !location) throw fail('地区・班を確認できません。地区と班を選び直してください。');
    const missing = [['name', '氏名'], ['nameKana', '氏名よみ']].filter(([field]) => req.body[field] !== undefined && !String(req.body[field] || '').trim()).map(([, label]) => label);
    if (missing.length) throw fail(`未入力の項目があります：${missing.join('、')}`);
    const before = { role: officer.role, department: officer.department, districtGroup: officer.districtGroup }; officer.role = role?._id || null; officer.department = department._id; if (location) Object.assign(officer, location);
    for (const field of ['name', 'nameKana', 'address', 'phone', 'mobilePhone']) if (req.body[field] !== undefined) officer[field] = String(req.body[field] || '').trim();
    await officer.save();
    await audit({ association: req.params.associationId, actor: req.user._id, action: 'annual_officer.updated', targetType: 'AnnualOfficer', targetId: officer._id, before, after: { role: officer.role, department: officer.department }, req });
    req.session.notice = '役員の役職・所属部を更新しました。'; return redirectRecordList(req, res, officer.fiscalYear, 'officers');
  } catch (error) { return officerFormFailure(req, res, next, error, { fiscalYear, form: 'edit-officer', recordId: req.params.officerId }); }
});

managementRouter.post('/:associationId/manage/annual/officers/:officerId/delete', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const officer = await AnnualOfficer.findOneAndDelete({ _id: req.params.officerId, association: req.params.associationId });
    if (!officer) throw fail('年度役員を確認できません。', 404);
    await audit({ association: req.params.associationId, actor: req.user._id, action: 'annual_officer.deleted', targetType: 'AnnualOfficer', targetId: officer._id, before: { fiscalYear: officer.fiscalYear, user: officer.user }, req });
    req.session.notice = '年度役員から削除しました。'; return redirectAnnualSettings(res, req.params.associationId, officer.fiscalYear);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/annual/leaders/:leaderId/update', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  let fiscalYear;
  try {
    const leader = await AnnualLeaderAssignment.findOne({ _id: req.params.leaderId, association: req.params.associationId });
    if (!leader) throw fail('班長を確認できません。', 404);
    fiscalYear = leader.fiscalYear;
    if (req.body.groupId || req.body.districtGroupId) {
      const location = await resolveAnnualLocation({ associationId: req.params.associationId, districtId: req.body.districtId, groupId: req.body.groupId, districtGroupId: req.body.districtGroupId });
      if (!location) throw fail('地区・班を確認できません。地区と班を選び直してください。');
      if (String(location.districtGroup) !== String(leader.districtGroup)) await ensureLeaderLocationAvailable({ associationId: req.params.associationId, fiscalYear, location, exceptId: leader._id });
      Object.assign(leader, location);
    }
    for (const field of ['name', 'nameKana', 'address', 'phone', 'mobilePhone']) if (req.body[field] !== undefined) leader[field] = String(req.body[field] || '').trim();
    const missing = [['name', '氏名'], ['nameKana', '氏名よみ']].filter(([field]) => req.body[field] !== undefined && !leader[field]).map(([, label]) => label);
    if (missing.length) throw fail(`未入力の項目があります：${missing.join('、')}`);
    await leader.save(); req.session.notice = '班長情報を更新しました。'; return redirectRecordList(req, res, leader.fiscalYear, 'leaders');
  } catch (error) { return leaderFormFailure(req, res, next, error, { fiscalYear, form: 'edit-leader', recordId: req.params.leaderId }); }
});

managementRouter.post('/:associationId/manage/leaders/create', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  const fiscalYear = Number(req.body.fiscalYear);
  try {
    const name = String(req.body.name || '').trim(), nameKana = String(req.body.nameKana || '').trim();
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200) throw fail('年度を確認できません。画面を再読み込みしてからもう一度登録してください。');
    const location = await resolveAnnualLocation({ associationId: req.params.associationId, districtId: req.body.districtId, groupId: req.body.groupId, districtGroupId: req.body.districtGroupId });
    const missing = [!location && '地区・班', !name && '氏名', !nameKana && '氏名よみ'].filter(Boolean);
    if (missing.length) throw fail(`未入力の項目があります：${missing.join('、')}${!location && (req.body.groupId || req.body.districtGroupId) ? '（選択した地区・班が見つかりません。地区と班を選び直してください）' : ''}`);
    await ensureLeaderLocationAvailable({ associationId: req.params.associationId, fiscalYear, location });
    const leader = await AnnualLeaderAssignment.create({ association: req.params.associationId, fiscalYear, ...location, name, nameKana, address: String(req.body.address || '').trim(), phone: String(req.body.phone || '').trim(), mobilePhone: String(req.body.mobilePhone || '').trim(), assignedBy: req.user._id });
    await audit({ association: req.params.associationId, actor: req.user._id, action: 'district_leader.created', targetType: 'AnnualLeaderAssignment', targetId: leader._id, after: { fiscalYear, name, districtGroup: location.districtGroup }, req });
    req.session.notice = '班長を登録しました。'; return redirectAnnualSettings(res, req.params.associationId, fiscalYear);
  } catch (error) { return leaderFormFailure(req, res, next, error, { fiscalYear, form: 'new-leader' }); }
});

managementRouter.post('/:associationId/manage/leaders/:leaderId/link', requirePermission('role.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    return await handleLocationLink(req, res, { kind: 'leader', recordId: req.params.leaderId, manager: true });
  } catch (error) {
    return leaderFormFailure(req, res, next, error, { fiscalYear: await recordFiscalYear(AnnualLeaderAssignment, req, req.params.leaderId), form: 'link-leader', recordId: req.params.leaderId });
  }
});

managementRouter.post('/:associationId/manage/leaders', requirePermission('organization.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const fiscalYear = Number(req.body.fiscalYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200 || !validId(req.body.districtGroupId) || !validId(req.body.userId)) throw fail('年度、班、世帯代表者を正しく選択してください。');
    const [districtGroup, membership, household] = await Promise.all([DistrictGroup.findOne({ _id: req.body.districtGroupId, association: req.params.associationId }), AssociationMembership.findOne({ association: req.params.associationId, user: req.body.userId, status: 'active' }), req.body.householdId ? Household.findOne({ _id: req.body.householdId, association: req.params.associationId, active: true }) : null]);
    if (!districtGroup || !membership?.household || String(membership.districtGroup) !== String(districtGroup._id) || (req.body.householdId && !household)) throw fail('選択した班に所属する世帯代表者を確認できません。');
    const previous = await AnnualLeaderAssignment.findOne({ association: req.params.associationId, fiscalYear, districtGroup: districtGroup._id });
    const assignment = await AnnualLeaderAssignment.findOneAndUpdate({ association: req.params.associationId, fiscalYear, districtGroup: districtGroup._id }, { $set: { representative: membership.user, household: household?._id || membership.household, assignedBy: req.user._id, notifiedAt: new Date() }, $unset: { cancelledAt: '' } }, { upsert: true, new: true, setDefaultsOnInsert: true });
    if (previous) await Notification.deleteMany({ relatedType: 'AnnualLeaderAssignment', relatedId: assignment._id, type: 'district_leader_assigned' });
    await Notification.create({ association: req.params.associationId, recipient: membership.user, type: 'district_leader_assigned', title: `${fiscalYear}年度 ${districtGroup.name}班長のお願い`, body: `${fiscalYear}年度の${districtGroup.name}班長に指定されました。`, relatedType: 'AnnualLeaderAssignment', relatedId: assignment._id });
    await audit({ association: req.params.associationId, actor: req.user._id, action: 'district_leader.assigned', targetType: 'AnnualLeaderAssignment', targetId: assignment._id, after: { fiscalYear, districtGroup: districtGroup._id, representative: membership.user }, req });
    req.session.notice = '班長を指定し、対象者へ通知しました。'; return redirectAnnualSettings(res, req.params.associationId, fiscalYear);
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/leaders/configure', requirePermission('organization.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const fiscalYear = Number(req.body.fiscalYear), userId = String(req.body.userId || '');
    const redirectAfterSave = () => req.body.returnTo === 'leaders' ? res.redirect(`/associations/${req.params.associationId}/manage/leaders?year=${fiscalYear}`) : redirectAnnualSettings(res, req.params.associationId, fiscalYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200 || !validId(userId)) throw fail('年度と世帯主を確認してください。');
    const membership = await AssociationMembership.findOne({ association: req.params.associationId, user: userId, status: 'active', household: { $exists: true } });
    if (!membership) throw fail('世帯主の住民登録を確認できません。');
    if (req.body.membershipDistrictGroupId) {
      const membershipDistrict = await DistrictGroup.findOne({ _id: req.body.membershipDistrictGroupId, association: req.params.associationId, active: true });
      if (!membershipDistrict) throw fail('所属班を確認できません。');
      if (String(membership.districtGroup || '') !== String(membershipDistrict._id)) {
        await Promise.all([
          AssociationMembership.updateMany({ household: membership.household, association: req.params.associationId }, { $set: { districtGroup: membershipDistrict._id } }),
          Household.updateOne({ _id: membership.household, association: req.params.associationId }, { $set: { districtGroup: membershipDistrict._id } }),
          JoinApplication.updateMany({ household: membership.household, association: req.params.associationId, status: { $in: ['pending', 'awaiting_household'] } }, { $set: { districtGroup: membershipDistrict._id } })
        ]);
        await audit({ association: req.params.associationId, actor: req.user._id, action: 'membership.district.updated', targetType: 'AssociationMembership', targetId: membership._id, before: { districtGroup: membership.districtGroup }, after: { districtGroup: membershipDistrict._id }, req });
        membership.districtGroup = membershipDistrict._id;
      }
    }
    const currentAssignments = await AnnualLeaderAssignment.find({ association: req.params.associationId, fiscalYear, representative: userId });
    if (!req.body.isLeader) {
      if (currentAssignments.length) {
        await AnnualLeaderAssignment.deleteMany({ _id: { $in: currentAssignments.map((item) => item._id) } });
        await Notification.deleteMany({ relatedType: 'AnnualLeaderAssignment', relatedId: { $in: currentAssignments.map((item) => item._id) }, type: 'district_leader_assigned' });
      }
      req.session.notice = currentAssignments.length ? '班長フラグを解除しました。' : '変更はありません。';
      return redirectAfterSave();
    }
    if (!validId(req.body.districtGroupId)) throw fail('担当班を選択してください。');
    const districtGroup = await DistrictGroup.findOne({ _id: req.body.districtGroupId, association: req.params.associationId, active: true });
    if (!districtGroup) throw fail('担当班を確認できません。');
    const previousForDistrict = await AnnualLeaderAssignment.findOne({ association: req.params.associationId, fiscalYear, districtGroup: districtGroup._id });
    if (currentAssignments.length) await AnnualLeaderAssignment.deleteMany({ _id: { $in: currentAssignments.map((item) => item._id), $ne: previousForDistrict?._id } });
    const assignment = await AnnualLeaderAssignment.findOneAndUpdate(
      { association: req.params.associationId, fiscalYear, districtGroup: districtGroup._id },
      { $set: { representative: membership.user, household: membership.household, assignedBy: req.user._id, notifiedAt: new Date() }, $unset: { cancelledAt: '' } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    await Notification.deleteMany({ relatedType: 'AnnualLeaderAssignment', relatedId: assignment._id, type: 'district_leader_assigned' });
    await Notification.create({ association: req.params.associationId, recipient: membership.user, type: 'district_leader_assigned', title: `${fiscalYear}年度 ${districtGroup.name}班長のお願い`, body: `${fiscalYear}年度の${districtGroup.name}班長に指定されました。`, relatedType: 'AnnualLeaderAssignment', relatedId: assignment._id });
    await audit({ association: req.params.associationId, actor: req.user._id, action: 'district_leader.assigned', targetType: 'AnnualLeaderAssignment', targetId: assignment._id, before: previousForDistrict ? { representative: previousForDistrict.representative } : undefined, after: { fiscalYear, districtGroup: districtGroup._id, representative: membership.user }, req });
    req.session.notice = `${fiscalYear}年度の${districtGroup.name}班長を設定しました。`;
    return redirectAfterSave();
  } catch (error) { return next(error); }
});

managementRouter.post('/:associationId/manage/leaders/:assignmentId/delete', requirePermission('organization.manage'), verifyCsrfToken, async (req, res, next) => {
  try {
    const assignment = await AnnualLeaderAssignment.findOneAndDelete({ _id: req.params.assignmentId, association: req.params.associationId });
    if (!assignment) throw fail('班長設定を確認できません。', 404);
    await Notification.deleteMany({ relatedType: 'AnnualLeaderAssignment', relatedId: assignment._id, type: 'district_leader_assigned' });
    await audit({ association: req.params.associationId, actor: req.user._id, action: 'district_leader.deleted', targetType: 'AnnualLeaderAssignment', targetId: assignment._id, before: { fiscalYear: assignment.fiscalYear, representative: assignment.representative }, req });
    req.session.notice = '班長設定を削除しました。'; return redirectAnnualSettings(res, req.params.associationId, assignment.fiscalYear);
  } catch (error) { return next(error); }
});
