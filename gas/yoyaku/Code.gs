/**
 * 西岡行政書士事務所 予約受付（Google Apps Script）
 *
 * 役割
 *  - 予約ページ（https://nishioka-gyosei.github.io/yoyaku.html）から呼ばれる窓口
 *  - Googleカレンダーの予定を見て、空いている時間だけを返す
 *  - 予約が入ったら、カレンダーに予定を作り、所長のLINEとメールに知らせる
 *
 * 秘密の値（LINEのトークンなど）はこのファイルに書かず、
 * 「プロジェクトの設定 → スクリプト プロパティ」に入れる。
 *   LINE_CHANNEL_ACCESS_TOKEN … LINE公式アカウント（Messaging API）のチャネルアクセストークン（長期）
 *   LINE_TO_USER_ID          … 通知を受け取る所長のLINEユーザーID（Uから始まる33文字）
 *   NOTIFY_EMAIL             … 予約の知らせを受け取るメールアドレス（空ならカレンダーの持ち主）
 */

/* ===== ここから下の数字は、自由に変えてよい設定 ===== */
var CONFIG = {
  CALENDAR_ID: 'primary',            // 予約を入れるカレンダー（primary = いつものカレンダー）
  BUSY_CALENDAR_IDS: ['primary'],    // 空き時間を調べるカレンダー（複数可）
  TIMEZONE: 'Asia/Tokyo',
  SLOT_MINUTES: 60,                  // 1回の相談の長さ（分）
  BUFFER_MINUTES: 30,                // 所長の予定（外出など）の前後に空ける時間。予約どうしは続けて入れられる
  MIN_LEAD_HOURS: 3,                 // 今から何時間後以降を予約できるか
  MAX_DAYS_AHEAD: 30,                // 何日先まで予約できるか
  // 受付時間（0=日曜 … 6=土曜）。[開始, 終了] の時刻。空の配列はその曜日は受付なし。
  HOURS: {
    0: [],                           // 日曜
    1: [['09:00', '18:00']],         // 月曜
    2: [['09:00', '18:00']],
    3: [['09:00', '18:00']],
    4: [['09:00', '18:00']],
    5: [['09:00', '18:00']],         // 金曜
    6: [['09:00', '18:00']]          // 土曜
  },
  CLOSE_ON_HOLIDAYS: true,           // 祝日は受付しない
  HOLIDAY_CALENDAR_ID: 'ja.japanese#holiday@group.v.calendar.google.com',
  // 終日の予定は、タイトルにこの言葉があるときだけ「その日は受付なし」にする
  ALLDAY_BLOCK_WORDS: ['休み', '休業', '不在', '終日', '出張'],
  // 時間のある予定でも、タイトルにこの言葉があれば空きとして扱う（メモ代わりの予定など）
  IGNORE_WORDS: ['#予約可'],
  EVENT_COLOR: CalendarApp.EventColor.YELLOW,  // 予約の予定の色
  METHODS: ['事務所に来所', 'お電話', 'オンライン（Zoom・Google Meet）', '出張（ご指定の場所）'],
  OFFICE_NAME: '西岡行政書士事務所',
  OFFICE_TEL: '090-8068-8527',
  OFFICE_ADDRESS: '広島市中区大手町4-6-22'
};
/* ===== 設定ここまで ===== */

function doGet(e) {
  var p = (e && e.parameter) || {};
  try {
    if (p.action === 'slots') return json_(getSlots_());
    if (p.action === 'ping') return json_({ ok: true });
    return json_({ ok: false, error: 'unknown_action' });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: 'server_error' });
  }
}

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (body.action === 'book') return json_(book_(body));
    return json_({ ok: false, error: 'unknown_action' });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: 'server_error' });
  }
}

/* ---------- 空き時間 ---------- */

