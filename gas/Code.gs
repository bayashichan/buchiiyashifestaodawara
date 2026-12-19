/**
 * ================================================================
 * ぶち癒しフェスタ 申込フォーム バックエンド v2
 * ================================================================
 *
 * v1（現行）からの変更点
 *   1. 受付スプレッドシートは「今ある1行目のヘッダーをそのまま尊重」して書き込みます。
 *      ヘッダーの並び替え・上書きは一切行いません（現状の受付を維持するため）。
 *   2. 開催回をまたいで蓄積する「データベース用スプレッドシート」へ同時保存します。
 *      （applications / exhibitors / events の3シート）
 *   3. リピーター検索（前回データ呼び出し）はデータベース側を参照します。
 *      受付スプシしか無い場合は自動的にそちらへフォールバックします。
 *   4. データベースへの書き込みが失敗しても、受付への保存とメール送信は止めません。
 *
 * v2.1 の変更点
 *   5. 受付シートに足りない見出しは右端に自動で追加します（質問を増やした場合など）。
 *   6. データベースも「見出しの名前」で書き込みます。列を並べ替えても別の列に入りません。
 *   7. ブースごとに定員を決めて残り枠を数え、満枠ならキャンセル待ちとして受け付けます。
 *      満枠の判定は受付シートに書き込む直前に行うため、同時に申込があっても定員を超えません。
 *
 * v2.2 の変更点
 *   8. 新しい回の受付シートは、前回のシートを写さず「今のフォームの質問＋事務局用の列」で作ります。
 *      使わなくなった質問や古い名前の列は、次の回に持ち越しません。
 *   9. 事務局用の列（座席番号・入金日など）は管理画面で決めます（config.staffColumns）。
 *      入金確認・LINEの列を勝手に足すことはなくなりました（LINEの列はLINE連携を使うときだけ）。
 *  10. 受付中に質問名を変えても列は増えません。前の名前の見出しを新しい名前に書き換えます。
 *      全角・半角や前後の空白の違いも同じ見出しとみなします。
 *  11. 前回の内容の呼び出しで、自由な質問の答え（出展メニュー・Facebook・Instagram など）を
 *      すべて復元できるよう、データベースに「自由な質問の回答」を保存します。
 *
 * 【デプロイ】
 *   - ウェブアプリとしてデプロイ
 *     「次のユーザーとして実行」: 自分
 *     「アクセスできるユーザー」: 全員
 *   - 発行された /exec URL を config.json の gasUrl に設定
 *
 * 【初回のみ手動実行する関数】
 *   - setupDatabase()             … DBスプシを整形（既存シートは自動バックアップ）
 *   - migrateReceptionToDatabase() … 現在の受付スプシの内容をDBへ取り込み
 *   （どちらも何度実行しても重複しません）
 */

// ================================================================
// 設定
// ================================================================

/**
 * バックエンドの版。?action=status で確認できます。
 * 2.1.0 … 残り枠・キャンセル待ち、見出しの自動追加、見出し名でのDB書き込み
 * 2.2.0 … 事務局用の列の設定、受付シートの新規作成、質問名の変更への追従、自由な質問の回答の保存
 */
const BACKEND_VERSION = '2.2.0';

/** 唯一のハードコード設定。config.json の公開URL。 */
const CONFIG_JSON_URL = 'https://bayashichan.github.io/buchiiyashifestaodawara/apply/config.json';

/** 受付スプレッドシートのシート名（現行のまま） */
const RECEPTION_SHEET_NAME = '申込データ';

/** データベーススプレッドシートのシート名 */
const DB_SHEET_APPLICATIONS = 'applications';
const DB_SHEET_EXHIBITORS   = 'exhibitors';
const DB_SHEET_EVENTS       = 'events';

/**
 * config キャッシュ秒数
 * 管理画面で保存すると、公開の完了を待ってからキャッシュを消します。
 * それが届かなかった場合でも、この時間がたてば新しい設定に切り替わります。
 */
const CONFIG_CACHE_SEC = 300;

/** 写真が届いていないときに、写真欄へ入れる目印 */
const PHOTO_PENDING_LABEL = 'LINE送付待ち';

/** 受付シート・データベースの「ステータス」に入れる言葉 */
const STATUS_APPLIED  = '申込';
const STATUS_WAITLIST = 'キャンセル待ち';

/** ブースの残り枠をまとめて返すときの一時保存（秒） */
const BOOTH_STATUS_CACHE_KEY = 'booth_status';
const BOOTH_STATUS_CACHE_SEC = 30;

/**
 * 事務局用の列の初期値（管理画面で config.staffColumns を決めていないとき）。
 * 管理画面の DEFAULT_STAFF_COLUMNS と同じにしておきます。
 * 第2回の受付シートで事務局が実際に書き込んでいた列をオンにしています。
 * 「入金確認」は入金日と同じ役目のため、オフで登録だけしてあります。
 *   position: 'left'  … 申込日時の前（左端）
 *             'right' … 合計金額の後（右端）
 * 「ステータス」は残り枠の計算に使うため、設定にかかわらず必ず作ります。
 */
const STATUS_COLUMN = 'ステータス';
const DEFAULT_STAFF_COLUMNS = [
  { name: '座席番号',     enabled: true,  position: 'left'  },
  { name: STATUS_COLUMN,  enabled: true,  position: 'left'  },
  { name: '出展金額',     enabled: true,  position: 'right' },
  { name: '懇親会費',     enabled: true,  position: 'right' },
  { name: '入金確認',     enabled: false, position: 'right' },
  { name: '入金日',       enabled: true,  position: 'right' },
  { name: 'スタッフメモ', enabled: true,  position: 'right' }
];

/**
 * 申込フォームの並び順の初期値（apply/script.js・管理画面の DEFAULT_FORM_ORDER と同じ）。
 * 新しく作る受付シートの列も、この並び（または config.formOrder）に沿って並べます。
 */
const DEFAULT_FORM_ORDER = [
  'section:basic', 'name', 'furigana', 'phone', 'address', 'email',
  'section:exhibit', 'exhibitorName', 'category', 'booth', 'questions', 'photo', 'photoPermission',
  'section:sns', 'sns',
  'section:options', 'options',
  'section:party', 'party',
  'section:stampRally', 'stampRally',
  'section:member', 'member',
  'section:other', 'terms', 'notes'
];

/** 古い版の受付シートで使っていた見出し → いまの見出し（その見出しがあれば書き換えて使う） */
const LEGACY_HEADER_ALIASES = {
  '写真掲載可否': ['写真可否']
};

/** データベースに、自由な質問の答えをまとめて残す列 */
const DB_ANSWERS_COLUMN = '自由な質問の回答';

/**
 * 自由な質問の「役割」。管理画面で質問ごとに選びます（未設定なら質問名から推測）。
 * 質問名を変えても、役割が同じなら前回の答えを呼び出せます。
 *   dbColumn      … データベースで答えを入れる決まった列
 *   legacyHeaders … 昔の受付シートで答えが入っていた見出し
 */
const QUESTION_ROLES = {
  menu:  { dbColumn: '出展メニュー名', legacyHeaders: ['出展メニュー名', '出展メニュー'] },
  intro: { dbColumn: '自己紹介',       legacyHeaders: ['自己紹介'] }
};

// ---------------------------------------------------------------
// データベース列定義（1行目のヘッダーとして書き込まれます）
// 並び順を変えると既存データとずれるため、追加は必ず末尾へ。
// ---------------------------------------------------------------

const DB_APPLICATION_HEADERS = [
  '申込ID',
  '開催回ID',
  '開催回',
  'イベント名',
  '出展者ID',
  '申込日時',
  '氏名',
  'フリガナ',
  'メールアドレス',
  '電話番号',
  '郵便番号',
  '住所',
  '出展カテゴリ',
  '出展名',
  '出展ブース',
  '出展メニュー名',
  '自己紹介',
  '持ち込み物品',
  'SNS',
  '写真掲載可否',
  'プロフィール写真',
  'コンセント',
  '懇親会出欠',
  '懇親会人数',
  '二次会出欠',
  '二次会人数',
  '協会会員',
  '景品提供',
  '景品内容',
  '備考・質問',
  '座席番号',
  '合計金額',
  '入金確認',
  '入金日',
  'ステータス',
  'スタッフメモ',
  'LINEユーザーID',
  'LINE表示名',
  '登録元',
  '登録日時',
  DB_ANSWERS_COLUMN
];

const DB_EXHIBITOR_HEADERS = [
  '出展者ID',
  'メールキー',
  '氏名',
  'フリガナ',
  'メールアドレス',
  '電話番号',
  '郵便番号',
  '住所',
  '最新出展名',
  '最新出展カテゴリ',
  '最新出展メニュー名',
  '最新自己紹介',
  '最新SNS',
  '最新プロフィール写真',
  '出展回数',
  '初回申込日時',
  '最終申込日時',
  '最終開催回',
  'スタッフメモ'
];

const DB_EVENT_HEADERS = [
  '開催回ID',
  '開催回',
  'イベント名',
  '開催日時',
  '会場',
  '受付スプレッドシートID',
  '申込件数',
  '登録日時'
];

// ================================================================
// Config 取得
// ================================================================

function getConfig() {
  const cache  = CacheService.getScriptCache();
  const cached = cache.get('config');
  if (cached) {
    try { return JSON.parse(cached); } catch (e) { /* 壊れていたら取り直す */ }
  }

  // 配信側の一時保存（最大10分）を通さず、公開直後の内容を読む
  const res = UrlFetchApp.fetch(CONFIG_JSON_URL + '?t=' + Date.now(), {
    muteHttpExceptions: true,
    headers: { 'Cache-Control': 'no-cache' }
  });

  if (res.getResponseCode() !== 200) {
    throw new Error('config.json の取得に失敗しました: ' + res.getContentText().slice(0, 200));
  }

  const config = JSON.parse(res.getContentText());
  cache.put('config', JSON.stringify(config), CONFIG_CACHE_SEC);
  return config;
}

/** 設定変更後、フォームへ即時反映させたいときに実行（管理画面のボタンからも呼べます） */
function clearConfigCache() {
  CacheService.getScriptCache().remove('config');
  console.log('Config cache cleared.');
}

// ================================================================
// doGet
// ================================================================

function doGet(e) {
  const params = (e && e.parameter) || {};
  const action = params.action || '';
  let result;

  try {
    switch (action) {
      case 'send_auth_code':
        result = handleSendAuthCode(params, getConfig());
        break;
      case 'verify_auth_code':
        result = handleVerifyAuthCode(params, getConfig());
        break;
      case 'get_exhibitors':
        result = handleGetExhibitors(getConfig());
        break;
      case 'clear_cache':
        result = handleClearCache(params);
        break;
      case 'create_reception_sheet':
        return handleCreateReceptionSheet(params);
      case 'booth_status':
        result = handleBoothStatus(getConfig());
        break;
      case 'status':
        result = handleStatus();
        break;
      default:
        result = { success: true, message: '申込フォーム バックエンド 稼働中', version: BACKEND_VERSION };
    }
  } catch (err) {
    console.error('doGet error:', err);
    result = { success: false, error: err.message };
  }

  return jsonOutput_(result);
}

// ================================================================
// doPost（フォーム送信）
// ================================================================

function doPost(e) {
  let result;

  try {
    const config = getConfig();

    // パラメータ取得（FormData または JSON）
    let params = {};
    if (e && e.postData && e.postData.contents) {
      try {
        const json = JSON.parse(e.postData.contents);
        params = Object.assign({}, e.parameter, json);
      } catch (err) {
        params = e.parameter || {};
      }
    } else {
      params = (e && e.parameter) || {};
    }

    params.submittedAt = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss');

    validateRequiredFields(params);

    // 画像アップロード（前回写真を再利用する場合は profileImageUrl がそのまま来る）
    if (params.profileImageBase64 && params.profileImageBase64.length > 0) {
      params.profileImageUrl = saveProfileImage(params, config);
    }

    // 写真を受け取れたか（保存に失敗した場合もここで未受領になる）
    params.photoPending = !params.profileImageUrl;

    // カスタム質問
    params.customAnswers      = safeParseJson_(params.customAnswers, {});
    params.customQuestionDefs = safeParseJson_(params.customQuestionDefs, []);

    const calc = calculatePrice(params, config);

    // ---- 受付スプレッドシートへ保存（最優先。満枠ならここでキャンセル待ちになる） ----
    const reception = saveToReceptionSheet(params, calc, config);

    // ---- データベースへ保存（失敗しても受付は止めない） ----
    let dbResult = { saved: false };
    try {
      dbResult = saveToDatabase(params, calc, config);
    } catch (dbErr) {
      console.error('saveToDatabase error（受付処理は継続します）:', dbErr);
      dbResult = { saved: false, reason: 'エラー: ' + dbErr.message };
    }
    if (!dbResult.saved) {
      console.warn('データベースへ保存されませんでした: ' + (dbResult.reason || '理由不明'));
    }

    // ---- メール送信 ----
    try {
      sendConfirmationEmail(params, calc, config);
    } catch (mailErr) {
      console.error('sendConfirmationEmail error:', mailErr);
    }
    try {
      sendAdminEmail(params, calc, config, dbResult);
    } catch (mailErr) {
      console.error('sendAdminEmail error:', mailErr);
    }

    result = {
      success: true,
      totalFee: calc.totalFee,
      applicationId: dbResult.applicationId || '',
      databaseSaved: !!dbResult.saved,
      photoPending: !!params.photoPending,
      waitlisted: !!reception.waitlisted
    };

  } catch (err) {
    console.error('doPost error:', err);
    result = { success: false, error: err.message };
  }

  return jsonOutput_(result);
}

// ================================================================
// バリデーション
// ================================================================

function validateRequiredFields(params) {
  const required = [
    { key: 'name',       label: 'お名前' },
    { key: 'email',      label: 'メールアドレス' },
    { key: 'boothId',    label: '出展ブース' },
    { key: 'agreeTerms', label: '規約への同意' }
  ];

  required.forEach(function (f) {
    if (!params[f.key] || String(params[f.key]).trim() === '') {
      throw new Error(f.label + 'が入力されていません');
    }
  });

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(params.email)) {
    throw new Error('メールアドレスの形式が正しくありません');
  }
}

// ================================================================
// 料金計算
// ================================================================

function calculatePrice(params, config) {
  const booths = config.booths || [];
  const opts   = (config.pricing && config.pricing.options) || {};
  const booth  = booths.filter(function (b) { return b.id === params.boothId; })[0];

  if (!booth) throw new Error('ブース(' + params.boothId + ')が見つかりません');

  const isEarlyBird = params.isEarlyBird === '1';
  const boothPrice  = isEarlyBird ? booth.prices.earlyBird : booth.prices.regular;

  let total = boothPrice;
  const breakdown = { booth: boothPrice, staff: 0, chairs: 0, power: 0, party: 0, memberDiscount: 0 };

  const extraStaff = parseInt(params.extraStaff, 10) || 0;
  if (extraStaff > 0 && opts.staff && opts.staff.enabled) {
    breakdown.staff = extraStaff * opts.staff.price;
    total += breakdown.staff;
  }

  const extraChairs = parseInt(params.extraChairs, 10) || 0;
  if (extraChairs > 0 && opts.chair && opts.chair.enabled) {
    breakdown.chairs = extraChairs * opts.chair.price;
    total += breakdown.chairs;
  }

  if (params.usePower === '1' && booth.limits && booth.limits.allowPower && opts.power && opts.power.enabled) {
    breakdown.power = opts.power.price;
    total += breakdown.power;
  }

  const partyCount = parseInt(params.partyCount, 10) || 0;
  if (partyCount > 0 && opts.party && opts.party.enabled) {
    breakdown.party = partyCount * opts.party.price;
    total += breakdown.party;
  }

  const isMember = config.features && config.features.memberDiscount && params.isMember === '1';
  if (isMember && config.pricing && config.pricing.memberDiscount) {
    breakdown.memberDiscount = config.pricing.memberDiscount;
    total -= breakdown.memberDiscount;
  }

  return {
    totalFee: Math.max(0, total),
    boothName: booth.name,
    isEarlyBird: isEarlyBird,
    breakdown: breakdown
  };
}

