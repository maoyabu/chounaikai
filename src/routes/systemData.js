import express from 'express';
import multer from 'multer';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { requireSystemAdmin } from '../middleware/auth.js';
import { provideCsrfToken, verifyCsrfToken } from '../middleware/csrf.js';
import { passwordFingerprint } from '../services/mfaService.js';
import { SYSTEM_AUDIT_LOG, RESTORE_CONFIRM_TEXT } from '../services/systemBackupService.js';

// システム管理者メニュー: データ管理（町内会 DB のバックアップ・ダウンロード・復元）
export const systemDataRouter = express.Router();
const base = '/admin/data';
export const REAUTH_MS = 10 * 60 * 1000;
const REAUTH_MAX_FAILURES = 5;
const REAUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const JOB_TTL_MS = 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uploadDir = path.join(os.tmpdir(), 'chounaikai-restore');
const upload = multer({ dest: uploadDir, limits: { fileSize: 200 * 1024 * 1024, files: 1, fields: 5 } });

const service = req => req.app.locals.systemBackupService;
const jobs = new Map();
const jobView = job => ({ id: job.id, kind: job.kind, status: job.status, phase: job.phase, done: job.done, total: job.total, collection: job.collection, result: job.result, error: job.error });
const runningJob = () => [...jobs.values()].find(job => job.status === 'running');
const startJob = (kind, work) => {
  for (const [id, job] of jobs) if (job.status !== 'running' && Date.now() - job.startedAt > JOB_TTL_MS) jobs.delete(id);
  const job = { id: randomUUID(), kind, status: 'running', startedAt: Date.now(), done: 0, total: null };
  jobs.set(job.id, job);
  void (async () => {
    try { job.result = await work(progress => Object.assign(job, progress)); job.status = 'success'; }
    catch (error) {
      job.status = 'failed';
      job.error = error.expose ? error.message : '処理に失敗しました。サーバーのログを確認してください。';
      if (!error.expose) console.error(`データ管理（${kind}）に失敗:`, error);
    }
  })();
  return job;
};

const audit = async (req, action, detail = {}) => {
  try {
    await mongoose.connection.db.collection(SYSTEM_AUDIT_LOG).insertOne({
      at: new Date(), action, detail, actor: req.user?._id || null, actorName: req.user?.displayname || req.user?.username || '', ip: req.ip
    });
  } catch (error) { console.error('システム管理の監査ログ記録に失敗:', error.message); }
};

// 危険な操作（ダウンロード・復元）の前の本人確認。パスワード＋（設定済みなら）多要素認証。10 分間有効
const reauthUntil = req => {
  const record = req.session?.systemReauth;
  if (!record || !req.user || record.userId !== String(req.user._id) || record.passwordFingerprint !== passwordFingerprint(req.user)) return null;
  const until = record.at + REAUTH_MS;
  return until > Date.now() ? until : null;
};
export const requireRecentReauth = (req, res, next) => reauthUntil(req)
  ? next()
  : res.status(403).json({ error: '安全のため、もう一度本人確認をしてください。', reauthRequired: true });

// 進捗の確認は、推測できない ID だけで行う（復元でログインが無効になった後も画面が結果を受け取れるように）
systemDataRouter.get(`${base}/api/jobs/:id`, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const job = UUID.test(req.params.id) ? jobs.get(req.params.id) : null;
  if (!job) return res.status(404).json({ error: '実行状況が見つかりません。サーバーが再起動した可能性があります。画面を再読み込みして状態を確認してください。' });
  return res.json(jobView(job));
});

systemDataRouter.use(base, requireSystemAdmin, (_req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('Referrer-Policy', 'no-referrer'); next(); });

systemDataRouter.get(base, provideCsrfToken, (_req, res) => res.render('admin-data', { title: 'データ管理', confirmText: RESTORE_CONFIRM_TEXT }));

systemDataRouter.get(`${base}/api/status`, async (req, res, next) => {
  try {
    const [latest, history, logs] = await Promise.all([
      service(req).latestBackup(), service(req).history(10),
      mongoose.connection.db.collection(SYSTEM_AUDIT_LOG).find({}).sort({ at: -1 }).limit(20).toArray()
    ]);
    const running = runningJob();
    const enrollment = await req.app.locals.mfaService.getEnrollmentState?.(req.user);
    res.json({
      latest: latest && { fileId: String(latest.fileId), filename: latest.filename, size: latest.size, createdAt: latest.createdAt, trigger: latest.trigger },
      history: history.map(entry => ({ filename: entry.filename || null, createdAt: entry.createdAt, trigger: entry.trigger, status: entry.status, size: entry.size ?? null, error: entry.error || null })),
      audit: logs.map(entry => ({ at: entry.at, action: entry.action, actorName: entry.actorName, detail: entry.detail })),
      running: running ? jobView(running) : null,
      reauthUntil: reauthUntil(req),
      mfaEnrolled: Boolean(enrollment?.credential?.enabledAt)
    });
  } catch (error) { next(error); }
});

