import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// 利用者がページを移動した・画像の読み込みを止めた等で、送信中に接続が閉じられた
// 取得元の失敗でも pipeline は送信先を閉じるため、閉じられたかどうかではなくエラーの種類で判断する
export const isClientDisconnect = error => ['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'EPIPE'].includes(error?.code);

// Google Drive などから受け取ったファイルを、そのまま利用者に送る。
// 途中で接続が閉じられた場合は通常の動作なのでエラーにしない（取得元への読み込みは pipeline が止める）。
export const streamToResponse = async (body, res) => {
  try {
    await pipeline(Readable.fromWeb(body), res);
  } catch (error) {
    if (isClientDisconnect(error)) return;
    // ヘッダー送信後はエラー画面を返せないため、接続を閉じて終える
    if (res.headersSent) { res.destroy(); console.warn('[stream] ファイルの送信を中断しました', { code: error?.code || error?.name }); return; }
    throw error;
  }
};
