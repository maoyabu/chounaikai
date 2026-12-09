import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ejs from 'ejs';

const views = fs.readdirSync('src/views', { recursive: true }).filter(file => file.endsWith('.ejs')).map(file => path.join('src/views', file));
const evil = '</script><!--<img src=x onerror=alert(1)>"\'&  ';

test('<script> に埋め込むJSONは共通パーシャルを通し、HTMLタグやコメントで抜け出せない', () => {
  const html = ejs.render("<script>window.x=<%- include('partials/script-json', { value }) %>;</script>", { value: { name: evil, list: [1, null] } }, { filename: 'src/views/test.ejs' });
  assert.ok(!html.slice(8, -9).includes('<') && !html.slice(8, -9).includes('>'), html);
  const context = { window: {} };
  vm.runInNewContext(html.slice(8, -9), context);
  assert.deepEqual(JSON.parse(JSON.stringify(context.window.x)), { name: evil, list: [1, null] });
  assert.equal(ejs.render("<%- include('partials/script-json', { value: undefined }) %>", {}, { filename: 'src/views/test.ejs' }), 'null');
});

test('ビューで JSON.stringify の結果をエスケープせずに出力しない', () => {
  for (const file of views.filter(file => !file.endsWith(path.join('partials', 'script-json.ejs')))) {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /<%-\s*JSON\.stringify/, `${file}: include('partials/script-json', { value }) を使う`);
    assert.doesNotMatch(source, /<%-\s*scriptJson\(/, file);
  }
});

test('グラフのデータ属性はHTMLエスケープして出力し、ブラウザで元のJSONに戻る', () => {
  for (const file of ['src/views/association-finance-expense-chart.ejs', 'src/views/association-finance-monthly-expense-chart.ejs']) {
    assert.match(fs.readFileSync(file, 'utf8'), /data-chart='<%= JSON\.stringify\(/, file);
  }
  const html = ejs.render("<div data-chart='<%= JSON.stringify({ items }) %>'></div>", { items: [evil] });
  assert.ok(!html.includes("'\"") && !html.includes('<img'), html);
});

test('innerHTML で組み立てる氏名・住所・地区名などは escapeHtml を通す', () => {
  const expectations = {
    'src/views/association-members.ejs': ["escapeHtml(member.user?.displayname || member.user?.username || '')", "escapeHtml(member.user?.email || '')", "escapeHtml(household.address?.postalCode || '')", "escapeHtml(household.address?.street || '')", "escapeHtml(household.address?.building || '')", "escapeHtml(household.phone || '')", 'escapeHtml(item.label)'],
    'src/views/association-finance-entries.ejs': ['${escapeHtml(value)}'],
    'src/views/household-application.ejs': ["escapeHtml(item.label.replace(district?.label||'',''))"],
    'src/views/profile.ejs': ["escapeHtml(x.label.replace(item?.label||'',''))"],
    'src/views/association-annual-settings.ejs': ['escapeHtml(item.name)', "escapeHtml(record.name || record.representative?.displayname || '')"]
  };
  for (const [file, fragments] of Object.entries(expectations)) {
    const source = fs.readFileSync(file, 'utf8');
    assert.match(source, /const escapeHtml ?= ?\(?value\)? ?=>/, file);
    for (const fragment of fragments) assert.ok(source.includes(fragment), `${file}: ${fragment}`);
  }
  // innerHTML のテンプレートに、利用者が入力した値（label/name/氏名・住所など）を生のまま入れていない。
  for (const file of views) {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /\$\{(?:item|x|child|role|department)\.(?:label|name)\b/, file);
    assert.doesNotMatch(source, /\$\{(?:member\.user\?|record\.(?:name|nameKana|phone|mobilePhone))/, file);
  }
  // 会員一覧の編集ダイアログ（ブラウザ側で組み立てる）の住所・電話番号。
  assert.doesNotMatch(fs.readFileSync('src/views/association-members.ejs', 'utf8'), /\$\{household\.(?:address\?|phone)/);
});
