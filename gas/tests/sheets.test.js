/**
 * スプレッドシートを使う処理の検証（Node で実行）
 *
 * Google のスプレッドシート・メールなどを、メモリ上の偽物に置き換えて
 * 「申込を送る → 受付シート → データベース → メール」の流れをそのまま動かします。
 *
 * 確かめること
 *   - 受付シートに足りない見出しが右端に追加される（並べ替えた列はそのまま）
 *   - 定員に達したらキャンセル待ちになる／キャンセルした行は数えない
 *   - データベースの列を並べ替えても、見出しの名前どおりに入る
 *   - 次の開催の受付シートは、前回を写さず、いまのフォームと事務局用の列から作られる
 *   - 質問名を変えても列が増えず、前回の内容の呼び出しで答えが戻る
 *
 * 実行方法: node gas/tests/sheets.test.js
 */
const fs   = require('fs');
const path = require('path');
const src  = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');

// ---------------------------------------------------------------
// 偽物のスプレッドシート
// ---------------------------------------------------------------
const isBlank = v => v === '' || v === null || v === undefined;

class FakeSheet {
  constructor(name, rows) {
    this.name = name;
    this.data = (rows || []).map(r => r.slice());
    this.maxCols = Math.max(26, ...this.data.map(r => r.length));
    this.frozen = 0;
  }
  getName() { return this.name; }
  setName(n) { this.name = n; return this; }
  getParent() { return this.parent; }
  getLastRow() {
    for (let i = this.data.length - 1; i >= 0; i--) {
      if ((this.data[i] || []).some(v => !isBlank(v))) return i + 1;
    }
    return 0;
  }
  getLastColumn() {
    let m = 0;
    this.data.forEach(r => {
      for (let j = (r || []).length - 1; j >= 0; j--) {
        if (!isBlank(r[j])) { m = Math.max(m, j + 1); break; }
      }
    });
    return m;
  }
  getMaxColumns() { return this.maxCols; }
  insertColumnsAfter(after, n) { this.maxCols += n; }
  setFrozenRows(n) { this.frozen = n; }
  appendRow(row) {
    if (row.length > this.maxCols) throw new Error('列が足りません');
    this.data[this.getLastRow()] = row.slice();
  }
  getRange(r, c, nr = 1, nc = 1) { return new FakeRange(this, r, c, nr, nc); }
  header() { return (this.data[0] || []).slice(0, this.getLastColumn()); }
  /** 見出しの名前で、行の値を取り出す */
  rowObj(n) {
    const h = this.data[0];
    const r = this.data[n - 1] || [];
    const o = {};
    h.forEach((k, i) => { if (k && !(k in o)) o[k] = r[i] === undefined ? '' : r[i]; });
    return o;
  }
}

class FakeRange {
  constructor(sheet, r, c, nr, nc) { Object.assign(this, { sheet, r, c, nr, nc }); }
  getValues() {
    const out = [];
    for (let i = 0; i < this.nr; i++) {
      const row = this.sheet.data[this.r - 1 + i] || [];
      const vals = [];
      for (let j = 0; j < this.nc; j++) {
        const v = row[this.c - 1 + j];
        vals.push(v === undefined ? '' : v);
      }
      out.push(vals);
    }
    return out;
  }
  setValues(values) {
    if (values.length !== this.nr || values.some(v => v.length !== this.nc)) {
      throw new Error('範囲と値の大きさが合いません');
    }
    if (this.c - 1 + this.nc > this.sheet.maxCols) throw new Error('列が足りません');
    values.forEach((vals, i) => {
      const at = this.r - 1 + i;
      this.sheet.data[at] = this.sheet.data[at] || [];
      vals.forEach((v, j) => { this.sheet.data[at][this.c - 1 + j] = v; });
    });
    return this;
  }
  setValue(v) { return this.setValues([[v]]); }
  clearContent() {
    return this.setValues(Array.from({ length: this.nr }, () => Array(this.nc).fill('')));
  }
  setBackground() { return this; }
  setFontColor() { return this; }
  setFontWeight() { return this; }
}

class FakeBook {
  constructor(id, sheets) {
    this.id = id;
    this.sheets = sheets || [];
  }
  getId() { return this.id; }
  getUrl() { return 'https://docs.google.com/spreadsheets/d/' + this.id + '/edit'; }
  getSheets() { return this.sheets; }
  getSheetByName(n) {
    const s = this.sheets.find(x => x.name === n) || null;
    if (s) s.parent = this;
    return s;
  }
  insertSheet(n) { const s = new FakeSheet(n, []); s.parent = this; this.sheets.push(s); return s; }
}