function getSlots_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('slots_v1');
  if (hit) return JSON.parse(hit);

  var now = new Date();
  var from = startOfDay_(now);
  var to = new Date(from.getTime() + (CONFIG.MAX_DAYS_AHEAD + 1) * 86400000);
  var busy = collectBusy_(from, to);
  var holidays = CONFIG.CLOSE_ON_HOLIDAYS ? collectHolidays_(from, to) : {};
  var earliest = new Date(now.getTime() + CONFIG.MIN_LEAD_HOURS * 3600000);

  var days = [];
  for (var d = 0; d <= CONFIG.MAX_DAYS_AHEAD; d++) {
    var day = new Date(from.getTime() + d * 86400000);
    var key = ymd_(day);
    var dow = Number(Utilities.formatDate(day, CONFIG.TIMEZONE, 'u')) % 7; // 1=月 … 7=日 → 0=日
    var entry = { date: key, dow: dow, holiday: holidays[key] || '', slots: [] };
    if (!holidays[key] && !busy.blockedDays[key]) {
      (CONFIG.HOURS[dow] || []).forEach(function (range) {
        var s = atTime_(key, range[0]), end = atTime_(key, range[1]);
        for (var t = s.getTime(); t + CONFIG.SLOT_MINUTES * 60000 <= end.getTime(); t += CONFIG.SLOT_MINUTES * 60000) {
          var st = new Date(t), en = new Date(t + CONFIG.SLOT_MINUTES * 60000);
          if (st < earliest) continue;
          if (overlaps_(st, en, busy.ranges)) continue;
          entry.slots.push(Utilities.formatDate(st, CONFIG.TIMEZONE, 'HH:mm'));
        }
      });
    }
    days.push(entry);
  }
  var result = { ok: true, slotMinutes: CONFIG.SLOT_MINUTES, methods: CONFIG.METHODS, days: days, generatedAt: now.toISOString() };
  cache.put('slots_v1', JSON.stringify(result), 60); // 1分だけ使い回す
  return result;
}

function collectBusy_(from, to) {
  var ranges = [], blockedDays = {};
  CONFIG.BUSY_CALENDAR_IDS.forEach(function (id) {
    var cal = id === 'primary' ? CalendarApp.getDefaultCalendar() : CalendarApp.getCalendarById(id);
    if (!cal) return;
    cal.getEvents(from, to).forEach(function (ev) {
      var title = ev.getTitle() || '';
      if (CONFIG.IGNORE_WORDS.some(function (w) { return title.indexOf(w) >= 0; })) return;
      if (ev.isAllDayEvent()) {
        if (CONFIG.ALLDAY_BLOCK_WORDS.some(function (w) { return title.indexOf(w) >= 0; })) {
          for (var t = ev.getStartTime().getTime(); t < ev.getEndTime().getTime(); t += 86400000) blockedDays[ymd_(new Date(t))] = true;
        }
        return;
      }
      if (ev.getTransparency && String(ev.getTransparency()) === 'TRANSPARENT') return; // 「予定なし」にしたもの
      var isBooking = title.indexOf('【予約】') === 0;
      ranges.push([ev.getStartTime().getTime(), ev.getEndTime().getTime(), isBooking ? 0 : CONFIG.BUFFER_MINUTES]);
    });
  });
  return { ranges: ranges, blockedDays: blockedDays };
}

function collectHolidays_(from, to) {
  var out = {};
  var cal = CalendarApp.getCalendarById(CONFIG.HOLIDAY_CALENDAR_ID);
  if (!cal) return out;
  cal.getEvents(from, to).forEach(function (ev) { out[ymd_(ev.getStartTime())] = ev.getTitle(); });
  return out;
}

function overlaps_(st, en, ranges) {
  for (var i = 0; i < ranges.length; i++) {
    var b = ranges[i][2] * 60000;
    if (ranges[i][0] - b < en.getTime() && ranges[i][1] + b > st.getTime()) return true;
  }
  return false;
}

/* ---------- 予約 ---------- */

function book_(b) {
  // いたずら対策：人には見えない欄に入力があれば受け付けない
  if (b.website) return { ok: true };
  var name = clean_(b.name, 40), tel = clean_(b.tel, 20), email = clean_(b.email, 80);
  var method = clean_(b.method, 40), topic = clean_(b.topic, 40), memo = clean_(b.memo, 600), place = clean_(b.place, 120);
  var date = clean_(b.date, 10), time = clean_(b.time, 5);
  if (!name || !tel || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return { ok: false, error: 'invalid' };
  if (CONFIG.METHODS.indexOf(method) < 0) return { ok: false, error: 'invalid' };
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: 'invalid_email' };

  // 同じ電話番号からの連続送信を防ぐ
  var cache = CacheService.getScriptCache();
  var rateKey = 'rate_' + tel.replace(/\D/g, '');
  if (cache.get(rateKey)) return { ok: false, error: 'too_many' };

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return { ok: false, error: 'busy' };
  try {
    cache.remove('slots_v1');
    var slots = getSlots_();
    var day = slots.days.filter(function (d) { return d.date === date; })[0];
    if (!day || day.slots.indexOf(time) < 0) return { ok: false, error: 'taken' };

    var start = atTime_(date, time), end = new Date(start.getTime() + CONFIG.SLOT_MINUTES * 60000);
    var cal = CONFIG.CALENDAR_ID === 'primary' ? CalendarApp.getDefaultCalendar() : CalendarApp.getCalendarById(CONFIG.CALENDAR_ID);
    var desc = [
      '【無料相談のご予約（予約ページから）】',
      'お名前：' + name,
      '電話：' + tel,
      'メール：' + (email || '（なし）'),
      '相談方法：' + method + (place ? '（' + place + '）' : ''),
      'ご相談の分野：' + (topic || '（未選択）'),
      'ご相談の内容：',
      memo || '（なし）'
    ].join('\n');
    var ev = cal.createEvent('【予約】' + name + '様（' + shortMethod_(method) + '）', start, end, { description: desc, location: method === CONFIG.METHODS[0] ? CONFIG.OFFICE_ADDRESS : (place || '') });
    try { ev.setColor(CONFIG.EVENT_COLOR); } catch (e) {}
    try { ev.addPopupReminder(60); } catch (e) {}
    cache.put(rateKey, '1', 120);
    cache.remove('slots_v1');

    var when = Utilities.formatDate(start, CONFIG.TIMEZONE, 'M月d日') + '（' + '日月火水木金土'.charAt(day.dow) + '）' + time + '〜' + Utilities.formatDate(end, CONFIG.TIMEZONE, 'HH:mm');
    notifyOwner_(when, name, tel, email, method, place, topic, memo);
    if (email) mailCustomer_(email, name, when, method, place);
    return { ok: true, when: when };
  } finally {
    lock.releaseLock();
  }
}

