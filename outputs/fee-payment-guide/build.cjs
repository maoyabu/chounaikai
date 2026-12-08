const path = require('path');
const pptxgen = require('pptxgenjs');
const React = require('react');
const ReactDOMServer = require('react-dom/server');
const sharp = require('sharp');
const fa = require('react-icons/fa');
const { applyTheme } = require('/Users/oyabu/.claude/skills/synced/fe7bc033-fd84-447d-bdce-a7cfc9e73978_251b0f4b-a638-4193-bc11-bd0cb1c27400/pptx/scripts/apply_theme.js');

const OUT = process.argv[2] || path.join(__dirname, 'deck.pptx');

const HEX = {
  green: '1F5E4B', greenSoft: 'E6F0EB', ink: '1E2A26', muted: '5B6B65',
  orange: 'D9822B', red: 'C8372D', blue: '2F6FB5', white: 'FFFFFF', line: 'C9D6D0'
};
const THEME = {
  name: 'まちの伝言板 手順書',
  headFontFace: 'Yu Gothic', bodyFontFace: 'Yu Gothic',
  colors: {
    dk1: HEX.ink, lt1: HEX.white, dk2: HEX.green, lt2: HEX.greenSoft,
    accent1: HEX.green, accent2: HEX.orange, accent3: HEX.red, accent4: HEX.blue,
    accent5: HEX.muted, accent6: HEX.line, hlink: HEX.blue, folHlink: '6B4FA0'
  }
};

const pres = new pptxgen();
pres.layout = 'LAYOUT_WIDE'; // 13.33 x 7.5
pres.theme = { headFontFace: THEME.headFontFace, bodyFontFace: THEME.bodyFontFace };
pres.title = '町内会費オンライン決済 導入手順書';
pres.author = 'まちの伝言板';
const C = pres.SchemeColor;
const COL = { green: C.text2, greenSoft: C.background2, ink: C.text1, white: C.background1, orange: C.accent2, red: C.accent3, blue: C.accent4, muted: C.accent5, line: C.accent6 };

const W = 13.333, M = 0.6;

pres.defineSlideMaster({
  title: 'COVER', background: { color: COL.green },
  objects: [
    { placeholder: { options: { name: 'title', type: 'title', x: M, y: 2.2, w: W - 2 * M, h: 1.6, fontSize: 44, bold: true, color: COL.white, valign: 'bottom', margin: 0 }, text: '' } },
    { placeholder: { options: { name: 'body', type: 'body', x: M, y: 4.0, w: W - 2 * M, h: 1.2, fontSize: 20, color: COL.greenSoft, valign: 'top', margin: 0 }, text: '' } }
  ]
});
// 締めのページ用。プレースホルダーを持たない濃い背景だけのレイアウト
pres.defineSlideMaster({ title: 'DARK', background: { color: COL.green }, objects: [] });
pres.defineSlideMaster({
  title: 'CONTENT', background: { color: COL.white },
  margin: [0.5, 0.6, 0.7, 0.6],
  objects: [
    { placeholder: { options: { name: 'title', type: 'title', x: M, y: 0.4, w: W - 2 * M, h: 0.9, fontSize: 30, bold: true, color: COL.green, valign: 'middle', margin: 0 }, text: '' } },
    { text: { text: 'まちの伝言板 ｜ 町内会費オンライン決済 導入手順書', options: { x: M, y: 7.0, w: 8, h: 0.3, fontSize: 10, color: COL.muted, margin: 0 } } }
  ],
  slideNumber: { x: W - M - 0.8, y: 7.0, w: 0.8, h: 0.3, fontSize: 10, color: COL.muted, align: 'right' }
});

// ---------- helpers ----------
const iconCache = {};
async function icon(name, hex, size = 256) {
  const key = name + hex;
  if (iconCache[key]) return iconCache[key];
  const svg = ReactDOMServer.renderToStaticMarkup(React.createElement(fa[name], { color: '#' + hex, size: String(size) }));
  const buf = await sharp(Buffer.from(svg)).png().toBuffer();
  return (iconCache[key] = 'image/png;base64,' + buf.toString('base64'));
}
const shadow = () => ({ type: 'outer', color: '000000', opacity: 0.12, blur: 6, offset: 2, angle: 90 });
function card(slide, x, y, w, h, opts = {}) {
  slide.addShape(pres.shapes.ROUNDED_RECTANGLE, { x, y, w, h, rectRadius: 0.12, fill: { color: opts.fill || COL.white }, line: opts.line === false ? { type: 'none' } : { color: opts.line || COL.line, width: 1 }, shadow: opts.shadow ? shadow() : undefined, objectName: opts.name || 'card' });
}
function circleNum(slide, x, y, d, n, fill = COL.green, color = COL.white, fs = 18) {
  slide.addShape(pres.shapes.OVAL, { x, y, w: d, h: d, fill: { color: fill }, line: { type: 'none' }, objectName: 'step-circle' });
  slide.addText(String(n), { x, y, w: d, h: d, align: 'center', valign: 'middle', fontSize: fs, bold: true, color, margin: 0, isTextBox: true });
}
async function iconCircle(slide, x, y, d, name, fill = COL.greenSoft, iconHex = HEX.green) {
  slide.addShape(pres.shapes.OVAL, { x, y, w: d, h: d, fill: { color: fill }, line: { type: 'none' }, objectName: 'icon-circle' });
  const pad = d * 0.25;
  slide.addImage({ data: await icon(name, iconHex), x: x + pad, y: y + pad, w: d - 2 * pad, h: d - 2 * pad, altText: name });
}
function tag(slide, x, y, w, text, fill) {
  slide.addShape(pres.shapes.ROUNDED_RECTANGLE, { x, y, w, h: 0.34, rectRadius: 0.17, fill: { color: fill }, line: { type: 'none' }, objectName: 'tag' });
  slide.addText(text, { x, y, w, h: 0.34, align: 'center', valign: 'middle', fontSize: 12, bold: true, color: COL.white, margin: 0, isTextBox: true });
}
const txt = (slide, text, o) => slide.addText(text, { isTextBox: true, margin: 0, valign: 'top', fontSize: 15, color: COL.ink, ...o });
const bullets = items => items.map((t, i) => ({ text: t, options: { bullet: true, breakLine: i < items.length - 1, paraSpaceAfter: 6 } }));
const content = (section, title) => { const s = pres.addSlide({ masterName: 'CONTENT', sectionTitle: section }); s.addText(title, { placeholder: 'title' }); return s; };

