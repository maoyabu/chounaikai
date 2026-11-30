import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { attendancePollsRouter } from '../src/routes/attendancePolls.js';

const association = '/associations/6aabd0c3e5e589b3df2f6f30';
test('出欠管理の認証は後続の公開ページをログイン画面へ転送しない', async t => {
  const app = express();
  app.use((req, res, next) => {
    req.session = {};
    req.isAuthenticated = () => false;
    next();
  });
  // Match app.js: attendance middleware runs before the public page routers.
  app.use('/associations', attendancePollsRouter);
  app.get(`${association}/public`, (req, res) => res.send('public association'));
  app.get(`${association}/groups/:groupId`, (req, res) => res.send('public group'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const request = (path, method = 'GET') => fetch(`http://127.0.0.1:${server.address().port}${association}${path}`, { method, redirect: 'manual' });
  for (const path of ['/public', '/public?month=2028-03', '/groups/6aad3f3df3b53fc6b9426db7?month=2026-04', '/groups/6aad4439f3b53fc6b942703e?month=2026-01']) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('location'), null);
    assert.equal(response.headers.get('x-robots-tag'), null);
  }
  for (const [method, path] of [['GET', '/attendance'], ['POST', '/attendance'], ['GET', '/attendance/poll'], ['POST', '/attendance/poll/respond'], ['GET', '/attendance/poll/responses.xlsx']]) {
    const response = await request(path, method);
    assert.equal(response.status, 302, `${method} ${path}`);
    assert.equal(response.headers.get('location'), '/login');
  }
});