// ---------------------------------------------------------------
// GAS のサービスの偽物
// ---------------------------------------------------------------
function makeEnv(books, config) {
  const cache = { config: JSON.stringify(config) };
  const mails = [];
  let created = 0;

  const env = {
    Utilities: {
      formatDate: (d) => {
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
      }
    },
    SpreadsheetApp: {
      openById: id => {
        if (!books[id]) throw new Error('開けません: ' + id);
        return books[id];
      },
      create: name => {
        const id = 'NEW' + (++created);
        const b = new FakeBook(id, [new FakeSheet('シート1', [])]);
        b.name = name;
        books[id] = b;
        return b;
      }
    },
    DriveApp: {
      getFileById: () => ({ getParents: () => ({ hasNext: () => false }) }),
      getRootFolder: () => ({ removeFile() {} })
    },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    CacheService: {
      getScriptCache: () => ({
        get: k => (k in cache ? cache[k] : null),
        put: (k, v) => { cache[k] = v; },
        remove: k => { if (k !== 'config') delete cache[k]; }
      })
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
    UrlFetchApp: { fetch: () => { throw new Error('ネットワークは使いません'); } },
    GmailApp: { sendEmail: (to, subject, body, opts) => mails.push({ to, subject, body, opts }) },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: s => ({ setMimeType: () => ({ content: s }) })
    },
    HtmlService: { createHtmlOutput: s => ({ setTitle: () => s }) },
    console: { log() {}, warn() {}, error() {} }
  };

  const names = Object.keys(env);
  const G = new Function(...names, src + `
    return { doPost, doGet, saveToDatabase, calculatePrice, createReceptionSpreadsheet_,
             handleClearCache, handleBoothStatus, migrateReceptionToDatabase, rebuildExhibitors,
             syncReceptionUpdatesToDatabase, buildReceptionHeaders, handleGetExhibitors,
             DB_APPLICATION_HEADERS, DB_EXHIBITOR_HEADERS, DB_EVENT_HEADERS };
  `)(...names.map(n => env[n]));

  return { G, mails, cache };
}

// ---------------------------------------------------------------
let failures = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    failures++;
    console.log(`  ✗ ${label}\n    期待: ${JSON.stringify(expected)}\n    実際: ${JSON.stringify(actual)}`);
  } else {
    console.log(`  ✓ ${label}`);
  }
}

// 実際の第1回の受付シートの見出し（空欄の列を含む33列）
const realHeader = [
  '座席番号','申込日時','氏名','フリガナ','メールアドレス','電話番号','出展カテゴリ','出展名','出展ブース',
  '出展メニュー名','自己紹介','持ち込み物品','SNS','写真掲載可否','プロフィール写真','コンセント',
  '懇親会出欠','','二次会出欠','二次会人数','協会会員','景品提供','景品内容','郵便番号','住所',
  '備考・質問','スタッフメモ','','合計金額','入金確認','入金日','LINEユーザーID','LINE表示名'
];

function baseConfig() {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'apply', 'config.json'), 'utf8'));
  cfg.spreadsheetId = 'RECEPTION';
  cfg.databaseSpreadsheetId = 'DB';
  cfg.event.edition = cfg.event.editionId = '第2回';
  cfg.booths[0].seats = { enabled: true, total: 2, show: true, showWhenAtMost: 0 };
  // 公開中の設定で質問を変えてもテストが変わらないよう、質問と並び順はここで決める
  cfg.customQuestions = [
    { id: '出展メニュー名', label: '出展メニュー名', type: 'textarea', required: true },
    { id: '自己紹介',       label: '自己紹介',       type: 'textarea', required: true },
    { id: '搬入の時間',     label: '搬入の時間',     type: 'text',     required: false }
  ];
  delete cfg.formOrder;
  // テストの受付シート（realHeader）にある事務局用の列に合わせる
  cfg.staffColumns = [
    { name: '座席番号',     enabled: true, position: 'left'  },
    { name: 'ステータス',   enabled: true, position: 'left'  },
    { name: '入金確認',     enabled: true, position: 'right' },
    { name: '入金日',       enabled: true, position: 'right' },
    { name: 'スタッフメモ', enabled: true, position: 'right' }
  ];
  cfg.features.waitlist = true;
  cfg.features.liffId = '';
  return cfg;
}

