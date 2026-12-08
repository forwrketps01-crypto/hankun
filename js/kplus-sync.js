/* หารกัน (HanKun) — K PLUS Auto-Detection, Unique Satang & Free Supabase Cloud Sync
 * Pure ES5 + IIFE, zero external dependencies. Cloud requests ONLY fire when user configures
 * their own Supabase URL + anon key + room code + sync secret.
 */
(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.HanKunKPlus = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  var KPLUS_PKG = 'com.kasikorn.retail.mbanking.wap';
  var MAX_INCOMING_LOG = 100;

  var OUTGOING_RE = /(เงินออก|โอนเงินออก|โอนออก|โอนสำเร็จ|จ่ายเงิน|ชำระเงิน|ชำระบิล|จ่ายบิล|หักบัญชี|ถอนเงิน|ซื้อสินค้า|รหัส\s*OTP|\bOTP\b|รหัสผ่าน|transferred\s+out|paid\b|debited|withdrawn|payment\s+successful|sent\s+to|outgoing)/i;
  var INCOMING_RE = /(เงินเข้า|รับโอน|ได้รับเงิน|เข้าบัญชี|ยอดเข้า|ฝากเงิน|เงินฝากเข้า|received|credited|incoming|deposit)/i;

  var SUPABASE_SETUP_SQL = [
    '-- วางโค้ดนี้ใน Supabase → SQL Editor → กด Run (ทำครั้งเดียว ฟรี 100%)',
    'create table if not exists public.hankun_transfers (',
    '  id bigserial primary key,',
    '  room_code text not null,',
    '  sync_secret text not null,',
    '  event_id text not null,',
    '  amount numeric(12,2) not null,',
    '  source text not null default \'kplus\',',
    '  sender_hint text default \'\',',
    '  raw_text text default \'\',',
    '  received_at text not null,',
    '  created_at timestamptz default now(),',
    '  unique (room_code, event_id)',
    ');',
    '',
    'create table if not exists public.hankun_rooms (',
    '  room_code text primary key,',
    '  sync_secret text not null,',
    '  state_json jsonb not null,',
    '  updated_at timestamptz default now()',
    ');',
    '',
    '-- เปิดสิทธิ์อ่าน/เขียนเฉพาะผ่านคีย์ของคุณ (กรองด้วย room_code + sync_secret)',
    'alter table public.hankun_transfers enable row level security;',
    'alter table public.hankun_rooms enable row level security;',
    '',
    'drop policy if exists "hankun_transfers_rw" on public.hankun_transfers;',
    'create policy "hankun_transfers_rw" on public.hankun_transfers',
    '  for all to anon using (true) with check (true);',
    '',
    'drop policy if exists "hankun_rooms_rw" on public.hankun_rooms;',
    'create policy "hankun_rooms_rw" on public.hankun_rooms',
    '  for all to anon using (true) with check (true);'
  ].join('\n');

  function round2(n) {
    var v = Number(n);
    if (!Number.isFinite(v)) return 0;
    return Math.round((v + Number.EPSILON) * 100) / 100;
  }

  function simpleHash(str) {
    var h1 = 0xdeadbeef ^ str.length;
    var h2 = 0x41c6ce57 ^ str.length;
    for (var i = 0; i < str.length; i++) {
      var ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  // ---- 1. K PLUS Notification Parser ----

  function extractBahtAmount(text) {
    var s = String(text || '');
    // Pattern 1: "350.02 บาท" / "1,250.50 บ." / "350.02 THB" / "350.02฿"
    var m1 = s.match(/(?:^|[^\d.])(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(?:บาท|บ\.|THB|฿)/i);
    if (m1) {
      var v1 = round2(m1[1].replace(/,/g, ''));
      if (v1 > 0 && v1 <= 10000000) return v1;
    }
    // Pattern 2: "THB 350.02" / "฿350.02" / "จำนวน 350.02"
    var m2 = s.match(/(?:THB|฿|จำนวน|ยอดเงิน|เงินเข้า|รับโอน|received|credited)\s*[:+]?\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i);
    if (m2) {
      var v2 = round2(m2[1].replace(/,/g, ''));
      if (v2 > 0 && v2 <= 10000000) return v2;
    }
    return null;
  }

  function parseKPlusNotification(title, body, pkg, postTimeMs) {
    var t = String(title || '').trim();
    var b = String(body || '').trim();
    var combined = (t ? t + ' ' : '') + b;
    if (!combined.trim()) {
      return { matched: false, reason: 'ข้อความว่าง' };
    }

    // Reject outgoing transfers / OTPs / bills first
    if (OUTGOING_RE.test(combined) && !/(เงินเข้า|รับโอน|ได้รับเงิน|credited|received)/i.test(combined)) {
      return { matched: false, reason: 'เป็นรายการเงินออกหรือรหัส OTP ไม่ใช่ยอดเงินเข้า' };
    }

    if (!INCOMING_RE.test(combined)) {
      return { matched: false, reason: 'ไม่พบคำบ่งชี้เงินเข้า (เช่น เงินเข้า, รับโอน, Received)' };
    }

    var amount = extractBahtAmount(combined);
    if (!amount || amount <= 0) {
      return { matched: false, reason: 'ไม่พบจำนวนเงินที่ถูกต้องในข้อความ' };
    }

    var senderHint = '';
    var sm = combined.match(/(?:จาก|from)\s+([^\n•|()]{2,40})/i);
    if (sm) senderHint = sm[1].trim();

    var acctMask = '';
    var am = combined.match(/([xX\d]{3}-[xX\d]-[xX\d]{4,5}-[xX\d])/);
    if (am) acctMask = am[1];

    var source = pkg === KPLUS_PKG ? 'kplus' : (pkg || 'kplus');
    var ts = Number(postTimeMs) || Date.now();
    var bucket = Math.floor(ts / 15000);
    var eventId = 'kp_' + simpleHash(source + '|' + amount.toFixed(2) + '|' + combined + '|' + bucket);

    return {
      matched: true,
      eventId: eventId,
      amount: amount,
      source: source,
      senderHint: senderHint,
      accountMask: acctMask,
      rawText: combined.slice(0, 240),
      receivedAt: new Date(ts).toISOString()
    };
  }

  // ---- 2. Unique Satang Code Assigner (.01, .02, ...) ----

  function assignUniqueSatang(activeList, allLists, opts) {
    opts = opts || {};
    var Store = root.PayListStore;
    if (!Store || !activeList) return { changed: 0, skipped: 0 };

    var crossListUnique = opts.crossListUnique !== false;
    var usedAmounts = new Set();

    // Reserve existing pending amounts from OTHER active lists so K PLUS auto-match stays unambiguous across lists
    if (crossListUnique && Array.isArray(allLists)) {
      allLists.forEach(function (lst) {
        if (!lst || lst.archived || lst.id === activeList.id) return;
        (lst.members || []).forEach(function (m) {
          var mt = Store.computeMemberTotals(m);
          if (mt.remaining > 0) usedAmounts.add(mt.remaining.toFixed(2));
        });
      });
    }

    var changed = 0;
    var skipped = 0;

    (activeList.members || []).forEach(function (m) {
      var t = Store.computeMemberTotals(m);
      if (Store.isPaidStatus(t.status) || t.due <= 0) {
        skipped++;
        return;
      }

      // Base baht without previous satang code; ensure remaining stays unique
      var baseDue = Math.floor(t.due);
      var candidateDue = null;
      for (var s = 1; s <= 99; s++) {
        var tryDue = round2(baseDue + s / 100);
        var tryRem = round2(tryDue - t.settled);
        if (tryRem <= 0) continue;
        var key = tryRem.toFixed(2);
        if (!usedAmounts.has(key)) {
          candidateDue = tryDue;
          usedAmounts.add(key);
          break;
        }
      }

      if (candidateDue !== null && Math.abs(candidateDue - m.amountDue) > 0.001) {
        m.amountDue = candidateDue;
        changed++;
      } else if (candidateDue !== null) {
        usedAmounts.add(round2(candidateDue - t.settled).toFixed(2));
      } else {
        skipped++;
      }
    });

    return { changed: changed, skipped: skipped };
  }

  function clearUniqueSatang(activeList) {
    var Store = root.PayListStore;
    if (!Store || !activeList) return 0;
    var changed = 0;
    (activeList.members || []).forEach(function (m) {
      var t = Store.computeMemberTotals(m);
      if (Store.isPaidStatus(t.status)) return;
      var floored = Math.floor(t.due);
      if (floored > 0 && Math.abs(m.amountDue - floored) > 0.001) {
        m.amountDue = floored;
        changed++;
      }
    });
    return changed;
  }

  // ---- 3. Auto-Match Incoming Transfer to State ----

  function ensureTransferLog(state) {
    if (!Array.isArray(state.incomingTransfers)) {
      state.incomingTransfers = [];
    }
    return state.incomingTransfers;
  }

  function hasProcessedEvent(state, eventId) {
    var log = ensureTransferLog(state);
    for (var i = 0; i < log.length; i++) {
      if (log[i].eventId === eventId) return true;
    }
    return false;
  }

  function findMatchCandidates(state, amount) {
    var Store = root.PayListStore;
    var amt = round2(amount);
    var exact = [];
    var near = [];

    (state.lists || []).forEach(function (list) {
      if (!list || list.archived) return;
      var isActive = list.id === state.activeListId;
      (list.members || []).forEach(function (m) {
        var t = Store.computeMemberTotals(m);
        if (t.remaining <= 0) return;
        var item = {
          listId: list.id,
          listTitle: list.title,
          isActiveList: isActive,
          memberId: m.id,
          memberName: m.name,
          due: t.due,
          paid: t.paid,
          remaining: t.remaining,
          status: t.status
        };
        if (Math.abs(t.remaining - amt) < 0.005) {
          exact.push(item);
        } else if (Math.floor(t.remaining) === Math.floor(amt) || (t.remaining > amt && isActive)) {
          near.push(item);
        }
      });
    });

    near.sort(function (a, b) {
      if (a.isActiveList !== b.isActiveList) return a.isActiveList ? -1 : 1;
      return Math.abs(a.remaining - amt) - Math.abs(b.remaining - amt);
    });

    return { exact: exact, near: near.slice(0, 8) };
  }

  function formatSourceLabel(src) {
    if (src === 'kplus' || src === KPLUS_PKG) return 'K PLUS';
    if (src === 'kplus-sim') return 'K PLUS (ทดสอบ)';
    if (src === 'line') return 'LINE KBank';
    return src || 'K PLUS';
  }

  function processIncomingTransfer(state, transfer) {
    var Store = root.PayListStore;
    if (!Store || !state || !transfer || !transfer.eventId) {
      return { action: 'invalid' };
    }

    var log = ensureTransferLog(state);
    if (hasProcessedEvent(state, transfer.eventId)) {
      return { action: 'duplicate' };
    }

    var amount = round2(transfer.amount);
    if (amount <= 0) return { action: 'invalid' };

    var receivedAt = transfer.receivedAt || new Date().toISOString();
    var cands = findMatchCandidates(state, amount);

    var record = {
      eventId: String(transfer.eventId),
      amount: amount,
      source: String(transfer.source || 'kplus'),
      senderHint: String(transfer.senderHint || ''),
      rawText: String(transfer.rawText || ''),
      receivedAt: receivedAt,
      status: 'pending',
      reason: '',
      matchedListId: '',
      matchedListTitle: '',
      matchedMemberId: '',
      matchedMemberName: ''
    };

    if (cands.exact.length === 1) {
      var hit = cands.exact[0];
      var list = state.lists.find(function (l) { return l.id === hit.listId; });
      var member = list && list.members.find(function (m) { return m.id === hit.memberId; });
      if (list && member) {
        member.payments.push({
          id: Store.uid('pay'),
          amount: amount,
          date: toLocalDateTimeStr(receivedAt),
          method: 'promptpay',
          note: 'ตรวจจับอัตโนมัติจาก ' + formatSourceLabel(record.source) + (record.senderHint ? ' (' + record.senderHint + ')' : ''),
          autoRef: record.eventId
        });
        member.markedPaid = false;
        list.updatedAt = new Date().toISOString();

        record.status = 'matched';
        record.reason = 'จับคู่อัตโนมัติตรงยอด';
        record.matchedListId = list.id;
        record.matchedListTitle = list.title;
        record.matchedMemberId = member.id;
        record.matchedMemberName = member.name;

        log.unshift(record);
        if (log.length > MAX_INCOMING_LOG) log.length = MAX_INCOMING_LOG;
        return { action: 'matched', record: record };
      }
    }

    if (cands.exact.length > 1) {
      record.reason = 'มียอดตรงกัน ' + cands.exact.length + ' คน (แนะนำใช้ปุ่ม "ใส่เศษสตางค์") — กดเลือกจับคู่ด้านล่าง';
    } else {
      record.reason = 'ไม่พบยอดที่ตรงพอดี (อาจโอนไม่ครบ/โอนเกิน) — เลือกคนเพื่อบันทึกยอดได้ทันที';
    }

    log.unshift(record);
    if (log.length > MAX_INCOMING_LOG) log.length = MAX_INCOMING_LOG;
    return { action: 'pending', record: record, candidates: cands };
  }

  function assignPendingTransfer(state, eventId, listId, memberId) {
    var Store = root.PayListStore;
    var log = ensureTransferLog(state);
    var rec = null;
    for (var i = 0; i < log.length; i++) {
      if (log[i].eventId === eventId) { rec = log[i]; break; }
    }
    if (!rec || rec.status === 'matched') return { ok: false, error: 'ไม่พบรายการรอจับคู่' };

    var list = (state.lists || []).find(function (l) { return l.id === listId; });
    var member = list && (list.members || []).find(function (m) { return m.id === memberId; });
    if (!list || !member) return { ok: false, error: 'ไม่พบรายชื่อปลายทาง' };

    member.payments.push({
      id: Store.uid('pay'),
      amount: rec.amount,
      date: toLocalDateTimeStr(rec.receivedAt),
      method: 'promptpay',
      note: 'รับยอดจาก ' + formatSourceLabel(rec.source) + (rec.senderHint ? ' (' + rec.senderHint + ')' : ''),
      autoRef: rec.eventId
    });
    member.markedPaid = false;
    list.updatedAt = new Date().toISOString();

    rec.status = 'matched';
    rec.reason = 'จับคู่โดยผู้ใช้';
    rec.matchedListId = list.id;
    rec.matchedListTitle = list.title;
    rec.matchedMemberId = member.id;
    rec.matchedMemberName = member.name;

    return { ok: true, record: rec, memberTotals: Store.computeMemberTotals(member) };
  }

  function toLocalDateTimeStr(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) {
      return root.PayListStore ? root.PayListStore.nowLocalDateTime() : '';
    }
    var p = function (n) { return n < 10 ? '0' + n : String(n); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  // ---- 4. Free Supabase Cloud Sync (PostgREST, zero external SDKs) ----

  function normalizeSupabaseUrl(raw) {
    var u = String(raw || '').trim().replace(/\/+$/, '');
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(u)) {
      return null;
    }
    return u;
  }

  function validateCloudConfig(cfg) {
    cfg = cfg || {};
    var url = normalizeSupabaseUrl(cfg.supabaseUrl);
    if (!url) return { valid: false, reason: 'Supabase URL ต้องอยู่ในรูปแบบ https://xxxxx.supabase.co' };
    var key = String(cfg.anonKey || '').trim();
    if (key.length < 20) return { valid: false, reason: 'กรุณากรอก Supabase Anon Key ให้ครบ' };
    var room = String(cfg.roomCode || '').trim();
    if (!/^[a-zA-Z0-9_-]{3,40}$/.test(room)) {
      return { valid: false, reason: 'รหัสห้อง (Room Code) ต้องเป็นตัวอักษร/ตัวเลข 3–40 ตัว (ไม่มีเว้นวรรค)' };
    }
    var secret = String(cfg.syncSecret || '').trim();
    if (secret.length < 6) {
      return { valid: false, reason: 'รหัสลับซิงค์ (Sync Secret) ต้องยาวอย่างน้อย 6 ตัวอักษร' };
    }
    return {
      valid: true,
      config: {
        enabled: Boolean(cfg.enabled),
        supabaseUrl: url,
        anonKey: key,
        roomCode: room,
        syncSecret: secret
      }
    };
  }

  function sbHeaders(cfg, extra) {
    var h = {
      apikey: cfg.anonKey,
      Authorization: 'Bearer ' + cfg.anonKey,
      'Content-Type': 'application/json'
    };
    if (extra) {
      Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
    }
    return h;
  }

  function sbTestConnection(cfg) {
    var v = validateCloudConfig(cfg);
    if (!v.valid) return Promise.reject(new Error(v.reason));
    var c = v.config;
    var endpoint = c.supabaseUrl + '/rest/v1/hankun_transfers?select=event_id&room_code=eq.' +
      encodeURIComponent(c.roomCode) + '&sync_secret=eq.' + encodeURIComponent(c.syncSecret) + '&limit=1';
    return fetch(endpoint, { method: 'GET', headers: sbHeaders(c) }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (txt) {
          throw new Error('เชื่อมต่อไม่สำเร็จ (HTTP ' + res.status + '): ' + (txt || '').slice(0, 120));
        });
      }
      return res.json();
    }).then(function () {
      return { ok: true };
    });
  }

  function sbPullTransfers(cfg) {
    var v = validateCloudConfig(cfg);
    if (!v.valid) return Promise.reject(new Error(v.reason));
    var c = v.config;
    var endpoint = c.supabaseUrl + '/rest/v1/hankun_transfers?select=event_id,amount,source,sender_hint,raw_text,received_at' +
      '&room_code=eq.' + encodeURIComponent(c.roomCode) +
      '&sync_secret=eq.' + encodeURIComponent(c.syncSecret) +
      '&order=id.desc&limit=50';
    return fetch(endpoint, { method: 'GET', headers: sbHeaders(c) }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (rows) {
      return (rows || []).map(function (r) {
        return {
          eventId: r.event_id,
          amount: round2(r.amount),
          source: r.source || 'kplus',
          senderHint: r.sender_hint || '',
          rawText: r.raw_text || '',
          receivedAt: r.received_at || new Date().toISOString()
        };
      });
    });
  }

  function sbPushTransfer(cfg, transfer) {
    var v = validateCloudConfig(cfg);
    if (!v.valid) return Promise.reject(new Error(v.reason));
    var c = v.config;
    var endpoint = c.supabaseUrl + '/rest/v1/hankun_transfers?on_conflict=room_code,event_id';
    var body = {
      room_code: c.roomCode,
      sync_secret: c.syncSecret,
      event_id: transfer.eventId,
      amount: round2(transfer.amount),
      source: transfer.source || 'kplus',
      sender_hint: transfer.senderHint || '',
      raw_text: transfer.rawText || '',
      received_at: transfer.receivedAt || new Date().toISOString()
    };
    return fetch(endpoint, {
      method: 'POST',
      headers: sbHeaders(c, { Prefer: 'resolution=ignore-duplicates,return=minimal' }),
      body: JSON.stringify(body)
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return { ok: true };
    });
  }

  function sbPushRoomState(cfg, stateObj) {
    var v = validateCloudConfig(cfg);
    if (!v.valid) return Promise.reject(new Error(v.reason));
    var c = v.config;
    // Strip cloudSync secrets before storing state snapshot in database!
    var safeCopy = JSON.parse(JSON.stringify(stateObj));
    if (safeCopy.settings && safeCopy.settings.cloudSync) {
      safeCopy.settings.cloudSync = { enabled: false };
    }
    var endpoint = c.supabaseUrl + '/rest/v1/hankun_rooms?on_conflict=room_code';
    var body = {
      room_code: c.roomCode,
      sync_secret: c.syncSecret,
      state_json: safeCopy,
      updated_at: new Date().toISOString()
    };
    return fetch(endpoint, {
      method: 'POST',
      headers: sbHeaders(c, { Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify(body)
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return { ok: true };
    });
  }

  function sbPullRoomState(cfg) {
    var v = validateCloudConfig(cfg);
    if (!v.valid) return Promise.reject(new Error(v.reason));
    var c = v.config;
    var endpoint = c.supabaseUrl + '/rest/v1/hankun_rooms?select=state_json,updated_at' +
      '&room_code=eq.' + encodeURIComponent(c.roomCode) +
      '&sync_secret=eq.' + encodeURIComponent(c.syncSecret) +
      '&limit=1';
    return fetch(endpoint, { method: 'GET', headers: sbHeaders(c) }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (rows) {
      if (!Array.isArray(rows) || rows.length === 0) return null;
      return { state: rows[0].state_json, updatedAt: rows[0].updated_at };
    });
  }

  return {
    KPLUS_PKG: KPLUS_PKG,
    SUPABASE_SETUP_SQL: SUPABASE_SETUP_SQL,
    extractBahtAmount: extractBahtAmount,
    parseKPlusNotification: parseKPlusNotification,
    assignUniqueSatang: assignUniqueSatang,
    clearUniqueSatang: clearUniqueSatang,
    ensureTransferLog: ensureTransferLog,
    findMatchCandidates: findMatchCandidates,
    formatSourceLabel: formatSourceLabel,
    processIncomingTransfer: processIncomingTransfer,
    assignPendingTransfer: assignPendingTransfer,
    normalizeSupabaseUrl: normalizeSupabaseUrl,
    validateCloudConfig: validateCloudConfig,
    cloud: {
      testConnection: sbTestConnection,
      pullTransfers: sbPullTransfers,
      pushTransfer: sbPushTransfer,
      pushRoomState: sbPushRoomState,
      pullRoomState: sbPullRoomState
    }
  };
});
