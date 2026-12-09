import { FeeCheckout } from '../models/feeCheckout.js';
import { konbiniLocked } from '../lib/feePaymentMethods.js';
import { formatJstDeadline } from '../lib/associationFee.js';
import { handleLocationLink } from './locationLinks.js';
import { loadMemberTags } from '../services/memberTagService.js';
import { annualRoleYearFilter } from '../lib/annualRoleAccess.js';
import { saveMemberSupport } from '../services/memberSupportService.js';
import express from 'express';
import mongoose from 'mongoose';
import { requireLogin } from '../middleware/auth.js';
import { verifyCsrfToken } from '../middleware/csrf.js';
import { NeighborhoodAssociation } from '../models/neighborhoodAssociation.js';
import { AssociationMembership } from '../models/associationMembership.js';
import { DistrictGroup, Household, HouseholdMember } from '../models/organization.js';
import { JoinApplication, Invitation, WithdrawalApplication } from '../models/workflow.js';
import { ResidentRegistration } from '../models/residentRegistration.js';
import { ensureCanApply, decideJoinApplication, parseResidentProfile, notifyDistrictLeaders, loadLeaderDistrictIds } from '../services/householdParticipationService.js';
import { AnnualOfficer } from '../models/annualOfficer.js';
import { RoleAssignment } from '../models/role.js';
import { AnnualLeaderAssignment } from '../models/annualLeaderAssignment.js';
import crypto from 'node:crypto';
import { loadLeaderHouseholdDeletion, deleteLeaderHousehold } from '../services/leaderHouseholdDeletionService.js';
import { loadJoinFormValues } from '../services/joinFormValuesService.js';
import { removeLinkedHouseholdMember } from '../services/householdMemberRemovalService.js';
import { AssociationFeePayment } from '../models/associationFeePayment.js';

export const householdsRouter = express.Router();
householdsRouter.use(requireLogin);

const currentFiscalYear = (date = new Date()) => date.getMonth() < 3 ? date.getFullYear() - 1 : date.getFullYear();
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const validId = (value) => mongoose.isValidObjectId(value);

const loadOwnedHousehold = (associationId, householdId, userId) => Household.findOne({ _id: householdId, association: associationId, representative: userId, active: true });

householdsRouter.post('/:associationId/household', verifyCsrfToken, async (req, res, next) => {
  try {
    if (!validId(req.params.associationId) || !validId(req.body.districtGroupId)) throw fail('町内会と班を確認してください。');
    const [membership, districtGroup] = await Promise.all([
      AssociationMembership.findOne({ association: req.params.associationId, user: req.user._id, status: 'active' }),
      DistrictGroup.findOne({ _id: req.body.districtGroupId, association: req.params.associationId, active: true })
    ]);
    if (!membership || !districtGroup) throw fail('参加中の町内会と班を確認できません。', 403);
    if (membership.household) throw fail('既に世帯に所属しています。新しい世帯は登録できません。', 409);
    if (await Household.exists({ association: req.params.associationId, representative: req.user._id, active: true })) throw fail('この町内会の世帯情報は既に登録されています。', 409);
    const postalCode = String(req.body.postalCode || '').trim(), street = String(req.body.street || '').trim();
    const name = String(req.user.displayname || req.user.username || '').trim(), nameKana = String(req.body.nameKana || '').trim();
    const birthDateText = String(req.body.birthDate || ''), birthDate = new Date(`${birthDateText}T00:00:00.000Z`);
    const gender = String(req.body.gender || 'unspecified'), email = String(req.body.email || '').trim().toLowerCase();
    if (!postalCode || !street || !name || !nameKana || !/^\d{4}-\d{2}-\d{2}$/.test(birthDateText) || Number.isNaN(birthDate.getTime()) || birthDate.toISOString().slice(0, 10) !== birthDateText || !['male', 'female', 'other', 'unspecified'].includes(gender) || (email && !/^\S+@\S+\.\S+$/.test(email))) throw fail('世帯と世帯代表者の情報を正しく入力してください。');
    const household = await Household.create({ association: req.params.associationId, displayName: `${name}世帯`, districtGroup: districtGroup._id, representative: req.user._id, address: { postalCode, street, building: String(req.body.building || '').trim() }, phone: String(req.body.phone || '').trim() });
    try {
      await HouseholdMember.create({ association: req.params.associationId, household: household._id, user: req.user._id, name, nameKana, birthDate, gender, email, lineAccount: String(req.body.lineAccount || '').trim(), isRepresentative: true, relationship: '世帯代表者', startsAt: new Date() });
      await AssociationMembership.updateOne({ _id: membership._id }, { $set: { household: household._id, districtGroup: districtGroup._id, residentVerifiedAt: membership.residentVerifiedAt || new Date() } });
    } catch (error) {
      await HouseholdMember.deleteMany({ household: household._id });
      await household.deleteOne();
      throw error;
    }
    req.session.notice = '世帯情報を登録しました。';
    return res.redirect('/dashboard');
  } catch (error) { return next(error); }
});