let seq = 0;
function post(G, over) {
  seq++;
  const params = Object.assign({
    name: '申込 ' + seq, furigana: 'もうしこみ', email: `user${seq}@example.com`,
    phoneNumber: '090', exhibitorName: 'サロン' + seq, category: '物販',
    boothId: '内側半テーブル', agreeTerms: '1', usePower: '0',
    customAnswers: JSON.stringify({ '出展メニュー名': 'タロット', '自己紹介': 'こんにちは', '搬入の時間': '9時' })
  }, over || {});
  const out = G.doPost({ parameter: params });
  return JSON.parse(out.content);
}

// ===============================================================
console.log('\n[1] 受付シートの見出しの自動追加');
{
  const reception = new FakeSheet('申込データ', [realHeader]);
  const books = { RECEPTION: new FakeBook('RECEPTION', [reception]), DB: new FakeBook('DB', []) };
  const { G } = makeEnv(books, baseConfig());

  const res = post(G);
  check('申込が成功する', res.success, true);

  const header = reception.header();
  check('元の33列は並びも名前も変わらない', header.slice(0, 33), realHeader);
  check('足りない見出しだけが右端に増える', header.slice(33), ['ステータス', '搬入の時間']);
  check('空欄の見出し（懇親会人数）は追加しない', header.filter(h => h === '懇親会人数').length, 0);

  const row = reception.data[1];
  check('氏名は元の列に入る', row[2], '申込 ' + seq);
  check('増えた質問の答えが入る', row[34], '9時');
  check('ステータスは「申込」', row[33], '申込');

  // スタッフが列を並べ替えても、名前どおりに入る
  const moved = reception.data.map(r => { const c = r.slice(); [c[2], c[7]] = [c[7], c[2]]; return c; });
  reception.data = moved;
  post(G, { boothId: 'ボディ' });
  check('並べ替えた後も氏名の列に氏名が入る', reception.rowObj(3)['氏名'], '申込 ' + seq);
  check('並べ替えた後も出展名の列に出展名が入る', reception.rowObj(3)['出展名'], 'サロン' + seq);
  check('2回目は見出しが増えない', reception.header().length, 35);
}

// ===============================================================
console.log('\n[2] 残り枠とキャンセル待ち');
{
  const reception = new FakeSheet('申込データ', [realHeader]);
  const books = { RECEPTION: new FakeBook('RECEPTION', [reception]), DB: new FakeBook('DB', []) };
  const cfg = baseConfig();
  const { G, mails } = makeEnv(books, cfg);

  check('1件目は申込', post(G).waitlisted, false);
  check('2件目（定員2）も申込', post(G).waitlisted, false);
  const third = post(G);
  check('3件目はキャンセル待ちになる', third.waitlisted, true);
  check('受付シートのステータスがキャンセル待ち', reception.rowObj(4)['ステータス'], 'キャンセル待ち');

  const last = mails.filter(m => m.to === `user${seq}@example.com`)[0];
  check('申込者にはキャンセル待ちの件名で届く', /キャンセル待ち/.test(last.subject), true);
  check('振込の案内は入らない', /合計: ¥/.test(last.body), false);
  const admin = mails.filter(m => m.to === cfg.email.adminEmail).pop();
  check('事務局の通知に【キャンセル待ち】が付く', admin.subject.indexOf('【キャンセル待ち】') === 0, true);

  const db = books.DB.getSheetByName('applications');
  check('データベースのステータスもキャンセル待ち', db.rowObj(db.getLastRow())['ステータス'], 'キャンセル待ち');

  // 1件キャンセルすると1枠空く
  const iStatus = reception.header().indexOf('ステータス');
  reception.data[1][iStatus] = 'キャンセル';
  check('キャンセルした行は数えないので申込に戻る', post(G).waitlisted, false);

  // 別のブースは数えない（定員の設定なし）
  check('定員を決めていないブースは影響しない', post(G, { boothId: 'ボディ' }).waitlisted, false);
}

