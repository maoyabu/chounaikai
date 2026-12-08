// システム管理者メニュー「データ管理」: 町内会 DB（chounaikai）のバックアップ・復元。
// - バックアップは EJSON の ZIP。DB 内（GridFS）に最新 1 件だけ保存し、ダウンロードできる。
// - 復元は 1 件ずつ読み込んで書き込む（Heroku 512MB でも全体をメモリに載せない）。
// - 書き換えを始める前に、ZIP の全件・暗号鍵・形式をすべて検査する。
import { Readable } from 'node:stream';
import archiver from 'archiver';
import unzipper from 'unzipper';
import mongoose from 'mongoose';
import { PERSONAL_DATA_FIELDS, isPersonalDataCiphertext, decryptPersonalData, getPersonalDataPath, personalDataKeyring } from '../security/personalDataCrypto.js';
import { decryptMfaSecret } from './mfaService.js';
import { decryptDriveSecret } from './driveService.js';
import { decryptStripeSecret } from './stripeConnectionService.js';

const { BSON, GridFSBucket } = mongoose.mongo;
const { EJSON } = BSON;

export const BACKUP_FORMAT = 'chounaikai-ejson-v1';
export const BACKUP_DATABASE = 'chounaikai';
export const BACKUP_BUCKET = 'chounaikai_backups';
export const BACKUP_LOG = 'chounaikai_backup_log';
export const SYSTEM_AUDIT_LOG = 'chounaikai_system_audit_logs';
export const LOCK_COLLECTION = 'chounaikai_system_locks';
export const SESSION_COLLECTION = 'chounaikai_sessions';
export const RESTORE_CONFIRM_TEXT = 'chounaikai';
const META_FILE = 'BACKUP_META.json';
const INSERT_BATCH = 1000;
const LOCK_ID = 'data-operation';
const LOCK_MS = 2 * 60 * 60 * 1000;

// バックアップにも復元にも含めないもの（この環境の運用記録・一時データ・ログイン状態）
const EXCLUDED = new Set([
  `${BACKUP_BUCKET}.files`, `${BACKUP_BUCKET}.chunks`, BACKUP_LOG, SYSTEM_AUDIT_LOG, LOCK_COLLECTION,
  SESSION_COLLECTION, 'chounaikai_auth_rate_limits', 'chounaikai_line_flows', 'chounaikai_passkey_flows'
]);
export const isExcludedCollection = name => name.startsWith('system.') || EXCLUDED.has(name);

const fail = (message, status = 400) => Object.assign(new Error(message), { status, expose: true });
export const busyError = () => fail('バックアップまたは復元が実行中です。終わってからもう一度お試しください。', 409);

export const backupFileName = (date = new Date()) =>
  `chounaikai-${new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, '').replace(/:/g, '-')}-JST.zip`;
export const jstDay = date => new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

// ZIP 内の「[ {...}, {...} ]」を 1 件ずつ取り出す。文字列中の括弧は数えない。
export async function* readBackupDocuments(entry, collection) {
  const notArray = () => fail(`${collection}.json は配列ではありません。`);
  const broken = () => fail(`${collection}.json の形式が正しくありません。ファイルが壊れている可能性があります。`);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let state = 'start', depth = 0, inString = false, escaped = false, carry = '';
  function* scan(text) {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (state === 'element') {
        if (inString) {
          if (escaped) escaped = false;
          else if (c === '\\') escaped = true;
          else if (c === '"') inString = false;
        } else if (c === '"') inString = true;
        else if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') {
          depth--;
          if (depth === 0) {
            const doc = EJSON.parse(carry + text.slice(start, i + 1), { relaxed: false });
            carry = ''; state = 'between';
            if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw broken();
            yield doc;
          }
        }
        continue;
      }
      if (c === ' ' || c === '\n' || c === '\r' || c === '\t') continue;
      if (state === 'start') { if (c !== '[') throw notArray(); state = 'between'; }
      else if (state === 'between') {
        if (c === ',') continue;
        if (c === ']') state = 'end';
        else if (c === '{') { state = 'element'; depth = 1; inString = false; escaped = false; start = i; }
        else throw broken();
      } else throw broken();
    }
    if (state === 'element') carry += text.slice(start);
  }
  const source = typeof entry.stream === 'function' ? entry.stream() : [await entry.buffer()];
  try {
    for await (const chunk of source) yield* scan(decoder.decode(chunk, { stream: true }));
    yield* scan(decoder.decode());
  } catch (error) {
    if (error.expose) throw error;
    throw broken();
  }
  if (state === 'start') throw notArray();
  if (state !== 'end') throw broken();
}

