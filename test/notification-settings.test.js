import test from 'node:test';
import assert from 'node:assert/strict';
import { notificationCategory, NotificationSettings, notificationCategories, reminderDaysValues, reminderDaysFor, defaultNotificationChannel } from '../src/models/notificationSettings.js';
import { managementRouter } from '../src/routes/management.js';
import { requireLogin } from '../src/middleware/auth.js';
import { verifyCsrfToken } from '../src/middleware/csrf.js';

test('reminders share their channel settings and approval events map to settings', () => {
  assert.equal(notificationCategory('group_message_reminder'), 'group_message');
  assert.equal(notificationCategory('officer_network_reminder'), 'officer_network');
  assert.equal(notificationCategory('join_application_approved'), 'join');
  assert.equal(notificationCategory('household_link_requested'), 'household');
  assert.equal(notificationCategory('district_leader_assigned'), 'assignment');
});

test('settings save is login/permission/CSRF protected and scopes writes to the association', async t => {
  assert.ok(managementRouter.stack.some(layer => layer.handle === requireLogin));
  const route = managementRouter.stack.find(layer => layer.route?.path === '/:associationId/manage/notifications' && layer.route.methods.post).route;
  assert.equal(route.stack.length, 3); // permission, CSRF, handler
  assert.equal(route.stack[1].handle, verifyCsrfToken);
  let filter, update;
  t.mock.method(NotificationSettings, 'findOneAndUpdate', async (f, u) => { filter = f; update = u; });
  await route.stack.at(-1).handle({ params: { associationId: 'association-A' }, session: {}, body: { equipment_inventory_days_1: '7', equipment_inventory_days_2: '1', equipment_expiry_days_1: '7', equipment_expiry_days_2: '30', officer_announcement_push: 'on', question_email: 'on', alert_level_push: 'on', unknown_push: 'on', association: 'association-B' } }, { redirect: () => {} }, error => { throw error; });
  assert.equal(filter.association, 'association-A');
  assert.equal(update.$set.channels.alert_level.push, true);
  assert.equal(update.$set.channels.alert_level.email, false);
  assert.equal(update.$set.channels.officer_announcement.push, true);
  assert.equal(update.$set.channels.question.email, true);
  assert.equal(update.$set.channels.question.push, false);
  assert.equal(Object.keys(update.$set.channels).length, notificationCategories.length);
  assert.equal(update.$set.channels.unknown, undefined);
  assert.deepEqual(update.$set['reminderDays.equipment_inventory'], [7, 1]); assert.deepEqual(update.$set['reminderDays.equipment_expiry'], [30, 7]);
});

test('equipment reminder days accept two day counts per association and default to email', () => {
  assert.equal(reminderDaysValues({}, 'equipment_expiry'), null);
  assert.deepEqual(reminderDaysValues({ equipment_expiry_days_1: '3', equipment_expiry_days_2: '3' }, 'equipment_expiry'), [3]);
  assert.deepEqual(reminderDaysValues({ equipment_expiry_days_1: '0', equipment_expiry_days_2: '14' }, 'equipment_expiry'), [14, 0]);
  for (const value of ['', '-1', '1.5', '366', 'abc']) assert.throws(() => reminderDaysValues({ equipment_expiry_days_1: value, equipment_expiry_days_2: '1' }, 'equipment_expiry'), { status: 400 });
  assert.deepEqual(reminderDaysFor(null, 'equipment_inventory'), [7, 1]);
  assert.deepEqual(reminderDaysFor({ reminderDays: { equipment_expiry: [] } }, 'equipment_expiry'), [30, 7]);
  assert.deepEqual(reminderDaysFor({ reminderDays: { equipment_expiry: [10, 2] } }, 'equipment_expiry'), [10, 2]);
  assert.equal(defaultNotificationChannel('equipment_inventory').email, true);
  assert.equal(defaultNotificationChannel('equipment_expiry').email, true);
});

test('invalid reminder days re-render the settings form without saving', async t => {
  const { NeighborhoodAssociation } = await import('../src/models/neighborhoodAssociation.js');
  const route = managementRouter.stack.find(layer => layer.route?.path === '/:associationId/manage/notifications' && layer.route.methods.post).route;
  let saved = false, rendered;
  t.mock.method(NotificationSettings, 'findOneAndUpdate', async () => { saved = true; });
  t.mock.method(NeighborhoodAssociation, 'findById', () => ({ lean: async () => ({ _id: 'association-A', name: '中央町内会' }) }));
  const res = { status(code) { this.code = code; return this; }, render(view, data) { rendered = { view, data }; }, redirect() { throw new Error('should not redirect'); } };
  await route.stack.at(-1).handle({ params: { associationId: 'association-A' }, session: {}, body: { equipment_inventory_days_1: '400', equipment_inventory_days_2: '1', equipment_expiry_days_1: '30', equipment_expiry_days_2: '7' } }, res, error => { throw error; });
  assert.equal(saved, false); assert.equal(res.code, 400); assert.equal(rendered.view, 'notification-settings'); assert.match(rendered.data.formError, /0〜365/);
});