systemDataRouter.post(`${base}/api/reauth`, verifyCsrfToken, async (req, res, next) => {
  try {
    const failures = req.session.systemReauthFailures;
    if (failures && Date.now() - failures.since < REAUTH_FAILURE_WINDOW_MS && failures.count >= REAUTH_MAX_FAILURES) {
      return res.status(429).json({ error: '本人確認に続けて失敗したため、15 分ほど時間をおいてからお試しください。' });
    }
    const mfa = req.app.locals.mfaService;
    try {
      await mfa.checkPassword(req.user, req.body.password);
      const enrollment = await mfa.getEnrollmentState?.(req.user);
      if (enrollment?.credential?.enabledAt) await mfa.prove(req.user, { code: req.body.code, recoveryCode: req.body.recoveryCode });
    } catch (error) {
      if (error.status !== 400) throw error;
      const current = failures && Date.now() - failures.since < REAUTH_FAILURE_WINDOW_MS ? failures : { count: 0, since: Date.now() };
      req.session.systemReauthFailures = { ...current, count: current.count + 1 };
      await audit(req, 'reauth_failed');
      return res.status(400).json({ error: error.message });
    }
    delete req.session.systemReauthFailures;
    req.session.systemReauth = { userId: String(req.user._id), passwordFingerprint: passwordFingerprint(req.user), at: Date.now() };
    await audit(req, 'reauth_succeeded');
    return res.json({ reauthUntil: reauthUntil(req) });
  } catch (error) { next(error); }
});

systemDataRouter.post(`${base}/api/backups`, verifyCsrfToken, async (req, res) => {
  if (runningJob()) return res.status(409).json({ error: 'バックアップまたは復元が実行中です。終わってからもう一度お試しください。' });
  const actor = req.user._id;
  await audit(req, 'backup_requested');
  const job = startJob('backup', async () => {
    const entry = await service(req).createBackup({ trigger: 'manual', actor });
    return { filename: entry.filename, size: entry.size, collections: entry.collections };
  });
  return res.status(202).json(jobView(job));
});

systemDataRouter.get(`${base}/api/backups/:fileId/download`, requireRecentReauth, async (req, res, next) => {
  try {
    const download = await service(req).openDownload(req.params.fileId);
    await audit(req, 'backup_downloaded', { filename: download.filename });
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename="${download.filename}"`);
    if (download.size) res.set('Content-Length', String(download.size));
    download.stream.on('error', error => { console.error('バックアップのダウンロードに失敗:', error.message); res.destroy(error); });
    download.stream.pipe(res);
  } catch (error) {
    if (error.expose) return res.status(error.status || 400).json({ error: error.message });
    return next(error);
  }
});

systemDataRouter.post(`${base}/api/restore`, verifyCsrfToken, requireRecentReauth, async (req, res, next) => {
  await fs.mkdir(uploadDir, { recursive: true }).catch(() => {});
  upload.single('backup')(req, res, async uploadError => {
    const filePath = req.file?.path;
    const discard = () => filePath ? fs.rm(filePath, { force: true }).catch(() => {}) : null;
    try {
      if (uploadError) { await discard(); return res.status(400).json({ error: uploadError.code === 'LIMIT_FILE_SIZE' ? 'ファイルが大きすぎます（200MB まで）。' : 'ファイルを受け取れませんでした。' }); }
      if (!req.file) return res.status(400).json({ error: 'バックアップの ZIP ファイルを選択してください。' });
      if (String(req.body.confirm || '').trim() !== RESTORE_CONFIRM_TEXT) { await discard(); return res.status(400).json({ error: `確認のため「${RESTORE_CONFIRM_TEXT}」と入力してください。` }); }
      if (runningJob()) { await discard(); return res.status(409).json({ error: 'バックアップまたは復元が実行中です。終わってからもう一度お試しください。' }); }
      const actor = req.user._id, actorReq = { user: req.user, ip: req.ip };
      const originalName = String(req.file.originalname || '').slice(0, 200);
      await audit(req, 'restore_started', { file: originalName });
      const job = startJob('restore', async onProgress => {
        try {
          const result = await service(req).restore(filePath, { actor, onProgress });
          await audit(actorReq, 'restore_completed', { file: originalName, backupCreatedAt: result.backupCreatedAt, preRestoreBackup: result.preRestoreBackup, collections: result.collections.length, documents: result.collections.reduce((sum, item) => sum + item.count, 0) });
          return result;
        } catch (error) {
          await audit(actorReq, 'restore_failed', { file: originalName, error: String(error.message).slice(0, 300) });
          throw error;
        } finally { await discard(); }
      });
      return res.status(202).json(jobView(job));
    } catch (error) { await discard(); return next(error); }
  });
});

export const _testing = { jobs };