// ===============================================================
console.log('\n[3] 手動で締め切る・キャンセル待ちを受け付けない');
{
  const reception = new FakeSheet('申込データ', [realHeader]);
  const books = { RECEPTION: new FakeBook('RECEPTION', [reception]), DB: new FakeBook('DB', []) };
  const cfg = baseConfig();
  cfg.booths[1].soldOut = true;
  const { G } = makeEnv(books, cfg);
  check('手動で締め切ったブースはキャンセル待ち', post(G, { boothId: '壁側半テーブル' }).waitlisted, true);

  const cfg2 = baseConfig();
  cfg2.booths[1].soldOut = true;
  cfg2.features.waitlist = false;
  const reception2 = new FakeSheet('申込データ', [realHeader]);
  const books2 = { RECEPTION: new FakeBook('RECEPTION', [reception2]), DB: new FakeBook('DB', []) };
  const env2 = makeEnv(books2, cfg2);
  const res = post(env2.G, { boothId: '壁側半テーブル' });
  check('キャンセル待ちを受け付けない設定なら断る', res.success, false);
  check('断った理由が分かる', /満枠/.test(res.error), true);
  check('断った申込は受付シートに書かない', reception2.getLastRow(), 1);
  check('断った申込にはメールを送らない', env2.mails.length, 0);
}

// ===============================================================
console.log('\n[4] フォームに出す空き状況');
{
  const reception = new FakeSheet('申込データ', [realHeader]);
  const books = { RECEPTION: new FakeBook('RECEPTION', [reception]), DB: new FakeBook('DB', []) };
  const cfg = baseConfig();
  cfg.booths[0].seats = { enabled: true, total: 5, show: true, showWhenAtMost: 3 };
  cfg.booths[1].seats = { enabled: true, total: 5, show: false, showWhenAtMost: 0 };
  const { G, cache } = makeEnv(books, cfg);

  post(G);
  delete cache.booth_status;
  let st = G.handleBoothStatus(cfg);
  check('残り4枠は「3枠以下で表示」の設定なので出さない', st.booths['内側半テーブル'].remaining, null);

  post(G);
  delete cache.booth_status;
  st = G.handleBoothStatus(cfg);
  check('残り3枠になったら出す', st.booths['内側半テーブル'].remaining, 3);
  check('表示しない設定のブースは数を返さない', st.booths['壁側半テーブル'].remaining, null);
  check('満枠かどうかは返す', st.booths['壁側半テーブル'].full, false);
  check('キャンセル待ちを受け付けるか', st.waitlist, true);
}

// ===============================================================
console.log('\n[5] データベースの列を並べ替えても正しく入る');
{
  const reception = new FakeSheet('申込データ', [realHeader]);
  const cfg = baseConfig();
  const { G: G0 } = makeEnv({}, cfg);

  // applications: 逆順に並べ替え、途中にスタッフ用の列を足し、「ステータス」列は消してある
  const appHeaders = G0.DB_APPLICATION_HEADERS.filter(h => h !== 'ステータス').reverse();
  appHeaders.splice(5, 0, '担当者');
  // exhibitors: 並べ替え＋スタッフ用の列
  const exHeaders = G0.DB_EXHIBITOR_HEADERS.slice().reverse().concat(['電話メモ']);
  const exRow = exHeaders.map(h => ({
    '出展者ID': 'EX0001', 'メールキー': 'repeat@example.com', '氏名': '常連 さん',
    'メールアドレス': 'repeat@example.com', '出展回数': 1, '電話メモ': '午前中は不在', 'スタッフメモ': '前回は角の席'
  })[h] ?? '');
  // events: 並べ替え
  const evHeaders = G0.DB_EVENT_HEADERS.slice().reverse();

  const books = {
    RECEPTION: new FakeBook('RECEPTION', [reception]),
    DB: new FakeBook('DB', [
      new FakeSheet('applications', [appHeaders]),
      new FakeSheet('exhibitors', [exHeaders, exRow]),
      new FakeSheet('events', [evHeaders])
    ])
  };
  const { G } = makeEnv(books, cfg);
  const res = post(G, { name: '常連 さん', email: 'repeat@example.com', exhibitorName: '月の庭' });
  check('データベースに保存できた', res.databaseSaved, true);

  const app = books.DB.getSheetByName('applications');
  const h = app.header();
  check('並べ替えた見出しは書き換えない', h.slice(0, appHeaders.length), appHeaders);
  check('消してあった「ステータス」は右端に戻る', h.slice(appHeaders.length), ['ステータス']);
  const rec = app.rowObj(2);
  check('氏名が氏名の列に入る', rec['氏名'], '常連 さん');
  check('メールがメールの列に入る', rec['メールアドレス'], 'repeat@example.com');
  check('出展メニュー名が入る', rec['出展メニュー名'], 'タロット');
  check('自己紹介が入る', rec['自己紹介'], 'こんにちは');
  check('データベースには決めた2つ以外の質問は入らない', h.includes('搬入の時間'), false);
  check('スタッフ用の列は空のまま', rec['担当者'], '');
  check('開催回IDが入る', rec['開催回ID'], '第2回');
  check('申込IDが採番される', rec['申込ID'], '第2回-0001');

  const ex = books.DB.getSheetByName('exhibitors');
  const exRec = ex.rowObj(2);
  check('出展者は同じ行を更新（増えない）', ex.getLastRow(), 2);
  check('出展回数が増える', exRec['出展回数'], 2);
  check('最新出展名が入る', exRec['最新出展名'], '月の庭');
  check('スタッフが足した列の値は残る', exRec['電話メモ'], '午前中は不在');
  check('スタッフメモは残る', exRec['スタッフメモ'], '前回は角の席');
  check('申込に出展者IDが付く', rec['出展者ID'], 'EX0001');

  const ev = books.DB.getSheetByName('events');
  check('開催回が見出しどおりに記録される', ev.rowObj(2)['開催回ID'], '第2回');
  check('申込件数が数えられる', ev.rowObj(2)['申込件数'], 1);

  post(G, { name: '別の 人', email: 'other@example.com' });
  check('2件目の申込IDは続き番号', app.rowObj(3)['申込ID'], '第2回-0002');
  check('events は同じ行を更新', ev.getLastRow(), 2);
  check('申込件数が増える', ev.rowObj(2)['申込件数'], 2);
}

