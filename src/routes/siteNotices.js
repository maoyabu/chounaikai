import express from 'express';
import { requireSystemAdmin } from '../middleware/auth.js';
import { provideCsrfToken, verifyCsrfToken } from '../middleware/csrf.js';
import { siteNoticeStore } from '../services/siteNoticeService.js';

// システム管理者メニュー: サイト上部に表示するお知らせの管理
export const siteNoticesRouter = express.Router();
const base = '/admin/notices';
const fail = (res, next) => error => (error.expose ? res.status(error.status || 400).json({ error: error.message }) : next(error));

siteNoticesRouter.use(base, requireSystemAdmin, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
siteNoticesRouter.get(base, provideCsrfToken, (_req, res) => res.render('admin-notices', { title: 'お知らせ管理' }));
siteNoticesRouter.get(`${base}/api/notices`, async (_req, res, next) => {
  try {
    const [notices, settings] = await Promise.all([siteNoticeStore.list(), siteNoticeStore.getSettings()]);
    res.json({ notices, settings });
  } catch (error) { next(error); }
});
siteNoticesRouter.post(`${base}/api/notices`, verifyCsrfToken, (req, res, next) => siteNoticeStore.create(req.body, req.user?._id).then(notice => res.status(201).json(notice), fail(res, next)));
siteNoticesRouter.put(`${base}/api/notices/:id`, verifyCsrfToken, (req, res, next) => siteNoticeStore.update(req.params.id, req.body, req.user?._id).then(notice => res.json(notice), fail(res, next)));
siteNoticesRouter.delete(`${base}/api/notices/:id`, verifyCsrfToken, (req, res, next) => siteNoticeStore.remove(req.params.id).then(() => res.sendStatus(204), fail(res, next)));
siteNoticesRouter.put(`${base}/api/notice-settings`, verifyCsrfToken, (req, res, next) => siteNoticeStore.saveSettings(req.body).then(settings => res.json(settings), fail(res, next)));