// 復元先の暗号鍵でバックアップ内の暗号文を読めるかを確かめる（読めないまま復元するとログインや住所表示が壊れる）
export const createKeyCheckers = ({ ring, mfaKey, driveKeyConfigured = Boolean(process.env.DRIVE_ENCRYPTION_KEY), stripeKeyConfigured = Boolean(process.env.STRIPE_ENCRYPTION_KEY) } = {}) => {
  const checkers = {};
  for (const [collection, fields] of Object.entries(PERSONAL_DATA_FIELDS)) {
    checkers[collection] = { label: '住所・電話番号などの個人情報', check: doc => {
      for (const field of fields) {
        const value = getPersonalDataPath(doc, field);
        if (!isPersonalDataCiphertext(value)) continue;
        decryptPersonalData(value, collection, doc._id, field, ring || personalDataKeyring());
      }
    } };
  }
  if (mfaKey) checkers.chounaikai_mfa_credentials = { label: '管理者の多要素認証', check: doc => {
    if (doc.encryptedSecret) decryptMfaSecret(doc.encryptedSecret, doc.user, mfaKey);
  } };
  if (driveKeyConfigured) checkers.driveconnections = { label: 'Google Drive 連携', check: doc => {
    for (const field of ['clientSecret', 'refreshToken']) if (doc[field]) decryptDriveSecret(doc[field], doc.association);
  } };
  if (stripeKeyConfigured) checkers.stripe_connections = { label: 'オンライン決済（Stripe）連携', check: doc => {
    for (const field of ['secretKey', 'webhookSecret']) if (doc[field]) decryptStripeSecret(doc[field], doc.association);
  } };
  return checkers;
};