householdsRouter.get('/:associationId/join', async (req, res, next) => {
  try {
    if (!validId(req.params.associationId)) throw fail('申請できません。', 403);
    const [association, membership, existingApplication, districtGroups, districtChildren] = await Promise.all([
      NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean(),
      AssociationMembership.findOne({ association: req.params.associationId, user: req.user._id, status: 'active' }),
      JoinApplication.findOne({ applicant: req.user._id, status: { $in: ['pending', 'awaiting_household'] } }),
      DistrictGroup.find({ association: req.params.associationId, active: true, parentDistrict: { $exists: false } }).sort({ sortOrder: 1, createdAt: 1, name: 1 }).lean(),
      DistrictGroup.find({ association: req.params.associationId, active: true, parentDistrict: { $exists: true } }).sort({ sortOrder: 1, createdAt: 1, name: 1 }).lean()
    ]);
    if (!association || membership) throw fail('この町内会には参加申請できません。', 409);
    if (existingApplication) return res.redirect(`/associations/${existingApplication.association}/participation`);
    const values = await loadJoinFormValues({ associationId: association._id, user: req.user });
    const locationOptions = districtGroups.flatMap((district) => [{ ...district, label: district.name }, ...districtChildren.filter((group) => String(group.parentDistrict) === String(district._id)).map((group) => ({ ...group, label: `${district.name} ${group.name.replace(district.name, '')}` }))]);
    return res.render('household-application', { title: `${association.name} 参加申請`, association, districtGroups, locationOptions, values });
  } catch (error) { return next(error); }
});

