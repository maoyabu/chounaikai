import { publicPageCanonical, publicPageMetadata, publicSeoValues } from '../services/publicPageSeoService.js';
import QRCode from 'qrcode';
import { benefitColors, benefitIcons, joinBenefitValues } from '../services/joinBenefitsService.js';
import { persistEventImage, deleteEventImage } from '../services/eventAttachmentService.js';
import express from 'express';
import { notifyEvent } from '../services/notificationRecipients.js';
import mongoose from 'mongoose';
import { requireLogin, requirePermission } from '../middleware/auth.js';
import { verifyCsrfToken } from '../middleware/csrf.js';
import { AssociationEvent } from '../models/associationEvent.js';
import { NeighborhoodAssociation } from '../models/neighborhoodAssociation.js';
import { loadQuestionBoxAccess } from '../services/questionBoxService.js';
import { eventValues, eventDepartmentValue } from '../services/associationEventService.js';
import { Department } from '../models/organization.js';
import { loadAssociationPageData } from '../services/associationPublicPageService.js';
import { associationPublicFooterLinks } from '../services/feeDisclosureService.js';
import { acceptPublicPhotos, acceptEventImage, uploadPublicPhoto, deletePublicPhoto } from '../services/publicPageImageService.js';

export const associationEventsRouter = express.Router();
const notFound = () => Object.assign(new Error('行事を確認できません。'), { status: 404 });
export const officerAccess = async req => {
  const access = await loadQuestionBoxAccess({ associationId: req.params.associationId, userId: req.user._id });
  if (!access.canAnswer && !req.user.isAdmin) throw Object.assign(new Error('役員だけが行事を管理できます。'), { status: 403 });
  return access.association;
};

associationEventsRouter.get('/:associationId/join', async (req, res, next) => {
  // The authenticated application form is handled by householdsRouter, mounted
  // after this public router. Do not shadow it with the invitation page.
  res.set('Cache-Control', 'no-store');
  if (req.isAuthenticated?.()) return next();
  try {
    if (!mongoose.isValidObjectId(req.params.associationId)) throw notFound();
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) throw notFound();
    const base = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
    const joinUrl = new URL(`/associations/${association._id}/join`, base).href;
    const qrCode = await QRCode.toDataURL(joinUrl, { width: 240, margin: 4, errorCorrectionLevel: 'M' });
    res.set('Cache-Control', 'no-store');
    return res.render('association-join', { title: `${association.name} 加入のご案内`, association, joinUrl, qrCode });
  } catch (error) { return next(error); }
});

associationEventsRouter.get('/:associationId/join/manage', requireLogin, async (req, res, next) => {
  try {
    const association = await officerAccess(req);
    return res.render('association-join-manage', { title: '加入申し込みページ管理', association, benefitColors, benefitIcons });
  } catch (error) { return next(error); }
});

associationEventsRouter.post('/:associationId/join/manage', requireLogin, verifyCsrfToken, async (req, res, next) => {
  try {
    const association = await officerAccess(req);
    const joinBenefits = joinBenefitValues(req.body);
    await NeighborhoodAssociation.updateOne({ _id: association._id, status: 'active', deletedAt: { $exists: false } }, { $set: { joinBenefits } }, { runValidators: true });
    req.session.notice = '加入申し込みページを保存しました。';
    return res.redirect(`/associations/${association._id}/join/manage`);
  } catch (error) { return next(error); }
});

associationEventsRouter.get('/:associationId/public', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.associationId)) throw notFound();
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) throw notFound();
    res.set('Cache-Control', 'no-store');
    const pageData = await loadAssociationPageData(association, { month: req.query.month });
    return res.render('association-public-events', { title: `${association.name} 町内会について`, association, ...pageData, canonicalUrl: publicPageCanonical(req, association._id), ...publicPageMetadata(association), footerLinks: associationPublicFooterLinks(association) });
  } catch (error) { return next(error); }
});

associationEventsRouter.get('/:associationId/public/edit', requireLogin, requirePermission('association.manage'), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.associationId)) throw notFound();
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } }).lean();
    if (!association) throw notFound();
    return res.render('association-public-edit', { title: `${association.name} 公開ページ編集`, association });
  } catch (error) { return next(error); }
});

associationEventsRouter.post('/:associationId/public/edit', requireLogin, requirePermission('association.manage'), acceptPublicPhotos, verifyCsrfToken, async (req, res, next) => {
  const uploaded = [];
  try {
    if (!mongoose.isValidObjectId(req.params.associationId)) throw notFound();
    const association = await NeighborhoodAssociation.findOne({ _id: req.params.associationId, status: 'active', deletedAt: { $exists: false } });
    if (!association) throw notFound();
    const seoValues = publicSeoValues(req.body);
    const introduction = String(req.body.introduction || '').trim();
    if (introduction.length > 5000) throw Object.assign(new Error('基本情報は5000文字以内で入力してください。'), { status: 400 });
    const photos = Array.from({ length: 3 }, (_, slot) => association.publicPhotos?.[slot] || null);
    const replaced = [];
    for (let slot = 0; slot < 3; slot++) {
      const file = req.files?.[`photo${slot}`]?.[0];
      if (file) {
        const photo = await uploadPublicPhoto(file, association._id, slot);
        uploaded.push(photo);
        if (photos[slot]?.publicId) replaced.push(photos[slot].publicId);
        photos[slot] = photo;
      } else if (req.body[`remove${slot}`] === 'on') {
        if (photos[slot]?.publicId) replaced.push(photos[slot].publicId);
        photos[slot] = null;
      }
    }
    association.introduction = introduction;
    Object.assign(association, seoValues);
    association.publicPhotos = photos;
    await association.save();
    await Promise.allSettled(replaced.map(deletePublicPhoto));
    req.session.notice = '公開ページを更新しました。';
    return res.redirect(`/associations/${association._id}/public/edit`);
  } catch (error) {
    await Promise.allSettled(uploaded.map(photo => deletePublicPhoto(photo.publicId)));
    return next(error);
  }
});