export const createSystemBackupService = ({ getDb = () => mongoose.connection.db, keyCheckers = () => createKeyCheckers(), now = () => new Date(), afterRestore = async () => {}, logger = console } = {}) => {
  const col = name => getDb().collection(name);
  const bucket = () => new GridFSBucket(getDb(), { bucketName: BACKUP_BUCKET });

  // 複数の dyno・再起動をまたいでも同時に走らないよう、DB にロックを置く
  const withLock = async (owner, operation) => {
    const at = now();
    try {
      await col(LOCK_COLLECTION).findOneAndUpdate(
        { _id: LOCK_ID, $or: [{ expiresAt: { $lte: at } }, { expiresAt: { $exists: false } }] },
        { $set: { owner, startedAt: at, expiresAt: new Date(at.getTime() + LOCK_MS) } },
        { upsert: true }
      );
    } catch (error) {
      if (error.code === 11000) throw busyError();
      throw error;
    }
    try { return await operation(); }
    finally { await col(LOCK_COLLECTION).deleteOne({ _id: LOCK_ID, owner }).catch(error => logger.error('ロック解除に失敗:', error.message)); }
  };

  const jsonArray = async function* (cursor) {
    yield '[';
    let first = true;
    for await (const doc of cursor) { yield `${first ? '\n' : ',\n'}${EJSON.stringify(doc, { relaxed: false })}`; first = false; }
    yield '\n]\n';
  };

  const writeBackup = async ({ trigger, actor }) => {
    const db = getDb();
    const createdAt = now();
    const filename = backupFileName(createdAt);
    const collections = (await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name).filter(name => !isExcludedCollection(name)).sort();
    const archive = archiver('zip', { zlib: { level: 9 } });
    const upload = bucket().openUploadStream(filename, { metadata: { trigger, format: BACKUP_FORMAT, createdAt } });
    const finished = new Promise((resolve, reject) => { upload.once('finish', resolve); upload.once('error', reject); archive.once('error', reject); });
    finished.catch(() => {});
    try {
      archive.pipe(upload);
      archive.append(EJSON.stringify({ format: BACKUP_FORMAT, database: BACKUP_DATABASE, createdAt, collections }, null, 2, { relaxed: false }), { name: META_FILE });
      for (const name of collections) archive.append(Readable.from(jsonArray(db.collection(name).find({}))), { name: `${name}.json` });
      await archive.finalize();
      await finished;
    } catch (error) {
      archive.abort();
      await upload.abort().catch(() => {});
      throw error;
    }
    const file = { id: upload.id, filename, size: upload.length ?? upload.gridFSFile?.length ?? null };
    const entry = { fileId: file.id, filename, createdAt, trigger, status: 'success', size: file.size, collections: collections.length, ...(actor ? { actor } : {}) };
    await col(BACKUP_LOG).insertOne(entry);
    // 新しいバックアップの成功を記録してから、古いファイルを消す（最新 1 件だけ残す）
    for (const old of await bucket().find({ _id: { $ne: file.id } }).toArray()) {
      try { await bucket().delete(old._id); }
      catch (error) { logger.error('古いバックアップの削除に失敗:', error.message); }
    }
    return entry;
  };

  const createBackup = ({ trigger = 'manual', actor } = {}) => withLock(`backup:${trigger}`, async () => {
    try { return await writeBackup({ trigger, actor }); }
    catch (error) {
      await col(BACKUP_LOG).insertOne({ createdAt: now(), trigger, status: 'failed', error: String(error.message).slice(0, 500), ...(actor ? { actor } : {}) }).catch(() => {});
      throw error;
    }
  });

  const latestBackup = async () => {
    const files = await bucket().find({}).sort({ uploadDate: -1 }).limit(1).toArray();
    if (!files.length) return null;
    const log = await col(BACKUP_LOG).findOne({ fileId: files[0]._id });
    return { fileId: files[0]._id, filename: files[0].filename, size: files[0].length, createdAt: log?.createdAt || files[0].uploadDate, trigger: log?.trigger || files[0].metadata?.trigger };
  };
  const history = (limit = 10) => col(BACKUP_LOG).find({}).sort({ createdAt: -1 }).limit(limit).toArray();
  const openDownload = async fileId => {
    const latest = await latestBackup();
    if (!latest || String(latest.fileId) !== String(fileId)) throw fail('ダウンロードできるのは最新のバックアップだけです。画面を再読み込みしてください。', 404);
    return { ...latest, stream: bucket().openDownloadStream(latest.fileId) };
  };
  const automaticDoneToday = async (at = now()) => {
    const since = new Date(at.getTime() - 36 * 60 * 60 * 1000);
    const recent = await col(BACKUP_LOG).find({ trigger: 'automatic', status: 'success', createdAt: { $gte: since } }).toArray();
    return recent.some(entry => jstDay(new Date(entry.createdAt)) === jstDay(at));
  };

  // ---- 復元 ----
  const inspect = async filePath => {
    const directory = await unzipper.Open.file(filePath);
    const metaEntry = directory.files.find(entry => entry.path === META_FILE);
    if (!metaEntry) throw fail('町内会のバックアップではありません（BACKUP_META.json がありません）。家計簿・メニューのバックアップや DB 分離前のファイルは復元できません。');
    let meta;
    try { meta = EJSON.parse((await metaEntry.buffer()).toString('utf8'), { relaxed: false }); } catch { throw fail('バックアップの情報（BACKUP_META.json）を読み取れません。'); }
    if (meta?.database !== BACKUP_DATABASE || meta?.format !== BACKUP_FORMAT) throw fail('町内会のバックアップではありません。家計簿・メニューのバックアップや DB 分離前のファイルは復元できません。');
    const entries = [];
    for (const entry of directory.files) {
      if (entry.path === META_FILE || entry.type === 'Directory') continue;
      const collection = entry.path.endsWith('.json') ? entry.path.slice(0, -5) : '';
      if (!collection || entry.path !== `${collection}.json` || collection.includes('/') || collection.includes('\\') || collection.includes('$') || collection.includes('\0')) throw fail(`不正なファイルが含まれています（${String(entry.path).slice(0, 80)}）。`);
      if (isExcludedCollection(collection)) throw fail(`復元できないデータが含まれています（${collection}）。`);
      if (entries.some(item => item.collection === collection)) throw fail(`同じデータが重複しています（${collection}）。`);
      entries.push({ collection, entry });
    }
    const listed = Array.isArray(meta.collections) ? meta.collections : [];
    const names = entries.map(item => item.collection);
    if (listed.length !== names.length || listed.some(name => !names.includes(name))) throw fail('バックアップの一部が欠けています。ファイルが壊れている可能性があります。');
    if (!names.includes('users')) throw fail('ユーザーのデータが含まれていないため復元できません。');
    // 全件を読み、暗号鍵で読めるかも確かめる（ここではまだ何も書き換えない）
    const checkers = keyCheckers();
    const unreadable = {};
    for (const item of entries) {
      let count = 0;
      const checker = checkers[item.collection];
      for await (const doc of readBackupDocuments(item.entry, item.collection)) {
        count++;
        if (checker) { try { checker.check(doc); } catch { unreadable[checker.label] = (unreadable[checker.label] || 0) + 1; } }
      }
      item.count = count;
    }
    if (Object.keys(unreadable).length) {
      const detail = Object.entries(unreadable).map(([label, count]) => `${label} ${count} 件`).join('・');
      throw fail(`この環境の暗号鍵では読めないデータが含まれています（${detail}）。バックアップを取った環境と同じ暗号鍵（PERSONAL_DATA_ENCRYPTION_KEY・MFA_ENCRYPTION_KEY など）を設定してから復元してください。データは変更していません。`);
    }
    return { meta, entries };
  };

  const restore = (filePath, { actor, onProgress = () => {} } = {}) => withLock('restore', async () => {
    const { meta, entries } = await inspect(filePath);
    onProgress({ phase: 'pre-backup', done: 0, total: entries.length });
    // 取り消し用に、今の状態をバックアップしておく
    const before = await writeBackup({ trigger: 'pre-restore', actor });
    // 復元前のログインはすべて無効にする（ユーザーが入れ替わるため。実行した管理者もログインし直す）
    await col(SESSION_COLLECTION).deleteMany({});
    const results = [];
    onProgress({ phase: 'restore', done: 0, total: entries.length });
    for (const { collection, entry, count } of entries) {
      const target = col(collection);
      try {
        await target.deleteMany({});
        let batch = [];
        for await (const doc of readBackupDocuments(entry, collection)) {
          batch.push(doc);
          if (batch.length >= INSERT_BATCH) { await target.insertMany(batch, { ordered: false }); batch = []; }
        }
        if (batch.length) await target.insertMany(batch, { ordered: false });
      } catch (error) {
        throw Object.assign(fail(`${collection} の復元中にエラーが発生しました（${error.message}）。復元前のバックアップ（${before.filename}）が保存されています。同じファイルでもう一度復元するか、復元前のバックアップで元に戻してください。`, 500), { cause: error });
      }
      results.push({ collection, count });
      onProgress({ phase: 'restore', done: results.length, total: entries.length, collection });
    }
    // バックアップに無いコレクションは、バックアップ時点では無かった（または空だった）データなので空にする
    const restored = new Set(results.map(item => item.collection));
    const cleared = [];
    for (const { name } of await getDb().listCollections({}, { nameOnly: true }).toArray()) {
      if (isExcludedCollection(name) || restored.has(name)) continue;
      const { deletedCount } = await col(name).deleteMany({});
      if (deletedCount) cleared.push({ collection: name, count: deletedCount });
    }
    await afterRestore();
    return { backupCreatedAt: meta.createdAt, preRestoreBackup: before.filename, collections: results, cleared };
  });

  return { createBackup, latestBackup, history, openDownload, automaticDoneToday, inspect, restore, withLock };
};

// 毎日 3:00（日本時間）以降に、その日の自動バックアップが無ければ作る。再起動で 3:00 を逃しても後で補う。
export const startDailyBackupScheduler = ({ service, hour = 3, intervalMs = 10 * 60 * 1000, firstDelayMs = 60 * 1000, now = () => new Date(), logger = console }) => {
  let running = false;
  const check = async () => {
    if (running) return;
    const at = now();
    if (Number(new Date(at.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(11, 13)) < hour) return;
    running = true;
    try {
      if (await service.automaticDoneToday(at)) return;
      const entry = await service.createBackup({ trigger: 'automatic' });
      logger.log(`町内会の自動バックアップ成功: ${entry.filename}`);
    } catch (error) {
      if (error.status === 409) return; // 手動バックアップ・復元の実行中。次の確認で行う
      logger.error('町内会の自動バックアップ失敗:', error.message);
    } finally { running = false; }
  };
  const first = setTimeout(check, firstDelayMs); first.unref?.();
  const timer = setInterval(check, intervalMs); timer.unref?.();
  logger.log(`町内会の自動バックアップ予約: 毎日 ${hour}:00（日本時間）以降に 1 回`);
  return { check, stop() { clearTimeout(first); clearInterval(timer); } };
};