function notifyOwner_(when, name, tel, email, method, place, topic, memo) {
  var text = '新しい予約が入りました\n' + when + '\n' + name + '様\n電話：' + tel + '\n' + method + (place ? '（' + place + '）' : '') +
    '\n分野：' + (topic || '未選択') + (memo ? '\n内容：' + memo.slice(0, 200) : '');
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('LINE_CHANNEL_ACCESS_TOKEN'), to = props.getProperty('LINE_TO_USER_ID');
  if (token && to) {
    try {
      UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + token },
        payload: JSON.stringify({ to: to, messages: [{ type: 'text', text: text }] })
      });
    } catch (e) { console.error('LINE通知に失敗', e); }
  }
  var mail = props.getProperty('NOTIFY_EMAIL') || Session.getEffectiveUser().getEmail();
  try { MailApp.sendEmail(mail, '【予約】' + when + ' ' + name + '様', text + (email ? '\nメール：' + email : '')); } catch (e) { console.error('メール通知に失敗', e); }
}

function mailCustomer_(email, name, when, method, place) {
  var body = name + ' 様\n\n' + CONFIG.OFFICE_NAME + 'です。無料相談のご予約をお受けしました。\n\n' +
    '日時：' + when + '\n相談方法：' + method + (place ? '（' + place + '）' : '') + '\n' +
    (method === CONFIG.METHODS[0] ? '場所：' + CONFIG.OFFICE_ADDRESS + '\n' : '') +
    (method.indexOf('オンライン') === 0 ? '接続先のURLは、前日までにお送りします。\n' : '') +
    (method === CONFIG.METHODS[1] ? '当日のお時間に、こちらからお電話します。\n' : '') +
    '\n日時の変更・取り消しは、お電話（' + CONFIG.OFFICE_TEL + '）か公式LINE（https://lin.ee/UKhZQbE）でご連絡ください。\n\n' +
    CONFIG.OFFICE_NAME + '\n行政書士 西岡祐也\n' + CONFIG.OFFICE_ADDRESS + '\nTEL ' + CONFIG.OFFICE_TEL + '\n';
  try { MailApp.sendEmail(email, '【' + CONFIG.OFFICE_NAME + '】ご予約の確認（' + when + '）', body, { name: CONFIG.OFFICE_NAME }); } catch (e) { console.error('確認メールに失敗', e); }
}

/* ---------- 小さな道具 ---------- */

function json_(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }
function clean_(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max); }
function ymd_(d) { return Utilities.formatDate(d, CONFIG.TIMEZONE, 'yyyy-MM-dd'); }
function startOfDay_(d) { return atTime_(ymd_(d), '00:00'); }
function atTime_(ymd, hm) { return Utilities.parseDate(ymd + ' ' + hm, CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm'); }
function shortMethod_(m) { return m.replace(/（.*$/, '').replace('事務所に', ''); }

/* ---------- 設定の確認用（エディタで実行する） ---------- */

/** 空き時間が正しく出るか、エディタの「実行」で確かめる */
function testSlots() {
  CacheService.getScriptCache().remove('slots_v1');
  var r = getSlots_();
  r.days.slice(0, 7).forEach(function (d) { console.log(d.date, d.holiday, d.slots.join(' ')); });
}

/** LINEに試しの通知を送る（トークンとユーザーIDを入れたあとに実行） */
function testLine() {
  notifyOwner_('（テスト）', 'テスト', '000-0000-0000', '', CONFIG.METHODS[1], '', 'テスト', 'LINE通知のテストです');
}
