import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import mongoose from 'mongoose';
import { managementRouter } from '../src/routes/management.js';
import { AnnualLeaderAssignment } from '../src/models/annualLeaderAssignment.js';
import { DistrictGroup, Department } from '../src/models/organization.js';
import { AnnualOfficer } from '../src/models/annualOfficer.js';
import { RoleDefinition } from '../src/models/role.js';
import { AuditLog } from '../src/models/auditLog.js';

const id = () => new mongoose.Types.ObjectId();
const handler = (path, method = 'post') => managementRouter.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route.stack.at(-1).handle;
const query = value => ({ populate() { return this; }, select() { return this; }, lean: async () => value });
const request = (associationId, body, params = {}) => ({ params: { associationId: String(associationId), ...params }, body, user: { _id: id() }, session: {}, get: () => undefined, ip: '127.0.0.1' });
const run = async (path, req) => {
  let url, forwarded;
  await handler(path)(req, { redirect(value) { url = value; } }, error => { forwarded = error; });
  return { url, forwarded };
};

test('班長の新規登録で地区・班が登録済みなら、年度設定へ戻して誰が登録済みかと入力値を残す', async t => {
  const associationId = id(), district = { _id: id(), name: '1区', active: true };
  t.mock.method(DistrictGroup, 'findOne', async () => district);
  t.mock.method(DistrictGroup, 'find', () => query([district]));
  t.mock.method(AnnualLeaderAssignment, 'exists', async () => ({ _id: id() }));
  t.mock.method(AnnualLeaderAssignment, 'findOne', () => query({ _id: id(), name: '山田太郎' }));
  const create = t.mock.method(AnnualLeaderAssignment, 'create', async () => ({}));
  const req = request(associationId, { fiscalYear: '2027', districtGroupId: String(district._id), name: '佐藤花子', nameKana: 'さとうはなこ', phone: '090' });
  const { url, forwarded } = await run('/:associationId/manage/leaders/create', req);
  assert.equal(forwarded, undefined);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(url, `/associations/${associationId}/manage/annual?year=2027`);
  assert.equal(req.session.annualFormError.form, 'new-leader');
  assert.match(req.session.annualFormError.message, /2027年度の「1区」には、すでに山田太郎さんが班長として登録/);
  assert.deepEqual(req.session.annualFormError.values, { districtGroupId: String(district._id), name: '佐藤花子', nameKana: 'さとうはなこ', phone: '090' });
});

test('班長の新規登録で未入力の項目を具体的に伝える', async t => {
  t.mock.method(DistrictGroup, 'findOne', async () => null);
  const req = request(id(), { fiscalYear: '2027', districtGroupId: '', name: '', nameKana: 'かな' });
  const { url, forwarded } = await run('/:associationId/manage/leaders/create', req);
  assert.equal(forwarded, undefined);
  assert.match(url, /manage\/annual\?year=2027$/);
  assert.equal(req.session.annualFormError.message, '未入力の項目があります：地区・班、氏名');
});

test('同時登録で一意制約に当たっても汎用エラーにせず、内容を伝える', async t => {
  const district = { _id: id(), name: '2区', active: true };
  t.mock.method(DistrictGroup, 'findOne', async () => district);
  t.mock.method(AnnualLeaderAssignment, 'exists', async () => null);
  t.mock.method(AnnualLeaderAssignment, 'create', async () => { throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 }); });
  t.mock.method(AuditLog, 'create', async () => ({}));
  const req = request(id(), { fiscalYear: '2027', districtGroupId: String(district._id), name: 'a', nameKana: 'a' });
  const { forwarded } = await run('/:associationId/manage/leaders/create', req);
  assert.equal(forwarded, undefined);
  assert.match(req.session.annualFormError.message, /すでに登録されています/);
  assert.doesNotMatch(req.session.annualFormError.message, /E11000/);
});

test('班長の編集で別の班長がいる地区・班へ変更しようとしたら、保存せずに編集画面へ戻す', async t => {
  const associationId = id(), leaderId = id(), from = { _id: id(), name: '1区' }, to = { _id: id(), name: '2区', active: true };
  const leader = { _id: leaderId, fiscalYear: 2027, districtGroup: from._id, name: '元の名前', nameKana: 'もと', save: t.mock.fn(async () => {}) };
  let leaderLookups = 0;
  t.mock.method(AnnualLeaderAssignment, 'findOne', () => (leaderLookups++ === 0 ? Promise.resolve(leader) : query({ _id: id(), name: '鈴木一郎' })));
  t.mock.method(AnnualLeaderAssignment, 'exists', async () => ({ _id: id() }));
  t.mock.method(DistrictGroup, 'findOne', async () => to);
  t.mock.method(DistrictGroup, 'find', () => query([to]));
  const req = request(associationId, { districtId: String(to._id), groupId: '', districtGroupId: String(to._id), name: '新しい名前', nameKana: 'あたらしい' }, { leaderId: String(leaderId) });
  const { url, forwarded } = await run('/:associationId/manage/annual/leaders/:leaderId/update', req);
  assert.equal(forwarded, undefined);
  assert.equal(leader.save.mock.callCount(), 0);
  assert.equal(url, `/associations/${associationId}/manage/annual?year=2027`);
  assert.equal(req.session.annualFormError.form, 'edit-leader');
  assert.equal(req.session.annualFormError.recordId, String(leaderId));
  assert.match(req.session.annualFormError.message, /鈴木一郎さんが班長として登録/);
  assert.equal(req.session.annualFormError.values.name, '新しい名前');
});