// ================================================================
// 受付スプレッドシートへの保存
// ================================================================

/**
 * 受付シートの「現在の1行目」に合わせて1行追記します。
 *
 * - 既存の見出しの並び替え・書き換えは行いません（運用列・手入力列を壊さないため）
 * - フォームで集めている項目の見出しが足りなければ、右端に追加します
 *   （質問を増やした場合など）
 * - 満枠かどうかは、このロックの中で数え直してから判定します。
 *   同時に申込があっても、定員を超えて「申込」にはなりません
 *
 * 満枠でキャンセル待ちを受け付けない設定のときは、エラーにして書き込みません。
 */
function saveToReceptionSheet(params, calc, config) {
  const ss = SpreadsheetApp.openById(config.spreadsheetId);
  let sheet = ss.getSheetByName(RECEPTION_SHEET_NAME);

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    if (!sheet) sheet = ss.insertSheet(RECEPTION_SHEET_NAME);

    const headerRow = ensureReceptionHeaders_(sheet, config);

    const booth  = findBooth_(config, params.boothId);
    const counts = countReceptionSheetByBooth_(sheet, headerRow);
    const seat   = boothSeatStatus_(booth, counts[calc.boothName] || 0);

    if (seat.full && !isWaitlistEnabled_(config)) {
      throw new Error('申し訳ありません。「' + calc.boothName + '」は満枠になりました。別のブースをお選びください。');
    }
    params.applicationStatus = seat.full ? STATUS_WAITLIST : STATUS_APPLIED;

    const fieldMap = buildFieldMap(params, calc, config);
    sheet.appendRow(mapRowToHeaders_(headerRow, fieldMap));

    CacheService.getScriptCache().remove(BOOTH_STATUS_CACHE_KEY);
  } finally {
    lock.releaseLock();
  }

  return { waitlisted: params.applicationStatus === STATUS_WAITLIST };
}

/**
 * 受付シートの見出しを、いまのフォームと事務局用の列の設定に合わせます。
 *
 * - 質問名や事務局用の列の名前を変えたときは、前の名前の見出しを新しい名前に書き換えます
 *   （列は増やしません。それまでの答えもその列に残ります）
 * - それでも足りない見出しだけを右端に追加します
 * - 使わなくなった列を消すことはしません（それまでの答えが入っているため）
 *
 * 結果として { headers: 合わせた後の見出し行, added: 追加した見出し, renamed: 書き換えた見出し } を返します。
 */
function syncReceptionHeaders_(sheet, config) {
  const lastCol = sheet.getLastColumn();
  const current = lastCol > 0 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  const plan    = planReceptionHeaders_(current, buildReceptionColumns_(config));

  plan.renamed.forEach(function (r) {
    sheet.getRange(1, r.index + 1).setValue(r.to);
  });
  if (plan.renamed.length) {
    console.log('受付シートの見出しを書き換えました: ' +
      plan.renamed.map(function (r) { return r.from + ' → ' + r.to; }).join(', '));
  }

  if (plan.added.length) {
    ensureColumnCount_(sheet, plan.headers.length + plan.added.length);
    sheet.getRange(1, plan.headers.length + 1, 1, plan.added.length)
      .setValues([plan.added])
      .setBackground('#374151')
      .setFontColor('#ffffff')
      .setFontWeight('bold');
    if (!plan.headers.length) sheet.setFrozenRows(1);
    console.log('受付シートに見出しを追加しました: ' + plan.added.join(', '));
  }

  return {
    headers: plan.headers.concat(plan.added),
    added:   plan.added,
    renamed: plan.renamed
  };
}

/** 受付シートの見出しを合わせて、合わせた後の見出し行を返します */
function ensureReceptionHeaders_(sheet, config) {
  return syncReceptionHeaders_(sheet, config).headers;
}

/**
 * いまの見出しと、必要な列（buildReceptionColumns_ の結果）を比べて、
 * 書き換える見出しと追加する見出しを決めます（シートに触れない部分）。
 *
 * - 同じ名前の見出しがあれば、そのまま使う（全角・半角、前後の空白、大文字・小文字の違いは同じとみなす）
 * - 無ければ「前の名前（aliases）」の見出しを探し、あれば新しい名前に書き換える。
 *   ただし、その前の名前をいま別の列が使っている場合は書き換えない
 * - どちらも無ければ、右端に追加する
 * 空欄の見出し（懇親会出欠の右の人数列など）は、推測した名前で「ある」とみなします。
 */
function planReceptionHeaders_(currentHeaders, columns) {
  const headers  = (currentHeaders || []).map(function (h) { return h === null || h === undefined ? '' : h; });
  const keys     = resolveReceptionHeaders_(headers).map(headerKey_);
  const wanted   = {};
  (columns || []).forEach(function (c) { wanted[headerKey_(c.name)] = true; });

  const renamed = [];
  const added   = [];
  const addedKeys = {};

  (columns || []).forEach(function (c) {
    const key = headerKey_(c.name);
    if (!key || keys.indexOf(key) >= 0 || addedKeys[key]) return;

    const at = findAliasHeader_(c.aliases, headers, keys, wanted);
    if (at >= 0) {
      renamed.push({ index: at, from: String(headers[at]), to: c.name });
      headers[at] = c.name;
      keys[at]    = key;
      return;
    }
    added.push(c.name);
    addedKeys[key] = true;
  });

  return { headers: headers, renamed: renamed, added: added };
}

/** 前の名前の見出しが何列目にあるか（見つからなければ -1） */
function findAliasHeader_(aliases, headers, keys, wanted) {
  const list = aliases || [];
  for (let i = 0; i < list.length; i++) {
    const ak = headerKey_(list[i]);
    if (!ak || wanted[ak]) continue;                 // その名前はいま別の列が使っている
    for (let j = 0; j < keys.length; j++) {
      if (keys[j] === ak && String(headers[j]).trim() !== '') return j;
    }
  }
  return -1;
}

/**
 * いまの見出しに無いものを、追加すべき順に返します（前の名前の書き換えは考えません）。
 * 空欄の見出し（懇親会出欠の右の人数列など）は、推測した名前で「ある」とみなします。
 */
function missingReceptionHeaders_(currentHeaders, requiredHeaders) {
  const keys = resolveReceptionHeaders_(currentHeaders || []).map(headerKey_);
  const out  = [];
  (requiredHeaders || []).forEach(function (h) {
    const k = headerKey_(h);
    if (k && keys.indexOf(k) < 0 && out.map(headerKey_).indexOf(k) < 0) out.push(h);
  });
  return out;
}

/**
 * 見出しの表記をそろえます（全角英数字・全角スペース → 半角、連続する空白 → 1つ、前後の空白を除く）。
 * 「Ｉｎｓｔａｇｒａｍ」と「Instagram」のような違いで列が増えないようにするためです。
 */
function normalizeHeader_(value) {
  let s = String(value === null || value === undefined ? '' : value);
  if (typeof s.normalize === 'function') s = s.normalize('NFKC');
  return s.replace(/\s+/g, ' ').trim();
}

/** 見出しどうしを比べるときの鍵（表記をそろえ、英字の大文字・小文字も区別しない） */
function headerKey_(value) {
  return normalizeHeader_(value).toLowerCase();
}

/** 設定からブースを探す（見つからなければ null） */
function findBooth_(config, boothId) {
  return (config.booths || []).filter(function (b) { return b.id === boothId; })[0] || null;
}

/** 満枠のブースをキャンセル待ちとして受け付けるか（設定が無ければ受け付ける） */
function isWaitlistEnabled_(config) {
  return !config.features || config.features.waitlist !== false;
}

/**
 * ブースの枠の状況を返します。
 *
 * booth.seats = {
 *   enabled: 残り枠を数えるか,
 *   total:   定員,
 *   show:    フォームに残り枠を出すか,
 *   showWhenAtMost: 残りがこの数以下になったら出す（0 ならいつも出す）
 * }
 * booth.soldOut は「手動で締め切る」。空きがあっても満枠として扱います。
 */
function boothSeatStatus_(booth, taken) {
  const s        = (booth && booth.seats) || {};
  const total    = parseInt(s.total, 10) || 0;
  const counting = !!s.enabled && total > 0;
  const used     = parseInt(taken, 10) || 0;
  const remaining = counting ? Math.max(0, total - used) : null;
  const closed   = !!(booth && booth.soldOut);
  const full     = closed || (counting && remaining <= 0);

  const threshold = parseInt(s.showWhenAtMost, 10) || 0;
  const visible   = counting && !full && !!s.show && (threshold <= 0 || remaining <= threshold);

  return {
    counting:  counting,
    total:     total,
    taken:     used,
    remaining: remaining,
    closed:    closed,
    full:      full,
    showRemaining: visible
  };
}

/** 受付シートの申込をブースごとに数える（シートを読む部分） */
function countReceptionSheetByBooth_(sheet, headerRow) {
  if (sheet.getLastRow() < 2) return {};
  const width = Math.max(headerRow.length, sheet.getLastColumn());
  const rows  = sheet.getRange(2, 1, sheet.getLastRow() - 1, width).getValues();
  return countBoothRows_(headerRow, rows);
}

/**
 * 申込をブースごとに数えます（シートに触れない部分）。
 * ステータスに「キャンセル」を含む行（キャンセル・キャンセル待ち）は数えません。
 */
function countBoothRows_(headerRow, rows) {
  const resolved  = resolveReceptionHeaders_(headerRow || []);
  const iBooth    = resolved.indexOf('出展ブース');
  const iStatus   = resolved.indexOf('ステータス');
  const counts    = {};
  if (iBooth < 0) return counts;

  (rows || []).forEach(function (row) {
    const booth = String(row[iBooth] === null || row[iBooth] === undefined ? '' : row[iBooth]).trim();
    if (!booth) return;
    const status = iStatus >= 0 ? String(row[iStatus] || '') : '';
    if (status.indexOf('キャンセル') >= 0) return;
    counts[booth] = (counts[booth] || 0) + 1;
  });
  return counts;
}

/**
 * 受付シートで使う見出しの一覧（名前だけ）です。
 * 新しく作るシートはこの並びになり、受付中のシートには足りないものだけ右端に追加されます。
 */
function buildReceptionHeaders(config) {
  return buildReceptionColumns_(config).map(function (c) { return c.name; });
}

/**
 * 受付シートの列を、次の並びで組み立てます。
 *
 *   [事務局用の列（左）] 申込日時 [フォームの質問（フォームと同じ順）] 合計金額 [事務局用の列（右）] [LINEの列]
 *
 * - フォームの質問は、いまフォームに出している項目だけ（使っていない機能の列は作りません）
 * - 事務局用の列は管理画面の設定（config.staffColumns）で決めます。ステータスは必ず作ります
 * - LINEの列は、LINE連携（LIFF）を使っているときだけ作ります
 *
 * 各列は { name: 見出し, aliases: 前の名前 } の形で、前の名前は受付中に質問名を変えたときに使います。
 */
function buildReceptionColumns_(config) {
  const staff = staffColumns_(config);
  const left  = staff.filter(function (c) { return c.position === 'left'; });
  const right = staff.filter(function (c) { return c.position !== 'left'; });

  const columns = [].concat(
    left,
    [{ name: '申込日時', aliases: [] }],
    formAnswerColumns_(config),
    [{ name: '合計金額', aliases: [] }],
    right
  );
  if (isLineLinked_(config)) {
    columns.push({ name: 'LINEユーザーID', aliases: [] }, { name: 'LINE表示名', aliases: [] });
  }

  // 同じ名前が二重にならないようにする（事務局用の列とフォームの項目が同じ名前のときなど）
  const seen = {};
  return columns.filter(function (c) {
    const k = headerKey_(c.name);
    if (!k || seen[k]) return false;
    seen[k] = true;
    return true;
  });
}

/**
 * 事務局用の列（設定で「使う」にしているもの）を返します。
 * 設定が無いときは DEFAULT_STAFF_COLUMNS を使います。
 * ステータスは残り枠の計算に使うため、設定にかかわらず必ず入れます。
 */
function staffColumns_(config) {
  const list = Array.isArray(config && config.staffColumns) ? config.staffColumns : DEFAULT_STAFF_COLUMNS;
  const statusKey = headerKey_(STATUS_COLUMN);
  const out = [];
  let hasStatus = false;

  list.forEach(function (c) {
    const name = String((c && c.name) || '').trim();
    if (!name) return;
    const isStatus = headerKey_(name) === statusKey;
    if (c.enabled === false && !isStatus) return;
    if (isStatus) hasStatus = true;
    out.push({
      name:     name,
      aliases:  aliasesOf_(c),
      position: c.position === 'left' ? 'left' : 'right'
    });
  });

  if (!hasStatus) out.unshift({ name: STATUS_COLUMN, aliases: [], position: 'left' });
  return out;
}

/** 事務局用の列の名前の一覧（フォームの答えではない列）。キーは headerKey_ */
function staffColumnKeys_(config) {
  const keys = {};
  staffColumns_(config).forEach(function (c) { keys[headerKey_(c.name)] = true; });
  return keys;
}

/** LINE連携（LIFF）を使っているか */
function isLineLinked_(config) {
  return !!String((config && config.features && config.features.liffId) || '').trim();
}

/** 前の名前の一覧（設定の aliases と、古い版の受付シートで使っていた名前） */
function aliasesOf_(item) {
  const list = Array.isArray(item && item.aliases) ? item.aliases.slice() : [];
  const legacy = LEGACY_HEADER_ALIASES[String((item && (item.label || item.name)) || '').trim()];
  return list.concat(legacy || []).map(function (a) { return String(a || '').trim(); })
    .filter(function (a) { return a; });
}

/**
 * フォームの質問の列を、フォームと同じ順番で返します。
 * 質問のかたまり（name / booth / party など）ごとに、受付シートの見出しを対応させます。
 */
function formAnswerColumns_(config) {
  const sf   = config.standardFields || {};
  const f    = config.features       || {};
  const opts = (config.pricing && config.pricing.options) || {};
  const questions = config.customQuestions || [];

  const blocks = {
    name:            ['氏名'],
    furigana:        ['フリガナ'],
    phone:           sf.showPhoneNumber !== false ? ['電話番号'] : [],
    address:         sf.showAddress !== false ? ['郵便番号', '住所'] : [],
    email:           ['メールアドレス'],
    exhibitorName:   ['出展名'],
    category:        (config.categories && config.categories.length) ? ['出展カテゴリ'] : [],
    booth:           ['出展ブース'].concat(f.bodyEquipment ? ['持ち込み物品'] : []),
    photo:           sf.showPhotoUpload !== false ? ['プロフィール写真'] : [],
    photoPermission: sf.showPhotoPermission !== false ? ['写真掲載可否'] : [],
    sns:             sf.showSnsLinks !== false ? ['SNS'] : [],
    options:         [].concat(
                       opts.staff && opts.staff.enabled ? ['追加スタッフ'] : [],
                       opts.chair && opts.chair.enabled ? ['追加椅子'] : [],
                       opts.power && opts.power.enabled ? ['コンセント'] : []),
    party:           [].concat(
                       opts.party && opts.party.enabled ? ['懇親会出欠', '懇親会人数'] : [],
                       f.secondaryParty ? ['二次会出欠', '二次会人数'] : []),
    stampRally:      f.stampRally ? ['景品提供', '景品内容'] : [],
    member:          f.memberDiscount ? ['協会会員'] : [],
    notes:           sf.showNotes !== false ? ['備考・質問'] : []
  };

  const byKey = {};
  questions.forEach(function (q) { byKey['q:' + q.id] = q; });

  const columns = [];
  resolveFormOrder_(config.formOrder, questions.map(function (q) { return q.id; })).forEach(function (key) {
    const q = byKey[key];
    if (q) {
      const label = String(q.label || '').trim();
      if (label) columns.push({ name: label, aliases: aliasesOf_(q) });
      return;
    }
    (blocks[key] || []).forEach(function (name) {
      columns.push({ name: name, aliases: aliasesOf_({ name: name }) });
    });
  });
  return columns;
}