// ===============================================================
console.log('\n[6] 次の開催の受付シートを作る');
{
  const prev = new FakeSheet('申込データ', [realHeader.concat(['担当'])]);
  const books = { RECEPTION: new FakeBook('RECEPTION', [prev]), DB: new FakeBook('DB', []) };
  const cfg = baseConfig();
  const { G } = makeEnv(books, cfg);

  const info = G.createReceptionSpreadsheet_(cfg, '第3回 申込');
  const made = books[info.id].getSheetByName('申込データ');
  const h = made.header();
  check('シート名は「申込データ」', !!made, true);
  check('前回の見出しは写さず、いまのフォームから作る', h, G.buildReceptionHeaders(cfg));
  check('前回だけにあった列（担当）は持ち越さない', h.includes('担当'), false);
  check('左端は事務局用の列と申込日時', h.slice(0, 3), ['座席番号', 'ステータス', '申込日時']);
  check('フォームの順に並ぶ', h.slice(3, 9), ['氏名', 'フリガナ', '電話番号', '郵便番号', '住所', 'メールアドレス']);
  check('右端は合計金額と事務局用の列', h.slice(-4), ['合計金額', '入金確認', '入金日', 'スタッフメモ']);
  check('LINE連携をしていなければLINEの列は作らない', h.includes('LINEユーザーID'), false);
  check('同じ見出しは1つだけ', new Set(h).size, h.length);
  check('列数を返す', info.columns, h.length);
  check('1行目を固定する', made.frozen, 1);
}

// ===============================================================
console.log('\n[7] 設定を保存したとき（キャッシュ削除）に見出しを足す');
{
  const reception = new FakeSheet('申込データ', [realHeader]);
  const books = { RECEPTION: new FakeBook('RECEPTION', [reception]), DB: new FakeBook('DB', []) };
  const cfg = baseConfig();
  const { G } = makeEnv(books, cfg);
  const res = G.handleClearCache({});
  check('成功する', res.success, true);
  check('追加した見出しを返す', res.addedColumns, ['ステータス', '搬入の時間']);
  check('受付シートに見出しが増える', reception.header().slice(33), ['ステータス', '搬入の時間']);
  check('もう一度実行しても増えない', G.handleClearCache({}).addedColumns, []);
}

