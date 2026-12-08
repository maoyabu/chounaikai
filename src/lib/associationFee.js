// 町内会費（年額）は年度ごとに設定する。未設定の年度は 0（受け付けない）として扱う。
// 旧仕様の基本設定の金額（annualAssociationFee）は自動では使わない。年度設定の入力欄の初期値にだけ使う。
export const FEE_MIN = 50; // Stripe の日本円の最低決済額
export const FEE_MAX = 1000000; // PayPay の1回あたりの上限に合わせる

export const feeEntryForYear = (association, fiscalYear) => (association?.annualFees || []).find(item => item.fiscalYear === fiscalYear) || null;
export const feeForYear = (association, fiscalYear) => Number(feeEntryForYear(association, fiscalYear)?.amount) || 0;

export const parseAnnualFee = input => {
  const text = typeof input === 'string' ? input.normalize('NFKC').replace(/[,\s円]/g, '') : '';
  if (!/^\d{1,7}$/.test(text)) throw Object.assign(new Error('町内会費は半角数字（円）で入力してください。'), { status: 400, expose: true });
  const amount = Number(text);
  if (amount !== 0 && (amount < FEE_MIN || amount > FEE_MAX)) throw Object.assign(new Error(`町内会費は${FEE_MIN}円以上${FEE_MAX.toLocaleString('ja-JP')}円以下で入力してください。集金しない年度は0を入力します。`), { status: 400, expose: true });
  return amount;
};

// 納付期限は日本時間の日付（YYYY-MM-DD）で持つ
export const parseDueDate = input => {
  if (input !== undefined && input !== null && typeof input !== 'string') throw Object.assign(new Error('納付期限の日付を確認してください。'), { status: 400, expose: true });
  const text = (input || '').trim();
  if (!text) return '';
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const date = match && new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (!date || date.getUTCMonth() !== Number(match[2]) - 1 || date.getUTCDate() !== Number(match[3])) throw Object.assign(new Error('納付期限の日付を確認してください。'), { status: 400, expose: true });
  return text;
};
export const formatDueDate = dueDate => {
  const match = String(dueDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${Number(match[1])}年${Number(match[2])}月${Number(match[3])}日` : '';
};
// 期限日の終わり（日本時間 23:59:59）を過ぎたら期限切れ
export const dueDateEnd = dueDate => new Date(`${dueDate}T23:59:59.999+09:00`);
// 期限の1週間前の朝9時（日本時間）に未納者へ通知する
export const REMINDER_DAYS_BEFORE = 7;
export const reminderTime = dueDate => new Date(new Date(`${dueDate}T09:00:00+09:00`).getTime() - REMINDER_DAYS_BEFORE * 24 * 60 * 60 * 1000);
export const collectionStarted = entry => Boolean(entry?.collectionStartedAt && Number(entry.amount) > 0);

// コンビニ払いの払込期限などの日時を「12月15日（火）23:59」の形で表示する（日本時間）
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
export const formatJstDeadline = value => {
  const date = new Date(new Date(value).getTime() + 9 * 60 * 60 * 1000);
  if (Number.isNaN(date.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${date.getUTCMonth() + 1}月${date.getUTCDate()}日（${WEEKDAYS[date.getUTCDay()]}）${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
};
// 払込期限の前日 9:00（日本時間）
export const konbiniReminderTime = expiresAt => {
  const jst = new Date(new Date(expiresAt).getTime() + 9 * 60 * 60 * 1000);
  const day = jst.toISOString().slice(0, 10);
  return new Date(new Date(`${day}T09:00:00+09:00`).getTime() - 24 * 60 * 60 * 1000);
};
