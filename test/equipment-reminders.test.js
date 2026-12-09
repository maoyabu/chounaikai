import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { equipmentOfficerNotice, runEquipmentReminders, dueReminderDay, dueInventoryReminders, addDays } from '../src/services/equipmentService.js';
import { AssociationEquipment, EquipmentSettings, EquipmentReminder } from '../src/models/equipment.js';
import { NeighborhoodAssociation } from '../src/models/neighborhoodAssociation.js';
import { AnnualOfficer } from '../src/models/annualOfficer.js';
import { AssociationMembership } from '../src/models/associationMembership.js';
import { RoleDefinition, RoleAssignment } from '../src/models/role.js';
import { Notification } from '../src/models/notification.js';
import { NotificationSettings } from '../src/models/notificationSettings.js';

const id = () => new mongoose.Types.ObjectId();
const association = id(), officer = id();
const q = value => ({ select() { return this; }, lean: async () => value, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } });
const officers = t => {
  t.mock.method(RoleDefinition, 'find', () => ({ distinct: async () => [] }));
  t.mock.method(RoleAssignment, 'find', () => ({ distinct: async () => [] }));
  t.mock.method(AnnualOfficer, 'find', () => ({ distinct: async () => [officer] }));
  t.mock.method(AssociationMembership, 'find', () => ({ distinct: async () => [officer] }));
};
// 記録（送信済みキー）をメモリ上に持つ。単体 MongoDB と同じく重複キーは 11000 で失敗する
const ledger = t => {
  const keys = new Set(), notices = [];
  t.mock.method(EquipmentReminder, 'create', async ([record]) => { if (keys.has(record.key)) throw Object.assign(new Error('duplicate'), { code: 11000 }); keys.add(record.key); });
  t.mock.method(EquipmentReminder, 'deleteOne', async ({ key }) => { keys.delete(key); });
  t.mock.method(Notification, 'insertMany', async records => { notices.push(...records); });
  return { keys, notices };
};

// このファイルの最初のテストで、トランザクション非対応（単体 MongoDB）と判定させる
test('standalone MongoDB keeps the sent key when a reminder is already recorded', async t => {
  const previousDb = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');
  Object.defineProperty(mongoose.connection, 'db', { configurable: true, writable: true, value: { admin: () => ({ command: async () => ({}) }) } });
  t.after(() => { delete mongoose.connection.db; if (previousDb) Object.defineProperty(mongoose.connection, 'db', previousDb); });
  officers(t); const { keys, notices } = ledger(t);
  const input = { associationId: association, key: 'expiry:item:2026-12-31:d7', type: 'equipment_expiry', title: '期限', body: '確認' };
  for (let hour = 0; hour < 5; hour++) await equipmentOfficerNotice(input);
  assert.equal(notices.length, 1);
  assert.ok(keys.has(input.key));
});

test('due reminder day picks only the latest threshold reached', () => {
  assert.equal(dueReminderDay([30, 7], '2026-11-30', '2026-12-31'), null); // 31日前
  assert.equal(dueReminderDay([30, 7], '2026-12-01', '2026-12-31'), 30);
  assert.equal(dueReminderDay([30, 7], '2026-12-20', '2026-12-31'), 30);
  assert.equal(dueReminderDay([30, 7], '2026-12-24', '2026-12-31'), 7);
  assert.equal(dueReminderDay([30, 7], '2026-12-31', '2026-12-31'), 7);
  assert.equal(dueReminderDay([30, 7], '2027-01-01', '2026-12-31'), null); // 期限切れ
  assert.equal(dueReminderDay([7, 0], '2026-12-31', '2026-12-31'), 0);
  assert.equal(addDays('2026-12-25', 7), '2027-01-01');
});

test('inventory reminders count days before the first day of each inventory month', () => {
  const settings = { inventoryStartMonth: '2026-10', inventoryIntervalMonths: 3 };
  assert.deepEqual(dueInventoryReminders(settings, [7, 1], '2026-12-24'), []);
  assert.deepEqual(dueInventoryReminders(settings, [7, 1], '2026-12-25'), [{ period: '2027-01', startDate: '2027-01-01', day: 7, left: 7 }]);
  assert.deepEqual(dueInventoryReminders(settings, [7, 1], '2026-12-31'), [{ period: '2027-01', startDate: '2027-01-01', day: 1, left: 1 }]);
  // 開始当日は送信済みの「1日前」と同じキーになるので再送されない
  assert.deepEqual(dueInventoryReminders(settings, [7, 1], '2027-01-01').map(r => r.day), [1]);
  assert.deepEqual(dueInventoryReminders(settings, [7, 1], '2027-01-02'), []);
  assert.deepEqual(dueInventoryReminders(settings, [7, 1], '2026-09-25').map(r => r.period), ['2026-10']);
  assert.deepEqual(dueInventoryReminders(settings, [7, 1], '2026-06-25'), []); // スタート年月より前
});

test('hourly runs send each inventory and expiry reminder only on the two configured days', async t => {
  officers(t); const { notices } = ledger(t);
  t.mock.method(NeighborhoodAssociation, 'find', () => q([{ _id: association }]));
  t.mock.method(EquipmentSettings, 'findOne', () => q({ inventoryStartMonth: '2026-10', inventoryIntervalMonths: 3, expiryAlertMonths: 1 }));
  t.mock.method(NotificationSettings, 'findOne', () => q({ reminderDays: { equipment_inventory: [5, 1], equipment_expiry: [10, 3] } }));
  const water = { _id: id(), name: '保存水', place: '倉庫', quantity: 5, expiryDate: '2027-01-10' };
  t.mock.method(AssociationEquipment, 'find', filter => q([water].filter(item => item.expiryDate >= filter.expiryDate.$gte && item.expiryDate <= filter.expiryDate.$lte)));
  // 12/20〜1/12 まで、毎日24回（1時間ごと）実行する
  for (let date = '2026-12-20'; date <= '2027-01-12'; date = addDays(date, 1)) {
    for (let hour = 0; hour < 24; hour++) await runEquipmentReminders(new Date(`${date}T${String(hour).padStart(2, '0')}:30:00+09:00`));
  }
  const inventory = notices.filter(n => n.type === 'equipment_inventory'), expiry = notices.filter(n => n.type === 'equipment_expiry');
  assert.deepEqual(inventory.map(n => n.title), ['2027年01月の設備・備品棚卸し（あと5日）', '2027年01月の設備・備品棚卸し（あと1日）']);
  assert.deepEqual(expiry.map(n => n.title), ['保存水の期限が近づいています（あと10日）', '保存水の期限が近づいています（あと3日）']);
  assert.ok(notices.every(n => String(n.recipient) === String(officer)));
});