// ===============================================================
console.log('\n[8] 取り込み・作り直し・同期も見出しの名前で動く');
{
  const cfg = baseConfig();
  const { G: G0 } = makeEnv({}, cfg);
  const recHeader = realHeader.concat(['ステータス']);
  const iStatus = recHeader.length - 1;
  const r1 = recHeader.map(() => ''); const r2 = recHeader.map(() => '');
  Object.assign(r1, { 1: '2027/01/10 10:00:00', 2: '取込 一郎', 4: 'ichi@example.com', 7: '一の店', 8: 'ボディ' });
  Object.assign(r2, { 1: '2027/01/11 11:00:00', 2: '取込 二郎', 4: 'ni@example.com',   7: '二の店', 8: 'ボディ' });
  r2[iStatus] = 'キャンセル待ち';
  const reception = new FakeSheet('申込データ', [recHeader, r1, r2]);

  const appHeaders = G0.DB_APPLICATION_HEADERS.slice().reverse();
  const exHeaders  = ['メモ欄'].concat(G0.DB_EXHIBITOR_HEADERS.slice().reverse());
  const books = {
    RECEPTION: new FakeBook('RECEPTION', [reception]),
    DB: new FakeBook('DB', [
      new FakeSheet('applications', [appHeaders]),
      new FakeSheet('exhibitors', [exHeaders, exHeaders.map(h => ({ 'メモ欄': '大事', 'メールキー': 'ichi@example.com', '出展者ID': 'EX0009' })[h] ?? '')]),
      new FakeSheet('events', [G0.DB_EVENT_HEADERS])
    ])
  };
  const { G } = makeEnv(books, cfg);
  G.migrateReceptionToDatabase();

  const app = books.DB.getSheetByName('applications');
  check('取り込んだ件数', app.getLastRow() - 1, 2);
  check('並べ替えた見出しはそのまま', app.header(), appHeaders);
  check('取り込みでも氏名の列に氏名', app.rowObj(2)['氏名'], '取込 一郎');
  check('受付シートのステータスを引き継ぐ', app.rowObj(3)['ステータス'], 'キャンセル待ち');
  check('出展者IDは既存を引き継ぐ', app.rowObj(2)['出展者ID'], 'EX0009');

  const ex = books.DB.getSheetByName('exhibitors');
  check('作り直しても見出しはそのまま', ex.header(), exHeaders);
  const ichi = [2, 3].map(n => ex.rowObj(n)).find(o => o['メールキー'] === 'ichi@example.com');
  check('スタッフが足した列の値は残る', ichi['メモ欄'], '大事');
  check('氏名が入る', ichi['氏名'], '取込 一郎');

  G.rebuildExhibitors();
  check('もう一度作り直しても同じ人数', ex.getLastRow() - 1, 2);

  // 受付シートでステータスと入金を直してから同期
  reception.data[2][iStatus] = '申込';
  reception.data[2][recHeader.indexOf('入金確認')] = '済';
  reception.data[1][iStatus] = 'キャンセル';
  reception.data[1][recHeader.indexOf('入金確認')] = '済';
  G.syncReceptionUpdatesToDatabase();
  check('繰り上げて入金した人は入金済', app.rowObj(3)['ステータス'], '入金済');
  check('キャンセルした人は入金確認があってもキャンセルのまま', app.rowObj(2)['ステータス'], 'キャンセル');
}