/**
 * 保存された並び順（formOrder）を、いまある質問に合わせて整えます（apply/script.js と同じ決まり）。
 * 知らない名前や消した質問は外し、並びに無いもの（あとから足した質問など）は、
 * 初期の並びで直前にあるものの後ろに入れます。formOrder が無ければ初期の並びになります。
 */
function resolveFormOrder_(saved, questionIds) {
  const defaults = [];
  DEFAULT_FORM_ORDER.forEach(function (k) {
    if (k === 'questions') (questionIds || []).forEach(function (id) { defaults.push('q:' + id); });
    else defaults.push(k);
  });

  const order = [];
  (Array.isArray(saved) ? saved : []).forEach(function (k) {
    if (defaults.indexOf(k) >= 0 && order.indexOf(k) < 0) order.push(k);
  });

  defaults.forEach(function (k, i) {
    if (order.indexOf(k) >= 0) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const p = order.indexOf(defaults[j]);
      if (p >= 0) { at = p + 1; break; }
    }
    order.splice(at, 0, k);
  });
  return order;
}

// ================================================================
// 自由な質問の役割と答え（前回の内容の呼び出し・データベースの決まった列）
// ================================================================

/**
 * 質問の役割（'menu' / 'intro' / ''）を返します。
 * 管理画面で決めた役割（q.role）があればそれを使い、無ければ質問名から推測します。
 */
function questionRole_(q) {
  if (!q) return '';
  if (typeof q.role === 'string') return QUESTION_ROLES[q.role] ? q.role : '';
  const names = [q.label, q.id].concat(Array.isArray(q.aliases) ? q.aliases : []).map(normalizeHeader_);
  const has = function (word) { return names.some(function (n) { return n.indexOf(word) >= 0; }); };
  if (has('メニュー')) return 'menu';
  if (has('自己紹介')) return 'intro';
  return '';
}

/** その役割の質問（無ければ null）。同じ役割が複数あれば上のものを使います */
function questionByRole_(config, role) {
  const qs = (config && config.customQuestions) || [];
  for (let i = 0; i < qs.length; i++) {
    if (questionRole_(qs[i]) === role) return qs[i];
  }
  return null;
}

/** その役割の質問への答え（質問が無ければ空） */
function roleAnswer_(params, config, role) {
  const q = questionByRole_(config, role);
  const answers = (params && params.customAnswers) || {};
  return q && answers[q.id] !== undefined && answers[q.id] !== null ? String(answers[q.id]) : '';
}

/**
 * 自由な質問の答えを、データベースに残す形にします。
 * 質問名を変えても呼び出せるよう、id・質問名・役割を一緒に残します（答えが空の質問は省きます）。
 */
function customAnswerList_(params, config) {
  const answers = (params && params.customAnswers) || {};
  return ((config && config.customQuestions) || [])
    .map(function (q) {
      const v = answers[q.id];
      return { id: q.id, label: q.label, role: questionRole_(q), answer: v === undefined || v === null ? '' : String(v) };
    })
    .filter(function (a) { return a.answer !== ''; });
}

/**
 * 見出しの名前で、1行から値を引く関数を作ります。
 * 全角・半角などの違いは同じ見出しとみなします。
 * 候補をいくつか渡すと、順に見て最初に値が入っているものを返します
 * （質問名を変える前の列が空のまま残っていても、答えの入った列を拾うため）。
 */
function headerReader_(headers) {
  const index = {};
  resolveReceptionHeaders_(headers || []).forEach(function (h, i) {
    const k = headerKey_(h);
    if (k) (index[k] = index[k] || []).push(i);
  });
  return function (row, names) {
    const list = [].concat(names);
    for (let n = 0; n < list.length; n++) {
      const idxs = index[headerKey_(list[n])] || [];
      for (let j = 0; j < idxs.length; j++) {
        const v = row[idxs[j]];
        if (v !== '' && v !== null && v !== undefined) return v;
      }
    }
    return '';
  };
}

/** 受付シートで、その質問の答えが入っていそうな見出し（いまの名前 → 前の名前 → 昔の見出し） */
function questionHeaderCandidates_(q) {
  const role = questionRole_(q);
  return [q.label, q.id].concat(aliasesOf_(q), role ? QUESTION_ROLES[role].legacyHeaders : []);
}

/** 受付シートの1行から、自由な質問の答えを取り出します */
function answersFromReceptionRow_(read, row, config) {
  return ((config && config.customQuestions) || [])
    .map(function (q) {
      return { id: q.id, label: q.label, role: questionRole_(q), answer: String(read(row, questionHeaderCandidates_(q)) || '') };
    })
    .filter(function (a) { return a.answer !== ''; });
}

/** 受付シートの1行から、役割の答えを取り出します（その役割の質問が無くても昔の見出しを探します） */
function roleAnswerFromRow_(read, row, config, role) {
  const q = questionByRole_(config, role);
  return read(row, (q ? questionHeaderCandidates_(q) : []).concat(QUESTION_ROLES[role].legacyHeaders));
}

/**
 * 列名 → 値 のマップを生成します。
 * カスタム質問はラベル名がそのまま列名になります（出展メニュー・自己紹介など）。
 */
function buildFieldMap(params, calc, config) {
  const customAnswers = params.customAnswers || {};

  const map = {
    '座席番号':         '',
    'ステータス':       params.applicationStatus || STATUS_APPLIED,
    '申込日時':         params.submittedAt || '',
    '氏名':             params.name || '',
    'フリガナ':         params.furigana || '',
    'メールアドレス':   params.email || '',
    '電話番号':         params.phoneNumber || '',
    '出展カテゴリ':     params.category || '',
    '出展名':           params.exhibitorName || '',
    '出展ブース':       calc.boothName || '',
    '持ち込み物品':     params.equipment || '',
    'SNS':              formatSnsLinks(params.snsLinks),
    '写真掲載可否':     params.photoPermission || '',
    'プロフィール写真': params.profileImageUrl || PHOTO_PENDING_LABEL,
    '追加スタッフ':     parseInt(params.extraStaff, 10) || 0,
    '追加椅子':         parseInt(params.extraChairs, 10) || 0,
    'コンセント':       params.usePower === '1' ? 'あり' : 'なし',
    '懇親会出欠':       params.partyAttend || '欠席',
    '懇親会人数':       parseInt(params.partyCount, 10) || 0,
    '二次会出欠':       params.secondaryPartyAttend || '欠席',
    '二次会人数':       parseInt(params.secondaryPartyCount, 10) || 0,
    '協会会員':         params.isMember === '1' ? 'はい' : 'いいえ',
    '景品提供':         params.stampRallyPrize || 'ない',
    '景品内容':         params.prizeContent || '',
    '郵便番号':         params.postalCode || '',
    '住所':             params.address || '',
    '備考・質問':       params.notes || '',
    'スタッフメモ':     '',
    '合計金額':         calc.totalFee,
    '入金確認':         '',
    '入金日':           '',
    'LINEユーザーID':   params.lineUserId || '',
    'LINE表示名':       params.lineDisplayName || ''
  };

  // カスタム質問（ラベル＝列名）で上書き
  (config.customQuestions || []).forEach(function (q) {
    map[q.label] = customAnswers[q.id] || '';
  });

  return map;
}

/**
 * ヘッダー行の並びどおりに値を並べます。
 *
 * 実運用の受付シートには「懇親会出欠」の隣にラベル無しの人数列があるなど、
 * ヘッダーが空欄の列が存在します。空欄の場合は直前の列から推測し、
 * 推測できない列（スタッフ用の自由記入列など）は空文字を入れて温存します。
 */
function mapRowToHeaders_(headerRow, fieldMap) {
  const PAIRED_BLANK = {
    '懇親会出欠': '懇親会人数',
    '二次会出欠': '二次会人数',
    '追加スタッフ': '',
    '景品提供': ''
  };

  // 見出しの表記ゆれ（全角・半角、空白、大文字・小文字）があっても同じ列とみなす
  const byKey = {};
  Object.keys(fieldMap || {}).forEach(function (k) {
    const hk = headerKey_(k);
    if (hk && !(hk in byKey)) byKey[hk] = fieldMap[k];
  });

  const row = [];
  let prevName = '';

  for (let i = 0; i < headerRow.length; i++) {
    const name = normalizeHeader_(headerRow[i]);

    let key = name;
    if (name === '') {
      // ラベル無し列 → 直前の列から推測
      key = PAIRED_BLANK[prevName] || '';
    }

    const hk = headerKey_(key);
    row.push(hk && byKey[hk] !== undefined ? byKey[hk] : '');
    if (name !== '') prevName = name;
  }

  return row;
}

// ================================================================
// データベーススプレッドシートへの保存
// ================================================================

/** DBスプシのIDを取得（未設定なら null） */
function getDatabaseSpreadsheetId_(config) {
  return (config && config.databaseSpreadsheetId) ? String(config.databaseSpreadsheetId).trim() : '';
}

/** 開催回情報を config から取り出す */
function getEditionInfo_(config) {
  const ev = config.event || {};
  const editionId = String(ev.editionId || ev.edition || ev.name || '').trim();
  return {
    editionId: editionId,
    edition:   String(ev.edition || '').trim(),
    eventName: String(ev.name || '').trim(),
    eventDate: String(ev.date || '').trim(),
    location:  String(ev.location || '').trim()
  };
}

/**
 * 申込1件をDBへ保存します。
 * - applications へ1行追記
 * - exhibitors をメールアドレスをキーに upsert
 * - events を upsert（申込件数を更新）
 */
function saveToDatabase(params, calc, config) {
  const dbId = getDatabaseSpreadsheetId_(config);
  if (!dbId) return { saved: false, reason: 'databaseSpreadsheetId 未設定' };

  const ss = SpreadsheetApp.openById(dbId);
  const edition = getEditionInfo_(config);

  const record = {
    '開催回ID':         edition.editionId,
    '開催回':           edition.edition,
    'イベント名':       edition.eventName,
    '申込日時':         params.submittedAt || '',
    '氏名':             params.name || '',
    'フリガナ':         params.furigana || '',
    'メールアドレス':   params.email || '',
    '電話番号':         params.phoneNumber || '',
    '郵便番号':         params.postalCode || '',
    '住所':             params.address || '',
    '出展カテゴリ':     params.category || '',
    '出展名':           params.exhibitorName || '',
    '出展ブース':       calc.boothName || '',
    // 質問名が変わっても入るよう、質問の役割（出展メニュー・自己紹介）で決まった列へ入れる
    '出展メニュー名':   roleAnswer_(params, config, 'menu'),
    '自己紹介':         roleAnswer_(params, config, 'intro'),
    '持ち込み物品':     params.equipment || '',
    'SNS':              formatSnsLinks(params.snsLinks),
    '写真掲載可否':     params.photoPermission || '',
    'プロフィール写真': params.profileImageUrl || PHOTO_PENDING_LABEL,
    'コンセント':       params.usePower === '1' ? 'あり' : 'なし',
    '懇親会出欠':       params.partyAttend || '欠席',
    '懇親会人数':       parseInt(params.partyCount, 10) || 0,
    '二次会出欠':       params.secondaryPartyAttend || '欠席',
    '二次会人数':       parseInt(params.secondaryPartyCount, 10) || 0,
    '協会会員':         params.isMember === '1' ? 'はい' : 'いいえ',
    '景品提供':         params.stampRallyPrize || 'ない',
    '景品内容':         params.prizeContent || '',
    '備考・質問':       params.notes || '',
    '座席番号':         '',
    '合計金額':         calc.totalFee,
    '入金確認':         '',
    '入金日':           '',
    'ステータス':       params.applicationStatus || STATUS_APPLIED,
    'スタッフメモ':     '',
    'LINEユーザーID':   params.lineUserId || '',
    'LINE表示名':       params.lineDisplayName || '',
    '登録元':           'form'
  };
  // 自由な質問の答えはすべて残す（前回の内容を呼び出すときに使う）
  const answerList = customAnswerList_(params, config);
  record[DB_ANSWERS_COLUMN] = answerList.length ? JSON.stringify(answerList) : '';

  return writeDatabaseRecord_(ss, record, edition, config);
}

/**
 * DBへ1件書き込む共通処理（フォーム送信・移行取り込みの両方から使用）
 */
function writeDatabaseRecord_(ss, record, edition, config) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const appSheet = ensureDbSheet_(ss, DB_SHEET_APPLICATIONS, DB_APPLICATION_HEADERS);
    const headers  = sheetHeaders_(appSheet);

    // 重複チェック（開催回ID + メール + 申込日時）
    const dedupeKey = [
      record['開催回ID'],
      normalizeEmail_(record['メールアドレス']),
      dateKey_(record['申込日時'])
    ].join('|');

    if (findApplicationByKey_(appSheet, dedupeKey)) {
      return { saved: false, reason: 'duplicate', applicationId: '' };
    }

    // 出展者マスタを upsert して 出展者ID を得る
    const exhibitorId = upsertExhibitor_(ss, record, edition);

    const applicationId = nextApplicationId_(appSheet, record['開催回ID']);
    record['申込ID']    = applicationId;
    record['出展者ID']  = exhibitorId;
    record['登録日時']  = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss');

    appSheet.appendRow(rowFromRecord_(headers, record));

    upsertEvent_(ss, edition, config);

    return { saved: true, applicationId: applicationId, exhibitorId: exhibitorId };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 指定シートが無ければ見出し付きで作成し、あれば足りない見出しを右端に追加します。
 *
 * データベースは「見出しの名前」で読み書きするため、
 * 列を並べ替えたり、途中に列を足したりしても、別の列に入ることはありません。
 * 既存の見出しを書き換えることもしません。
 */
function ensureDbSheet_(ss, sheetName, headers) {
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) sheet = ss.insertSheet(sheetName);

  const current = sheetHeaders_(sheet);
  const missing = headers.filter(function (h) { return current.indexOf(h) < 0; });
  if (!missing.length) return sheet;

  ensureColumnCount_(sheet, current.length + missing.length);
  sheet.getRange(1, current.length + 1, 1, missing.length).setValues([missing]);
  styleDbHeader_(sheet, current.length + missing.length);
  return sheet;
}

/** 1行目の見出しを返します（前後の空白は取り除きます） */
function sheetHeaders_(sheet) {
  const lastCol = sheet.getLastColumn();
  if (lastCol < 1) return [];
  return sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
    return String(h === null || h === undefined ? '' : h).trim();
  });
}