(async () => {
  // ================= はじめに =================
  pres.addSection({ title: 'はじめに' });
  {
    const s = pres.addSlide({ masterName: 'COVER', sectionTitle: 'はじめに' });
    s.addText('町内会費オンライン決済\n導入手順書', { placeholder: 'title' });
    s.addText('まちの伝言板 × Stripe ｜ 町内会の役員（会長・会計担当）向け\n2026年12月版', { placeholder: 'body' });
    s.addImage({ data: await icon('FaCreditCard', HEX.greenSoft), x: W - M - 1.6, y: 0.7, w: 1.6, h: 1.6, altText: 'クレジットカード' });
  }

  {
    const s = content('はじめに', '導入は6つのステップで進めます');
    const steps = [
      ['Stripeのアカウントを開設し、本番利用を申請', 'Stripe', 'FaStore'],
      ['入金スケジュールなど、本番の設定を確認', 'Stripe', 'FaSlidersH'],
      ['まちの伝言板用の「制限付きキー」を作成', 'Stripe', 'FaKey'],
      ['まちの伝言板にキーを登録', 'まちの伝言板', 'FaLink'],
      ['年度の会費を設定し、納入を開始', 'まちの伝言板', 'FaBullhorn'],
      ['役員の世帯が最初に支払って確認', '役員の世帯', 'FaCheckCircle']
    ];
    const cw = 3.75, ch = 2.15, gx = 0.4, gy = 0.4, y0 = 1.6;
    for (let i = 0; i < steps.length; i++) {
      const [label, where, ic] = steps[i];
      const x = M + (i % 3) * (cw + gx), y = y0 + Math.floor(i / 3) * (ch + gy);
      card(s, x, y, cw, ch, { fill: COL.white, shadow: true });
      circleNum(s, x + 0.3, y + 0.3, 0.6, i + 1);
      s.addImage({ data: await icon(ic, HEX.green), x: x + cw - 0.8, y: y + 0.35, w: 0.5, h: 0.5, altText: label });
      txt(s, `STEP ${i + 1}`, { x: x + 1.05, y: y + 0.4, w: 1.6, h: 0.4, fontSize: 13, bold: true, color: COL.muted });
      txt(s, label, { x: x + 0.3, y: y + 1.05, w: cw - 0.6, h: 0.65, fontSize: 16, bold: true });
      txt(s, `作業する場所：${where}`, { x: x + 0.3, y: y + 1.7, w: cw - 0.6, h: 0.3, fontSize: 12, color: where === 'Stripe' ? COL.orange : COL.green, bold: true });
    }
    txt(s, 'PayPayはSTEP 7〜9、コンビニ払いはSTEP 10〜11で追加できます（どちらも任意）。班長による現金での集金も、これまでどおり併用できます。お金は町内会の口座へ直接入金され、まちの伝言板が預かることはありません。', { x: M, y: 6.35, w: W - 2 * M, h: 0.6, fontSize: 13, color: COL.muted });
  }

  {
    const s = content('はじめに', 'かかる費用はStripeの決済手数料だけです');
    // 決済手数料（1件ごと）は支払い方法で違うので、3つを並べて濃い色で示す
    const stats = [['0円', '初期費用・月額費用', false], ['3.6%', 'クレジットカード\n（1件ごと）', true], ['3.98%', 'PayPay\n（1件ごと）', true], ['3.6%', 'コンビニ払い\n（1件ごと・最低120円）', true], ['0円', 'まちの伝言板の\n運営手数料', false]];
    const gap = 0.25, sw = (W - 2 * M - 4 * gap) / 5;
    stats.forEach(([v, l, fee], i) => {
      const x = M + i * (sw + gap);
      card(s, x, 1.6, sw, 2.1, { fill: fee ? COL.green : COL.greenSoft, line: false });
      txt(s, v, { x, y: 1.8, w: sw, h: 0.95, fontSize: 44, bold: true, align: 'center', valign: 'middle', color: fee ? COL.white : COL.green });
      txt(s, l, { x: x + 0.12, y: 2.85, w: sw - 0.24, h: 0.7, fontSize: 14, align: 'center', color: fee ? COL.white : COL.ink });
    });
    txt(s, '例：年額3,300円の会費なら、1世帯あたりの手数料はカード約119円・PayPay約131円・コンビニ120円です。', { x: M, y: 4.05, w: W - 2 * M, h: 0.45, fontSize: 16, bold: true, color: COL.green });
    txt(s, bullets([
      '町内会の口座への入金は無料です（即時入金を使う場合だけ1%かかります）。',
      '返金しても、元の決済手数料は戻りません。',
      '不審な請求の申し立て（チャージバック）があった場合は、1件1,500円かかります。',
      'カード会社の規約により、手数料を住民の支払額に上乗せすることはできません。手数料は町内会の負担です。'
    ]), { x: M, y: 4.6, w: W - 2 * M, h: 2.0, fontSize: 14 });
    txt(s, '2026年12月時点のStripe料金ページ（stripe.com/jp/pricing）による', { x: M, y: 6.6, w: W - 2 * M, h: 0.3, fontSize: 10, color: COL.muted });
  }

  {
    const s = content('はじめに', '始める前に準備するもの');
    const items = [
      ['FaUniversity', '町内会の銀行口座', '通帳のカナ名義を手元で確認できるようにしておきます。'],
      ['FaIdCard', '代表者の本人確認書類', '運転免許証やマイナンバーカードなど。Stripeの審査で求められることがあります。'],
      ['FaMobileAlt', '代表者のメールアドレスと携帯電話', 'Stripeへのログインと2段階認証に使います。'],
      ['FaUserShield', 'まちの伝言板の町内会管理者の権限', 'STEP 4以降の操作は町内会管理者が行います。'],
      ['FaYenSign', '今年度の会費の年額と納付期限', '総会などで決めた金額と期限を確認しておきます。']
    ];
    const rh = 0.98;
    for (let i = 0; i < items.length; i++) {
      const [ic, h, d] = items[i];
      const y = 1.55 + i * rh;
      await iconCircle(s, M, y, 0.75, ic);
      txt(s, h, { x: M + 1.0, y: y + 0.02, w: 11, h: 0.4, fontSize: 18, bold: true });
      txt(s, d, { x: M + 1.0, y: y + 0.42, w: 11, h: 0.4, fontSize: 14, color: COL.muted });
    }
  }

  // ================= Stripe での準備 =================
  pres.addSection({ title: 'Stripeでの準備' });
  {
    const s = content('Stripeでの準備', 'STEP 1 ｜ アカウントを開設し、本番利用を申請する');
    txt(s, '手順', { x: M, y: 1.5, w: 4, h: 0.4, fontSize: 18, bold: true, color: COL.green });
    const steps = ['stripe.com/jp で、代表者のメールアドレスでアカウントを作成します。', 'ダッシュボードの「アカウントを有効化」から、本番利用の申請フォームに進みます。', '右の表のとおりに入力して送信します。', '審査が終わるまで、本番での決済はできません。'];
    steps.forEach((t, i) => { const y = 2.05 + i * 1.05; circleNum(s, M, y, 0.5, i + 1, COL.green, COL.white, 15); txt(s, t, { x: M + 0.7, y: y + 0.02, w: 3.7, h: 0.95, fontSize: 14 }); });
    const rows = [
      ['事業形態', '個人事業主（法人格のない町内会はこの区分で申請します）'],
      ['代表者', '会長本人の氏名・生年月日・住所・電話番号'],
      ['事業内容の説明', '例：「◯◯町内会の会員世帯から年会費（年額3,300円）を、町内会の運営システム『まちの伝言板』で集金します」'],
      ['ウェブサイト', '町内会のサイトがあればそのURL。なければ事業内容の説明で代えられます'],
      ['明細書表記', '住民のカード明細に出る名前。例：漢字「◯◯町内会」、カナ「マルマルチヨウナイカイ」、ローマ字「MARUMARU CHOUNAIKAI」'],
      ['入金先口座', '町内会の口座（次のページの注意を必ず確認）']
    ];
    s.addTable(rows.map(([a, b]) => [{ text: a, options: { bold: true, fill: { color: HEX.greenSoft }, color: HEX.green } }, { text: b }]), {
      x: 5.2, y: 1.5, w: 7.53, colW: [1.8, 5.73], fontSize: 13, color: HEX.ink, border: { type: 'solid', pt: 0.75, color: HEX.line }, valign: 'middle', margin: [5, 8, 5, 8], rowH: 0.78
    });
  }

  {
    const s = content('Stripeでの準備', '最重要：Stripeの名前は通帳のカナ名義に合わせます');
    card(s, M, 1.55, W - 2 * M, 1.1, { fill: COL.red, line: false });
    s.addImage({ data: await icon('FaExclamationTriangle', HEX.white), x: M + 0.35, y: 1.8, w: 0.6, h: 0.6, altText: '注意' });
    txt(s, 'Stripeに入力した事業名・代表者名と、口座のカナ名義が一致しないと、入金が保留されたり拒否されたりします。', { x: M + 1.2, y: 1.7, w: W - 2 * M - 1.5, h: 0.85, fontSize: 18, bold: true, color: COL.white, valign: 'middle' });
    const bw = 5.5, by = 3.1, bh = 2.6;
    card(s, M, by, bw, bh, { fill: COL.greenSoft, line: false });
    txt(s, '通帳の名義（例）', { x: M + 0.35, y: by + 0.3, w: bw - 0.7, h: 0.4, fontSize: 15, bold: true, color: COL.muted });
    txt(s, 'マルマルチヨウナイカイ\nカイチヨウ ヤマダ タロウ', { x: M + 0.35, y: by + 0.85, w: bw - 0.7, h: 1.2, fontSize: 22, bold: true, color: COL.green });
    s.addShape(pres.shapes.RIGHT_ARROW, { x: M + bw + 0.3, y: by + 1.0, w: 0.9, h: 0.6, fill: { color: COL.green }, line: { type: 'none' }, objectName: 'arrow' });
    const x2 = M + bw + 1.5, bw2 = W - M - x2;
    card(s, x2, by, bw2, bh, { fill: COL.white, shadow: true });
    txt(s, 'Stripeに入力する内容（例）', { x: x2 + 0.35, y: by + 0.3, w: bw2 - 0.7, h: 0.4, fontSize: 15, bold: true, color: COL.muted });
    txt(s, [
      { text: '事業名：', options: { bold: true } }, { text: '◯◯町内会', options: { breakLine: true } },
      { text: '代表者：', options: { bold: true } }, { text: '山田 太郎（カナ：ヤマダ タロウ）' }
    ], { x: x2 + 0.35, y: by + 0.85, w: bw2 - 0.7, h: 1.4, fontSize: 18, paraSpaceAfter: 8 });
    txt(s, '名義が「町内会名＋会長名」の口座も使えます。会長が代わって名義が変わったときは、Stripeの口座情報も変更します。', { x: M, y: 6.0, w: W - 2 * M, h: 0.7, fontSize: 14, color: COL.muted });
  }

  {
    const s = content('Stripeでの準備', 'STEP 2 ｜ 審査が通ったら、本番の設定を確認する');
    const rows = [
      ['必須', COL.red, 'FaCalendarAlt', '入金スケジュールを「毎月」か「毎週」にする', '「設定」→「入金スケジュール」。「手動」のままでは口座に入金されません。初回は7〜14日ほどかかります。'],
      ['必須', COL.red, 'FaLock', '2段階認証を設定する', 'お金を扱うアカウントなので、代表者のアカウントには必ず設定します。'],
      ['推奨', COL.orange, 'FaToggleOff', 'Managed Payments をオフにする', 'オンだと手数料が3.5%上乗せされる機能です。システム側でもオフにしていますが、念のため設定します。'],
      ['推奨', COL.orange, 'FaUsers', '会計担当などを「管理者」として招待する', '「設定」→「チーム」。会長が交代するときの引き継ぎが楽になります。']
    ];
    const rh = 1.22;
    for (let i = 0; i < rows.length; i++) {
      const [t, tc, ic, h, d] = rows[i];
      const y = 1.5 + i * rh;
      card(s, M, y, W - 2 * M, rh - 0.18, { fill: i % 2 ? COL.white : COL.greenSoft, line: false });
      tag(s, M + 0.25, y + 0.33, 0.8, t, tc);
      s.addImage({ data: await icon(ic, HEX.green), x: M + 1.3, y: y + 0.27, w: 0.48, h: 0.48, altText: h });
      txt(s, h, { x: M + 2.05, y: y + 0.12, w: 9.9, h: 0.4, fontSize: 17, bold: true });
      txt(s, d, { x: M + 2.05, y: y + 0.5, w: 9.9, h: 0.5, fontSize: 13, color: COL.muted });
    }
  }

  {
    const s = content('Stripeでの準備', 'STEP 3 ｜ まちの伝言板用の「制限付きキー」を作成する');
    const steps = [
      'ダッシュボード上部で、サンドボックスから「本番環境」に切り替える',
      '「開発者」→「APIキー」→「シークレットキーを作成」',
      '「キーへの権限の割り当て」で「カスタム権限」を選ぶ',
      '右の4項目だけを設定する',
      'キーの名前を入力する（例：まちの伝言板 町内会費決済）',
      '作成したキーが rk_live_ で始まることを確認してコピー'
    ];
    steps.forEach((t, i) => { const y = 1.5 + i * 0.83; circleNum(s, M, y, 0.5, i + 1, COL.green, COL.white, 15); txt(s, t, { x: M + 0.7, y: y + 0.05, w: 5.6, h: 0.75, fontSize: 15 }); });
    const x = 7.3, w = W - M - x;
    card(s, x, 1.5, w, 4.9, { fill: COL.greenSoft, line: false });
    txt(s, '設定する権限（この4項目だけ）', { x: x + 0.35, y: 1.75, w: w - 0.7, h: 0.4, fontSize: 16, bold: true, color: COL.green });
    s.addTable([
      [{ text: 'リソース', options: { bold: true, color: HEX.white, fill: { color: HEX.green } } }, { text: '権限', options: { bold: true, color: HEX.white, fill: { color: HEX.green } } }],
      ['Checkout Sessions', { text: '作成', options: { bold: true, color: HEX.red } }],
      ['Webhook Endpoints, Event Destinations', { text: '作成', options: { bold: true, color: HEX.red } }],
      ['Payment Intents', '読み取る'],
      ['Charges and Refunds', '読み取る']
    ], { x: x + 0.35, y: 2.3, w: w - 0.7, colW: [w - 0.7 - 1.3, 1.3], fontSize: 14, color: HEX.ink, fill: { color: HEX.white }, border: { type: 'solid', pt: 0.75, color: HEX.line }, valign: 'middle', margin: [6, 8, 6, 8], rowH: 0.62 });
    txt(s, 'そのほかの項目は「なし」のままにします。', { x: x + 0.35, y: 5.6, w: w - 0.7, h: 0.5, fontSize: 14, color: COL.muted });
  }

  {
    const s = content('Stripeでの準備', 'STEP 3 ｜ キーを作るときの注意');
    const cards = [
      ['FaBan', '見出しの行は選ばない', '「Core」などの見出しの行で「読み取る」を選ぶと、中の項目すべてに権限が付いてしまいます。項目を1つずつ設定してください。'],
      ['FaSearch', '最後の確認画面を見る', '「作成」が2項目だけで、残高・顧客・入金（Payouts）に権限がないことを確認します。Products などの「読み取る」は問題ありません。'],
      ['FaUserSecret', 'キーは誰にも送らない', 'メールやLINEで送らず、まちの伝言板の設定画面に直接貼り付けます。シークレットキー（sk_ で始まるもの）は登録できません。']
    ];
    const cw = 3.8, gap = 0.37;
    for (let i = 0; i < cards.length; i++) {
      const [ic, h, d] = cards[i];
      const x = M + i * (cw + gap);
      card(s, x, 1.55, cw, 3.65, { shadow: true });
      await iconCircle(s, x + 0.35, 1.85, 0.8, ic);
      txt(s, h, { x: x + 0.35, y: 2.85, w: cw - 0.7, h: 0.45, fontSize: 18, bold: true });
      txt(s, d, { x: x + 0.35, y: 3.4, w: cw - 0.7, h: 1.7, fontSize: 14, color: COL.muted });
    }
    card(s, M, 5.5, W - 2 * M, 1.15, { fill: COL.greenSoft, line: false });
    txt(s, [
      { text: 'メモ欄の記入例　', options: { bold: true, color: COL.green } },
      { text: 'まちの伝言板（machi-dengon.jp）の町内会費決済用。2026年12月作成、作成者：会計 ◯◯。キーは設定画面にのみ登録し、ほかでは保管しない。' }
    ], { x: M + 0.35, y: 5.62, w: W - 2 * M - 0.7, h: 0.9, fontSize: 14, valign: 'middle' });
  }

  // ================= まちの伝言板での設定 =================
  pres.addSection({ title: 'まちの伝言板での設定' });
  {
    const s = content('まちの伝言板での設定', 'STEP 4 ｜ まちの伝言板にキーを登録する');
    const steps = [
      '「町内会管理」→「オンライン決済設定」を開く',
      '「2. キーを登録」にキーを貼り付け、「キーを確認して登録」を押す',
      '「現在の状態」が右の図のようになっていることを確認する',
      '「住民の支払いを受け付ける」をオンにする'
    ];
    steps.forEach((t, i) => { const y = 1.55 + i * 1.1; circleNum(s, M, y, 0.55, i + 1, COL.green, COL.white, 16); txt(s, t, { x: M + 0.8, y: y + 0.05, w: 5.3, h: 0.95, fontSize: 16 }); });
    txt(s, 'Webhook（決済完了の通知を受け取る仕組み）は、登録時に自動で作られます。Stripeの「開発者」→「Webhook」にも1件できています。', { x: M, y: 6.0, w: 5.9, h: 0.8, fontSize: 12, color: COL.muted });
    // 画面イメージ
    const x = 7.0, w = W - M - x, y = 1.55;
    card(s, x, y, w, 4.9, { shadow: true });
    txt(s, '現在の状態（画面イメージ）', { x: x + 0.35, y: y + 0.25, w: w - 0.7, h: 0.4, fontSize: 15, bold: true, color: COL.muted });
    const rows = [['モード', '本番'], ['登録キー', 'rk_live_…（末尾4文字）'], ['Stripeアカウント', '◯◯町内会'], ['Webhook', '自動作成済み'], ['今年度の町内会費', '3,300円']];
    rows.forEach(([a, b], i) => {
      const ry = y + 0.8 + i * 0.55;
      txt(s, a, { x: x + 0.35, y: ry, w: 2.2, h: 0.45, fontSize: 14, color: COL.muted, valign: 'middle' });
      txt(s, b, { x: x + 2.6, y: ry, w: w - 2.95, h: 0.45, fontSize: 15, bold: true, valign: 'middle', color: (i === 0 || i === 3) ? COL.green : COL.ink });
    });
    s.addShape(pres.shapes.ROUNDED_RECTANGLE, { x: x + 0.35, y: y + 3.75, w: w - 0.7, h: 0.8, rectRadius: 0.1, fill: { color: COL.greenSoft }, line: { type: 'none' }, objectName: 'toggle-row' });
    txt(s, '住民の支払いを受け付ける', { x: x + 0.6, y: y + 3.75, w: 3.2, h: 0.8, fontSize: 15, bold: true, valign: 'middle' });
    s.addShape(pres.shapes.ROUNDED_RECTANGLE, { x: x + w - 1.65, y: y + 3.95, w: 0.8, h: 0.4, rectRadius: 0.2, fill: { color: COL.green }, line: { type: 'none' }, objectName: 'toggle' });
    s.addShape(pres.shapes.OVAL, { x: x + w - 1.25, y: y + 3.99, w: 0.32, h: 0.32, fill: { color: COL.white }, line: { type: 'none' }, objectName: 'toggle-knob' });
    txt(s, 'オン', { x: x + w - 0.8, y: y + 3.75, w: 0.5, h: 0.8, fontSize: 13, bold: true, color: COL.green, valign: 'middle' });
  }

  {
    const s = content('まちの伝言板での設定', 'STEP 5 ｜ 年度の会費を設定し、納入を開始する');
    const steps = [
      ['年額と納付期限を保存', '「年度設定」→「町内会費」タブで、年額と納付期限を入力して保存します。会費は年度ごとに設定します。'],
      ['内容を確認', '総会などで決めた金額・期限と同じか確認します。'],
      ['「納入を開始して住民に通知」を押す', '全会員にメールとPushで「納付のお願い」が届き、ホームにボタンが表示されます。']
    ];
    const cw = 3.8, gap = 0.37, y = 1.55, ch = 2.55;
    steps.forEach(([h, d], i) => {
      const x = M + i * (cw + gap);
      card(s, x, y, cw, ch, { fill: i === 2 ? COL.green : COL.greenSoft, line: false });
      circleNum(s, x + 0.3, y + 0.3, 0.55, i + 1, i === 2 ? COL.white : COL.green, i === 2 ? COL.green : COL.white, 16);
      txt(s, h, { x: x + 0.3, y: y + 1.0, w: cw - 0.6, h: 0.5, fontSize: 16, bold: true, color: i === 2 ? COL.white : COL.ink });
      txt(s, d, { x: x + 0.3, y: y + 1.5, w: cw - 0.6, h: 0.95, fontSize: 13, color: i === 2 ? COL.white : COL.muted });
    });
    txt(s, '住民に届く通知', { x: M, y: 4.4, w: 6, h: 0.4, fontSize: 17, bold: true, color: COL.green });
    const notes = [['FaBullhorn', '納入を開始したとき', '全会員に「◯年度 町内会費納付のお願い」'], ['FaBell', '納付期限の7日前 午前9時', 'まだ納付していない世帯の会員にだけ「納付期限が近づいています」']];
    for (let i = 0; i < notes.length; i++) {
      const [ic, h, d] = notes[i];
      const x = M + i * 6.2;
      await iconCircle(s, x, 4.95, 0.7, ic);
      txt(s, h, { x: x + 0.9, y: 4.92, w: 5.1, h: 0.4, fontSize: 15, bold: true });
      txt(s, d, { x: x + 0.9, y: 5.32, w: 5.1, h: 0.6, fontSize: 13, color: COL.muted });
    }
    txt(s, '納入の開始は取り消せません。開始後も年額と期限は変更できますが、空欄にはできません。', { x: M, y: 6.2, w: W - 2 * M, h: 0.45, fontSize: 13, bold: true, color: COL.red });
  }

  {
    const s = content('まちの伝言板での設定', 'STEP 6 ｜ 役員の世帯が最初に支払って確認する');
    txt(s, '本番では、テストで支払ってから返金する方法はおすすめしません。返金しても手数料3.6%が戻らないためです。役員の世帯が本来の会費を最初に支払えば、それがそのまま動作確認になります。', { x: M, y: 1.5, w: W - 2 * M, h: 0.9, fontSize: 16 });
    const checks = [
      ['FaCreditCard', 'Stripe', '「支払い」に、その世帯の決済が記録されている'],
      ['FaClipboardCheck', '班長メニュー', 'その世帯が「納付済」になり、「オンライン」の表示が付いている'],
      ['FaHome', '住民のホーム', 'ボタンが赤の「納付のお願い」から、青の「納付済」に変わっている']
    ];
    const cw = 3.8, gap = 0.37;
    for (let i = 0; i < checks.length; i++) {
      const [ic, h, d] = checks[i];
      const x = M + i * (cw + gap);
      card(s, x, 2.7, cw, 3.0, { shadow: true });
      await iconCircle(s, x + 0.35, 3.0, 0.8, ic);
      s.addImage({ data: await icon('FaCheckCircle', HEX.green), x: x + cw - 0.85, y: 3.1, w: 0.5, h: 0.5, altText: '確認' });
      txt(s, h, { x: x + 0.35, y: 4.0, w: cw - 0.7, h: 0.45, fontSize: 18, bold: true });
      txt(s, d, { x: x + 0.35, y: 4.5, w: cw - 0.7, h: 1.1, fontSize: 14, color: COL.muted });
    }
    txt(s, '決済の直後は「確認中」と表示されることがあります。数十秒ほどで自動的に「納付済」に変わります。', { x: M, y: 6.0, w: W - 2 * M, h: 0.5, fontSize: 13, color: COL.muted });
  }

  // ================= 現金での集金（これまでどおり） =================
  pres.addSection({ title: '現金での集金' });
  {
    const s = content('現金での集金', '班長が現金で集める場合は、これまでどおりです');
    txt(s, 'オンライン決済を使う町内会でも、班長が現金で集める方法はそのまま使えます。現金の受け渡しはこれまでどおりで、受け取ったあとに班長メニューで「納付済」にするだけです。', { x: M, y: 1.5, w: W - 2 * M, h: 0.75, fontSize: 15 });
    const steps = [
      ['FaHandHoldingUsd', '現金を受け取る', '住民からの受け取り方は、これまでどおり'],
      ['FaClipboardList', '班長メニューを開く', '「班長メニュー」→「町内会費納付管理」'],
      ['FaToggleOn', '納付済みにする', '世帯を開き、今年度のスイッチをオンにする'],
      ['FaHome', 'ホームが青に変わる', '住民のボタンが「納付済」になる']
    ];
    const cw = 2.85, gap = 0.27, y = 2.55, ch = 2.55;
    for (let i = 0; i < steps.length; i++) {
      const [ic, h, d] = steps[i];
      const x = M + i * (cw + gap);
      card(s, x, y, cw, ch, { shadow: true });
      circleNum(s, x + 0.25, y + 0.25, 0.5, i + 1, COL.green, COL.white, 15);
      await iconCircle(s, x + cw - 0.95, y + 0.2, 0.7, ic);
      txt(s, h, { x: x + 0.25, y: y + 1.05, w: cw - 0.5, h: 0.45, fontSize: 17, bold: true });
      txt(s, d, { x: x + 0.25, y: y + 1.55, w: cw - 0.5, h: 0.9, fontSize: 14, color: COL.muted });
      if (i < steps.length - 1) s.addShape(pres.shapes.RIGHT_ARROW, { x: x + cw + 0.02, y: y + 1.1, w: 0.23, h: 0.3, fill: { color: COL.green }, line: { type: 'none' }, objectName: 'arrow' });
    }
    card(s, M, 5.45, W - 2 * M, 1.15, { fill: COL.greenSoft, line: false });
    txt(s, [
      { text: '集めた現金の扱い　', options: { bold: true, color: COL.green } },
      { text: '会計担当への引き渡し、領収の方法、記録のつけ方は、これまでどおり町内会のやり方で行ってください。まちの伝言板で変わるのは、納付済みの記録をつける場所だけです。' }
    ], { x: M + 0.35, y: 5.55, w: W - 2 * M - 0.7, h: 0.95, fontSize: 14, valign: 'middle' });
  }

  {
    const s = content('現金での集金', '班長メニューで納付済みにするときの注意');
    const cards = [
      ['FaCalendarCheck', '変更できるのは今年度だけ', '過去の年度は、納付履歴を見ることだけができます。担当している班の世帯だけが表示されます。'],
      ['FaUndo', '間違えたら元に戻せる', '現金で納付済みにした世帯は、スイッチをオフにすると「未納」に戻せます。'],
      ['FaLock', 'オンライン納付の世帯は変更できない', 'カード・PayPay・コンビニで納付された世帯は、班長メニューでは変更できません。取り消すときは、町内会管理者がStripeで返金します。'],
      ['FaStore', 'コンビニ払い待ちの世帯は確認が出る', '払込票を発行済みの世帯から現金を受け取ったら、「コンビニでは払わないでください」と伝えてから納付済みにします。']
    ];
    const cw = 5.9, ch = 1.95, gx = 0.33, gy = 0.3;
    for (let i = 0; i < cards.length; i++) {
      const [ic, h, d] = cards[i];
      const x = M + (i % 2) * (cw + gx), y = 1.55 + Math.floor(i / 2) * (ch + gy);
      card(s, x, y, cw, ch, { fill: i < 2 ? COL.greenSoft : COL.white, line: i < 2 ? false : undefined, shadow: i >= 2 });
      await iconCircle(s, x + 0.3, y + 0.3, 0.7, ic, i < 2 ? COL.white : COL.greenSoft, i === 3 ? HEX.orange : HEX.green);
      txt(s, h, { x: x + 1.2, y: y + 0.3, w: cw - 1.5, h: 0.45, fontSize: 17, bold: true });
      txt(s, d, { x: x + 1.2, y: y + 0.8, w: cw - 1.5, h: 1.05, fontSize: 14, color: COL.muted });
    }
    txt(s, 'オンライン決済を使わない町内会でも、「年度設定」で年額と納付期限を保存して納入を開始すれば、住民へのお知らせとホームのボタンが使えます（Stripeの準備は不要です）。', { x: M, y: 6.15, w: W - 2 * M, h: 0.65, fontSize: 13, color: COL.muted });
  }

  // ================= PayPay（任意） =================
  pres.addSection({ title: 'PayPay（任意）' });
  {
    const s = content('PayPay（任意）', 'PayPayを使うには、さらに3つのステップを進めます');
    txt(s, 'カード決済の運用（STEP 1〜6）が始まってから進めます。PayPayは町内会ごとにPayPayの審査があり、通らなかった場合もカード決済はそのまま使えます。', { x: M, y: 1.5, w: W - 2 * M, h: 0.7, fontSize: 15 });
    const steps = [
      ['STEP 7', '公開ページを作って公開する', 'まちの伝言板', 'FaGlobe'],
      ['STEP 8', 'StripeでPayPayを申し込み、審査を受ける', 'Stripe', 'FaStore'],
      ['STEP 9', 'まちの伝言板でPayPayをオンにする', 'まちの伝言板', 'FaToggleOn']
    ];
    const cw = 3.65, gap = 0.6, y = 2.45, ch = 1.95;
    for (let i = 0; i < steps.length; i++) {
      const [n, label, where, ic] = steps[i];
      const x = M + i * (cw + gap);
      card(s, x, y, cw, ch, { shadow: true });
      circleNum(s, x + 0.3, y + 0.3, 0.6, 7 + i);
      s.addImage({ data: await icon(ic, HEX.green), x: x + cw - 0.8, y: y + 0.35, w: 0.5, h: 0.5, altText: label });
      txt(s, n, { x: x + 1.05, y: y + 0.4, w: 1.6, h: 0.4, fontSize: 13, bold: true, color: COL.muted });
      txt(s, label, { x: x + 0.3, y: y + 1.0, w: cw - 0.6, h: 0.6, fontSize: 15, bold: true });
      txt(s, `作業する場所：${where}`, { x: x + 0.3, y: y + 1.6, w: cw - 0.6, h: 0.3, fontSize: 12, bold: true, color: where === 'Stripe' ? COL.orange : COL.green });
      if (i < steps.length - 1) s.addShape(pres.shapes.RIGHT_ARROW, { x: x + cw + 0.15, y: y + 0.8, w: 0.3, h: 0.35, fill: { color: COL.green }, line: { type: 'none' }, objectName: 'arrow' });
    }
    s.addTable([
      [{ text: '', options: { fill: { color: HEX.green } } }, { text: 'クレジットカード', options: { bold: true, color: HEX.white, fill: { color: HEX.green }, align: 'center' } }, { text: 'PayPay', options: { bold: true, color: HEX.white, fill: { color: HEX.green }, align: 'center' } }],
      [{ text: '決済1件ごとの手数料', options: { bold: true } }, { text: '3.6%（3,300円で約119円）', options: { align: 'center' } }, { text: '3.98%（3,300円で約131円）', options: { align: 'center' } }],
      [{ text: '返金', options: { bold: true } }, { text: 'ダッシュボードから', options: { align: 'center' } }, { text: '支払いから365日以内に限る', options: { align: 'center' } }],
      [{ text: '不審な請求の申し立て', options: { bold: true } }, { text: '1件1,500円', options: { align: 'center' } }, { text: '制度なし', options: { align: 'center' } }]
    ], { x: M, y: 4.75, w: W - 2 * M, colW: [3.4, (W - 2 * M - 3.4) / 2, (W - 2 * M - 3.4) / 2], fontSize: 13, color: HEX.ink, border: { type: 'solid', pt: 0.75, color: HEX.line }, valign: 'middle', margin: [4, 10, 4, 10], rowH: 0.42 });
  }

  {
    const s = content('PayPay（任意）', 'STEP 7 ｜ 公開ページを作って公開する');
    txt(s, 'PayPayの審査では、会費の内容と金額を書いた誰でも見られるページと、「特定商取引法に基づく表記」のページが必要です。まちの伝言板が、入力した内容から2つのページを作ります。', { x: M, y: 1.5, w: W - 2 * M, h: 0.75, fontSize: 15 });
    const steps = [
      '「町内会管理」→「オンライン決済設定」の「4. 公開ページ」を開く',
      '右の項目を入力する',
      '「公開する」にチェックを入れて「公開ページを保存」を押す',
      '表示された2つのURLを、ログアウトした状態で開けるか確認する'
    ];
    steps.forEach((t, i) => { const y = 2.5 + i * 0.95; circleNum(s, M, y, 0.5, i + 1, COL.green, COL.white, 15); txt(s, t, { x: M + 0.7, y: y + 0.05, w: 5.2, h: 0.85, fontSize: 15 }); });
    const rows = [
      ['運営責任者', '必須', '会長などの代表者の氏名。Stripeの代表者と同じにする'],
      ['連絡先メール', '必須', '住民や審査担当からの問い合わせ先'],
      ['電話番号', '任意', '空欄なら「請求があった場合は、遅滞なく開示します」と表示'],
      ['所在地', '任意', '同上。町内会館の住所などを入れてもよい'],
      ['返金の説明', '任意', '空欄なら標準の文章を表示']
    ];
    const x = 6.6, w = W - M - x;
    s.addTable([
      [{ text: '項目', options: { bold: true, color: HEX.white, fill: { color: HEX.green } } }, { text: '', options: { fill: { color: HEX.green } } }, { text: '入力する内容', options: { bold: true, color: HEX.white, fill: { color: HEX.green } } }],
      ...rows.map(([a, b, c]) => [{ text: a, options: { bold: true } }, { text: b, options: { bold: true, color: b === '必須' ? HEX.red : HEX.muted, align: 'center' } }, c])
    ], { x, y: 2.5, w, colW: [1.6, 0.75, w - 2.35], fontSize: 13, color: HEX.ink, border: { type: 'solid', pt: 0.75, color: HEX.line }, valign: 'middle', margin: [4, 8, 4, 8], rowH: [0.42, 0.68, 0.55, 0.68, 0.55, 0.55] });
    txt(s, '団体名には、まちの伝言板に登録した町内会名がそのまま使われます。Stripeに登録した事業名と同じか確認してください。', { x: M, y: 6.3, w: W - 2 * M, h: 0.5, fontSize: 13, bold: true, color: COL.red });
  }

  {
    const s = content('PayPay（任意）', 'STEP 8 ｜ StripeでPayPayを申し込む');
    const steps = [
      ['ウェブサイトを登録', '「設定」→「ビジネスの詳細」の「ウェブサイト」に、会費のご案内のURLを入力する'],
      ['PayPayを申し込む', '「設定」→「決済手段」でPayPayを選び、案内に沿って有効にする'],
      ['審査を待つ', 'PayPayによる審査が数日〜数週間かかる。結果はStripeから届く']
    ];
    const cw = 3.8, gap = 0.37, y = 1.55, ch = 2.85;
    steps.forEach(([h, d], i) => {
      const x = M + i * (cw + gap);
      card(s, x, y, cw, ch, { fill: COL.greenSoft, line: false });
      circleNum(s, x + 0.3, y + 0.3, 0.55, i + 1, COL.green, COL.white, 16);
      txt(s, h, { x: x + 0.3, y: y + 1.0, w: cw - 0.6, h: 0.45, fontSize: 17, bold: true });
      txt(s, d, { x: x + 0.3, y: y + 1.5, w: cw - 0.6, h: 1.25, fontSize: 14, color: COL.muted });
    });
    txt(s, '審査で見られるところ', { x: M, y: 4.7, w: 6, h: 0.4, fontSize: 17, bold: true, color: COL.green });
    txt(s, bullets([
      '会費のご案内ページに、会費の内容と日本語の価格（例：年額3,300円）が書かれ、そこから支払いに進めること',
      '特定商取引法に基づく表記のページが、フッターからリンクされていること（まちの伝言板が自動で付けます）',
      '表記ページの団体名・責任者名が、Stripeに登録した内容と一致していること'
    ]), { x: M, y: 5.15, w: W - 2 * M, h: 1.5, fontSize: 14 });
  }

  {
    const s = content('PayPay（任意）', 'STEP 9 ｜ まちの伝言板でPayPayをオンにする');
    const steps = [
      '審査の完了を知らせるメールが、Stripeから届いたことを確認する',
      '「オンライン決済設定」の「3. 支払い方法」で、PayPayにチェックを入れる',
      '「支払い方法を保存」を押す',
      '住民の支払いボタンが「クレジットカード・PayPayで支払う」に変わる'
    ];
    steps.forEach((t, i) => { const y = 1.55 + i * 1.05; circleNum(s, M, y, 0.55, i + 1, COL.green, COL.white, 16); txt(s, t, { x: M + 0.8, y: y + 0.05, w: 5.4, h: 0.95, fontSize: 16 }); });
    const x = 7.0, w = W - M - x;
    card(s, x, 1.55, w, 2.2, { fill: COL.greenSoft, line: false });
    await iconCircle(s, x + 0.3, 1.8, 0.7, 'FaShieldAlt', COL.white);
    txt(s, '保存するときに自動で確認します', { x: x + 1.2, y: 1.85, w: w - 1.5, h: 0.45, fontSize: 16, bold: true });
    txt(s, 'StripeでPayPayが使える状態かを、まちの伝言板が確かめてからオンにします。請求は発生しません。', { x: x + 1.2, y: 2.35, w: w - 1.5, h: 1.2, fontSize: 14, color: COL.muted });
    card(s, x, 4.0, w, 2.2, { shadow: true });
    await iconCircle(s, x + 0.3, 4.25, 0.7, 'FaExclamationTriangle', COL.greenSoft, HEX.orange);
    txt(s, 'オンにできないとき', { x: x + 1.2, y: 4.3, w: w - 1.5, h: 0.45, fontSize: 16, bold: true });
    txt(s, '「StripeでPayPayがまだ使える状態になっていません」と出た場合は、審査がまだ終わっていません。Stripeの「設定」→「決済手段」で状態を確認してください。', { x: x + 1.2, y: 4.8, w: w - 1.5, h: 1.3, fontSize: 14, color: COL.muted });
    txt(s, 'Stripeのキーを登録し直すと、支払い方法はカードだけに戻ります。その場合はもう一度PayPayをオンにしてください。', { x: M, y: 6.25, w: W - 2 * M, h: 0.5, fontSize: 13, color: COL.muted });
  }

  {
    const s = content('PayPay（任意）', '住民はPayPayアプリで承認するだけです');
    txt(s, 'ホームのボタン →「クレジットカード・PayPayで支払う」→ Stripeの画面で「PayPay」を選んだあと、使っている端末によって次のようになります。', { x: M, y: 1.5, w: W - 2 * M, h: 0.7, fontSize: 15 });
    const cols = [
      ['FaMobileAlt', 'スマートフォンの場合', ['PayPayアプリが自動で開く', '金額と支払先（町内会名）を確認して「支払う」を押す', '元の画面に戻ると「納付済み」になっている']],
      ['FaDesktop', 'パソコンの場合', ['画面にQRコードが表示される', 'スマートフォンのPayPayアプリで読み取り、「支払う」を押す', 'パソコンの画面が「納付済み」に変わる']]
    ];
    const cw = 5.9, gap = 0.33;
    for (let i = 0; i < cols.length; i++) {
      const [ic, h, items] = cols[i];
      const x = M + i * (cw + gap);
      card(s, x, 2.4, cw, 3.7, { shadow: true });
      await iconCircle(s, x + 0.35, 2.65, 0.75, ic);
      txt(s, h, { x: x + 1.3, y: 2.78, w: cw - 1.6, h: 0.5, fontSize: 19, bold: true });
      items.forEach((t, j) => { const y = 3.7 + j * 0.75; circleNum(s, x + 0.4, y, 0.45, j + 1, COL.green, COL.white, 13); txt(s, t, { x: x + 1.05, y: y + 0.05, w: cw - 1.4, h: 0.7, fontSize: 15 }); });
    }
    txt(s, 'PayPayの決済はその場で確定するので、ホームのボタンもすぐに青の「納付済」になります。班長メニューには「PayPay」と表示されます。', { x: M, y: 6.3, w: W - 2 * M, h: 0.5, fontSize: 13, color: COL.muted });
  }

  // ================= コンビニ払い（任意） =================
  pres.addSection({ title: 'コンビニ払い（任意）' });
  {
    const s = content('コンビニ払い（任意）', 'コンビニ払いは、2つのステップで追加できます');
    txt(s, 'カードもPayPayも使わない世帯が、近くのコンビニで町内会費を払えるようになります。PayPayのような審査や公開ページは必要ありません。', { x: M, y: 1.5, w: W - 2 * M, h: 0.7, fontSize: 15 });
    const steps = [
      ['STEP 10', 'Stripeでコンビニ払いを有効にする', 'Stripe', 'FaStore'],
      ['STEP 11', 'まちの伝言板でコンビニ払いをオンにする', 'まちの伝言板', 'FaToggleOn']
    ];
    const cw = 5.75, gap = 0.6, y = 2.4, ch = 1.6;
    for (let i = 0; i < steps.length; i++) {
      const [n, label, where, ic] = steps[i];
      const x = M + i * (cw + gap);
      card(s, x, y, cw, ch, { shadow: true });
      circleNum(s, x + 0.3, y + 0.3, 0.6, 10 + i, COL.green, COL.white, 16);
      s.addImage({ data: await icon(ic, HEX.green), x: x + cw - 0.8, y: y + 0.35, w: 0.5, h: 0.5, altText: label });
      txt(s, n, { x: x + 1.05, y: y + 0.42, w: 1.6, h: 0.4, fontSize: 13, bold: true, color: COL.muted });
      txt(s, label, { x: x + 0.3, y: y + 1.0, w: cw - 0.6, h: 0.4, fontSize: 16, bold: true });
      if (i < steps.length - 1) s.addShape(pres.shapes.RIGHT_ARROW, { x: x + cw + 0.15, y: y + 0.65, w: 0.3, h: 0.35, fill: { color: COL.green }, line: { type: 'none' }, objectName: 'arrow' });
    }
    s.addTable([
      [{ text: 'コンビニ払いの条件', options: { bold: true, color: HEX.white, fill: { color: HEX.green } } }, { text: '内容', options: { bold: true, color: HEX.white, fill: { color: HEX.green } } }],
      [{ text: '決済1件ごとの手数料', options: { bold: true } }, '3.6%、ただし最低120円（年額3,300円なら120円）'],
      [{ text: '払込期限', options: { bold: true } }, '手続きから7日後の23:59まで'],
      [{ text: '返金', options: { bold: true } }, '1件275円。Stripeが住民にメールで口座を尋ねてから振り込む'],
      [{ text: '使えない年度', options: { bold: true } }, '年額が120円未満の年度（自動で選択肢から外れます）']
    ], { x: M, y: 4.3, w: W - 2 * M, colW: [3.4, W - 2 * M - 3.4], fontSize: 13, color: HEX.ink, border: { type: 'solid', pt: 0.75, color: HEX.line }, valign: 'middle', margin: [4, 10, 4, 10], rowH: 0.44 });
  }

  {
    const s = content('コンビニ払い（任意）', 'STEP 10・11 ｜ コンビニ払いを有効にしてオンにする');
    const cols = [
      ['STEP 10 ｜ Stripe', ['「設定」→「決済手段」を開く', '「コンビニ」を選んで有効にする', 'Stripeの確認がある場合は、終わるまで待つ']],
      ['STEP 11 ｜ まちの伝言板', ['「オンライン決済設定」の「3. 支払い方法」を開く', '「コンビニ払い」にチェックを入れる', '「支払い方法を保存」を押す（使えるかを自動で確認）']]
    ];
    const cw = 5.9, gap = 0.33;
    cols.forEach(([h, items], i) => {
      const x = M + i * (cw + gap);
      card(s, x, 1.55, cw, 3.4, { fill: COL.greenSoft, line: false });
      txt(s, h, { x: x + 0.35, y: 1.8, w: cw - 0.7, h: 0.45, fontSize: 18, bold: true, color: i ? COL.green : COL.orange });
      items.forEach((t, j) => { const y = 2.5 + j * 0.78; circleNum(s, x + 0.35, y, 0.45, j + 1, COL.green, COL.white, 13); txt(s, t, { x: x + 1.0, y: y + 0.04, w: cw - 1.3, h: 0.7, fontSize: 15 }); });
    });
    txt(s, '保存すると、住民の支払いボタンが「クレジットカード・PayPay・コンビニで支払う」などに変わります。', { x: M, y: 5.25, w: W - 2 * M, h: 0.45, fontSize: 15, bold: true });
    txt(s, '「Stripeでコンビニ払いがまだ使える状態になっていません」と出た場合は、STEP 10が終わっていません。Stripeのキーを登録し直した場合は、支払い方法がカードだけに戻るので、もう一度オンにしてください。', { x: M, y: 5.8, w: W - 2 * M, h: 0.8, fontSize: 13, color: COL.muted });
  }

  {
    const s = content('コンビニ払い（任意）', '住民は払込票を受け取り、7日以内にお店で払います');
    const flow = [
      ['FaHandPointer', '「…コンビニで支払う」を押し、Stripeの画面で「コンビニ」を選ぶ'],
      ['FaReceipt', '払込票が表示される（印刷・画面の保存ができる）'],
      ['FaStore', 'ファミリーマート・ローソン・ミニストップ・セイコーマートで支払う'],
      ['FaCheckCircle', '支払いが反映されると「納付済み」になる']
    ];
    for (let i = 0; i < flow.length; i++) {
      const [ic, t] = flow[i];
      const y = 1.55 + i * 1.0;
      await iconCircle(s, M, y, 0.7, ic);
      txt(s, t, { x: M + 0.95, y: y + 0.08, w: 6.0, h: 0.75, fontSize: 15 });
    }
    const x = 8.0, w = W - M - x;
    txt(s, '支払い待ちのあいだ', { x, y: 1.55, w, h: 0.4, fontSize: 16, bold: true, color: COL.green });
    s.addShape(pres.shapes.ROUNDED_RECTANGLE, { x, y: 2.05, w: 3.0, h: 1.05, rectRadius: 0.12, fill: { color: COL.red }, line: { type: 'none' }, objectName: 'home-button' });
    txt(s, '2026年度町内会費\nコンビニ払い待ち', { x, y: 2.05, w: 3.0, h: 1.05, fontSize: 16, bold: true, color: COL.white, align: 'center', valign: 'middle' });
    txt(s, bullets([
      '支払い画面の「払込票を表示」で、いつでも払込票を開けます',
      '期限の前日9時に、お知らせが届きます',
      '期限が過ぎるまで、ほかの方法では払えません（二重払いを防ぐため）',
      '期限が過ぎたら、もう一度手続きできます'
    ]), { x, y: 3.3, w, h: 2.9, fontSize: 14 });
    txt(s, '払込番号は、まちの伝言板には保存されません。払込票はStripeのページで表示されます。', { x: M, y: 6.3, w: W - 2 * M, h: 0.45, fontSize: 13, color: COL.muted });
  }

  {
    const s = content('コンビニ払い（任意）', '支払い待ちの世帯と二重払いに気をつける');
    const cards = [
      ['FaClipboardList', '班長メニュー', '支払い待ちの世帯には「コンビニ払い待ち（期限）」と表示されます。その世帯を手動で「納付済」にしようとすると、確認が出ます。'],
      ['FaMoneyBillWave', '現金で受け取ったとき', '支払い待ちの世帯から現金で受け取った場合は、住民に「コンビニでは払わないでください」と伝えてください。'],
      ['FaExclamationTriangle', '二重に払われたとき', '町内会管理者に「二重に納付されました」と通知が届きます。Stripeの「支払い」から、どちらかを返金してください。']
    ];
    const cw = 3.8, gap = 0.37;
    for (let i = 0; i < cards.length; i++) {
      const [ic, h, d] = cards[i];
      const x = M + i * (cw + gap);
      card(s, x, 1.55, cw, 3.65, { shadow: true });
      await iconCircle(s, x + 0.35, 1.85, 0.8, ic, COL.greenSoft, i === 2 ? HEX.orange : HEX.green);
      txt(s, h, { x: x + 0.35, y: 2.85, w: cw - 0.7, h: 0.45, fontSize: 18, bold: true });
      txt(s, d, { x: x + 0.35, y: 3.4, w: cw - 0.7, h: 1.7, fontSize: 14, color: COL.muted });
    }
    card(s, M, 5.5, W - 2 * M, 1.1, { fill: COL.greenSoft, line: false });
    txt(s, [
      { text: '返金のコツ　', options: { bold: true, color: COL.green } },
      { text: 'コンビニ払いの返金は275円かかり、住民の口座確認も必要です。カードやPayPayの方を返金しても、まちの伝言板では納付済みのまま残ります。' }
    ], { x: M + 0.35, y: 5.6, w: W - 2 * M - 0.7, h: 0.9, fontSize: 14, valign: 'middle' });
  }

  // ================= 運用 =================
  pres.addSection({ title: '運用' });
  {
    const s = content('運用', '住民からはこう見えます');
    const btn = (x, y, fill, l1, l2) => {
      s.addShape(pres.shapes.ROUNDED_RECTANGLE, { x, y, w: 3.0, h: 1.05, rectRadius: 0.12, fill: { color: fill }, line: { type: 'none' }, objectName: 'home-button' });
      txt(s, `${l1}\n${l2}`, { x, y, w: 3.0, h: 1.05, fontSize: 16, bold: true, color: COL.white, align: 'center', valign: 'middle' });
    };
    txt(s, 'ホームのボタン（防災情報の左に表示）', { x: M, y: 1.5, w: 7, h: 0.4, fontSize: 16, bold: true, color: COL.green });
    btn(M, 2.05, COL.red, '2026年度町内会費', '納付のお願い');
    txt(s, '未納のとき', { x: M, y: 3.2, w: 3.0, h: 0.35, fontSize: 13, align: 'center', color: COL.muted });
    btn(M + 3.4, 2.05, COL.blue, '2026年度町内会費', '納付済');
    txt(s, 'オンラインでも現金でも、納付済になると青', { x: M + 3.2, y: 3.2, w: 3.4, h: 0.35, fontSize: 13, align: 'center', color: COL.muted });
    txt(s, 'ボタンは、納入を開始した年度に、世帯台帳に登録されている世帯の会員にだけ表示されます。コンビニ払いの支払い待ちのあいだは、2行目が「コンビニ払い待ち」になります。', { x: M, y: 3.8, w: 6.4, h: 1.1, fontSize: 13, color: COL.muted });
    const x = 7.6, w = W - M - x;
    txt(s, '支払いの流れ', { x, y: 1.5, w, h: 0.4, fontSize: 16, bold: true, color: COL.green });
    const flow = ['ホームのボタンを押す', '支払い画面で年額・納付期限を確認', '支払いボタン（「クレジットカードで支払う」など）を押す', 'Stripeの画面で支払い方法を選んで手続き', '完了すると「納付済み」になる'];
    flow.forEach((t, i) => {
      const y = 2.05 + i * 0.88;
      circleNum(s, x, y, 0.5, i + 1, COL.green, COL.white, 14);
      txt(s, t, { x: x + 0.7, y: y + 0.08, w: w - 0.7, h: 0.5, fontSize: 15 });
    });
    txt(s, 'カード情報などはStripeの画面で入力され、まちの伝言板には保存されません。', { x: M, y: 6.3, w: W - 2 * M, h: 0.4, fontSize: 13, color: COL.muted });
  }

  {
    const s = content('運用', '日々の運用で迷いやすいこと');
    const rows = [
      ['会費を現金で受け取った', '班長メニューで、その世帯を「納付済」にします。住民のホームのボタンも青になります。'],
      ['オンラインの納付を取り消したい', 'Stripeのダッシュボードの「支払い」から返金します。全額を返金すると、まちの伝言板でも自動的に「未納」に戻ります。'],
      ['班長メニューで変更できない', 'オンラインで納付された世帯は、班長メニューからは変更できません。取り消すときは返金してください。'],
      ['PayPay・コンビニ払いを返金したい', 'カードと同じくStripeの「支払い」から返金します。PayPayは365日以内に限られ、コンビニ払いは1件275円かかります。'],
      ['支払い待ちの世帯から現金を受け取った', '住民にコンビニでは払わないよう伝えてから、班長メニューで「納付済」にします。'],
      ['入金を確認したい', 'Stripeの「残高」→「入金」で、口座に入金される予定日と金額を確認できます。'],
      ['翌年度になった', '4月以降に「年度設定」で新しい年度の年額と期限を保存し、改めて納入を開始します。']
    ];
    s.addTable([
      [{ text: 'こんなとき', options: { bold: true, color: HEX.white, fill: { color: HEX.green } } }, { text: 'やること', options: { bold: true, color: HEX.white, fill: { color: HEX.green } } }],
      ...rows.map(([a, b]) => [{ text: a, options: { bold: true } }, b])
    ], { x: M, y: 1.5, w: W - 2 * M, colW: [3.6, W - 2 * M - 3.6], fontSize: 13, color: HEX.ink, border: { type: 'solid', pt: 0.75, color: HEX.line }, valign: 'middle', margin: [6, 10, 6, 10], rowH: [0.42, 0.66, 0.66, 0.66, 0.66, 0.66, 0.66, 0.66] });
  }

  {
    const s = content('運用', '会長が交代するときは、新会長を先に招待します');
    const steps = [
      ['新会長を招待', 'Stripeの「設定」→「チーム」で、新会長を「管理者」として招待する'],
      ['代表者を変更', '「設定」→「ビジネスの詳細」→「管理と所有権」で代表者を新会長にする'],
      ['口座を変更', '口座名義が変わる場合は、入金先口座も変更する'],
      ['前任者を外す', '前任者がオーナーなら、先にオーナー権限を新会長に移す']
    ];
    const cw = 2.85, gap = 0.27, y = 1.6, ch = 2.7;
    steps.forEach(([h, d], i) => {
      const x = M + i * (cw + gap);
      card(s, x, y, cw, ch, { fill: COL.greenSoft, line: false });
      circleNum(s, x + 0.3, y + 0.3, 0.55, i + 1, COL.green, COL.white, 16);
      txt(s, h, { x: x + 0.3, y: y + 1.0, w: cw - 0.6, h: 0.45, fontSize: 17, bold: true });
      txt(s, d, { x: x + 0.3, y: y + 1.5, w: cw - 0.6, h: 1.1, fontSize: 13, color: COL.muted });
      if (i < steps.length - 1) s.addShape(pres.shapes.RIGHT_ARROW, { x: x + cw + 0.02, y: y + 1.2, w: 0.23, h: 0.3, fill: { color: COL.green }, line: { type: 'none' }, objectName: 'arrow' });
    });
    card(s, M, 4.65, W - 2 * M, 0.95, { fill: COL.red, line: false });
    s.addImage({ data: await icon('FaExclamationTriangle', HEX.white), x: M + 0.3, y: 4.85, w: 0.55, h: 0.55, altText: '注意' });
    txt(s, '前任の代表者を外してから7日以内に新しい代表者を登録しないと、入金が止まることがあります。', { x: M + 1.1, y: 4.65, w: W - 2 * M - 1.4, h: 0.95, fontSize: 16, bold: true, color: COL.white, valign: 'middle' });
    txt(s, 'まちの伝言板に登録したキーは、そのまま使えます。新会長には、まちの伝言板の町内会管理者の権限も引き継いでください。', { x: M, y: 5.9, w: W - 2 * M, h: 0.7, fontSize: 14, color: COL.muted });
  }

  {
    const s = content('運用', '困ったときは');
    const rows = [
      ['「Stripeのキーが無効です」と表示される', 'キーの貼り付け間違いか、Stripeでキーが削除されています。キーを作り直して登録します。'],
      ['「制限付きキーの権限が不足しています」と表示される', 'STEP 3の4項目の権限を確認し、キーを作り直して登録します。'],
      ['住民の支払い画面に支払いボタンが出ない', '「住民の支払いを受け付ける」がオンか、納入を開始したか、年額が設定されているかを確認します。'],
      ['住民のホームにボタンが出ない', 'その住民の世帯が世帯台帳に登録され、会員と紐付いているかを班長メニューで確認します。'],
      ['PayPay・コンビニ払いをオンにできない', 'Stripeでの審査や有効化が終わっていません。Stripeの「設定」→「決済手段」で状態を確認します。'],
      ['住民が「ほかの方法で払えない」と言う', 'コンビニ払いの払込票が有効なあいだは、二重払いを防ぐため払えません。期限が過ぎれば手続きできます。'],
      ['口座に入金されない', '入金スケジュールが「手動」のままか、Stripeの名前と口座のカナ名義が違っていないかを確認します。'],
      ['支払ったのに「未納」のまま', '少し待ってから画面を開き直します。変わらない場合は、Stripeの「支払い」を確認し、システム管理者に連絡してください。']
    ];
    s.addTable([
      [{ text: '症状', options: { bold: true, color: HEX.white, fill: { color: HEX.green } } }, { text: '確認すること・対処', options: { bold: true, color: HEX.white, fill: { color: HEX.green } } }],
      ...rows.map(([a, b]) => [{ text: a, options: { bold: true } }, b])
    ], { x: M, y: 1.5, w: W - 2 * M, colW: [4.6, W - 2 * M - 4.6], fontSize: 13, color: HEX.ink, border: { type: 'solid', pt: 0.75, color: HEX.line }, valign: 'middle', margin: [5, 10, 5, 10], rowH: [0.4, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6] });
  }

  {
    const s = pres.addSlide({ masterName: 'DARK', sectionTitle: '運用' });
    txt(s, '導入チェックリスト', { x: M, y: 0.5, w: W - 2 * M, h: 0.8, fontSize: 34, bold: true, color: COL.white });
    const items = [
      'Stripeの事業名・代表者名が、通帳のカナ名義と一致している',
      'Stripeの本番利用の審査が完了している',
      '入金スケジュールが「毎月」または「毎週」になっている',
      '代表者のアカウントに2段階認証を設定した',
      '本番の制限付きキー（rk_live_）を4項目の権限だけで作成した',
      'まちの伝言板で、モードが「本番」、Webhookが「自動作成済み」になっている',
      '「住民の支払いを受け付ける」をオンにした',
      '年度の年額と納付期限を保存し、納入を開始した',
      '役員の世帯の支払いで、Stripe・班長メニュー・ホームの表示を確認した',
      '（PayPay・コンビニ払いを使う場合）Stripeで有効にしてから、まちの伝言板でオンにした'
    ];
    const box = await icon('FaRegSquare', HEX.greenSoft);
    items.forEach((t, i) => {
      const col = i < 5 ? 0 : 1, row = col ? i - 5 : i;
      const x = M + col * 6.2, y = 1.6 + row * 0.98;
      s.addImage({ data: box, x, y: y + 0.03, w: 0.4, h: 0.4, altText: 'チェック欄' });
      txt(s, t, { x: x + 0.6, y, w: 5.4, h: 0.85, fontSize: 15, color: COL.white });
    });
  }

  await pres.writeFile({ fileName: OUT });
  await applyTheme(OUT, THEME);
  console.log('wrote', OUT);
})().catch(e => { console.error(e); process.exit(1); });