// ===============================================================
console.log('\n[9] 事務局用の列の設定');
{
  const cfg = baseConfig();
  cfg.staffColumns = [
    { name: '座席番号',     enabled: true,  position: 'left'  },
    { name: 'ステータス',   enabled: false, position: 'right' },
    { name: '担当者',       enabled: true,  position: 'left'  },
    { name: '入金確認',     enabled: false, position: 'right' },
    { name: '入金日',       enabled: true,  position: 'right' },
    { name: 'スタッフメモ', enabled: true,  position: 'right' }
  ];
  const { G } = makeEnv({}, cfg);
  const h = G.buildReceptionHeaders(cfg);
  check('左端の列（足した担当者も入る）', h.slice(0, 3), ['座席番号', '担当者', '申込日時']);
  check('切った列は作らない', h.includes('入金確認'), false);
  check('ステータスは切っても必ず作る（置き場所は設定どおり）', h.slice(-4), ['合計金額', 'ステータス', '入金日', 'スタッフメモ']);

  const byDefault = Object.assign({}, cfg, { staffColumns: undefined });
  const d = G.buildReceptionHeaders(byDefault);
  check('設定が無いときの初期値（左端）', d.slice(0, 3), ['座席番号', 'ステータス', '申込日時']);
  check('設定が無いときの初期値（右端）', d.slice(-5), ['合計金額', '出展金額', '懇親会費', '入金日', 'スタッフメモ']);
  check('入金確認は初期値ではオフ', d.includes('入金確認'), false);

  const noStatus = Object.assign({}, cfg, { staffColumns: [{ name: '座席番号', enabled: true, position: 'left' }] });
  check('設定に無くてもステータスは左端に作る', G.buildReceptionHeaders(noStatus).slice(0, 3), ['ステータス', '座席番号', '申込日時']);

  cfg.features.liffId = '1234-abcd';
  const withLine = G.buildReceptionHeaders(cfg);
  check('LINE連携をしているときだけLINEの列を作る', withLine.slice(-2), ['LINEユーザーID', 'LINE表示名']);

  // 受付中のシートでは、切った列があっても消さない・足さない
  const reception = new FakeSheet('申込データ', [realHeader]);
  const books = { RECEPTION: new FakeBook('RECEPTION', [reception]), DB: new FakeBook('DB', []) };
  const cfg2 = baseConfig();
  cfg2.staffColumns = cfg.staffColumns;
  const env = makeEnv(books, cfg2);
  const res = env.G.handleClearCache({});
  check('足すのは担当者・質問・ステータスだけ', res.addedColumns, ['担当者', '搬入の時間', 'ステータス']);
  check('切った入金確認の列は残る', reception.header().includes('入金確認'), true);
}

// ===============================================================
console.log('\n[10] 質問名を変えても列が増えず、答えが入る');
{
  const reception = new FakeSheet('申込データ', [realHeader.concat(['ステータス', '搬入の時間'])]);
  const books = { RECEPTION: new FakeBook('RECEPTION', [reception]), DB: new FakeBook('DB', []) };
  const cfg = baseConfig();
  cfg.customQuestions[0] = { id: '出展メニュー', label: '出展メニュー', aliases: ['出展メニュー名'], type: 'textarea' };
  cfg.email.confirmationBodyTemplate = '前の名前: {{出展メニュー名}} / いまの名前: {{出展メニュー}}';
  const { G, mails } = makeEnv(books, cfg);

  const res = G.handleClearCache({});
  check('前の名前の見出しを書き換える', res.renamedColumns, [{ from: '出展メニュー名', to: '出展メニュー' }]);
  check('列は増えない', res.addedColumns, []);
  check('同じ位置のまま', reception.header()[9], '出展メニュー');

  post(G, { customAnswers: JSON.stringify({ '出展メニュー': '手相 20分', '自己紹介': 'よろしく' }) });
  check('受付シートの同じ列に答えが入る', reception.rowObj(2)['出展メニュー'], '手相 20分');
  const db = books.DB.getSheetByName('applications').rowObj(2);
  check('データベースの出展メニュー名に入る', db['出展メニュー名'], '手相 20分');
  check('データベースの自己紹介に入る', db['自己紹介'], 'よろしく');
  const answers = JSON.parse(db['自由な質問の回答']);
  check('自由な質問の答えをまとめて残す', answers.map(a => [a.id, a.role, a.answer]),
    [['出展メニュー', 'menu', '手相 20分'], ['自己紹介', 'intro', 'よろしく']]);
  const mail = mails.find(m => m.to === `user${seq}@example.com`);
  check('メールの差し込みは前の名前でも入る', mail.body.split('\n').pop(), '前の名前: 手相 20分 / いまの名前: 手相 20分');
}