householdsRouter.post('/:associationId/join', verifyCsrfToken, async (req, res, next) => {
  try {
    if (!validId(req.params.associationId) || !validId(req.body.districtGroupId)) throw fail('申請内容を確認してください。');
    const mode = String(req.body.residentMode || 'representative');
    if (mode !== 'representative') throw fail('町内会への参加申請は世帯主として行ってください。家族は世帯主からの招待をご利用ください。');
    const email = String(req.body.email || '').trim().toLowerCase();
    const accountEmail = String(req.user.email || '').trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email) || email !== accountEmail) throw fail('会員登録済みのメールアドレスを入力してください。');
    const registeredFamily = await HouseholdMember.exists({ association: req.params.associationId, email, isRepresentative: false, $or: [{ user: null }, { user: { $exists: false } }] });
    if (registeredFamily) throw fail('このメールアドレスは家族に登録されています。世帯主からの招待をご利用ください。', 409);
    await ensureCanApply(req.params.associationId, req.user._id);
    const residentProfile = parseResidentProfile(req.body, req.user);
    const [association, districtGroup, membership] = await Promise.all([
      NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }),
      DistrictGroup.findOne({ _id: req.body.districtGroupId, association: req.params.associationId, active: true }),
      AssociationMembership.findOne({ user: req.user._id, status: 'active' })
    ]);
    if (!association || !districtGroup || membership) throw fail('申請先を確認できません。', 409);
    const postalCode = String(req.body.postalCode || '').trim();
    const street = String(req.body.street || '').trim();
    const representativeName = String(req.user.displayname || req.user.username || '').trim();
    const representativeKana = String(req.body.representativeKana || '').trim();
    const birthDate = residentProfile.birthDate;
    const gender = String(req.body.gender || 'unspecified');
    if (!postalCode || !street || !representativeName || !representativeKana || Number.isNaN(birthDate.getTime()) || !['male', 'female', 'other', 'unspecified'].includes(gender)) throw fail('世帯と代表者の必須情報を入力してください。');
    let household = await Household.findOne({ association: association._id, representative: req.user._id });
    if (!household) household = await Household.create({ association: association._id, displayName: `${representativeName}世帯`, districtGroup: districtGroup._id, representative: req.user._id, address: { postalCode, street, building: String(req.body.building || '').trim() }, phone: String(req.body.phone || '').trim() });
    else { household.districtGroup = districtGroup._id; household.address = { postalCode, street, building: String(req.body.building || '').trim() }; household.phone = String(req.body.phone || '').trim(); household.active = true; await household.save(); }
    await HouseholdMember.findOneAndUpdate(
      { association: association._id, household: household._id, user: req.user._id },
      { $set: { name: representativeName, nameKana: representativeKana, birthDate, gender, email, lineAccount: String(req.body.lineAccount || '').trim(), isRepresentative: true, relationship: '世帯代表者', startsAt: new Date() }, $unset: { endsAt: '' } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    const application = await JoinApplication.findOneAndUpdate(
      { association: association._id, applicant: req.user._id },
      { $set: { districtGroup: districtGroup._id, household: household._id, status: 'pending', source: 'representative', applicantNote: String(req.body.applicantNote || '').trim() }, $unset: { leaderApprovedBy: '', leaderApprovedAt: '', decidedBy: '', decidedAt: '', rejectionReason: '', invitation: '', invitedBy: '', householdMember: '', residentProfile: '', householdConfirmedBy: '', householdConfirmedAt: '' } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    req.session.notice = `「${association.name}・${districtGroup.name}」への参加を申請しました。`;
    await notifyDistrictLeaders({ application, household, applicantName: representativeName });
    await ResidentRegistration.deleteOne({ user: req.user._id });
    return res.redirect(`/associations/${association._id}/participation`);
  } catch (error) { return next(error); }
});

householdsRouter.get('/:associationId/participation', async (req, res, next) => {
  try {
    if (!validId(req.params.associationId)) throw fail('参加先を確認してください。');
    const application = await JoinApplication.findOne({ association: req.params.associationId, applicant: req.user._id }).populate('association', 'name').populate('districtGroup', 'name').lean();
    if (!application) throw fail('参加申請がありません。', 404);
    return res.render('participation-status', { title: '参加申請の状況', application });
  } catch (error) { return next(error); }
});

householdsRouter.get('/:associationId/household', async (req, res, next) => {
  try {
    const household = await Household.findOne({ association: req.params.associationId, representative: req.user._id }).populate('association', 'name status').populate('districtGroup', 'name').lean();
    if (!household) return res.status(404).render('error', { title: '世帯が見つかりません', message: '先に町内会への参加申請を行ってください。' });
    return res.redirect(`/profile?tab=household&association=${household.association._id}#household-${household._id}`);
  } catch (error) { return next(error); }
});

export const updateOwnedHousehold = async (req, res, next) => {
  try {
    const household = await loadOwnedHousehold(req.params.associationId, req.params.householdId, req.user._id);
    if (!household) throw fail('世帯を確認できません。', 404);
    const postalCode = String(req.body.postalCode || '').trim(), street = String(req.body.street || '').trim();
    if (!postalCode || !street) throw fail('郵便番号と住所を入力してください。');
    household.address = { postalCode, street, building: String(req.body.building || '').trim() }; household.phone = String(req.body.phone || '').trim(); await household.save();
    req.session.notice = '世帯情報を更新しました。'; return res.locals.mobileHouseholds ? res.json({ success: true }) : res.redirect('/dashboard');
  } catch (error) { return next(error); }
};
householdsRouter.post('/:associationId/household/:householdId/update', verifyCsrfToken, updateOwnedHousehold);

export const createOwnedHouseholdMember = async (req, res, next) => {
  try {
    const household = await loadOwnedHousehold(req.params.associationId, req.params.householdId, req.user._id);
    if (!household) throw fail('世帯を確認できません。', 404);
    const birthDate = new Date(req.body.birthDate), name = String(req.body.name || '').trim(), nameKana = String(req.body.nameKana || '').trim(), gender = String(req.body.gender || 'unspecified');
    if (!name || !nameKana || Number.isNaN(birthDate.getTime()) || !['male', 'female', 'other', 'unspecified'].includes(gender)) throw fail('家族の必須情報を入力してください。');
    await HouseholdMember.create({ association: req.params.associationId, household: household._id, name, nameKana, birthDate, gender, email: String(req.body.email || '').trim(), lineAccount: String(req.body.lineAccount || '').trim(), relationship: String(req.body.relationship || '').trim(), startsAt: new Date() });
    req.session.notice = '家族を登録しました。'; return res.locals.mobileHouseholds ? res.json({ success: true }) : res.redirect('/dashboard');
  } catch (error) { return next(error); }
};
householdsRouter.post('/:associationId/household/:householdId/members', verifyCsrfToken, createOwnedHouseholdMember);

householdsRouter.post('/:associationId/household/:householdId/members/:memberId/support', verifyCsrfToken, async (req, res, next) => {
  try {
    await saveMemberSupport({ ...req.params, actorId: req.user._id, values: req.body });
    req.session.notice = '支援要否を保存しました。';
    return res.redirect('/profile?tab=household');
  } catch (error) { return next(error); }
});

export const updateOwnedHouseholdMember = async (req, res, next) => {
  try {
    const household = await loadOwnedHousehold(req.params.associationId, req.params.householdId, req.user._id);
    const member = household && await HouseholdMember.findOne({ _id: req.params.memberId, household: household._id });
    if (!member) throw fail('家族を確認できません。', 404);
    if (member.user && String(member.user) !== String(req.user._id)) throw fail('アカウントと紐付いた家族の本人情報は本人が変更してください。', 403);
    const birthDate = new Date(req.body.birthDate), name = member.isRepresentative ? String(req.user.displayname || req.user.username || '').trim() : String(req.body.name || '').trim(), nameKana = String(req.body.nameKana || '').trim(), gender = String(req.body.gender || 'unspecified');
    if (!name || !nameKana || Number.isNaN(birthDate.getTime()) || !['male', 'female', 'other', 'unspecified'].includes(gender)) throw fail('必須情報を入力してください。');
    Object.assign(member, { name, nameKana, birthDate, gender, email: String(req.body.email || '').trim(), lineAccount: String(req.body.lineAccount || '').trim(), relationship: member.isRepresentative ? '世帯代表者' : String(req.body.relationship || '').trim() }); await member.save();
    req.session.notice = '家族を更新しました。'; return res.locals.mobileHouseholds ? res.json({ success: true }) : res.redirect('/dashboard');
  } catch (error) { return next(error); }
};
householdsRouter.post('/:associationId/household/:householdId/members/:memberId/update', verifyCsrfToken, updateOwnedHouseholdMember);

export const deleteOwnedHouseholdMember = async (req, res, next) => {
  try {
    const household = await loadOwnedHousehold(req.params.associationId, req.params.householdId, req.user._id);
    const member = household && await HouseholdMember.findOne({ _id: req.params.memberId, association: req.params.associationId, household: household._id, endsAt: null });
    if (!member) throw fail('家族を確認できません。', 404);
    if (member.isRepresentative) throw fail('世帯代表者は削除できません。', 409);
    if (member.user) {
      const result = await removeLinkedHouseholdMember({ associationId: req.params.associationId, householdId: household._id, memberId: member._id, actorId: req.user._id });
      req.session.notice = result.accountExists
        ? 'アカウント紐付け済みの家族を世帯から削除し、町内会への参加を終了しました。共通アカウントは残ります。'
        : '存在しないアカウントへの参照を整理し、家族を削除しました。';
      return res.locals.mobileHouseholds ? res.json({ success: true }) : res.redirect('/dashboard');
    }
    await Invitation.updateMany({ householdMember: member._id, status: 'pending' }, { $set: { status: 'cancelled' } });
    await member.deleteOne(); req.session.notice = '家族を削除しました。'; return res.locals.mobileHouseholds ? res.json({ success: true }) : res.redirect('/dashboard');
  } catch (error) { return next(error); }
};
householdsRouter.post('/:associationId/household/:householdId/members/:memberId/delete', verifyCsrfToken, deleteOwnedHouseholdMember);

householdsRouter.post('/:associationId/household/:householdId/members/:memberId/self-update', verifyCsrfToken, async (req, res, next) => {
  try {
    if (![req.params.associationId, req.params.householdId, req.params.memberId].every(validId)) throw fail('本人の家族情報を確認してください。');
    const membership = await AssociationMembership.exists({ association: req.params.associationId, household: req.params.householdId, user: req.user._id, status: 'active' });
    const nameKana = String(req.body.nameKana || '').trim();
    if (!membership || !nameKana) throw fail('本人の家族情報を確認してください。', 403);
    const member = await HouseholdMember.findOneAndUpdate({ _id: req.params.memberId, association: req.params.associationId, household: req.params.householdId, user: req.user._id, isRepresentative: false }, { $set: { nameKana, lineAccount: String(req.body.lineAccount || '').trim(), relationship: String(req.body.relationship || '').trim() } }, { new: true });
    if (!member) throw fail('本人の家族情報を確認できません。', 404);
    req.session.notice = '本人の家族情報を更新しました。';
    return res.redirect('/dashboard');
  } catch (error) { return next(error); }
});


householdsRouter.get('/:associationId/leader/payments', async (req, res, next) => {
  try {
    const currentYear = currentFiscalYear();
    const fiscalYear = Number(req.query.year || currentYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2200) throw fail('年度を確認してください。');
    const districtIds = await loadLeaderDistrictIds(req.params.associationId, req.user._id);
    if (!districtIds.length) throw fail('現在年度の班長だけが利用できます。', 403);
    const [association, districtGroups, households] = await Promise.all([
      NeighborhoodAssociation.findById(req.params.associationId).lean(),
      DistrictGroup.find({ _id: { $in: districtIds } }).sort({ sortOrder: 1, name: 1 }).lean(),
      Household.find({ association: req.params.associationId, districtGroup: { $in: districtIds }, active: true, districtLabel: { $exists: true, $nin: ['', null] } }).populate('representative', 'displayname username').populate('feeRepresentative', 'displayname username').sort({ districtLabel: 1, displayName: 1 }).lean()
    ]);
    const householdIds = households.map(item => item._id);
    const memberships = await AssociationMembership.find({ association: req.params.associationId, household: { $in: householdIds }, status: 'active' }).select('household user').lean();
    const userIds = [...new Set([...households.flatMap(item => [item.representative?._id, item.feeRepresentative?._id]), ...memberships.map(item => item.user)].filter(Boolean).map(String))];
    const periodStart = new Date(fiscalYear, 3, 1);
    const periodEnd = new Date(fiscalYear + 1, 3, 1);
    const [leaders, officers, roles] = await Promise.all([
      AnnualLeaderAssignment.find({ association: req.params.associationId, fiscalYear, cancelledAt: null, $or: [{ representative: { $in: userIds } }, { household: { $in: householdIds } }] }).select('representative household').lean(),
      AnnualOfficer.find({ association: req.params.associationId, fiscalYear, cancelledAt: null, user: { $in: userIds } }).populate('role', 'name').lean(),
      RoleAssignment.find({ association: req.params.associationId, user: { $in: userIds }, startsAt: { $lt: periodEnd }, $or: [{ endsAt: null }, { endsAt: { $gte: periodStart } }] }).populate({ path: 'role', match: { active: true }, select: 'name' }).lean()
    ]);
    const [payments, awaitingCheckouts] = await Promise.all([
      AssociationFeePayment.find({ association: req.params.associationId, household: { $in: households.map(item => item._id) } }).sort({ fiscalYear: -1 }).lean(),
      // コンビニ払いの払込票を発行済みの世帯（手動で納付済みにすると二重払いになるおそれがある）
      FeeCheckout.find({ association: req.params.associationId, household: { $in: households.map(item => item._id) }, fiscalYear: currentYear, status: 'awaiting_payment' }).select('household status voucherExpiresAt').lean()
    ]);
    const awaitingByHousehold = new Map(awaitingCheckouts.filter(item => konbiniLocked(item)).map(item => [String(item.household), formatJstDeadline(item.voucherExpiresAt)]));
    const years = [...new Set([currentYear - 2, currentYear - 1, currentYear, currentYear + 1, fiscalYear, ...payments.map(item => item.fiscalYear)])].filter(year => year >= 2000 && year <= 2200).sort((a, b) => b - a);
    const rows = households.map(household => {
      const history = payments.filter(payment => String(payment.household) === String(household._id));
      const linkedUsers = [household.representative, household.feeRepresentative].filter(Boolean);
      const householdUserIds = new Set([...linkedUsers.map(user => String(user._id || user)), ...memberships.filter(item => String(item.household) === String(household._id)).map(item => String(item.user))]);
      const roleTags = [...new Set([
        ...leaders.filter(item => String(item.household) === String(household._id) || householdUserIds.has(String(item.representative))).map(() => '班長'),
        ...[...officers, ...roles].filter(item => householdUserIds.has(String(item.user))).map(item => item.role?.name).filter(Boolean)
      ])];
      return { ...household, isLinked: householdUserIds.size > 0, linkedMemberNames: [...new Set(linkedUsers.map(user => user.displayname || user.username).filter(Boolean))], roleTags, history: history.filter(payment => payment.fiscalYear < currentYear), payment: history.find(payment => payment.fiscalYear === fiscalYear), currentPayment: history.find(payment => payment.fiscalYear === currentYear), konbiniDeadline: fiscalYear === currentYear ? awaitingByHousehold.get(String(household._id)) || '' : '' };
    });
    return res.render('leader-payments', { title: `${fiscalYear}年度 町内会費納付管理`, association, districtGroups, fiscalYear, currentYear, years, households: rows });
  } catch (error) { return next(error); }
});

householdsRouter.post('/:associationId/leader/payments/:householdId/toggle', verifyCsrfToken, async (req, res, next) => {
  try {
    const fiscalYear = Number(req.body.fiscalYear);
    if (fiscalYear !== currentFiscalYear()) throw fail('納付状況を変更できるのは今年度のみです。');
    const districtIds = await loadLeaderDistrictIds(req.params.associationId, req.user._id);
    if (!districtIds.length) throw fail('現在年度の班長だけが利用できます。', 403);
    const household = await Household.findOne({ _id: req.params.householdId, association: req.params.associationId, districtGroup: { $in: districtIds }, active: true, districtLabel: { $exists: true, $nin: ['', null] } });
    if (!household) throw fail('担当班の世帯を確認できません。', 403);
    const paid = req.body.paid === 'on';
    // オンライン決済の記録は Stripe での返金だけで取り消す（手動で未納に戻すと入金済みのお金と記録が食い違う）
    const current = await AssociationFeePayment.findOne({ association: req.params.associationId, household: household._id, fiscalYear }).select('paid method').lean();
    if (current?.paid && current.method === 'stripe') throw fail('オンライン決済で納付された会費は、ここでは変更できません。取り消す場合は町内会管理者がStripeで返金してください。', 409);
    await AssociationFeePayment.findOneAndUpdate({ association: req.params.associationId, household: household._id, fiscalYear }, { $set: { paid, paidAt: paid ? new Date() : null, checkedBy: req.user._id, method: 'manual' }, $unset: { paymentMethodType: 1 } }, { upsert: true, setDefaultsOnInsert: true, runValidators: true });
    req.session.notice = paid ? '会費を納付済みにしました。' : '未納に戻しました。';
    const viewYear = Number(req.body.viewYear);
    const year = Number.isInteger(viewYear) && viewYear >= 2000 && viewYear <= 2200 ? viewYear : fiscalYear;
    return res.redirect(`/associations/${req.params.associationId}/leader/payments?year=${year}&household=${household._id}#payment-${household._id}`);
  } catch (error) { return next(error); }
});

// 班の世帯台帳と会員の紐付け状況。「班の世帯管理」と班長メニューの「未紐付けメンバー」で同じ判定を使う
export const loadLeaderLedger = async ({ associationId, userId, districtIds }) => {
  const leaderAssignments = await AnnualLeaderAssignment.find({ association: associationId, representative: userId, districtGroup: { $in: districtIds }, fiscalYear: annualRoleYearFilter(), cancelledAt: null }).select('household').lean();
  const leaderHouseholds = leaderAssignments.map(item => item.household).filter(Boolean);
  const [rosterHouseholds, memberships] = await Promise.all([
    Household.find({ association: associationId, districtGroup: { $in: districtIds }, active: true, $or: [{ districtLabel: { $exists: true, $nin: ['', null] } }, { _id: { $in: leaderHouseholds } }, { representative: userId }, { feeRepresentative: userId }] }).populate('representative', 'displayname username').populate('feeRepresentative', 'displayname username').populate('districtGroup', 'name').sort({ districtLabel: 1, displayName: 1 }).lean(),
    AssociationMembership.find({ association: associationId, status: 'active' }).select('user household districtGroup startedAt').populate('user', 'displayname username').populate('household', 'displayName representative').sort({ startedAt: 1 }).lean()
  ]);
  const profileIds = new Set(rosterHouseholds.map(item => String(item.profileHousehold || '')).filter(Boolean));
  const households = rosterHouseholds.filter(item => item.districtLabel || !profileIds.has(String(item._id)));
  // 入会時のプロフィール世帯と、班長が登録した世帯台帳は別の情報。
  // 台帳への紐付け（または既存の feeRepresentative）だけを重複扱いにする。
  const linkedHouseholds = await Household.find({ association: associationId, active: true, $or: [{ districtLabel: { $exists: true, $nin: ['', null] } }, { feeRepresentative: { $ne: null } }] }).select('representative feeRepresentative profileHousehold districtLabel').lean();
  const refId = value => value ? String(value._id || value) : '';
  const isLedger = item => Boolean(item.districtLabel || item.feeRepresentative) && !(item.districtLabel === '班長世帯' && !item.representative);
  const ledgerHouseholds = [...linkedHouseholds, ...households].filter(isLedger);
  const ledgerHouseholdIds = new Set(ledgerHouseholds.flatMap(item => [item._id, item.profileHousehold]).filter(Boolean).map(refId));
  const linkedUserIds = new Set(ledgerHouseholds.flatMap(item => [item.representative, item.feeRepresentative]).filter(Boolean).map(refId));
  const linkedHouseholdIds = new Set(ledgerHouseholds.filter(item => item.representative || item.feeRepresentative).map(item => refId(item._id)));
  // Check both directions: older/partially saved links may only exist on membership.household.
  // A profile household outside the ledger is still eligible for linking.
  const membersByLedgerHousehold = new Map();
  for (const membership of memberships) {
    const householdId = refId(membership.household);
    if (!membership.user || !ledgerHouseholdIds.has(householdId)) continue;
    linkedUserIds.add(refId(membership.user));
    linkedHouseholdIds.add(householdId);
    if (!membersByLedgerHousehold.has(householdId)) membersByLedgerHousehold.set(householdId, membership.user);
  }
  const linkableHouseholds = households.filter(household => household.districtLabel && !linkedHouseholdIds.has(refId(household._id)) && !(household.districtLabel === '班長世帯' && !household.representative));
  // 紐付けの候補（＝未紐付けメンバー）は自分の担当班の会員だけ。班長本人は所属班が違っても候補に含める
  const ownDistricts = new Set(districtIds.map(refId));
  const leaderMembers = memberships.filter(item => item.user && !linkedUserIds.has(refId(item.user))
    && (ownDistricts.has(refId(item.districtGroup)) || refId(item.user) === refId(userId)));
  return { households, memberships, linkedUserIds, membersByLedgerHousehold, linkableHouseholds, leaderMembers, refId };
};

householdsRouter.get('/:associationId/leader/fees', async (req, res, next) => {
  try {
    const districtIds = await loadLeaderDistrictIds(req.params.associationId, req.user._id);
    if (!districtIds.length) throw fail('現在年度の班長だけが利用できます。', 403);
    const [association, districtGroups, ledger] = await Promise.all([
      NeighborhoodAssociation.findById(req.params.associationId).lean(),
      DistrictGroup.find({ _id: { $in: districtIds } }).sort({ sortOrder: 1, name: 1 }).lean(),
      loadLeaderLedger({ associationId: req.params.associationId, userId: req.user._id, districtIds })
    ]);
    const { households, memberships, membersByLedgerHousehold, linkableHouseholds, leaderMembers, refId } = ledger;
    const memberTags = await loadMemberTags(req.params.associationId);
    // 会員と紐付いた世帯は、世帯名から「班に所属する世帯」の詳細（家族・写真）を開けるようにする
    const cards = await loadDistrictHouseholdCards({ associationId: req.params.associationId, districtIds });
    const cardByHousehold = new Map(cards.households.map(item => [refId(item._id), item]));
    const cardByUser = new Map(cards.households.filter(item => item.representative).map(item => [refId(item.representative), item]));
    const householdCards = {};
    for (const household of households) {
      const card = cardByHousehold.get(refId(household.profileHousehold)) || cardByHousehold.get(refId(household._id))
        || cardByUser.get(refId(household.feeRepresentative)) || cardByUser.get(refId(household.representative)) || cardByUser.get(refId(membersByLedgerHousehold.get(refId(household._id))));
      if (card) householdCards[refId(household._id)] = { household: card, members: cards.membersByHousehold[refId(card._id)] || [] };
    }
    return res.render('leader-fees', { title: '班の世帯管理', householdCards, association, districtGroups, households: households.map((household) => ({ ...household, isLedgerLinked: memberTags.isLinked(household.feeRepresentative || household.representative, household._id), roleTags: memberTags.roles([household.representative, household.feeRepresentative, ...memberships.filter(item => [refId(household._id), refId(household.profileHousehold)].includes(refId(item.household))).map(item => item.user)]), representative: household.representative || household.feeRepresentative || membersByLedgerHousehold.get(refId(household._id)) })), leaderHouseholdIds: households.filter((household) => String(household.representative?._id || household.representative || household.feeRepresentative?._id || household.feeRepresentative) === String(req.user._id)).map((household) => String(household._id)), members: leaderMembers, linkableHouseholds });
  } catch (error) { return next(error); }
});

householdsRouter.post('/:associationId/leader/fees/households', verifyCsrfToken, async (req, res, next) => {
  try {
    const districtIds = await loadLeaderDistrictIds(req.params.associationId, req.user._id);
    if (!districtIds.length) throw fail('現在年度の班長だけが利用できます。', 403);
    // 班区分は手入力させず、担当班から選ぶ（担当が1班ならその班で固定）
    const requested = String(req.body.districtGroupId || (districtIds.length === 1 ? districtIds[0] : ''));
    if (!districtIds.some(id => String(id) === requested)) throw fail('担当班を選択してください。');
    const group = await DistrictGroup.findById(requested).lean();
    if (!group) throw fail('担当班を確認できません。');
    const districtGroup = String(group._id);
    const districtLabel = group.name;
    const displayName = String(req.body.displayName || '').trim();
    if (!displayName) throw fail('世帯名を入力してください。');
    await Household.create({ association: req.params.associationId, displayName, districtGroup, districtLabel, phone: String(req.body.phone || '').trim(), email: String(req.body.email || '').trim() });
    req.session.notice = '班の世帯台帳に追加しました。';
    return res.redirect(`/associations/${req.params.associationId}/leader/fees`);
  } catch (error) { return next(error); }
});

householdsRouter.post('/:associationId/leader/fees/:householdId/update', verifyCsrfToken, async (req, res, next) => {
  try {
    const districtIds = await loadLeaderDistrictIds(req.params.associationId, req.user._id);
    const household = await Household.findOne({ _id: req.params.householdId, association: req.params.associationId, districtGroup: { $in: districtIds }, active: true });
    if (!household) throw fail('担当班の世帯を確認できません。', 403);
    const districtLabel = String(req.body.districtLabel || '').trim(), displayName = String(req.body.displayName || '').trim();
    if (!districtLabel || !displayName) throw fail('班区分と世帯名を入力してください。');
    household.districtLabel = districtLabel; household.displayName = displayName;
    household.phone = String(req.body.phone || '').trim(); household.email = String(req.body.email || '').trim();
    await household.save();
    req.session.notice = '世帯情報を更新しました。';
    return res.redirect(`/associations/${req.params.associationId}/leader/fees`);
  } catch (error) { return next(error); }
});

householdsRouter.post('/:associationId/leader/fees/:householdId/delete', verifyCsrfToken, async (req, res, next) => {
  try {
    const districtIds = await loadLeaderDistrictIds(req.params.associationId, req.user._id);
    const household = await Household.findOne({ _id: req.params.householdId, association: req.params.associationId, districtGroup: { $in: districtIds }, active: true });
    if (!household) throw fail('担当班の世帯を確認できません。', 403);
    household.active = false; household.deletedAt = new Date(); household.deletedBy = req.user._id; await household.save();
    req.session.notice = '世帯を一覧から削除しました。';
    return res.redirect(`/associations/${req.params.associationId}/leader/fees`);
  } catch (error) { return next(error); }
});

householdsRouter.post('/:associationId/leader/fees/link', verifyCsrfToken, async (req, res, next) => {
  try {
    // 画面のプルダウンと同じく、紐付けられるのは自分の担当班の会員（と班長本人）だけ
    const districtIds = await loadLeaderDistrictIds(req.params.associationId, req.user._id);
    if (!districtIds.length) throw fail('現在年度の班長だけが利用できます。', 403);
    const userId = String(req.body.userId || '');
    if (userId !== String(req.user._id)) {
      const ownMember = mongoose.isValidObjectId(userId) && await AssociationMembership.exists({ association: req.params.associationId, user: userId, status: 'active', districtGroup: { $in: districtIds } });
      if (!ownMember) throw fail('自分の担当班の会員だけを紐付けられます。', 403);
    }
    return await handleLocationLink(req, res, { kind: 'ledger', recordId: req.body.householdId, manager: false });
  } catch (error) { return next(error); }
});

// Only the ledger link is removed; resident profiles and annual roles remain intact.
householdsRouter.post('/:associationId/leader/fees/:householdId/unlink', verifyCsrfToken, async (req, res, next) => {
  try {
    const districtIds = await loadLeaderDistrictIds(req.params.associationId, req.user._id);
    const household = await Household.findOne({ _id: req.params.householdId, association: req.params.associationId, districtGroup: { $in: districtIds }, active: true });
    if (!household) throw fail('担当班の世帯を確認できません。', 403);
    if (!household.feeRepresentative) throw fail('この世帯には解除できる会員の紐付けがありません。');
    const membership = await AssociationMembership.findOne({ association: req.params.associationId, user: household.feeRepresentative, household: household._id });
    if (membership) {
      const profile = membership.ledgerPreviousHousehold || (await Household.findOne({ association: req.params.associationId, representative: household.feeRepresentative, active: true }))?._id;
      membership.household = profile;
      if (membership.ledgerPreviousDistrictGroup) membership.districtGroup = membership.ledgerPreviousDistrictGroup;
      membership.ledgerPreviousHousehold = undefined;
      membership.ledgerPreviousDistrictGroup = undefined;
      await membership.save();
    }
    household.feeRepresentative = undefined;
    household.profileHousehold = undefined;
    await household.save();
    req.session.notice = '会員との紐付けを解除しました。「会員との紐付け」から正しい会員を選び直せます。';
    return res.redirect(`/associations/${req.params.associationId}/leader/fees`);
  } catch (error) { return next(error); }
});

householdsRouter.get('/:associationId/leader/households/:householdId/delete', async (req, res, next) => {
  try {
    const details = await loadLeaderHouseholdDeletion({ associationId: req.params.associationId, householdId: req.params.householdId, actorId: req.user._id });
    const confirmationToken = crypto.randomBytes(32).toString('hex');
    req.session.householdDeletionConfirmation = { associationId: req.params.associationId, householdId: req.params.householdId, fingerprint: details.fingerprint, token: confirmationToken, expiresAt: Date.now() + 10 * 60000 };
    res.set('Cache-Control', 'no-store');
    return res.render('leader-household-delete', { title: '世帯削除の確認', ...details, confirmationToken });
  } catch (error) { return next(error); }
});

householdsRouter.post('/:associationId/leader/households/:householdId/delete', verifyCsrfToken, async (req, res, next) => {
  try {
    const confirmation = req.session.householdDeletionConfirmation;
    const token = String(req.body.confirmationToken || '');
    if (req.body.confirmDeletion !== 'on' || !confirmation || confirmation.associationId !== req.params.associationId || confirmation.householdId !== req.params.householdId || confirmation.expiresAt <= Date.now() || !/^[a-f0-9]{64}$/.test(token) || token !== confirmation.token) throw fail('削除の確認画面を開き直し、内容を確認してから削除してください。', 400);
    const result = await deleteLeaderHousehold({ associationId: req.params.associationId, householdId: req.params.householdId, actor: req.user, expectedFingerprint: confirmation.fingerprint });
    delete req.session.householdDeletionConfirmation;
    req.session.notice = `「${result.household.displayName}」を班の一覧から削除しました。履歴と共通アカウントは保持しています。`;
    return res.redirect(result.removedOwnMembership ? '/dashboard' : `/associations/${req.params.associationId}/leader/fees`);
  } catch (error) { return next(error); }
});

// 班に所属する世帯（会員の世帯）と家族の一覧。班の世帯管理の「世帯の詳細」モーダルで使う。
// プロフィール写真（users.avatar）があれば、代表者と家族に添える。
export const loadDistrictHouseholdCards = async ({ associationId, districtIds }) => {
  const memberships = await AssociationMembership.find({ association: associationId, districtGroup: { $in: districtIds }, status: 'active', household: { $exists: true } }).select('household user').populate('user', 'displayname username avatar').lean();
  const households = (await Household.find({ _id: { $in: memberships.map((item) => item.household) }, association: associationId, active: true }).populate('representative', 'displayname username email avatar').populate('districtGroup', 'name').sort('displayName').lean()).map((household) => ({ ...household, address: household.address || {} }));
  const members = await HouseholdMember.find({ association: associationId, household: { $in: households.map((item) => item._id) }, endsAt: null }).sort({ birthDate: 1 }).lean();
  const membersByHousehold = Object.groupBy ? Object.groupBy(members, (item) => String(item.household)) : members.reduce((result, item) => ((result[String(item.household)] ||= []).push(item), result), {});
  // An active account is still a resident when older data lacks a family row.
  for (const household of households) {
    const key = String(household._id);
    if (membersByHousehold[key]?.length) continue;
    membersByHousehold[key] = memberships.filter(item => String(item.household) === key && item.user?._id).map(item => ({
      _id: `account-${item.user._id}`, household: household._id, user: item.user._id,
      name: item.user.displayname || item.user.username, isRepresentative: String(household.representative?._id || household.representative || '') === String(item.user._id)
    }));
  }
  // 家族のプロフィール写真（会員登録済みの家族だけ）
  const avatars = new Map(memberships.filter(item => item.user?.avatar).map(item => [String(item.user._id), item.user.avatar]));
  if (households.length) {
    const memberTags = await loadMemberTags(associationId);
    for (const household of households) {
      const family = membersByHousehold[String(household._id)] || [];
      household.isLedgerLinked = memberTags.isLinked(household.representative, household._id);
      household.roleTags = memberTags.roles([household.representative, ...family.map(member => member.user)]);
      household.avatar = household.representative?.avatar || avatars.get(String(household.representative?._id || household.representative || '')) || '';
      for (const member of family) {
        member.isLedgerLinked = Boolean(member.user) && memberTags.isLinked(member.user, household._id);
        member.roleTags = memberTags.roles([member.user]);
        member.avatar = member.user ? avatars.get(String(member.user)) || (member.isRepresentative ? household.avatar : '') : '';
      }
    }
  }
  return { households, membersByHousehold };
};

householdsRouter.get('/:associationId/leader', async (req, res, next) => {
  try {
    const districtIds = await loadLeaderDistrictIds(req.params.associationId, req.user._id);
    if (!districtIds.length) return res.status(403).render('error', { title: '権限がありません', message: '現在年度の班長だけが利用できます。' });
    const [association, districtGroups, applications, withdrawalApplications] = await Promise.all([
      NeighborhoodAssociation.findById(req.params.associationId).lean(), DistrictGroup.find({ _id: { $in: districtIds } }).sort({ sortOrder: 1, name: 1 }).lean(),
      JoinApplication.find({ association: req.params.associationId, districtGroup: { $in: districtIds }, status: 'pending' }).populate('applicant', 'displayname username email').populate('invitedBy', 'displayname username email').populate('districtGroup', 'name').populate('household').sort({ createdAt: 1 }).lean(),
      WithdrawalApplication.find({ association: req.params.associationId, districtGroup: { $in: districtIds }, status: 'pending' }).populate('requestedBy', 'displayname username email').populate('household', 'displayName').populate('districtGroup', 'name').populate('successor', 'displayname username').sort({ createdAt: 1 }).lean()
    ]);
    // 会員登録は済んでいるが、班の世帯台帳とまだ紐付いていない担当班の会員
    const { leaderMembers } = await loadLeaderLedger({ associationId: req.params.associationId, userId: req.user._id, districtIds });
    const districtName = new Map(districtGroups.map(item => [String(item._id), item.name]));
    const unlinkedMembers = leaderMembers.map(item => ({
      userId: String(item.user._id), name: item.user.displayname || item.user.username, username: item.user.username,
      districtName: districtName.get(String(item.districtGroup || '')) || '', profileHousehold: item.household?.displayName || '', startedAt: item.startedAt || null
    }));
    // 班に所属する世帯は「班の世帯管理」の世帯名から詳細（モーダル）で確認する
    return res.render('leader-dashboard', { title: '班長メニュー', association, districtGroups, applications, withdrawalApplications, unlinkedMembers, fiscalYear: currentFiscalYear() });
  } catch (error) { return next(error); }
});

for (const decision of ['approve', 'reject']) householdsRouter.post('/:associationId/leader/applications/:applicationId/' + decision, verifyCsrfToken, async (req, res, next) => {
  try {
    const districtIds = await loadLeaderDistrictIds(req.params.associationId, req.user._id);
    const application = await JoinApplication.findOne({ _id: req.params.applicationId, association: req.params.associationId, districtGroup: { $in: districtIds }, status: 'pending', leaderApprovedAt: null }).populate('districtGroup', 'name');
    if (!application) throw fail('自分の班の参加申請を確認できません。', 403);
    await decideJoinApplication({ application, actor: req.user, approve: decision === 'approve', rejectionReason: req.body.rejectionReason, leaderApproval: true });
    req.session.notice = decision === 'approve' ? '班長として承認しました。町内会管理者の最終承認をお待ちください。' : '参加申請を拒否し、申請者へ通知しました。';
    return res.redirect(`/associations/${req.params.associationId}/leader`);
  } catch (error) { return next(error); }
});
