// システム管理の危険な操作（ダウンロード・復元・権限変更・削除など）の前の本人確認と、操作の記録。
// 本人確認はパスワード＋（登録済みなら）認証アプリのコードか復旧コード。10 分間有効で、
// データ管理・ユーザー管理など、システム管理の画面どうしで共有する。
import mongoose from 'mongoose';
import { passwordFingerprint } from '../services/mfaService.js';
import { SYSTEM_AUDIT_LOG } from '../services/systemBackupService.js';

export { SYSTEM_AUDIT_LOG };
export const REAUTH_MS = 10 * 60 * 1000;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

export const systemAudit = async (req, action, detail = {}) => {
  try {
    await mongoose.connection.db.collection(SYSTEM_AUDIT_LOG).insertOne({
      at: new Date(), action, detail, actor: req.user?._id || null, actorName: req.user?.displayname || req.user?.username || '', ip: req.ip
    });
  } catch (error) { console.error('システム管理の監査ログ記録に失敗:', error.message); }
};

export const reauthUntil = req => {
  const record = req.session?.systemReauth;
  if (!record || !req.user || record.userId !== String(req.user._id) || record.passwordFingerprint !== passwordFingerprint(req.user)) return null;
  const until = record.at + REAUTH_MS;
  return until > Date.now() ? until : null;
};

export const requireRecentReauth = (req, res, next) => reauthUntil(req)
  ? next()
  : res.status(403).json({ error: '安全のため、もう一度本人確認をしてください。', reauthRequired: true });

export const reauthHandler = async (req, res, next) => {
  try {
    const failures = req.session.systemReauthFailures;
    if (failures && Date.now() - failures.since < FAILURE_WINDOW_MS && failures.count >= MAX_FAILURES) {
      return res.status(429).json({ error: '本人確認に続けて失敗したため、15 分ほど時間をおいてからお試しください。' });
    }
    const mfa = req.app.locals.mfaService;
    try {
      await mfa.checkPassword(req.user, req.body.password);
      const enrollment = await mfa.getEnrollmentState?.(req.user);
      if (enrollment?.credential?.enabledAt) await mfa.prove(req.user, { code: req.body.code, recoveryCode: req.body.recoveryCode });
    } catch (error) {
      if (error.status !== 400) throw error;
      const current = failures && Date.now() - failures.since < FAILURE_WINDOW_MS ? failures : { count: 0, since: Date.now() };
      req.session.systemReauthFailures = { ...current, count: current.count + 1 };
      await systemAudit(req, 'reauth_failed');
      return res.status(400).json({ error: error.message });
    }
    delete req.session.systemReauthFailures;
    req.session.systemReauth = { userId: String(req.user._id), passwordFingerprint: passwordFingerprint(req.user), at: Date.now() };
    await systemAudit(req, 'reauth_succeeded');
    return res.json({ reauthUntil: reauthUntil(req) });
  } catch (error) { return next(error); }
};

// 画面に「本人確認が必要か」「多要素認証の入力欄を出すか」を伝える
export const reauthState = async req => {
  const enrollment = await req.app.locals.mfaService.getEnrollmentState?.(req.user);
  return { reauthUntil: reauthUntil(req), mfaEnrolled: Boolean(enrollment?.credential?.enabledAt) };
};
