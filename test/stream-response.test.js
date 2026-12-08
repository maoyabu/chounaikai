import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { streamToResponse } from '../src/lib/streamResponse.js';

// 取得元（Google Drive 等）を模した、ゆっくり届くファイル
const slowBody = () => new ReadableStream({
  async pull(controller) { await new Promise(resolve => setTimeout(resolve, 20)); controller.enqueue(new Uint8Array(64 * 1024)); }
});

test('送信中に利用者が接続を閉じてもエラーにしない', async () => {
  let result;
  const done = new Promise(resolve => {
    const server = http.createServer(async (_req, res) => {
      res.setHeader('Content-Type', 'image/jpeg');
      try { await streamToResponse(slowBody(), res); result = 'ok'; } catch (error) { result = error; }
      server.close(); resolve();
    }).listen(0, () => {
      const request = http.get(`http://127.0.0.1:${server.address().port}/`, response => { response.once('data', () => request.destroy()); });
      request.on('error', () => {});
    });
  });
  await done;
  assert.equal(result, 'ok');
});

test('ファイルの取得中に接続が閉じられていても、後から取得元が失敗してサーバーが落ちない', async () => {
  let fail;
  const body = new ReadableStream({ start(controller) { fail = () => controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError')); } });
  const res = new http.ServerResponse(new http.IncomingMessage(null));
  res.destroy();
  const uncaught = [];
  const onUncaught = error => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  try {
    await streamToResponse(body, res);
    fail();
    await new Promise(resolve => setTimeout(resolve, 20));
  } finally { process.off('uncaughtException', onUncaught); }
  assert.deepEqual(uncaught, []);
});

test('送信前に取得元でエラーが起きた場合は、呼び出し元にエラーを返す', async () => {
  const failing = new ReadableStream({ start(controller) { controller.error(new Error('upstream failed')); } });
  const res = new http.ServerResponse(new http.IncomingMessage(null));
  await assert.rejects(streamToResponse(failing, res), /upstream failed/);
});

test('ファイル中継の処理はすべて共通の関数を使う', async () => {
  const fs = await import('node:fs');
  for (const file of ['documents', 'messageAttachments', 'systemContacts', 'faqs', 'profileImages']) {
    const source = fs.readFileSync(`src/routes/${file}.js`, 'utf8');
    assert.ok(!/pipeline\(Readable\.fromWeb/.test(source), file);
    assert.ok(source.includes('streamToResponse(response.body, res)'), file);
  }
});