/** 見出しの並びどおりに、記録の値を並べます（見出しに無い値は捨て、知らない列は空欄） */
function rowFromRecord_(headers, record) {
  return headers.map(function (h) {
    const v = h ? record[h] : undefined;
    return v !== undefined && v !== null ? v : '';
  });
}

/** 1行分の値を、見出しの名前で引ける形にします */
function recordFromRow_(headers, row) {
  const obj = {};
  headers.forEach(function (h, i) {
    if (h && !(h in obj)) obj[h] = row[i];
  });
  return obj;
}

/** 新規シートの既定列数(26列)を超えるヘッダーを書けるように列を広げる */
function ensureColumnCount_(sheet, needed) {
  const max = sheet.getMaxColumns();
  if (max < needed) sheet.insertColumnsAfter(max, needed - max);
}

function styleDbHeader_(sheet, colCount) {
  sheet.getRange(1, 1, 1, colCount)
    .setBackground('#1f2937')
    .setFontColor('#ffffff')
    .setFontWeight('bold');
  sheet.setFrozenRows(1);
}

/** 重複判定用に applications を走査 */
function findApplicationByKey_(sheet, dedupeKey) {
  if (sheet.getLastRow() < 2) return false;

  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const idxEd   = headers.indexOf('開催回ID');
  const idxMail = headers.indexOf('メールアドレス');
  const idxDate = headers.indexOf('申込日時');
  if (idxEd < 0 || idxMail < 0 || idxDate < 0) return false;

  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
  for (let i = 0; i < rows.length; i++) {
    const key = [
      String(rows[i][idxEd] || ''),
      normalizeEmail_(rows[i][idxMail]),
      dateKey_(rows[i][idxDate])
    ].join('|');
    if (key === dedupeKey) return true;
  }
  return false;
}

/** 申込ID採番： 開催回ID-0001 */
function nextApplicationId_(sheet, editionId) {
  const prefix = (editionId || 'EVENT') + '-';
  let max = 0;

  if (sheet.getLastRow() >= 2) {
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const idx = headers.indexOf('申込ID');
    if (idx >= 0) {
      const ids = sheet.getRange(2, idx + 1, sheet.getLastRow() - 1, 1).getValues();
      ids.forEach(function (r) {
        const v = String(r[0] || '');
        if (v.indexOf(prefix) === 0) {
          const n = parseInt(v.slice(prefix.length), 10);
          if (!isNaN(n) && n > max) max = n;
        }
      });
    }
  }

  return prefix + padLeft_(max + 1, 4);
}

/**
 * 出展者マスタを upsert します。キーは正規化したメールアドレス。
 * メールが無い招待枠などは 氏名＋出展名 をキーにします。
 */
function upsertExhibitor_(ss, record, edition) {
  const sheet   = ensureDbSheet_(ss, DB_SHEET_EXHIBITORS, DB_EXHIBITOR_HEADERS);
  const headers = sheetHeaders_(sheet);

  const mailKey = normalizeEmail_(record['メールアドレス']) ||
                  ('name:' + String(record['氏名'] || '').replace(/\s/g, '') + '/' + String(record['出展名'] || '').replace(/\s/g, ''));
  if (!mailKey || mailKey === 'name:/') return '';

  const idxKey = headers.indexOf('メールキー');
  const lastRow = sheet.getLastRow();

  let targetRow = 0;
  let existing  = null;

  if (lastRow >= 2) {
    const keys = sheet.getRange(2, idxKey + 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < keys.length; i++) {
      if (String(keys[i][0]).trim() === mailKey) {
        targetRow = i + 2;
        existing  = recordFromRow_(headers, sheet.getRange(targetRow, 1, 1, headers.length).getValues()[0]);
        break;
      }
    }
  }

  const now = record['申込日時'] || Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss');

  if (!targetRow) {
    const exhibitorId = nextExhibitorId_(sheet, headers.indexOf('出展者ID'));
    const row = {
      '出展者ID':           exhibitorId,
      'メールキー':         mailKey,
      '氏名':               record['氏名'] || '',
      'フリガナ':           record['フリガナ'] || '',
      'メールアドレス':     record['メールアドレス'] || '',
      '電話番号':           record['電話番号'] || '',
      '郵便番号':           record['郵便番号'] || '',
      '住所':               record['住所'] || '',
      '最新出展名':         record['出展名'] || '',
      '最新出展カテゴリ':   record['出展カテゴリ'] || '',
      '最新出展メニュー名': record['出展メニュー名'] || '',
      '最新自己紹介':       record['自己紹介'] || '',
      '最新SNS':            record['SNS'] || '',
      '最新プロフィール写真': record['プロフィール写真'] || '',
      '出展回数':           1,
      '初回申込日時':       now,
      '最終申込日時':       now,
      '最終開催回':         edition.edition || edition.editionId || '',
      'スタッフメモ':       ''
    };
    sheet.appendRow(rowFromRecord_(headers, row));
    return exhibitorId;
  }

  // 既存行を更新（空で上書きしない）
  const get = function (name) { return existing[name]; };
  const keepOrUpdate = function (name, value) {
    return (value === '' || value === null || value === undefined) ? get(name) : value;
  };

  const count = (parseInt(get('出展回数'), 10) || 0) + 1;

  const updated = {
    '出展者ID':             get('出展者ID') || ('EX' + padLeft_(targetRow - 1, 4)),
    'メールキー':           mailKey,
    '氏名':                 keepOrUpdate('氏名', record['氏名']),
    'フリガナ':             keepOrUpdate('フリガナ', record['フリガナ']),
    'メールアドレス':       keepOrUpdate('メールアドレス', record['メールアドレス']),
    '電話番号':             keepOrUpdate('電話番号', record['電話番号']),
    '郵便番号':             keepOrUpdate('郵便番号', record['郵便番号']),
    '住所':                 keepOrUpdate('住所', record['住所']),
    '最新出展名':           keepOrUpdate('最新出展名', record['出展名']),
    '最新出展カテゴリ':     keepOrUpdate('最新出展カテゴリ', record['出展カテゴリ']),
    '最新出展メニュー名':   keepOrUpdate('最新出展メニュー名', record['出展メニュー名']),
    '最新自己紹介':         keepOrUpdate('最新自己紹介', record['自己紹介']),
    '最新SNS':              keepOrUpdate('最新SNS', record['SNS']),
    '最新プロフィール写真': keepOrUpdate('最新プロフィール写真', record['プロフィール写真']),
    '出展回数':             count,
    '初回申込日時':         get('初回申込日時') || now,
    '最終申込日時':         now,
    '最終開催回':           edition.edition || edition.editionId || get('最終開催回'),
    'スタッフメモ':         get('スタッフメモ') || ''
  };

  // スタッフが足した列など、ここで扱わない列はいまの値のまま残す
  const merged = Object.assign({}, existing, updated);
  sheet.getRange(targetRow, 1, 1, headers.length).setValues([rowFromRecord_(headers, merged)]);

  return updated['出展者ID'];
}

/** 既存の最大値+1 で出展者IDを採番（行を削除しても重複しません） */
function nextExhibitorId_(sheet, idIndex) {
  let max = 0;
  if (sheet.getLastRow() >= 2 && idIndex >= 0) {
    const ids = sheet.getRange(2, idIndex + 1, sheet.getLastRow() - 1, 1).getValues();
    ids.forEach(function (r) {
      const m = String(r[0] || '').match(/^EX(\d+)$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > max) max = n;
      }
    });
  }
  return 'EX' + padLeft_(max + 1, 4);
}

/** 開催回マスタを upsert（申込件数も更新） */
function upsertEvent_(ss, edition, config) {
  if (!edition.editionId) return;

  const sheet   = ensureDbSheet_(ss, DB_SHEET_EVENTS, DB_EVENT_HEADERS);
  const headers = sheetHeaders_(sheet);
  const lastRow = sheet.getLastRow();
  const idxId   = headers.indexOf('開催回ID');

  const count = countApplicationsOfEdition_(ss, edition.editionId);

  let targetRow = 0;
  let existing  = {};
  if (lastRow >= 2 && idxId >= 0) {
    const ids = sheet.getRange(2, idxId + 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]).trim() === edition.editionId) { targetRow = i + 2; break; }
    }
    if (targetRow) {
      existing = recordFromRow_(headers, sheet.getRange(targetRow, 1, 1, headers.length).getValues()[0]);
    }
  }

  const row = {
    '開催回ID':               edition.editionId,
    '開催回':                 edition.edition,
    'イベント名':             edition.eventName,
    '開催日時':               edition.eventDate,
    '会場':                   edition.location,
    '受付スプレッドシートID': (config && config.spreadsheetId) || '',
    '申込件数':               count,
    '登録日時':               Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss')
  };

  const values = [rowFromRecord_(headers, Object.assign({}, existing, row))];

  if (targetRow) {
    sheet.getRange(targetRow, 1, 1, headers.length).setValues(values);
  } else {
    sheet.appendRow(values[0]);
  }
}

function countApplicationsOfEdition_(ss, editionId) {
  const sheet = ss.getSheetByName(DB_SHEET_APPLICATIONS);
  if (!sheet || sheet.getLastRow() < 2) return 0;

  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const idx = headers.indexOf('開催回ID');
  if (idx < 0) return 0;

  const values = sheet.getRange(2, idx + 1, sheet.getLastRow() - 1, 1).getValues();
  return values.filter(function (r) { return String(r[0]).trim() === editionId; }).length;
}

// ================================================================
// 画像保存
// ================================================================

function saveProfileImage(params, config) {
  try {
    const base64Data = params.profileImageBase64;
    const mimeType   = params.profileImageMimeType || 'image/jpeg';

    const blob = Utilities.newBlob(
      Utilities.base64Decode(base64Data), mimeType, buildPhotoFileName_(params)
    );

    const file = getPhotoFolder_(config).createFile(blob);

    try {
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    } catch (sharingErr) {
      console.warn('setSharing failed:', sharingErr);
    }

    return 'https://drive.google.com/file/d/' + file.getId() + '/view';
  } catch (err) {
    console.error('saveProfileImage error:', err);
    return '';
  }
}

/**
 * 写真の保存先フォルダを返します。
 *
 * 設定された親フォルダの下に、開催回ごとのフォルダ（例:「第1回」）を作り、
 * その中に保存します。開催回が未設定の場合は親フォルダへ直接保存します。
 */
function getPhotoFolder_(config) {
  const parentId = parseDriveFolderId(config.driveFolderUrl || config.driveFolderId);
  const parent   = parentId ? DriveApp.getFolderById(parentId) : DriveApp.getRootFolder();

  const edition = getEditionInfo_(config);
  const name    = sanitizeFileName_(edition.edition || edition.editionId);
  if (!name) return parent;

  // 同時に申し込みがあっても、同名フォルダが二重にできないようにする
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (e) {
    console.warn('フォルダ作成のロックを取得できませんでした:', e);
  }

  try {
    const found = parent.getFoldersByName(name);
    return found.hasNext() ? found.next() : parent.createFolder(name);
  } finally {
    try { lock.releaseLock(); } catch (e) { /* ロック未取得時は何もしない */ }
  }
}

/** 写真のファイル名を「氏名_出展名.jpg」にして、後から探しやすくする */
function buildPhotoFileName_(params) {
  const person = sanitizeFileName_(params.name);
  const shop   = sanitizeFileName_(params.exhibitorName);
  const base   = [person, shop].filter(Boolean).join('_');

  if (!base) return params.profileImageName || 'photo.jpg';
  return base.slice(0, 80) + '.jpg';
}