test('サーバー内部のエラーは従来どおりエラーハンドラーへ渡す', async t => {
  t.mock.method(DistrictGroup, 'findOne', async () => { throw new Error('db down'); });
  const req = request(id(), { fiscalYear: '2027', districtGroupId: String(id()), name: 'a', nameKana: 'a' });
  const { forwarded } = await run('/:associationId/manage/leaders/create', req);
  assert.equal(forwarded?.message, 'db down');
  assert.equal(req.session.annualFormError, undefined);
});

test('年度設定画面にエラー内容を表示し、入力値を戻してダイアログを開き直す', async () => {
  const ejs = (await import('ejs')).default;
  const template = fs.readFileSync('src/views/association-annual-settings.ejs', 'utf8').replace(/<%- include\('partials\/(?:head|header|foot)'\) %>/g, '');
  const base = { title: '年度設定', officerRecords: [], leaderRecords: [], officerCandidates: [], leaderCandidates: [], departmentPlans: [], csrfToken: 'x', notice: null, fiscalYear: 2027, memberships: [], householdRepresentatives: [], officers: [], roles: [], departments: [], districtGroups: [], leaderAssignments: [], association: { _id: String(id()), name: 'テスト町内会' } };
  const html = ejs.render(template, { ...base, annualFormError: { message: '未入力の項目があります：氏名', panel: 'leaders', form: 'new-leader', values: { name: '</script><b>x' } } }, { filename: 'src/views/association-annual-settings.ejs' });
  assert.match(html, /role="alert" data-annual-form-error><strong>班長を保存できませんでした。<\/strong> 未入力の項目があります：氏名/);
  assert.match(html, /入力内容は残してあります/);
  assert.ok(!html.includes('</script><b>x'), '入力値でscriptタグを閉じられない');
  assert.match(html, /\\u003c\/script\\u003e\\u003cb\\u003ex/);
  const plain = ejs.render(template, base, { filename: 'src/views/association-annual-settings.ejs' });
  assert.doesNotMatch(plain, /role="alert" data-annual-form-error/);
});

test('役員の新規登録で未入力の項目を具体的に伝え、入力値を残して年度設定へ戻す', async t => {
  const associationId = id();
  t.mock.method(DistrictGroup, 'findOne', async () => null);
  const create = t.mock.method(AnnualOfficer, 'create', async () => ({}));
  const req = request(associationId, { fiscalYear: '2027', roleId: '', departmentId: '', districtGroupId: '', name: '佐藤花子', nameKana: '' });
  const { url, forwarded } = await run('/:associationId/manage/annual/officers/create', req);
  assert.equal(forwarded, undefined);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(url, `/associations/${associationId}/manage/annual?year=2027`);
  assert.equal(req.session.annualFormError.kind, 'officer');
  assert.equal(req.session.annualFormError.panel, 'officers');
  assert.equal(req.session.annualFormError.form, 'new-officer');
  assert.equal(req.session.annualFormError.message, '未入力の項目があります：部会、氏名よみ、地区・班');
  assert.equal(req.session.annualFormError.values.name, '佐藤花子');
});

test('役員の新規登録で役職・部会が無効になっていたら、どちらが原因かを伝える', async t => {
  const district = { _id: id(), name: '1区', active: true };
  t.mock.method(DistrictGroup, 'findOne', async () => district);
  t.mock.method(RoleDefinition, 'findOne', async () => null);
  t.mock.method(Department, 'findOne', async () => ({ _id: id() }));
  const req = request(id(), { fiscalYear: '2027', roleId: String(id()), departmentId: String(id()), districtGroupId: String(district._id), name: 'a', nameKana: 'a' });
  await run('/:associationId/manage/annual/officers/create', req);
  assert.match(req.session.annualFormError.message, /選択した役職が見つかりません/);
  t.mock.method(RoleDefinition, 'findOne', async () => ({ _id: id() }));
  t.mock.method(Department, 'findOne', async () => null);
  const req2 = request(id(), { fiscalYear: '2027', roleId: String(id()), departmentId: String(id()), districtGroupId: String(district._id), name: 'a', nameKana: 'a' });
  await run('/:associationId/manage/annual/officers/create', req2);
  assert.match(req2.session.annualFormError.message, /選択した部会が見つかりません/);
});

