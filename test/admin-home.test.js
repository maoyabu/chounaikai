import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ejs from 'ejs';
import { webRouter } from '../src/routes/web.js';

const handler = path => webRouter.stack.find(layer => layer.route?.path === path && layer.route.methods.get).route.stack.at(-1).handle;

test('システム管理者がホーム（/dashboard）を開くと管理者メニューへ移動する', async () => {
  let location;
  await handler('/dashboard')({ user: { _id: 'admin', isAdmin: true } }, { redirect(value) { location = value; } }, error => { throw error; });
  assert.equal(location, '/admin');
});

test('システム管理者のメニューにはホームを表示せず、ロゴは管理者メニューへ戻る', () => {
  const template = fs.readFileSync('src/views/partials/header.ejs', 'utf8');
  const render = currentUser => ejs.render(template, { currentUser, currentPath: '/admin', currentRoleTags: [], currentManagerAssociations: [], currentLeaderAssociations: [], currentOfficerQuestionBoxes: [], currentGroupManagers: [], currentHasAssociationMembership: true, dangerMemberships: [], csrfToken: 'x' }, { filename: 'src/views/partials/header.ejs' });
  const admin = render({ _id: 'a', username: 'admin', isAdmin: true });
  assert.doesNotMatch(admin, /<span>ホーム<\/span>/);
  assert.doesNotMatch(admin, /href="\/dashboard"/);
  assert.match(admin, /class="brand" href="\/admin"/);
  assert.match(admin, /href="\/admin"/);
  const resident = render({ _id: 'r', username: 'resident', isAdmin: false });
  assert.match(resident, /<span>ホーム<\/span>/);
  assert.match(resident, /class="brand" href="\/dashboard"/);
});