// ===============================================================
console.log('\n[11] 前回の申込内容の呼び出し');
{
  // 第2回のシート: 名前を変える前の「出展メニュー名」は空、答えは右端の「出展メニュー」にある
  const h2 = realHeader.concat(['ステータス', '出展メニュー', 'Instagram']);
  const row = h2.map(() => '');
  const put = (name, v) => { row[h2.indexOf(name)] = v; };
  put('申込日時', '2026/12/13 10:00:00'); put('氏名', '常連 花子'); put('メールアドレス', 'Hana@Example.com');
  put('出展名', '花の部屋'); put('出展メニュー', 'タロット 20分'); put('自己紹介', '占いをしています');
  put('Instagram', '@hana_room'); put('SNS', 'Instagram: https://instagram.com/hana_room');
  put('入金日', '2026/12/20');
  const second = new FakeSheet('申込データ', [h2, row]);

  const cfg = baseConfig();
  cfg.event.edition = cfg.event.editionId = '第3回';
  cfg.customQuestions = [
    { id: 'メニュー内容', label: 'メニュー内容', role: 'menu', type: 'textarea' },
    { id: '自己紹介', label: '自己紹介', type: 'textarea' },
    { id: 'Instagram', label: 'Instagram', type: 'instagram' }
  ];
  const { G: G0 } = makeEnv({}, cfg);
  // データベースには第2回の申込が残っているが、答えは空（質問名を変えた後の申込）
  const appHeaders = G0.DB_APPLICATION_HEADERS.filter(x => x !== '自由な質問の回答');
  const dbRow = appHeaders.map(x => ({
    '申込ID': '第2回-0001', '開催回ID': '第2回', '開催回': '第2回', '申込日時': '2026/12/13 10:00:00',
    '氏名': '常連 花子', 'メールアドレス': 'hana@example.com', '出展名': '花の部屋'
  })[x] ?? '');
  const evHeaders = G0.DB_EVENT_HEADERS;
  const evRow = evHeaders.map(x => ({ '開催回ID': '第2回', '受付スプレッドシートID': 'SECOND' })[x] ?? '');

  const books = {
    RECEPTION: new FakeBook('RECEPTION', [new FakeSheet('申込データ', [G0.buildReceptionHeaders(cfg)])]),
    SECOND: new FakeBook('SECOND', [second]),
    DB: new FakeBook('DB', [
      new FakeSheet('applications', [appHeaders, dbRow]),
      new FakeSheet('exhibitors', [G0.DB_EXHIBITOR_HEADERS]),
      new FakeSheet('events', [evHeaders, evRow])
    ])
  };
  const { G, mails } = makeEnv(books, cfg);

  const sent = JSON.parse(G.doGet({ parameter: { action: 'send_auth_code', name: '常連花子', email: 'hana@example.com' } }).content);
  check('過去の申込が見つかる', sent.success, true);
  const code = (mails.pop().body.match(/認証コード: (\d{4})/) || [])[1];
  const got = JSON.parse(G.doGet({ parameter: { action: 'verify_auth_code', name: '常連花子', email: 'hana@example.com', code } }).content);
  check('認証できる', got.success, true);
  const rec = got.list[0];
  check('氏名', rec.name, '常連 花子');
  check('メールアドレス', rec.email, 'hana@example.com');
  check('出展名', rec.exhibitorName, '花の部屋');
  check('出展メニューは第2回の受付シートから補う', rec.menu, 'タロット 20分');
  check('自己紹介も補う', rec.intro, '占いをしています');
  check('SNSも補う', rec.snsLinks, 'Instagram: https://instagram.com/hana_room');
  check('自由な質問の答え（質問名が変わっていても役割で拾う）',
    rec.answers.map(a => [a.id, a.answer]),
    [['メニュー内容', 'タロット 20分'], ['自己紹介', '占いをしています'], ['Instagram', '@hana_room']]);

  // 第2回の受付シートで同期すると、データベースの空欄が埋まる
  const cfg2 = Object.assign({}, cfg, { spreadsheetId: 'SECOND', event: Object.assign({}, cfg.event, { edition: '第2回', editionId: '第2回' }) });
  const env2 = makeEnv(books, cfg2);
  const r = env2.G.syncReceptionUpdatesToDatabase();
  check('答えを埋めた件数', r.filled, 1);
  const app = books.DB.getSheetByName('applications').rowObj(2);
  check('出展メニュー名が埋まる', app['出展メニュー名'], 'タロット 20分');
  check('自由な質問の回答が埋まる', JSON.parse(app['自由な質問の回答']).length, 3);
  check('入金日があれば入金済', app['ステータス'], '入金済');
  const ex = books.DB.getSheetByName('exhibitors').rowObj(2);
  check('出展者の最新出展メニュー名も埋まる', ex['最新出展メニュー名'], 'タロット 20分');
  check('もう一度同期しても埋め直さない', env2.G.syncReceptionUpdatesToDatabase().filled, 0);

  // 出展者一覧も、質問名に関係なくメニューを返す
  const list = env2.G.handleGetExhibitors(cfg2);
  check('出展者一覧のメニュー', list.exhibitors[0].menu, 'タロット 20分');
}

console.log(failures === 0 ? '\n✅ すべて成功' : `\n❌ ${failures}件失敗`);
process.exit(failures === 0 ? 0 : 1);