test('役員の編集で氏名を空にしたら、保存せずに編集ダイアログへ戻す', async t => {
  const associationId = id(), officerId = id(), departmentId = id();
  const officer = { _id: officerId, fiscalYear: 2026, name: '元の名前', nameKana: 'もと', save: t.mock.fn(async () => {}) };
  t.mock.method(AnnualOfficer, 'findOne', async () => officer);
  t.mock.method(Department, 'findOne', async () => ({ _id: departmentId }));
  const req = request(associationId, { departmentId: String(departmentId), name: ' ', nameKana: 'かな', phone: '090' }, { officerId: String(officerId) });
  const { url, forwarded } = await run('/:associationId/manage/annual/officers/:officerId/update', req);
  assert.equal(forwarded, undefined);
  assert.equal(officer.save.mock.callCount(), 0);
  assert.equal(url, `/associations/${associationId}/manage/annual?year=2026`);
  assert.equal(req.session.annualFormError.form, 'edit-officer');
  assert.equal(req.session.annualFormError.recordId, String(officerId));
  assert.equal(req.session.annualFormError.message, '未入力の項目があります：氏名');
  assert.equal(req.session.annualFormError.values.departmentId, String(departmentId));
});

test('役員のエラーは見出しを「役員を保存できませんでした」にする', async () => {
  const ejs = (await import('ejs')).default;
  const template = fs.readFileSync('src/views/association-annual-settings.ejs', 'utf8').replace(/<%- include\('partials\/(?:head|header|foot)'\) %>/g, '');
  const html = ejs.render(template, { title: '年度設定', officerRecords: [], leaderRecords: [], officerCandidates: [], leaderCandidates: [], departmentPlans: [], csrfToken: 'x', notice: null, fiscalYear: 2027, memberships: [], householdRepresentatives: [], officers: [], roles: [], departments: [], districtGroups: [], leaderAssignments: [], association: { _id: String(id()), name: 'テスト町内会' }, annualFormError: { message: '未入力の項目があります：部会', kind: 'officer', panel: 'officers', form: 'new-officer', values: {} } }, { filename: 'src/views/association-annual-settings.ejs' });
  assert.match(html, /<strong>役員を保存できませんでした。<\/strong> 未入力の項目があります：部会/);
});

test('年度設定画面は、氏名・地区名・役職名などに含まれるHTMLやscriptタグを無害化して出力する', async () => {
  const vm = await import('node:vm');
  const ejs = (await import('ejs')).default;
  const source = fs.readFileSync('src/views/association-annual-settings.ejs', 'utf8');
  const template = source.replace(/<%- include\('partials\/(?:head|header|foot)'\) %>/g, '');
  const evil = '</script><img src=x onerror=alert(1)>"\'& ';
  const districtId = String(id());
  const html = ejs.render(template, {
    title: '年度設定', officerCandidates: [], leaderCandidates: [], departmentPlans: [], csrfToken: 'x', notice: null, fiscalYear: 2027, memberships: [], householdRepresentatives: [], officers: [], leaderAssignments: [],
    association: { _id: String(id()), name: 'テスト町内会' },
    officerRecords: [{ _id: String(id()), name: evil, nameKana: evil, phone: evil, mobilePhone: evil, address: evil }],
    leaderRecords: [{ _id: String(id()), name: evil, nameKana: evil, districtGroup: { _id: districtId, name: evil } }],
    roles: [{ _id: String(id()), name: evil }], departments: [{ _id: String(id()), name: evil }],
    districtGroups: [{ _id: districtId, name: evil }], leaderDistricts: [{ _id: districtId, name: evil, groups: [{ _id: String(id()), name: evil }] }],
    annualFormError: { message: evil, kind: 'officer', panel: 'officers', form: 'new-officer', values: { name: evil } }
  }, { filename: 'src/views/association-annual-settings.ejs' });
  assert.ok(!html.includes('<img src=x'), 'HTMLとして解釈される <img> が出力されない');
  // 出力した各 <script> が途中で閉じられず、JavaScript として読み込めること。
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
  assert.ok(scripts.length >= 2);
  for (const script of scripts) assert.doesNotThrow(() => new vm.Script(script));
  // innerHTML で組み立てる値はすべて escapeHtml を通す。
  for (const fragment of ['${escapeHtml(item.name)}', "${escapeHtml(child.name.replace(item.name, ''))}", '${escapeHtml(role.name)}', '${escapeHtml(department.name)}', "${escapeHtml(record.name || record.representative?.displayname || '')}", "${escapeHtml(record.nameKana || '')}", "${escapeHtml(record.phone || '')}", "${escapeHtml(record.mobilePhone || '')}"]) assert.ok(source.includes(fragment), fragment);
  assert.doesNotMatch(source, /\$\{(?:item|child|role|department)\.name\b/);
  assert.doesNotMatch(source, /\$\{record\.(?:name|nameKana|phone|mobilePhone)\b/);
  const escapeHtml = vm.runInNewContext(source.match(/const escapeHtml = (\(value\) => [^\n]*?);\n/)[1]);
  assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  assert.equal(escapeHtml(null), '');
});
