import express from 'express';
import { requireSystemAdmin } from '../middleware/auth.js';
import { provideCsrfToken, verifyCsrfToken } from '../middleware/csrf.js';
import { systemAudit, requireRecentReauth, reauthHandler, reauthState } from '../middleware/systemReauth.js';
import { createSystemUserService, USER_STATUSES } from '../services/systemUserService.js';

// システム管理者メニュー: ユーザー管理
export const systemUsersRouter = express.Router();
const base = '/admin/users';
const service = req => req.app.locals.systemUserService || (req.app.locals.systemUserService = createSystemUserService());
const handle = fn => async (req, res, next) => {
  try { return await fn(req, res); }
  catch (error) { return error.expose ? res.status(error.status || 400).json({ error: error.message }) : next(error); }
};

systemUsersRouter.use(base, requireSystemAdmin, (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); res.set('Referrer-Policy', 'no-referrer'); next(); });

systemUsersRouter.get(base, provideCsrfToken, (_req, res) => res.render('admin-users', { title: 'ユーザー管理', statuses: USER_STATUSES }));

systemUsersRouter.get(`${base}/api/users`, handle(async (req, res) => {
  const filters = Object.fromEntries(['association', 'role', 'status', 'q'].map(key => [key, typeof req.query[key] === 'string' ? req.query[key].slice(0, 100) : '']));
  const [result, reauth] = await Promise.all([service(req).listUsers(filters, req.user._id), reauthState(req)]);
  // メールアドレスなどを表示するので、個人情報の閲覧として記録する（記録できなければ表示しない）
  await req.auditPersonalData({ category: 'accounts', resource: 'admin-users', targets: result.users.map(user => `user:${user.id}`) });
  return res.json({ ...result, ...reauth });
}));

systemUsersRouter.get(`${base}/api/users/:userId`, handle(async (req, res) => {
  const detail = await service(req).userDetail(req.params.userId, req.user._id);
  await req.auditPersonalData({ category: 'accounts', resource: 'admin-user-detail' });
  return res.json(detail);
}));

systemUsersRouter.post(`${base}/api/reauth`, verifyCsrfToken, reauthHandler);

const action = (name, run, { reauth = false } = {}) => [
  verifyCsrfToken, ...(reauth ? [requireRecentReauth] : []),
  handle(async (req, res) => {
    const result = await run(req);
    await systemAudit(req, name, { userId: req.params.userId, ...(result?.username ? { username: result.username } : {}), ...(typeof result?.isAdmin === 'boolean' ? { isAdmin: result.isAdmin } : {}) });
    return res.json({ ok: true, ...result });
  })
];
systemUsersRouter.post(`${base}/api/users/:userId/password-reset`, ...action('user_password_reset_sent', req => service(req).sendPasswordReset(req.params.userId)));
systemUsersRouter.post(`${base}/api/users/:userId/logout`, ...action('user_logged_out', req => service(req).forceLogout(req.params.userId, req.user._id)));
systemUsersRouter.post(`${base}/api/users/:userId/mfa-reset`, ...action('user_mfa_reset', req => service(req).resetMfa(req.params.userId, req.user._id), { reauth: true }));
systemUsersRouter.post(`${base}/api/users/:userId/admin`, ...action('user_admin_changed', req => {
  if (typeof req.body.isAdmin !== 'boolean') throw Object.assign(new Error('入力内容を確認してください。'), { status: 400, expose: true });
  return service(req).setAdmin(req.params.userId, req.body.isAdmin, req.user._id);
}, { reauth: true }));
systemUsersRouter.delete(`${base}/api/users/:userId`, ...action('user_deleted', req => service(req).deleteUser(req.params.userId, req.user._id), { reauth: true }));
