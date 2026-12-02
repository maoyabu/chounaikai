import express from 'express';
import { requireSystemAdmin } from '../middleware/auth.js';
import { provideCsrfToken, verifyCsrfToken } from '../middleware/csrf.js';
import { systemAudit, requireRecentReauth, reauthHandler, reauthState } from '../middleware/systemReauth.js';
import { createSystemAssociationService, ASSOCIATION_STATUSES } from '../services/systemAssociationService.js';

// システム管理者メニュー: 町内会管理
export const systemAssociationsRouter = express.Router();
const base = '/admin/associations';
const service = req => req.app.locals.systemAssociationService || (req.app.locals.systemAssociationService = createSystemAssociationService());
const meta = req => ({ requestId: req.get('x-request-id'), ip: req.ip });
const handle = fn => async (req, res, next) => {
  try { return await fn(req, res); }
  catch (error) { return error.expose ? res.status(error.status || 400).json({ error: error.message }) : next(error); }
};

systemAssociationsRouter.use(base, requireSystemAdmin, (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); res.set('Referrer-Policy', 'no-referrer'); next(); });

systemAssociationsRouter.get(base, provideCsrfToken, (_req, res) => res.render('admin-associations', { title: '町内会管理', statuses: ASSOCIATION_STATUSES }));

systemAssociationsRouter.get(`${base}/api/associations`, handle(async (req, res) => {
  const filters = Object.fromEntries(['status', 'q'].map(key => [key, typeof req.query[key] === 'string' ? req.query[key].slice(0, 100) : '']));
  const [result, reauth] = await Promise.all([service(req).listAssociations(filters), reauthState(req)]);
  // 申請者・町内会管理者の名前を表示するので、個人情報の閲覧として記録する
  await req.auditPersonalData({ category: 'officers', resource: 'admin-associations', targets: result.associations.map(item => `association:${item.id}`) });
  return res.json({ ...result, ...reauth });
}));

systemAssociationsRouter.get(`${base}/api/associations/:associationId`, handle(async (req, res) => {
  const detail = await service(req).associationDetail(req.params.associationId);
  await req.auditPersonalData({ category: 'officers', resource: 'admin-association-detail', data: { association: detail.id },
    targets: [...detail.officers, ...detail.members].map(item => item.userId).filter(Boolean).map(id => `user:${id}`) });
  return res.json(detail);
}));

systemAssociationsRouter.post(`${base}/api/reauth`, verifyCsrfToken, reauthHandler);

const action = (name, run, { reauth = false } = {}) => [
  verifyCsrfToken, ...(reauth ? [requireRecentReauth] : []),
  handle(async (req, res) => {
    const result = await run(req);
    await systemAudit(req, name, { associationId: req.params.associationId, name: result?.name });
    return res.json({ ok: true, ...result });
  })
];
systemAssociationsRouter.post(`${base}/api/associations/:associationId/approve`, ...action('association_approved', req => service(req).approve(req.params.associationId, req.user, meta(req))));
systemAssociationsRouter.post(`${base}/api/associations/:associationId/hide`, ...action('association_hidden', req => service(req).hide(req.params.associationId, req.user, meta(req))));
systemAssociationsRouter.post(`${base}/api/associations/:associationId/restore`, ...action('association_restored', req => service(req).restore(req.params.associationId, req.user, meta(req))));
systemAssociationsRouter.delete(`${base}/api/associations/:associationId`, ...action('association_deleted', req => service(req).permanentlyDelete(req.params.associationId, req.body?.confirmName), { reauth: true }));
