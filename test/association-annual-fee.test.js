import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import mongoose from 'mongoose';
import { managementRouter } from '../src/routes/management.js';
import { NeighborhoodAssociation } from '../src/models/neighborhoodAssociation.js';
import { AuditLog } from '../src/models/auditLog.js';
import { feeForYear, parseAnnualFee } from '../src/lib/associationFee.js';

const id = () => new mongoose.Types.ObjectId();
const handler = (path, method = 'post') => managementRouter.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route.stack.at(-1).handle;
const next = error => { throw error; };

test('年度ごとの町内会費を取り出す（未設定の年度は0）', () => {
  const association = { annualFees: [{ fiscalYear: 2025, amount: 3000 }, { fiscalYear: 2026, amount: 3600 }], annualAssociationFee: 2000 };
  assert.equal(feeForYear(association, 2026), 3600);
  assert.equal(feeForYear(association, 2025), 3000);
  assert.equal(feeForYear(association, 2027), 0);
  assert.equal(feeForYear({ annualAssociationFee: 2000 }, 2026), 0);
});

test('町内会費の入力を検証する', () => {
  assert.equal(parseAnnualFee('3000'), 3000);
  assert.equal(parseAnnualFee('３，０００円'), 3000);
  assert.equal(parseAnnualFee('0'), 0);
  for (const value of ['', '-1', '1.5', '49', '1000001', 'abc', ['3000'], 3000]) assert.throws(() => parseAnnualFee(value), error => error.status === 400, String(value));
});

test('年度設定で町内会費を保存し、同じ年度は上書きする', async t => {
  const associationId = id(), user = { _id: id() };
  const association = { _id: associationId, annualFees: [{ fiscalYear: 2025, amount: 3000 }, { fiscalYear: 2026, amount: 3000 }], save: t.mock.fn(async () => {}) };
  t.mock.method(NeighborhoodAssociation, 'findOne', async () => association);
  const audits = t.mock.method(AuditLog, 'create', async () => ({}));
  const req = { params: { associationId: String(associationId) }, body: { fiscalYear: '2026', amount: '3600' }, user, session: {}, get: () => undefined, ip: '127.0.0.1' };
  let url;
  await handler('/:associationId/manage/annual/fee')(req, { redirect(value) { url = value; } }, next);
  assert.deepEqual(association.annualFees.map(item => [item.fiscalYear, item.amount]), [[2025, 3000], [2026, 3600]]);
  assert.equal(association.save.mock.callCount(), 1);
  assert.equal(audits.mock.calls[0].arguments[0].action, 'association.annual_fee.updated');
  assert.deepEqual(audits.mock.calls[0].arguments[0].before, { fiscalYear: 2026, amount: 3000, dueDate: null });
  assert.match(req.session.notice, /2026年度の町内会費を3,600円/);
  assert.equal(url, `/associations/${associationId}/manage/annual?year=2026`);
});

test('不正な年度・金額は保存しない', async t => {
  const find = t.mock.method(NeighborhoodAssociation, 'findOne', async () => ({}));
  for (const body of [{ fiscalYear: '1999', amount: '3000' }, { fiscalYear: '2026', amount: '10' }, { fiscalYear: '2026', amount: '' }]) {
    await assert.rejects(handler('/:associationId/manage/annual/fee')({ params: { associationId: String(id()) }, body, user: { _id: id() }, session: {} }, {}, next), error => error.status === 400);
  }
  assert.equal(find.mock.callCount(), 0);
});

test('町内会名の保存では町内会費を変更しない（基本設定から入力欄を外した）', () => {
  const view = fs.readFileSync('src/views/association-basic-settings.ejs', 'utf8');
  assert.ok(!view.includes('annualAssociationFee'));
  const route = fs.readFileSync('src/routes/management.js', 'utf8');
  assert.ok(!/association\.annualAssociationFee\s*=/.test(route));
});

test('年度設定に「町内会費」タブを表示し、未設定の年度は以前の金額を初期値にする', async () => {
  const ejs = (await import('ejs')).default;
  const template = fs.readFileSync('src/views/association-annual-settings.ejs', 'utf8').replace(/<%- include\('partials\/(?:head|header|foot)'\) %>/g, '');
  const render = locals => ejs.render(template, locals, { filename: 'src/views/association-annual-settings.ejs' });
  const base = { title: '年度設定', officerRecords: [], leaderRecords: [], officerCandidates: [], leaderCandidates: [], departmentPlans: [], csrfToken: 'x', notice: null, currentPath: '/annual', currentUser: { username: 'owner', email: 'o@x' }, fiscalYear: 2027, memberships: [], householdRepresentatives: [], officers: [], roles: [], departments: [], districtGroups: [], leaderAssignments: [], assetVersion: 'test', hideDangerCompose: true };
  const set = render({ ...base, association: { _id: String(id()), name: 'テスト町内会', annualFees: [{ fiscalYear: 2026, amount: 3000 }, { fiscalYear: 2027, amount: 3600 }] } });
  assert.match(set, /data-annual-tab="fee">町内会費</);
  assert.match(set, /<dt>年額<\/dt><dd>3,600円/);
  assert.match(set, /name="amount"[^>]*value="3600"/);
  assert.match(set, /href="\?year=2026">2026年度<\/a><span>3,000円/);
  const legacy = render({ ...base, association: { _id: String(id()), name: 'テスト町内会', annualAssociationFee: 2000 } });
  assert.match(legacy, /<dt>年額<\/dt><dd>未設定/);
  assert.match(legacy, /name="amount"[^>]*value="2000"/);
  assert.match(legacy, /以前の基本設定の金額/);
});