/** フォルダ名・ファイル名に使えない文字を取り除く */
function sanitizeFileName_(text) {
  return String(text === null || text === undefined ? '' : text)
    .replace(/[\/\\:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDriveFolderId(urlOrId) {
  if (!urlOrId) return null;
  const match = String(urlOrId).match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  if (/^[a-zA-Z0-9_-]+$/.test(String(urlOrId).trim())) return String(urlOrId).trim();
  return null;
}

// ================================================================
// メール送信
// ================================================================

function sendConfirmationEmail(params, calc, config) {
  const emailCfg  = config.email || {};
  const eventName = (config.event && config.event.name) || 'イベント';

  const bd = calc.breakdown;
  const lines = [];
  lines.push('  出展ブース（' + calc.boothName + '）: ¥' + bd.booth.toLocaleString());
  if (bd.staff > 0)  lines.push('  追加スタッフ: ¥' + bd.staff.toLocaleString());
  if (bd.chairs > 0) lines.push('  追加椅子: ¥' + bd.chairs.toLocaleString());
  if (bd.power > 0)  lines.push('  コンセント: ¥' + bd.power.toLocaleString());
  if (bd.party > 0)  lines.push('  懇親会費: ¥' + bd.party.toLocaleString());
  if (bd.memberDiscount > 0) lines.push('  会員割引: -¥' + bd.memberDiscount.toLocaleString());

  const customAnswers = params.customAnswers || {};
  const customQText = (config.customQuestions || []).map(function (q) {
    return ('  ' + q.label + ': ' + (customAnswers[q.id] || '')).replace(/\s+$/, '');
  }).join('\n');

  const variables = {
    name:          params.name || '',
    eventName:     eventName,
    email:         params.email || '',
    boothName:     calc.boothName,
    totalFee:      calc.totalFee.toLocaleString(),
    breakdown:     lines.join('\n'),
    customAnswers: customQText,
    submittedAt:   params.submittedAt || '',
    exhibitorName: params.exhibitorName || ''
  };
  // 差し込みは質問の id・いまの質問名・前の質問名のどれでも使えるようにする
  // （質問名を変えても、前の名前の {{…}} が空にならないため）
  (config.customQuestions || []).forEach(function (q) {
    const answer = customAnswers[q.id] || '';
    [q.id, q.label].concat(aliasesOf_(q)).forEach(function (key) {
      if (key && !(key in variables)) variables[key] = answer;
    });
  });

  // 写真が届いていない場合の案内文
  // テンプレートに {{photoNotice}} があればその位置に、無ければ本文の先頭に差し込む
  variables.photoNotice = params.photoPending ? buildPhotoNoticeText_(config) : '';

  // 満枠でキャンセル待ちになった方には、振込の案内が無い専用の文面を送る
  const waitlisted = params.applicationStatus === STATUS_WAITLIST;
  const subject = applyTemplate(
    waitlisted
      ? (emailCfg.waitlistSubject || defaultWaitlistSubject())
      : (emailCfg.confirmationSubject || '【{{eventName}}】お申込みを受け付けました'),
    variables
  );
  const template = waitlisted
    ? (emailCfg.waitlistBodyTemplate || defaultWaitlistTemplate())
    : (emailCfg.confirmationBodyTemplate || defaultConfirmationTemplate());

  let body = applyTemplate(template, variables);
  if (params.photoPending && template.indexOf('{{photoNotice}}') === -1) {
    body = variables.photoNotice + '\n\n' + body;
  }

  GmailApp.sendEmail(params.email, subject, body, {
    name:    emailCfg.adminSenderName || (eventName + ' 事務局'),
    replyTo: emailCfg.replyToEmail || emailCfg.adminEmail || ''
  });
}

/**
 * 写真が届いていないときに、申込者へお願いする文面を作ります。
 * 送り先は公式LINEです。URL が設定されていれば併せて案内します。
 */
function buildPhotoNoticeText_(config) {
  const lineUrl = config.lineOfficialUrl || '';

  const lines = [
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    '📷 プロフィール写真をお送りください',
    '━━━━━━━━━━━━━━━━━━━━━━━━',
    '',
    'お申込みは完了しておりますが、プロフィール写真が届いておりません。',
    'お手数ですが、公式LINEのトーク画面あてに、',
    '出展名とプロフィール写真を後ほどお送りください。',
    ''
  ];
  if (lineUrl) {
    lines.push('  公式LINE: ' + lineUrl, '');
  }
  return lines.join('\n');
}

/**
 * 事務局メールに出す、データベース保存の結果説明。
 * 保存されなかったときは理由まで書き、気づけるようにします。
 */
function describeDbResult_(dbResult) {
  const r = dbResult || {};
  if (r.saved) return 'OK' + (r.applicationId ? '（申込ID: ' + r.applicationId + '）' : '');
  return '⚠️ 未保存（' + (r.reason || '理由不明') + '）※受付シートには入っています';
}

function sendAdminEmail(params, calc, config, dbResult) {
  const emailCfg   = config.email || {};
  const eventName  = (config.event && config.event.name) || 'イベント';
  const adminEmail = emailCfg.adminEmail;
  if (!adminEmail) return;

  const customAnswers = params.customAnswers || {};
  const customQLines  = (config.customQuestions || []).map(function (q) {
    return q.label + ': ' + (customAnswers[q.id] || '');
  });

  const bd = calc.breakdown;
  const breakdownLines = [
    '出展ブース: ¥' + bd.booth.toLocaleString(),
    bd.staff > 0 ? '追加スタッフ: ¥' + bd.staff.toLocaleString() : null,
    bd.chairs > 0 ? '追加椅子: ¥' + bd.chairs.toLocaleString() : null,
    bd.power > 0 ? 'コンセント: ¥' + bd.power.toLocaleString() : null,
    bd.party > 0 ? '懇親会費: ¥' + bd.party.toLocaleString() : null,
    bd.memberDiscount > 0 ? '会員割引: -¥' + bd.memberDiscount.toLocaleString() : null
  ].filter(Boolean);

  const waitlisted = params.applicationStatus === STATUS_WAITLIST;
  const subject = (waitlisted ? '【キャンセル待ち】' : '') + applyTemplate(
    emailCfg.adminNotificationSubject || '【新規申込】{{name}}様 ({{exhibitorName}})',
    { name: params.name, exhibitorName: params.exhibitorName || '', eventName: eventName }
  );

  const body = (waitlisted
      ? '満枠のため、キャンセル待ちとして受け付けた申込です。\n' +
        '空きが出て繰り上げるときは、受付シートの「ステータス」を「申込」に書き換えて、' +
        'この方へご連絡ください。\n\n'
      : '新しい出展申込がありました。\n\n') +
    '━━ 申込者情報 ━━━━━━━━━━━━━━━━\n' +
    'お名前:         ' + (params.name || '') + '\n' +
    'ふりがな:       ' + (params.furigana || '') + '\n' +
    '電話番号:       ' + (params.phoneNumber || '-') + '\n' +
    '郵便番号:       ' + (params.postalCode || '-') + '\n' +
    'ご住所:         ' + (params.address || '-') + '\n' +
    'メール:         ' + (params.email || '') + '\n' +
    'LINE名:         ' + (params.lineDisplayName || '-') + '\n\n' +
    '━━ 出展情報 ━━━━━━━━━━━━━━━━━━\n' +
    '出展名:         ' + (params.exhibitorName || '-') + '\n' +
    'カテゴリ:       ' + (params.category || '-') + '\n' +
    'ブース:         ' + calc.boothName + '\n' +
    'ステータス:     ' + (params.applicationStatus || STATUS_APPLIED) + '\n' +
    '早割:           ' + (calc.isEarlyBird ? 'あり' : 'なし') + '\n\n' +
    '━━ カスタム回答 ━━━━━━━━━━━━━━━━\n' +
    (customQLines.join('\n') || 'なし') + '\n\n' +
    '━━ オプション ━━━━━━━━━━━━━━━━━\n' +
    '追加スタッフ:   ' + (params.extraStaff || 0) + '名\n' +
    '追加椅子:       ' + (params.extraChairs || 0) + '脚\n' +
    'コンセント:     ' + (params.usePower === '1' ? 'あり' : 'なし') + '\n' +
    '懇親会:         ' + (params.partyAttend || '欠席') + ' ' + (params.partyCount ? '(' + params.partyCount + '名)' : '') + '\n' +
    '二次会:         ' + (params.secondaryPartyAttend || '欠席') + ' ' + (params.secondaryPartyCount ? '(' + params.secondaryPartyCount + '名)' : '') + '\n' +
    '会員割引:       ' + (params.isMember === '1' ? 'あり' : 'なし') + '\n' +
    '景品提供:       ' + (params.stampRallyPrize || 'ない') + (params.prizeContent ? ' (' + params.prizeContent + ')' : '') + '\n\n' +
    '━━ SNSリンク ━━━━━━━━━━━━━━━━━━\n' +
    formatSnsLinks(params.snsLinks) + '\n\n' +
    '━━ 料金 ━━━━━━━━━━━━━━━━━━━━━━\n' +
    breakdownLines.join('\n') + '\n' +
    '合計: ¥' + calc.totalFee.toLocaleString() + '\n\n' +
    '━━ その他 ━━━━━━━━━━━━━━━━━━━━━\n' +
    '備考: ' + (params.notes || 'なし') + '\n' +
    '写真掲載可否: ' + (params.photoPermission || '-') + '\n' +
    '写真URL: ' + (params.profileImageUrl || '⚠️ 未受領（申込者に公式LINEへの送付を案内済み）') + '\n' +
    '申込日時: ' + params.submittedAt + '\n' +
    'データベース保存: ' + describeDbResult_(dbResult);

  GmailApp.sendEmail(adminEmail, subject, body, {
    name: emailCfg.adminSenderName || (eventName + ' 事務局')
  });
}

// ================================================================
// リピーター検索（前回データ呼び出し）
// ================================================================

function handleSendAuthCode(params, config) {
  const name  = String(params.name || '').trim();
  const email = String(params.email || '').trim();

  if (!name || !email) return { success: false, error: 'お名前とメールアドレスを入力してください' };

  const records = searchApplicantRecords(name, email, config);
  if (!records.length) {
    return { success: false, error: '過去の申込データが見つかりませんでした。お名前とメールアドレスをご確認ください。' };
  }

  const authCode = String(Math.floor(1000 + Math.random() * 9000));
  const key      = authCacheKey_(name, email);
  CacheService.getScriptCache().put(
    key,
    JSON.stringify({ code: authCode, expiration: Date.now() + 10 * 60 * 1000 }),
    600
  );

  const eventName  = (config.event && config.event.name) || 'イベント';
  const senderName = (config.email && config.email.adminSenderName) || (eventName + ' 事務局');

  GmailApp.sendEmail(email, '【' + eventName + '】認証コードのお知らせ',
    [
      name + ' 様',
      '',
      '申込データ呼び出しのための認証コードをお送りします。',
      '',
      '認証コード: ' + authCode,
      '',
      '（このコードは10分間有効です）',
      '',
      'このメールに心当たりがない場合は無視してください。',
      '',
      eventName + ' 事務局'
    ].join('\n'),
    { name: senderName }
  );

  return { success: true };
}

function handleVerifyAuthCode(params, config) {
  const name  = String(params.name || '').trim();
  const email = String(params.email || '').trim();
  const code  = String(params.code || '').trim();

  const key    = authCacheKey_(name, email);
  const cached = CacheService.getScriptCache().get(key);
  if (!cached) return { success: false, error: '認証コードの有効期限が切れました。再度送信してください。' };

  const codeData = JSON.parse(cached);
  if (String(codeData.code) !== code) {
    return { success: false, error: '認証コードが正しくありません' };
  }
  if (Date.now() > codeData.expiration) {
    return { success: false, error: '認証コードの有効期限が切れました。再度送信してください。' };
  }

  CacheService.getScriptCache().remove(key);

  return { success: true, list: searchApplicantRecords(name, email, config, { fill: true }) };
}

function authCacheKey_(name, email) {
  return 'auth_' + normalizeEmail_(email) + '_' + String(name).replace(/\s/g, '');
}

/**
 * 過去の申込データを検索します。
 * データベースがあればそちらを（開催回をまたいで）検索し、
 * 無ければ受付スプレッドシートを検索します。
 *
 * options.fill が true のときは、データベースに答えが残っていない申込
 * （この仕組みより前の申込や、質問名を変えた後の申込）について、
 * その回の受付シートから出展メニュー・自己紹介・自由な質問の答え・SNSを補います。
 * 認証コードを送るだけのとき（件数が分かればよいとき）は補いません。
 */
function searchApplicantRecords(name, email, config, options) {
  const fromDb = searchDatabaseRecords_(name, email, config);
  if (!fromDb.length) return searchReceptionRecords_(name, email, config);
  if (!(options && options.fill)) return fromDb;
  try {
    return fillFromReceptionSheets_(fromDb, name, email, config);
  } catch (err) {
    console.error('fillFromReceptionSheets_ error:', err);
    return fromDb;
  }
}

/** 呼び出した申込に、補う必要がある答えが欠けているか */
function needsReceptionFill_(record) {
  return !record.menu || !record.intro || !record.snsLinks ||
         !(Array.isArray(record.answers) && record.answers.length);
}

/**
 * 答えが欠けている申込を、その回の受付シートから補います。
 * 開催回ごとの受付シートは、データベースの events シート（受付スプレッドシートID）から探し、
 * いまの回は設定の受付シートを使います。申込は「メールアドレス＋申込日時」で突き合わせます。
 */
function fillFromReceptionSheets_(records, name, email, config) {
  const targets = records.filter(needsReceptionFill_);
  if (!targets.length) return records;

  const sheetIds = receptionSheetIdsByEdition_(config);
  const bySheet  = {};
  targets.forEach(function (r) {
    const id = sheetIds[r.editionId] || '';
    if (id) (bySheet[id] = bySheet[id] || []).push(r);
  });

  Object.keys(bySheet).forEach(function (sheetId) {
    let found;
    try {
      found = searchReceptionSheet_(sheetId, name, email, config, '');
    } catch (err) {
      console.warn('受付シートを読めませんでした: ' + sheetId, err);
      return;
    }
    byKeyFill_(bySheet[sheetId], found);
  });

  return records;
}

/** 申込日時で突き合わせて、空いているところだけ受付シートの値で埋めます */
function byKeyFill_(records, receptionRecords) {
  const byDate = {};
  receptionRecords.forEach(function (r) { byDate[dateKey_(r.submittedAt)] = r; });

  records.forEach(function (r) {
    const src = byDate[dateKey_(r.submittedAt)];
    if (!src) return;
    ['menu', 'intro', 'snsLinks', 'exhibitorName', 'equipment', 'photoPermission', 'profileImageUrl'].forEach(function (k) {
      if (!r[k] && src[k]) r[k] = src[k];
    });
    if (!(Array.isArray(r.answers) && r.answers.length) && src.answers && src.answers.length) {
      r.answers = src.answers;
    }
  });
}

/** 開催回ID → その回の受付スプレッドシートID（いまの回は設定の受付シート） */
function receptionSheetIdsByEdition_(config) {
  const map = {};
  const dbId = getDatabaseSpreadsheetId_(config);
  if (dbId) {
    try {
      const sheet = SpreadsheetApp.openById(dbId).getSheetByName(DB_SHEET_EVENTS);
      if (sheet && sheet.getLastRow() >= 2) {
        const headers = sheetHeaders_(sheet);
        const iId  = headers.indexOf('開催回ID');
        const iSs  = headers.indexOf('受付スプレッドシートID');
        if (iId >= 0 && iSs >= 0) {
          sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getValues().forEach(function (row) {
            const id = String(row[iId] || '').trim();
            const ss = String(row[iSs] || '').trim();
            if (id && ss) map[id] = ss;
          });
        }
      }
    } catch (err) {
      console.warn('events シートを読めませんでした:', err);
    }
  }
  const current = getEditionInfo_(config).editionId;
  if (current && config.spreadsheetId) map[current] = config.spreadsheetId;
  return map;
}

/** データベースに残した自由な質問の答え（JSON）を配列で返します */
function parseAnswerList_(value) {
  const list = safeParseJson_(value, []);
  if (!Array.isArray(list)) return [];
  return list
    .filter(function (a) { return a && a.answer !== undefined && a.answer !== null && String(a.answer) !== ''; })
    .map(function (a) {
      return { id: a.id || '', label: a.label || '', role: a.role || '', answer: String(a.answer) };
    });
}

function searchDatabaseRecords_(name, email, config) {
  try {
    const dbId = getDatabaseSpreadsheetId_(config);
    if (!dbId) return [];

    const sheet = SpreadsheetApp.openById(dbId).getSheetByName(DB_SHEET_APPLICATIONS);
    if (!sheet || sheet.getLastRow() < 2) return [];

    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const rows    = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();

    const col = function (row, headerName) {
      const i = headers.indexOf(headerName);
      return i >= 0 ? row[i] : '';
    };

    const targetName  = String(name).replace(/\s/g, '');
    const targetEmail = normalizeEmail_(email);

    return rows
      .filter(function (row) {
        return normalizeEmail_(col(row, 'メールアドレス')) === targetEmail &&
               String(col(row, '氏名')).replace(/\s/g, '') === targetName;
      })
      .map(function (row) {
        return {
          name:            col(row, '氏名'),
          furigana:        col(row, 'フリガナ'),
          email:           col(row, 'メールアドレス'),
          phone:           col(row, '電話番号'),
          postalCode:      col(row, '郵便番号'),
          address:         col(row, '住所'),
          exhibitorName:   col(row, '出展名'),
          category:        col(row, '出展カテゴリ'),
          boothName:       col(row, '出展ブース'),
          menu:            col(row, '出展メニュー名'),
          intro:           col(row, '自己紹介'),
          answers:         parseAnswerList_(col(row, DB_ANSWERS_COLUMN)),
          equipment:       col(row, '持ち込み物品'),
          photoPermission: col(row, '写真掲載可否'),
          eventName:       col(row, 'イベント名') || col(row, '開催回'),
          edition:         col(row, '開催回'),
          editionId:       String(col(row, '開催回ID') || ''),
          submittedAt:     formatCellDate_(col(row, '申込日時')),
          profileImageUrl: col(row, 'プロフィール写真'),
          snsLinks:        col(row, 'SNS')
        };
      })
      .sort(function (a, b) { return String(b.submittedAt).localeCompare(String(a.submittedAt)); });
  } catch (err) {
    console.error('searchDatabaseRecords_ error:', err);
    return [];
  }
}

function searchReceptionRecords_(name, email, config) {
  try {
    const eventName = (config.event && config.event.name) || '';
    return searchReceptionSheet_(config.spreadsheetId, name, email, config, eventName)
      .sort(function (a, b) { return String(b.submittedAt).localeCompare(String(a.submittedAt)); });
  } catch (err) {
    console.error('searchReceptionRecords_ error:', err);
    return [];
  }
}

/**
 * 受付シート1つから、名前とメールアドレスが一致する申込を探します。
 * 見出しの表記ゆれや、質問名を変える前の見出しも探します（出展メニュー名 → 出展メニュー など）。
 */
function searchReceptionSheet_(spreadsheetId, name, email, config, eventName) {
  const sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(RECEPTION_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return [];

  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const rows    = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
  const read    = headerReader_(headers);

  const targetName  = String(name).replace(/\s/g, '');
  const targetEmail = normalizeEmail_(email);

  return rows
    .filter(function (row) {
      return normalizeEmail_(read(row, 'メールアドレス')) === targetEmail &&
             String(read(row, '氏名')).replace(/\s/g, '') === targetName;
    })
    .map(function (row) {
      return {
        name:            read(row, '氏名'),
        furigana:        read(row, 'フリガナ'),
        email:           read(row, 'メールアドレス'),
        phone:           read(row, '電話番号'),
        postalCode:      read(row, '郵便番号'),
        address:         read(row, '住所'),
        exhibitorName:   read(row, '出展名'),
        category:        read(row, '出展カテゴリ'),
        boothName:       read(row, '出展ブース'),
        menu:            roleAnswerFromRow_(read, row, config, 'menu'),
        intro:           roleAnswerFromRow_(read, row, config, 'intro'),
        answers:         answersFromReceptionRow_(read, row, config),
        equipment:       read(row, '持ち込み物品'),
        photoPermission: read(row, ['写真掲載可否', '写真可否']),
        eventName:       eventName,
        edition:         '',
        editionId:       '',
        submittedAt:     formatCellDate_(read(row, '申込日時')),
        profileImageUrl: read(row, 'プロフィール写真'),
        snsLinks:        read(row, 'SNS')
      };
    });
}

// ================================================================
// 出展者一覧（当日パンフ・紹介ページ用）
// ================================================================

function handleGetExhibitors(config) {
  try {
    const sheet = SpreadsheetApp.openById(config.spreadsheetId).getSheetByName(RECEPTION_SHEET_NAME);
    if (!sheet || sheet.getLastRow() < 2) return { success: true, exhibitors: [] };

    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const rows    = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
    const col     = headerReader_(headers);

    // キャンセル・キャンセル待ちの方は載せない
    const exhibitors = rows
      .filter(function (row) {
        return (col(row, '出展名') || col(row, '氏名')) &&
               String(col(row, 'ステータス') || '').indexOf('キャンセル') < 0;
      })
      .map(function (row) {
        return {
          name:            col(row, '出展名') || col(row, '氏名'),
          category:        col(row, '出展カテゴリ'),
          booth:           col(row, '出展ブース'),
          seatNo:          col(row, '座席番号'),
          menu:            roleAnswerFromRow_(col, row, config, 'menu'),
          intro:           roleAnswerFromRow_(col, row, config, 'intro'),
          sns:             col(row, 'SNS'),
          photoUrl:        col(row, 'プロフィール写真'),
          photoPermission: col(row, ['写真掲載可否', '写真可否'])
        };
      });

    return { success: true, exhibitors: exhibitors };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ================================================================
// 管理用アクション
// ================================================================

/**
 * config キャッシュを消して、管理画面の変更をフォームへ即時反映させます。
 * スクリプトプロパティ ADMIN_TOKEN を設定している場合はトークン必須。
 */
function handleClearCache(params) {
  const expected = PropertiesService.getScriptProperties().getProperty('ADMIN_TOKEN');
  if (expected && String(params.token || '') !== expected) {
    return { success: false, error: '管理トークンが正しくありません' };
  }
  clearConfigCache();
  CacheService.getScriptCache().remove(BOOTH_STATUS_CACHE_KEY);

  const result = { success: true, message: '設定キャッシュをクリアしました', addedColumns: [], renamedColumns: [] };

  // 質問を増やした・質問名を変えた場合などに、申込を待たずに受付シートの見出しを合わせておく
  try {
    const config = getConfig();
    const sheet  = config.spreadsheetId
      ? SpreadsheetApp.openById(config.spreadsheetId).getSheetByName(RECEPTION_SHEET_NAME)
      : null;
    if (sheet) {
      const lock = LockService.getScriptLock();
      lock.waitLock(30000);
      try {
        const synced = syncReceptionHeaders_(sheet, config);
        result.addedColumns   = synced.added;
        result.renamedColumns = synced.renamed.map(function (r) { return { from: r.from, to: r.to }; });
      } finally {
        lock.releaseLock();
      }
    }
  } catch (err) {
    console.warn('受付シートの見出しを確認できませんでした:', err);
    result.headerError = err.message;
  }

  return result;
}

/**
 * 申込フォームに出す、ブースごとの空き状況を返します。
 *
 * 残り枠の数は「フォームに出す」設定で、出してよい時だけ返します
 * （出さない設定のときは、満枠かどうかだけが分かります）。
 * 一度数えた結果は30秒だけ使い回し、申込が入ると消します。
 */
function handleBoothStatus(config) {
  const cache  = CacheService.getScriptCache();
  const cached = cache.get(BOOTH_STATUS_CACHE_KEY);
  if (cached) {
    try { return JSON.parse(cached); } catch (e) { /* 壊れていたら数え直す */ }
  }

  let counts = {};
  try {
    const sheet = SpreadsheetApp.openById(config.spreadsheetId).getSheetByName(RECEPTION_SHEET_NAME);
    if (sheet && sheet.getLastColumn() > 0) {
      const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
      counts = countReceptionSheetByBooth_(sheet, headers);
    }
  } catch (err) {
    console.warn('受付シートを数えられませんでした:', err);
  }

  const result = buildBoothStatus_(config, counts);
  cache.put(BOOTH_STATUS_CACHE_KEY, JSON.stringify(result), BOOTH_STATUS_CACHE_SEC);
  return result;
}

/** ブースごとの空き状況を組み立てます（シートに触れない部分） */
function buildBoothStatus_(config, counts) {
  const booths = {};
  (config.booths || []).forEach(function (b) {
    const st = boothSeatStatus_(b, (counts || {})[b.name] || 0);
    booths[b.id] = {
      full:      st.full,
      remaining: st.showRemaining ? st.remaining : null
    };
  });
  return { success: true, waitlist: isWaitlistEnabled_(config), booths: booths };
}

/**
 * 今回の受付スプレッドシートを新しく作ります。
 *
 * 管理画面の「次の開催をはじめる」から呼ばれます。
 * - いま使っている受付シートと同じフォルダに作ります
 * - 1行目の見出しは、前回のシートを写さず、いまのフォームの質問と
 *   事務局用の列の設定から新しく組み立てます（使わなくなった列を持ち越さないため）
 *
 * format=html を付けると、ブラウザで開いて結果を確認できる画面を返します。
 */
function handleCreateReceptionSheet(params) {
  const wantHtml = String(params.format || '') === 'html';

  try {
    const expected = PropertiesService.getScriptProperties().getProperty('ADMIN_TOKEN');
    if (expected && String(params.token || '') !== expected) {
      throw new Error('管理トークンが正しくありません');
    }

    const config = getConfig();
    const info   = createReceptionSpreadsheet_(config, params.name);

    return wantHtml ? createSheetResultPage_(info) : jsonOutput_(Object.assign({ success: true }, info));

  } catch (err) {
    console.error('handleCreateReceptionSheet error:', err);
    if (wantHtml) return createSheetResultPage_({ error: err.message });
    return jsonOutput_({ success: false, error: err.message });
  }
}

function createReceptionSpreadsheet_(config, requestedName) {
  const edition = getEditionInfo_(config);
  const name    = sanitizeFileName_(requestedName) ||
                  sanitizeFileName_((edition.eventName || 'イベント') + ' 申込');

  // 見出しは、いまのフォームと事務局用の列の設定から新しく作る（前回のシートは写さない）
  const headers = buildReceptionHeaders(config);

  // 置き場所だけ、いまの受付シートと同じフォルダにする
  let sameFolder = null;
  if (config.spreadsheetId) {
    try {
      const parents = DriveApp.getFileById(config.spreadsheetId).getParents();
      if (parents.hasNext()) sameFolder = parents.next();
    } catch (e) {
      console.warn('いまの受付シートの場所を確かめられませんでした:', e);
    }
  }

  const ss    = SpreadsheetApp.create(name);
  const sheet = ss.getSheets()[0];
  sheet.setName(RECEPTION_SHEET_NAME);

  ensureColumnCount_(sheet, headers.length);
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  sheet.getRange(1, 1, 1, headers.length)
    .setBackground('#374151')
    .setFontColor('#ffffff')
    .setFontWeight('bold');
  sheet.setFrozenRows(1);

  // いまの受付シートと同じ場所へ置く
  let folderName = 'マイドライブ';
  if (sameFolder) {
    try {
      const file = DriveApp.getFileById(ss.getId());
      sameFolder.addFile(file);
      DriveApp.getRootFolder().removeFile(file);
      folderName = sameFolder.getName();
    } catch (e) {
      console.warn('フォルダの移動に失敗しました:', e);
    }
  }

  return {
    id: ss.getId(),
    url: ss.getUrl(),
    name: name,
    folder: folderName,
    columns: headers.length
  };
}

/** ブラウザで開いたときに見せる結果画面 */
function createSheetResultPage_(info) {
  const esc = function (t) {
    return String(t === null || t === undefined ? '' : t)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  };

  const body = info.error
    ? '<h1>作成できませんでした</h1><p class="err">' + esc(info.error) + '</p>' +
      '<p>お手数ですが、この画面を管理者にお知らせください。</p>'
    : '<h1>受付シートを作成しました</h1>' +
      '<p><b>' + esc(info.name) + '</b><br>保存先: ' + esc(info.folder) + '</p>' +
      '<p>下のURLをコピーして、管理画面の「今回の受付シート」に貼り付けてください。</p>' +
      '<input id="u" value="' + esc(info.url) + '" readonly onclick="this.select()">' +
      '<button onclick="navigator.clipboard.writeText(document.getElementById(\'u\').value);this.textContent=\'コピーしました\'">URLをコピー</button>' +
      '<p><a href="' + esc(info.url) + '" target="_blank">シートを開く</a></p>';

  return HtmlService.createHtmlOutput(
    '<!DOCTYPE html><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{font-family:"Hiragino Kaku Gothic ProN","Yu Gothic",sans-serif;' +
    'padding:1.5rem;line-height:1.8;color:#2a1a22;max-width:34rem;margin:0 auto}' +
    'h1{font-size:1.15rem;color:#650133}' +
    'input{width:100%;font-size:16px;padding:.6rem;border:1.5px solid #e6dfe4;border-radius:.5rem;margin:.5rem 0}' +
    'button{font:inherit;font-weight:700;background:#650133;color:#fff;border:0;' +
    'border-radius:.5rem;padding:.6rem 1rem;cursor:pointer}' +
    '.err{color:#a3182a;font-weight:700}</style>' + body
  ).setTitle('受付シートの作成');
}

/** 稼働状況の確認（設定が正しく読めているかの点検用） */
function handleStatus() {
  const config  = getConfig();
  const edition = getEditionInfo_(config);
  const dbId    = getDatabaseSpreadsheetId_(config);

  const status = {
    success: true,
    version: BACKEND_VERSION,
    configJsonUrl: CONFIG_JSON_URL,
    eventName: edition.eventName,
    edition: edition.edition,
    editionId: edition.editionId,
    receptionSpreadsheetId: config.spreadsheetId || '',
    databaseSpreadsheetId: dbId,
    receptionSheetFound: false,
    receptionRowCount: 0,
    databaseSheetFound: false,
    databaseRowCount: 0
  };

  try {
    const sheet = SpreadsheetApp.openById(config.spreadsheetId).getSheetByName(RECEPTION_SHEET_NAME);
    if (sheet) {
      status.receptionSheetFound = true;
      status.receptionRowCount = Math.max(0, sheet.getLastRow() - 1);
    }
  } catch (e) {
    status.receptionError = e.message;
  }

  if (dbId) {
    try {
      const sheet = SpreadsheetApp.openById(dbId).getSheetByName(DB_SHEET_APPLICATIONS);
      if (sheet) {
        status.databaseSheetFound = true;
        status.databaseRowCount = Math.max(0, sheet.getLastRow() - 1);
      }
    } catch (e) {
      status.databaseError = e.message;
    }
  }

  return status;
}

// ================================================================
// 初回セットアップ / 移行（手動実行）
// ================================================================

/**
 * 【手動実行1】データベーススプレッドシートをDB形式に整えます。
 *
 * - 既存のシートは「_backup_日付」へ退避してから、DB用シートを作成します
 *   （元データは同じファイル内に残るので、いつでも見返せます）
 * - applications / exhibitors / events の3シートを作成します
 * - 何度実行しても、既にDB形式になっていれば作り直しません
 */
function setupDatabase() {
  const config = getConfig();
  const dbId   = getDatabaseSpreadsheetId_(config);

  if (!dbId) {
    throw new Error(
      'config.json に databaseSpreadsheetId がありません。\n' +
      '読み込み元: ' + CONFIG_JSON_URL + '\n' +
      'このURLの中身に databaseSpreadsheetId が含まれているか確認してください。\n' +
      '（設定を更新した直後の場合は clearConfigCache を実行してから再実行してください）'
    );
  }

  const ss    = SpreadsheetApp.openById(dbId);
  const stamp = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd_HHmm');

  // すでにDB形式かどうか
  const alreadySetUp = !!ss.getSheetByName(DB_SHEET_APPLICATIONS);

  // 退避対象を先に控える（この時点で存在するシート＝旧データ）
  const oldSheets = alreadySetUp ? [] : ss.getSheets().filter(function (sheet) {
    return sheet.getName().indexOf('_backup_') !== 0;
  });

  // 先にDB用シートを作る（1枚も表示シートが無い状態を作らないため）
  ensureDbSheet_(ss, DB_SHEET_EVENTS,       DB_EVENT_HEADERS);
  ensureDbSheet_(ss, DB_SHEET_EXHIBITORS,   DB_EXHIBITOR_HEADERS);
  ensureDbSheet_(ss, DB_SHEET_APPLICATIONS, DB_APPLICATION_HEADERS);

  // 旧シートをリネームして非表示に退避（中身は消しません）
  oldSheets.forEach(function (sheet) {
    sheet.setName('_backup_' + stamp + '_' + sheet.getName());
    sheet.hideSheet();
  });

  // シート順を applications → exhibitors → events に整える
  [DB_SHEET_APPLICATIONS, DB_SHEET_EXHIBITORS, DB_SHEET_EVENTS].forEach(function (name, i) {
    const sheet = ss.getSheetByName(name);
    ss.setActiveSheet(sheet);
    ss.moveActiveSheet(i + 1);
  });

  console.log('データベースのセットアップが完了しました。');
  console.log('  applications: ' + DB_APPLICATION_HEADERS.length + '列');
  console.log('  exhibitors:   ' + DB_EXHIBITOR_HEADERS.length + '列');
  console.log('  events:       ' + DB_EVENT_HEADERS.length + '列');
  if (!alreadySetUp) {
    console.log('  既存シートは「_backup_' + stamp + '_〜」として非表示で保存しました。');
  }
}

/**
 * 【手動実行2】現在の受付スプレッドシートの内容をデータベースへ取り込みます。
 *
 * - config.json の event.editionId / event.edition を開催回として記録します
 * - 同じ（開催回ID＋メール＋申込日時）の行は重複登録しません
 *   → 受付中に何度実行しても大丈夫です
 */
function migrateReceptionToDatabase() {
  const config = getConfig();
  const dbId   = getDatabaseSpreadsheetId_(config);
  if (!dbId) throw new Error(
      'config.json に databaseSpreadsheetId がありません。\n' +
      '読み込み元: ' + CONFIG_JSON_URL + '\n' +
      'このURLの中身に databaseSpreadsheetId が含まれているか確認してください。\n' +
      '（設定を更新した直後の場合は clearConfigCache を実行してから再実行してください）'
    );

  const edition = getEditionInfo_(config);
  if (!edition.editionId) {
    throw new Error(
      'config.json に event.editionId がありません。\n' +
      '読み込み元: ' + CONFIG_JSON_URL
    );
  }

  const src = SpreadsheetApp.openById(config.spreadsheetId).getSheetByName(RECEPTION_SHEET_NAME);
  if (!src || src.getLastRow() < 2) {
    console.log('受付シートに取り込むデータがありません。');
    return;
  }

  // ---- 受付シートを1回だけ読む ----
  const headers = src.getRange(1, 1, 1, src.getLastColumn()).getValues()[0];
  const rows    = src.getRange(2, 1, src.getLastRow() - 1, src.getLastColumn()).getValues();
  const resolved = resolveReceptionHeaders_(headers);
  const read     = headerReader_(headers);

  const col = function (row, name) {
    const i = resolved.indexOf(name);
    return i >= 0 ? row[i] : '';
  };

  // ---- データベース側も1回だけ読む ----
  const dbSs     = SpreadsheetApp.openById(dbId);
  const appSheet = ensureDbSheet_(dbSs, DB_SHEET_APPLICATIONS, DB_APPLICATION_HEADERS);
  const appHeaders = sheetHeaders_(appSheet);

  const seen   = {};   // すでに入っている申込（重複を防ぐ）
  const prefix = edition.editionId + '-';
  let   maxSeq = 0;

  if (appSheet.getLastRow() >= 2) {
    const cur = appSheet.getRange(2, 1, appSheet.getLastRow() - 1, appHeaders.length).getValues();
    const iId = appHeaders.indexOf('申込ID');
    const iEd = appHeaders.indexOf('開催回ID');
    const iMl = appHeaders.indexOf('メールアドレス');
    const iDt = appHeaders.indexOf('申込日時');

    cur.forEach(function (r) {
      seen[[String(r[iEd] || ''), normalizeEmail_(r[iMl]), dateKey_(r[iDt])].join('|')] = true;
      const v = String(r[iId] || '');
      if (v.indexOf(prefix) === 0) {
        const n = parseInt(v.slice(prefix.length), 10);
        if (!isNaN(n) && n > maxSeq) maxSeq = n;
      }
    });
  }

  // ---- 追加ぶんを組み立てる（ここではシートに触らない） ----
  const now      = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss');
  const newRows  = [];
  let   skipped  = 0;

  rows.forEach(function (row) {
    const name  = String(col(row, '氏名') || '').trim();
    const email = String(col(row, 'メールアドレス') || '').trim();
    if (!name && !email) { skipped++; return; }

    const when = dateKey_(col(row, '申込日時'));
    const key  = [edition.editionId, normalizeEmail_(email), when].join('|');
    if (seen[key]) { skipped++; return; }
    seen[key] = true;

    const record = {
      '申込ID':           prefix + padLeft_(++maxSeq, 4),
      '開催回ID':         edition.editionId,
      '開催回':           edition.edition,
      'イベント名':       edition.eventName,
      '出展者ID':         '',
      '申込日時':         formatCellDate_(col(row, '申込日時')),
      '氏名':             name,
      'フリガナ':         col(row, 'フリガナ'),
      'メールアドレス':   email,
      '電話番号':         col(row, '電話番号'),
      '郵便番号':         col(row, '郵便番号'),
      '住所':             col(row, '住所'),
      '出展カテゴリ':     col(row, '出展カテゴリ'),
      '出展名':           col(row, '出展名'),
      '出展ブース':       col(row, '出展ブース'),
      '出展メニュー名':   roleAnswerFromRow_(read, row, config, 'menu'),
      '自己紹介':         roleAnswerFromRow_(read, row, config, 'intro'),
      '持ち込み物品':     col(row, '持ち込み物品'),
      'SNS':              col(row, 'SNS'),
      '写真掲載可否':     col(row, '写真掲載可否'),
      'プロフィール写真': col(row, 'プロフィール写真'),
      'コンセント':       col(row, 'コンセント'),
      '懇親会出欠':       col(row, '懇親会出欠'),
      '懇親会人数':       col(row, '懇親会人数'),
      '二次会出欠':       col(row, '二次会出欠'),
      '二次会人数':       col(row, '二次会人数'),
      '協会会員':         col(row, '協会会員'),
      '景品提供':         col(row, '景品提供'),
      '景品内容':         col(row, '景品内容'),
      '備考・質問':       col(row, '備考・質問'),
      '座席番号':         col(row, '座席番号'),
      '合計金額':         col(row, '合計金額'),
      '入金確認':         col(row, '入金確認'),
      '入金日':           formatCellDate_(col(row, '入金日')),
      'ステータス':       String(col(row, 'ステータス') || '').trim() ||
                          (isPaidRow_(read, row) ? '入金済' : STATUS_APPLIED),
      'スタッフメモ':     col(row, 'スタッフメモ'),
      'LINEユーザーID':   col(row, 'LINEユーザーID'),
      'LINE表示名':       col(row, 'LINE表示名'),
      '登録元':           'migration',
      '登録日時':         now
    };
    const answerList = answersFromReceptionRow_(read, row, config);
    record[DB_ANSWERS_COLUMN] = answerList.length ? JSON.stringify(answerList) : '';

    newRows.push(rowFromRecord_(appHeaders, record));
  });

  // ---- まとめて1回で書き込む ----
  if (newRows.length) {
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      appSheet.getRange(appSheet.getLastRow() + 1, 1, newRows.length, appHeaders.length)
        .setValues(newRows);
    } finally {
      lock.releaseLock();
    }
  }

  // ---- 出展者マスタは applications から数え直す（出展者IDもここで確定） ----
  const exhibitorCount = refreshExhibitorsFromApplications_(dbSs);
  fillExhibitorIds_(appSheet);
  upsertEvent_(dbSs, edition, config);

  console.log('取り込み完了: ' + newRows.length + '件を登録、' + skipped + '件をスキップ（重複・空行）');
  console.log('出展者マスタ: ' + exhibitorCount + '名');
}

/**
 * 受付シートのヘッダーを解決します。
 * ラベルが空欄の列は、直前の列から推測します（懇親会人数など）。
 */
function resolveReceptionHeaders_(headers) {
  const out = [];
  let prev = '';
  for (let i = 0; i < headers.length; i++) {
    const name = normalizeHeader_(headers[i]);
    if (name === '') {
      out.push(prev === '懇親会出欠' ? '懇親会人数' : (prev === '二次会出欠' ? '二次会人数' : ''));
    } else {
      out.push(name);
      prev = name;
    }
  }
  return out;
}

/** applications の空の「出展者ID」を、exhibitors の割り当てで埋めます */
function fillExhibitorIds_(appSheet) {
  if (appSheet.getLastRow() < 2) return;

  const ss      = appSheet.getParent();
  const exSheet = ss.getSheetByName(DB_SHEET_EXHIBITORS);
  if (!exSheet || exSheet.getLastRow() < 2) return;

  const exHeaders = sheetHeaders_(exSheet);
  const exRows = exSheet.getRange(2, 1, exSheet.getLastRow() - 1, exHeaders.length).getValues();
  const idByKey = {};
  const iKey = exHeaders.indexOf('メールキー');
  const iId  = exHeaders.indexOf('出展者ID');
  if (iKey < 0 || iId < 0) return;
  exRows.forEach(function (r) { idByKey[String(r[iKey])] = r[iId]; });

  const headers = sheetHeaders_(appSheet);
  const iExId = headers.indexOf('出展者ID');
  const iName = headers.indexOf('氏名');
  const iMail = headers.indexOf('メールアドレス');
  const iShop = headers.indexOf('出展名');
  if (iExId < 0) return;

  const rows = appSheet.getRange(2, 1, appSheet.getLastRow() - 1, headers.length).getValues();
  const ids  = rows.map(function (r) {
    const key = normalizeEmail_(r[iMail]) ||
                ('name:' + String(r[iName] || '').replace(/\s/g, '') + '/' + String(r[iShop] || '').replace(/\s/g, ''));
    return [idByKey[key] || r[iExId] || ''];
  });

  appSheet.getRange(2, iExId + 1, ids.length, 1).setValues(ids);
}

/**
 * 【必要なときだけ】データベースに記録済みの「開催回ID」を一括で付け替えます。
 *
 * 管理画面で開催回の呼び方を変えた場合（例: odawara-01 → 第1回）、
 * 過去に登録した行のIDは古いままです。そのままにすると、
 * 同じ回のデータが2つのIDに分かれて重複登録の原因になります。
 *
 * 使い方: 下の2行を書き換えてから実行してください。
 */
function renameEditionId() {
  const OLD_ID = 'odawara-01';   // ← 変更前のID
  const NEW_ID = '第1回';         // ← 変更後のID（管理画面の「開催回」と同じ文字）

  if (!OLD_ID || !NEW_ID) throw new Error('OLD_ID と NEW_ID を設定してください');
  if (OLD_ID === NEW_ID) { console.log('同じIDのため何もしません。'); return; }

  const config = getConfig();
  const dbId = getDatabaseSpreadsheetId_(config);
  if (!dbId) throw new Error('config.json に databaseSpreadsheetId がありません');

  const ss = SpreadsheetApp.openById(dbId);
  let changed = 0;

  // applications: 開催回ID と、申込IDの先頭を付け替える
  const appSheet = ss.getSheetByName(DB_SHEET_APPLICATIONS);
  if (appSheet && appSheet.getLastRow() >= 2) {
    const headers = appSheet.getRange(1, 1, 1, appSheet.getLastColumn()).getValues()[0];
    const idxEdition = headers.indexOf('開催回ID');
    const idxAppId   = headers.indexOf('申込ID');
    const rowCount   = appSheet.getLastRow() - 1;

    if (idxEdition >= 0) {
      const editions = appSheet.getRange(2, idxEdition + 1, rowCount, 1).getValues();
      const appIds   = idxAppId >= 0 ? appSheet.getRange(2, idxAppId + 1, rowCount, 1).getValues() : null;

      for (let i = 0; i < editions.length; i++) {
        if (String(editions[i][0]).trim() !== OLD_ID) continue;
        editions[i][0] = NEW_ID;
        if (appIds) {
          const cur = String(appIds[i][0] || '');
          if (cur.indexOf(OLD_ID + '-') === 0) {
            appIds[i][0] = NEW_ID + '-' + cur.slice(OLD_ID.length + 1);
          }
        }
        changed++;
      }

      appSheet.getRange(2, idxEdition + 1, rowCount, 1).setValues(editions);
      if (appIds) appSheet.getRange(2, idxAppId + 1, rowCount, 1).setValues(appIds);
    }
  }

  // exhibitors: 最終開催回
  const exSheet = ss.getSheetByName(DB_SHEET_EXHIBITORS);
  if (exSheet && exSheet.getLastRow() >= 2) {
    const headers = exSheet.getRange(1, 1, 1, exSheet.getLastColumn()).getValues()[0];
    const idx = headers.indexOf('最終開催回');
    if (idx >= 0) {
      const rowCount = exSheet.getLastRow() - 1;
      const values = exSheet.getRange(2, idx + 1, rowCount, 1).getValues();
      let touched = false;
      values.forEach(function (r) {
        if (String(r[0]).trim() === OLD_ID) { r[0] = NEW_ID; touched = true; }
      });
      if (touched) exSheet.getRange(2, idx + 1, rowCount, 1).setValues(values);
    }
  }

  // events: 開催回ID
  const evSheet = ss.getSheetByName(DB_SHEET_EVENTS);
  const idxEvId = evSheet ? sheetHeaders_(evSheet).indexOf('開催回ID') : -1;
  if (evSheet && evSheet.getLastRow() >= 2 && idxEvId >= 0) {
    const rowCount = evSheet.getLastRow() - 1;
    const ids = evSheet.getRange(2, idxEvId + 1, rowCount, 1).getValues();
    let touched = false;
    ids.forEach(function (r) {
      if (String(r[0]).trim() === OLD_ID) { r[0] = NEW_ID; touched = true; }
    });
    if (touched) evSheet.getRange(2, idxEvId + 1, rowCount, 1).setValues(ids);
  }

  console.log('開催回IDを付け替えました: ' + OLD_ID + ' → ' + NEW_ID + '（applications ' + changed + '件）');
}

/**
 * 【修復用】exhibitors シートを applications から作り直します。
 *
 * 取り込みが途中で止まると、申込は入っていないのに出展者だけ登録された行や、
 * 出展回数が実際より多い行が残ることがあります。
 * この関数は applications を正として数え直すため、何度実行しても同じ結果になります。
 *
 * - 出展者IDと「スタッフメモ」は、いま入っている値を引き継ぎます
 * - applications に1件も無い人（テスト行など）は取り除かれます
 */
function rebuildExhibitors() {
  const config = getConfig();
  const dbId   = getDatabaseSpreadsheetId_(config);
  if (!dbId) throw new Error('databaseSpreadsheetId が設定されていません');

  const ss       = SpreadsheetApp.openById(dbId);
  const appSheet = ss.getSheetByName(DB_SHEET_APPLICATIONS);
  if (!appSheet || appSheet.getLastRow() < 2) {
    console.log('applications にデータがありません。');
    return;
  }

  const appHeaders = appSheet.getRange(1, 1, 1, appSheet.getLastColumn()).getValues()[0];
  const appRows    = appSheet.getRange(2, 1, appSheet.getLastRow() - 1, appSheet.getLastColumn()).getValues();

  const exSheet = ensureDbSheet_(ss, DB_SHEET_EXHIBITORS, DB_EXHIBITOR_HEADERS);
  const rows    = rewriteExhibitors_(exSheet, appHeaders, appRows);

  console.log('exhibitors を作り直しました: ' + rows.length + '名');
  console.log('（applications ' + appRows.length + '件から集計）');
}

/**
 * exhibitors を applications から数え直して、丸ごと書き直します（1行目は残します）。
 * 列の並びはシートの見出しに合わせます。
 */
function rewriteExhibitors_(exSheet, appHeaders, appRows) {
  const exHeaders = sheetHeaders_(exSheet);
  const existing  = {};
  if (exSheet.getLastRow() >= 2) {
    const cur = exSheet.getRange(2, 1, exSheet.getLastRow() - 1, exHeaders.length).getValues();
    cur.forEach(function (row) {
      const obj = recordFromRow_(exHeaders, row);
      if (obj['メールキー']) existing[String(obj['メールキー'])] = obj;
    });
  }

  const rows = buildExhibitorRows_(appHeaders, appRows, existing, exHeaders);

  if (exSheet.getLastRow() > 1) {
    exSheet.getRange(2, 1, exSheet.getLastRow() - 1, exHeaders.length).clearContent();
  }
  if (rows.length) {
    exSheet.getRange(2, 1, rows.length, exHeaders.length).setValues(rows);
  }
  return rows;
}

/** applications を読み直して exhibitors を作り直します（移行の仕上げにも使用） */
function refreshExhibitorsFromApplications_(ss) {
  const appSheet = ss.getSheetByName(DB_SHEET_APPLICATIONS);
  if (!appSheet || appSheet.getLastRow() < 2) return 0;

  const appHeaders = appSheet.getRange(1, 1, 1, appSheet.getLastColumn()).getValues()[0];
  const appRows    = appSheet.getRange(2, 1, appSheet.getLastRow() - 1, appSheet.getLastColumn()).getValues();

  const exSheet = ensureDbSheet_(ss, DB_SHEET_EXHIBITORS, DB_EXHIBITOR_HEADERS);
  return rewriteExhibitors_(exSheet, appHeaders, appRows).length;
}

/**
 * applications の全行から exhibitors の中身を組み立てます。
 * シートに触れないため、単体で検証できます。
 *
 * exHeaders … 書き込み先の見出しの並び（省略時は標準の並び）。
 * スタッフが足した列など、ここで計算しない列は、いまの値を引き継ぎます。
 */
function buildExhibitorRows_(appHeaders, appRows, existing, exHeaders) {
  const outHeaders = exHeaders && exHeaders.length ? exHeaders : DB_EXHIBITOR_HEADERS;
  const col = function (row, name) {
    const i = appHeaders.indexOf(name);
    return i >= 0 ? row[i] : '';
  };

  // 申込日時の古い順に見ていく（初回・最終を正しく出すため）
  const sorted = appRows.slice().sort(function (a, b) {
    return dateKey_(col(a, '申込日時')).localeCompare(dateKey_(col(b, '申込日時')));
  });

  const byKey = {};
  const order = [];

  sorted.forEach(function (row) {
    const name  = String(col(row, '氏名') || '').trim();
    const email = String(col(row, 'メールアドレス') || '').trim();
    const shop  = String(col(row, '出展名') || '').trim();
    if (!name && !email) return;

    const key = normalizeEmail_(email) ||
                ('name:' + name.replace(/\s/g, '') + '/' + shop.replace(/\s/g, ''));
    const when = dateKey_(col(row, '申込日時'));

    if (!byKey[key]) {
      byKey[key] = { key: key, count: 0, first: when, last: when, values: {} };
      order.push(key);
    }

    const e = byKey[key];
    e.count += 1;
    if (!e.first || (when && when < e.first)) e.first = when;
    if (when && when > e.last) e.last = when;

    // 空の値では上書きしない（新しい申込ほど優先）
    const keep = function (field, value) {
      if (value !== '' && value !== null && value !== undefined) e.values[field] = value;
    };
    keep('氏名', name);
    keep('フリガナ',   col(row, 'フリガナ'));
    keep('メールアドレス', email);
    keep('電話番号',   col(row, '電話番号'));
    keep('郵便番号',   col(row, '郵便番号'));
    keep('住所',       col(row, '住所'));
    keep('最新出展名',           shop);
    keep('最新出展カテゴリ',     col(row, '出展カテゴリ'));
    keep('最新出展メニュー名',   col(row, '出展メニュー名'));
    keep('最新自己紹介',         col(row, '自己紹介'));
    keep('最新SNS',              col(row, 'SNS'));
    keep('最新プロフィール写真', col(row, 'プロフィール写真'));
    keep('最終開催回',           col(row, '開催回') || col(row, '開催回ID'));
  });

  // 既にあった出展者IDを引き継ぎ、新しい人には続きの番号を振る
  let maxId = 0;
  Object.keys(existing || {}).forEach(function (k) {
    const m = String(existing[k]['出展者ID'] || '').match(/^EX(\d+)$/);
    if (m) maxId = Math.max(maxId, parseInt(m[1], 10));
  });

  return order.map(function (key) {
    const e   = byKey[key];
    const old = (existing || {})[key] || {};

    const row = {
      '出展者ID':   old['出展者ID'] || ('EX' + padLeft_(++maxId, 4)),
      'メールキー': key,
      '出展回数':   e.count,
      '初回申込日時': e.first,
      '最終申込日時': e.last,
      'スタッフメモ': old['スタッフメモ'] || ''
    };
    Object.keys(e.values).forEach(function (f) { row[f] = e.values[f]; });

    // 計算の対象外の列（スタッフが足した列）は、いまの値をそのまま残す
    outHeaders.forEach(function (h) {
      if (h && DB_EXHIBITOR_HEADERS.indexOf(h) < 0 && old[h] !== undefined) row[h] = old[h];
    });

    return rowFromRecord_(outHeaders, row);
  });
}

/**
 * 受付シートの最新の状態（座席番号・入金など）をデータベースへ反映します。
 * 申込日時とメールアドレスで、データベースの申込と突き合わせます。
 *
 * あわせて、データベースで空になっている「出展メニュー名」「自己紹介」「自由な質問の回答」を
 * 受付シートの答えで埋めます（質問名を変えた後の申込で入らなかった分の穴埋め。何度実行しても大丈夫です）。
 */
function syncReceptionUpdatesToDatabase() {
  const config = getConfig();
  const dbId   = getDatabaseSpreadsheetId_(config);
  if (!dbId) throw new Error(
      'config.json に databaseSpreadsheetId がありません。\n' +
      '読み込み元: ' + CONFIG_JSON_URL + '\n' +
      'このURLの中身に databaseSpreadsheetId が含まれているか確認してください。\n' +
      '（設定を更新した直後の場合は clearConfigCache を実行してから再実行してください）'
    );

  const edition = getEditionInfo_(config);
  const src   = SpreadsheetApp.openById(config.spreadsheetId).getSheetByName(RECEPTION_SHEET_NAME);
  const dbSs  = SpreadsheetApp.openById(dbId);
  const dbSheet = ensureDbSheet_(dbSs, DB_SHEET_APPLICATIONS, DB_APPLICATION_HEADERS);
  if (!src || src.getLastRow() < 2 || dbSheet.getLastRow() < 2) {
    console.log('同期対象がありません。');
    return { updated: 0, filled: 0 };
  }

  const srcHeaders = src.getRange(1, 1, 1, src.getLastColumn()).getValues()[0];
  const srcRows    = src.getRange(2, 1, src.getLastRow() - 1, src.getLastColumn()).getValues();
  const read       = headerReader_(srcHeaders);

  const dbHeaders = sheetHeaders_(dbSheet);
  const dbRows    = dbSheet.getRange(2, 1, dbSheet.getLastRow() - 1, dbHeaders.length).getValues();

  const idxEdition = dbHeaders.indexOf('開催回ID');
  const idxMail    = dbHeaders.indexOf('メールアドレス');
  const idxDate    = dbHeaders.indexOf('申込日時');

  const dbRowByKey = {};
  dbRows.forEach(function (r, i) {
    const k = [String(r[idxEdition] || ''), normalizeEmail_(r[idxMail]), dateKey_(r[idxDate])].join('|');
    if (!(k in dbRowByKey)) dbRowByKey[k] = i;
  });

  const setCell = function (i, name, value) {
    const c = dbHeaders.indexOf(name);
    if (c < 0) return false;
    dbSheet.getRange(i + 2, c + 1).setValue(value);
    dbRows[i][c] = value;
    return true;
  };
  const dbValue = function (i, name) {
    const c = dbHeaders.indexOf(name);
    return c >= 0 ? dbRows[i][c] : '';
  };
  const isBlank = function (v) { return v === '' || v === null || v === undefined; };

  const targets = ['座席番号', '合計金額', '入金確認', '入金日', 'スタッフメモ'];
  let updated = 0;
  let filled  = 0;

  srcRows.forEach(function (row) {
    const key = [
      edition.editionId,
      normalizeEmail_(read(row, 'メールアドレス')),
      dateKey_(read(row, '申込日時'))
    ].join('|');
    const i = dbRowByKey[key];
    if (i === undefined) return;

    targets.forEach(function (name) {
      const value = name === '入金日' ? formatCellDate_(read(row, name)) : read(row, name);
      if (!isBlank(value)) setCell(i, name, value);
    });

    // ステータス: 受付シートに書いてあればそれを使い、入金確認か入金日があれば「入金済」にする
    // （キャンセル・キャンセル待ちの行は入金済にしない）
    let status = String(read(row, STATUS_COLUMN) || '').trim();
    if (isPaidRow_(read, row) && status.indexOf('キャンセル') < 0) status = '入金済';
    if (status) setCell(i, STATUS_COLUMN, status);

    // 答えの穴埋め（データベースが空のときだけ）
    let didFill = false;
    ['menu', 'intro'].forEach(function (role) {
      const column = QUESTION_ROLES[role].dbColumn;
      if (!isBlank(dbValue(i, column))) return;
      const v = roleAnswerFromRow_(read, row, config, role);
      if (!isBlank(v) && setCell(i, column, v)) didFill = true;
    });
    if (isBlank(dbValue(i, DB_ANSWERS_COLUMN))) {
      const list = answersFromReceptionRow_(read, row, config);
      if (list.length && setCell(i, DB_ANSWERS_COLUMN, JSON.stringify(list))) didFill = true;
    }
    if (didFill) filled++;

    updated++;
  });

  // 出展者マスタの「最新出展メニュー名」なども数え直す
  if (filled) refreshExhibitorsFromApplications_(dbSs);

  console.log('同期完了: ' + updated + '件を更新しました（うち答えを埋めたもの ' + filled + '件）。');
  return { updated: updated, filled: filled };
}

/** 入金済みの行か（「入金確認」か「入金日」のどちらかに書いてあれば入金済みとみなす） */
function isPaidRow_(read, row) {
  return !!String(read(row, '入金確認') || '').trim() || !!formatCellDate_(read(row, '入金日'));
}

// ================================================================
// ユーティリティ
// ================================================================

function jsonOutput_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function safeParseJson_(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (e) { return fallback; }
}

function normalizeEmail_(email) {
  return String(email === null || email === undefined ? '' : email).trim().toLowerCase();
}

function padLeft_(num, width) {
  let s = String(num);
  while (s.length < width) s = '0' + s;
  return s;
}

/** 日付セルは Date オブジェクトで返ることがあるため文字列へ揃える */
function formatCellDate_(value) {
  if (value === null || value === undefined || value === '') return '';
  if (Object.prototype.toString.call(value) === '[object Date]') {
    return Utilities.formatDate(value, 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss');
  }
  return String(value).trim();
}

/**
 * 重複判定に使う日時キーを作ります。
 *
 * 同じ「2026/05/05 7:31:56」でも、シートに書き込むと日付型に変換されて
 * 「2026/05/05 07:31:56」として読み戻されることがあります。
 * ゼロ埋めを揃えないと、取り込みを再実行するたびに重複してしまうため、
 * 数字だけを取り出して同じ形に正規化します。
 */
function dateKey_(value) {
  const text = formatCellDate_(value);
  if (!text) return '';

  const m = text.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})(?:\D+(\d{1,2})\D+(\d{1,2})(?:\D+(\d{1,2}))?)?/);
  if (!m) return text;

  return m[1] + '/' + padLeft_(m[2], 2) + '/' + padLeft_(m[3], 2) + ' ' +
         padLeft_(m[4] || 0, 2) + ':' + padLeft_(m[5] || 0, 2) + ':' + padLeft_(m[6] || 0, 2);
}

function applyTemplate(template, vars) {
  let result = String(template || '');
  Object.keys(vars).forEach(function (key) {
    // 差し込み名は質問文をそのまま使うため、記号（（） ・ ? など）が
    // 正規表現として解釈されないようエスケープする
    const safeKey = String(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(
      new RegExp('\\{\\{' + safeKey + '\\}\\}', 'g'),
      vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
    );
  });
  return result;
}

function formatSnsLinks(snsJson) {
  if (!snsJson) return 'なし';
  if (typeof snsJson === 'string' && snsJson.indexOf('[') !== 0) return snsJson;
  try {
    const links = typeof snsJson === 'string' ? JSON.parse(snsJson) : snsJson;
    if (!Array.isArray(links) || !links.length) return 'なし';
    return links.map(function (l) { return l.type + ': ' + l.url; }).join('\n');
  } catch (e) {
    return String(snsJson) || 'なし';
  }
}

/** キャンセル待ちの方へのメール件名（管理画面で未設定のとき） */
function defaultWaitlistSubject() {
  return '【{{eventName}}】キャンセル待ちで受け付けました';
}

/** キャンセル待ちの方へのメール本文（管理画面で未設定のとき） */
function defaultWaitlistTemplate() {
  return [
    '{{name}} 様',
    '',
    'この度は「{{eventName}}」へのお申込みありがとうございます。',
    '',
    'お選びいただいた「{{boothName}}」は満枠のため、',
    'キャンセル待ちとして受け付けました。',
    '',
    '空きが出ましたら、事務局より順番にご連絡いたします。',
    'ご連絡があるまで、出展料のお振込みはお控えください。',
    '',
    '■ お申込み内容',
    'お名前: {{name}}',
    '出展名: {{exhibitorName}}',
    '出展ブース: {{boothName}}',
    '{{customAnswers}}',
    '受付日時: {{submittedAt}}',
    '',
    'ご不明な点はこのメールへ返信ください。',
    '',
    '{{eventName}} 運営事務局'
  ].join('\n');
}

function defaultConfirmationTemplate() {
  return [
    '{{name}} 様',
    '',
    'この度はお申込みいただきありがとうございます。',
    '以下の内容でお申込みを受け付けました。',
    '',
    '■ お申込み情報',
    'お名前: {{name}}',
    'メールアドレス: {{email}}',
    '出展ブース: {{boothName}}',
    '',
    '■ お支払い金額',
    '{{breakdown}}',
    '合計: ¥{{totalFee}}',
    '',
    'ご不明な点はこのメールへ返信ください。',
    '',
    '{{eventName}} 運営事務局'
  ].join('\n');
}

// ================================================================
// 動作テスト（手動実行）
// ================================================================

/** 受付シートに1行も書かずに、列の対応だけ確認します */
function testReceptionColumnMapping() {
  const config = getConfig();
  const sheet  = SpreadsheetApp.openById(config.spreadsheetId).getSheetByName(RECEPTION_SHEET_NAME);
  if (!sheet) throw new Error('受付シートが見つかりません: ' + RECEPTION_SHEET_NAME);

  const headerRow = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const dummy = buildTestParams_(config);
  const calc  = calculatePrice(dummy, config);
  const row   = mapRowToHeaders_(headerRow, buildFieldMap(dummy, calc, config));

  headerRow.forEach(function (h, i) {
    console.log((i + 1) + '列目 [' + (h || '(空欄)') + '] → ' + row[i]);
  });

  const plan = planReceptionHeaders_(headerRow, buildReceptionColumns_(config));
  plan.renamed.forEach(function (r) {
    console.log('次の申込で書き換える見出し: ' + r.from + ' → ' + r.to);
  });
  console.log(plan.added.length
    ? '次の申込で右端に追加される見出し: ' + plan.added.join(', ')
    : '足りない見出しはありません');
}

/** 受付シートへ1行テスト書き込みします（確認後、行を削除してください） */
function testDoPost() {
  const config = getConfig();
  const params = buildTestParams_(config);
  const calc   = calculatePrice(params, config);

  saveToReceptionSheet(params, calc, config);
  const db = saveToDatabase(params, calc, config);

  console.log('受付シートへ書き込みました。合計: ¥' + calc.totalFee);
  console.log('DB書き込み: ' + JSON.stringify(db));
  console.log('※ テスト行は手動で削除してください。');
}

function buildTestParams_(config) {
  const cq = {};
  (config.customQuestions || []).forEach(function (q) {
    cq[q.id] = 'テスト回答（' + q.label + '）';
  });

  return {
    name: 'テスト太郎',
    furigana: 'てすとたろう',
    email: 'test@example.com',
    phoneNumber: '090-0000-0000',
    postalCode: '100-0001',
    address: '東京都千代田区1-1',
    exhibitorName: 'テストサロン',
    category: (config.categories || [])[0] || '',
    boothId: (config.booths || [])[0] ? config.booths[0].id : 'booth_s',
    isEarlyBird: '0',
    extraStaff: '0',
    extraChairs: '0',
    usePower: '0',
    partyAttend: '欠席',
    partyCount: '0',
    secondaryPartyAttend: '欠席',
    secondaryPartyCount: '0',
    isMember: '0',
    agreeTerms: 'on',
    snsLinks: JSON.stringify([{ type: 'Instagram', url: 'https://instagram.com/test' }]),
    customAnswers: cq,
    notes: 'テスト送信',
    stampRallyPrize: 'ない',
    photoPermission: '可',
    lineUserId: '',
    lineDisplayName: '',
    profileImageUrl: '',
    submittedAt: Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss')
  };
}