associationEventsRouter.get('/:associationId/events/manage', requireLogin, async (req, res, next) => {
  try {
    const association = await officerAccess(req);
    const events = await AssociationEvent.find({ association: association._id }).sort({ startDate: -1, startTime: -1 }).lean();
    const categories = [...new Set([...(association.eventCategories || []), ...events.map(event => event.category)])].sort((a, b) => a.localeCompare(b, 'ja'));
    const departments = await Department.find({ association: association._id }).sort({ sortOrder: 1, name: 1 }).lean();
    return res.render('association-events-manage', { title: `${association.name} 町内会行事管理`, association, events, categories, departments });
  } catch (error) { return next(error); }
});

export const createAssociationEvent = async (req, res, next) => {
  try {
    const association = await officerAccess(req);
    const values = eventValues(req.body);
    values.department = await eventDepartmentValue(req.body, association._id);
    const createdEvent = await persistEventImage({ file: req.file, association: association._id, persist: image => AssociationEvent.create({ association: association._id, ...values, ...(image ? { image } : {}) }) });
    await notifyEvent(createdEvent, '登録');
    await NeighborhoodAssociation.updateOne({ _id: association._id }, { $addToSet: { eventCategories: values.category } });
    if (res.locals.mobileEvents) return res.json({ success: true });
    req.session.notice = '行事を登録しました。';
    return res.redirect(`/associations/${association._id}/events/manage`);
  } catch (error) { return next(error); }
};
associationEventsRouter.post('/:associationId/events', requireLogin, acceptEventImage, verifyCsrfToken, createAssociationEvent);

export const updateAssociationEvent = async (req, res, next) => {
  try {
    const association = await officerAccess(req);
    if (!mongoose.isValidObjectId(req.params.eventId)) throw notFound();
    const values = eventValues(req.body);
    const previous = await AssociationEvent.findOne({ _id: req.params.eventId, association: association._id }).lean();
    if (!previous) throw notFound();
    values.department = await eventDepartmentValue(req.body, association._id, previous);
    const event = await persistEventImage({ file: req.file, association: association._id, previousImage: previous.image, persist: async image => {
      if (image) values.image = image;
      const updated = await AssociationEvent.findOneAndUpdate({ _id: req.params.eventId, association: association._id }, { $set: values });
      if (!updated) throw notFound();
      return updated;
    } });
    await notifyEvent({ ...event.toObject(), ...values, visible: event.visible || values.visible }, '変更');
    await NeighborhoodAssociation.updateOne({ _id: association._id }, { $addToSet: { eventCategories: values.category } });
    if (res.locals.mobileEvents) return res.json({ success: true });
    req.session.notice = '行事を更新しました。';
    return res.redirect(`/associations/${association._id}/events/manage`);
  } catch (error) { return next(error); }
};
associationEventsRouter.post('/:associationId/events/:eventId', requireLogin, acceptEventImage, verifyCsrfToken, updateAssociationEvent);

export const completeAssociationEvent = async (req, res, next) => {
  try {
    const association = await officerAccess(req);
    if (!mongoose.isValidObjectId(req.params.eventId)) throw notFound();
    const completed = req.body.completed === 'on';
    const implementationReport = String(req.body.implementationReport || '').trim();
    const event = await AssociationEvent.findOne({ _id: req.params.eventId, association: association._id }).select('_id completed implementationReport');
    if (!event) throw notFound();
    const update = { completed };
    if (completed) update.implementationReport = implementationReport;
    await AssociationEvent.collection.updateOne({ _id: event._id, association: association._id }, { $set: update });
    if (res.locals.mobileEvents) return res.json({ success: true });
    req.session.notice = req.body.completed === 'on' ? '行事を完了にしました。' : '完了を取り消しました。';
    return res.redirect(`/associations/${association._id}/events/manage`);
  } catch (error) { return next(error); }
};
associationEventsRouter.post('/:associationId/events/:eventId/complete', requireLogin, verifyCsrfToken, completeAssociationEvent);

export const deleteAssociationEvent = async (req, res, next) => {
  try {
    const association = await officerAccess(req);
    if (!mongoose.isValidObjectId(req.params.eventId)) throw notFound();
    const deletedEvent = await AssociationEvent.findOne({ _id: req.params.eventId, association: association._id }).lean();
    const result = await AssociationEvent.deleteOne({ _id: req.params.eventId, association: association._id });
    if (!result.deletedCount) throw notFound();
    await deleteEventImage(deletedEvent?.image, association._id).catch(() => {});
    await notifyEvent(deletedEvent, '削除');
    if (res.locals.mobileEvents) return res.json({ success: true });
    req.session.notice = '行事を削除しました。';
    return res.redirect(`/associations/${association._id}/events/manage`);
  } catch (error) { return next(error); }
};
associationEventsRouter.post('/:associationId/events/:eventId/delete', requireLogin, verifyCsrfToken, deleteAssociationEvent);
