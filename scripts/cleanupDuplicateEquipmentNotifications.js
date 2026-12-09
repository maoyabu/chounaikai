import 'dotenv/config';
import { connectDatabase, disconnectDatabase } from '../src/db/connect.js';
import { Notification } from '../src/models/notification.js';

// 設備・備品の棚卸し・期限アラートが重複して届いたものを片付ける。
// 同じ受信者・同じ種類・同じ件名・同じ備品の通知は、最初に届いた1件だけ残す
// （どれか1件でも既読なら残す1件を既読にする）。
// 既定は確認のみ。--apply を付けたときだけ削除する。
const apply = process.argv.includes('--apply');
const mongoUri = String(process.env.MONGODB_URI || '').trim();
if (!mongoUri) throw new Error('MONGODB_URI is required');
await connectDatabase(mongoUri, process.env.NODE_ENV || 'development');

try {
  const groups = await Notification.aggregate([
    { $match: { type: { $in: ['equipment_inventory', 'equipment_expiry'] } } },
    { $sort: { createdAt: 1, _id: 1 } },
    { $group: {
      _id: { association: '$association', recipient: '$recipient', type: '$type', title: '$title', relatedId: '$relatedId' },
      ids: { $push: '$_id' }, readAt: { $min: '$readAt' }, count: { $sum: 1 }
    } },
    { $match: { count: { $gt: 1 } } }
  ]);
  const duplicateIds = groups.flatMap(group => group.ids.slice(1));
  const byType = groups.reduce((counts, group) => ({ ...counts, [group._id.type]: (counts[group._id.type] || 0) + group.count - 1 }), {});
  console.log(`重複している通知のまとまり: ${groups.length}件`);
  console.log(`削除対象: ${duplicateIds.length}件`, byType);
  if (!apply) {
    console.log('確認のみ実行しました。削除するには --apply を付けて実行してください。');
  } else {
    for (const group of groups) if (group.readAt) await Notification.updateOne({ _id: group.ids[0], readAt: null }, { $set: { readAt: group.readAt } });
    for (let i = 0; i < duplicateIds.length; i += 1000) await Notification.deleteMany({ _id: { $in: duplicateIds.slice(i, i + 1000) } });
    console.log(`${duplicateIds.length}件の重複通知を削除しました。`);
  }
} finally {
  await disconnectDatabase();
}
