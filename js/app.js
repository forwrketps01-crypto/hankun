/* หารกัน (HanKun) — Main Application Controller
 * Pure vanilla JS, zero external dependencies, works offline over file://
 */
(function () {
  'use strict';

  var Store = window.PayListStore;
  var PromptPay = window.PayListPromptPay;
  var QR = window.PayListQR;
  var KPlus = window.HanKunKPlus;

  var $ = function (id) { return document.getElementById(id); };

  // App state
  var state = Store.loadState();

  // Ephemeral UI state
  var ui = {
    listSearch: '',
    memberFilter: 'all',
    memberSearch: '',
    memberSort: 'order',
    selectedIds: new Set(),
    activeMemberId: null,
    activeMemberTab: 'pay',
    quickShortMemberId: null,
    quickSlipMemberId: null,
    crossDebtFilter: 'all',
    crossDebtSearch: '',
    activeKPlusTab: 'inbox',
    kplusPollTimer: null,
    kplusSyncInFlight: false,
    kplusLastSyncOk: null,
    kplusLastSyncMsg: '',
    qrContext: { memberId: null, personName: '', listTitle: '' },
    lightbox: { memberId: null, slips: [], index: 0 },
    slipCache: new Map(), // slipId -> dataUrl
    confirmResolver: null
  };

  // ---- Helpers ----

  function getActiveList() {
    if (!state.activeListId) return null;
    for (var i = 0; i < state.lists.length; i++) {
      if (state.lists[i].id === state.activeListId) return state.lists[i];
    }
    return null;
  }

  function findMember(list, memberId) {
    if (!list) return null;
    for (var i = 0; i < list.members.length; i++) {
      if (list.members[i].id === memberId) return list.members[i];
    }
    return null;
  }

  function persist(touchList) {
    if (touchList) {
      var list = getActiveList();
      if (list) list.updatedAt = new Date().toISOString();
    }
    Store.saveState(state);
  }

  function snapshotState() {
    return JSON.parse(JSON.stringify(state));
  }

  function restoreSnapshot(snap, slipRecords) {
    state = snap;
    ui.selectedIds.clear();
    Store.saveState(state);
    if (Array.isArray(slipRecords) && slipRecords.length > 0) {
      Promise.all(slipRecords.map(function (r) {
        ui.slipCache.set(r.id, r.dataUrl);
        return Store.slips.put(r);
      })).then(renderAll);
    } else {
      renderAll();
    }
  }

  function getAndroidBridge() {
    return (typeof window !== 'undefined' && window.AndroidBridge) ? window.AndroidBridge : null;
  }

  function copyText(text) {
    var bridge = getAndroidBridge();
    if (bridge && typeof bridge.copyText === 'function') {
      try {
        if (bridge.copyText(String(text || ''))) return Promise.resolve();
      } catch (e) { /* fall through */ }
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).catch(function () {
        return fallbackCopyText(text);
      });
    }
    return Promise.resolve(fallbackCopyText(text));
  }

  function fallbackCopyText(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch (e) {
      document.body.removeChild(ta);
      throw e;
    }
    document.body.removeChild(ta);
  }

  function blobToDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(new Error('ไม่สามารถแปลงไฟล์ได้')); };
      reader.readAsDataURL(blob);
    });
  }

  function downloadBlob(content, filename, mime, successMsg) {
    var blob = content instanceof Blob ? content : new Blob([content], { type: mime });
    var bridge = getAndroidBridge();
    if (bridge && typeof bridge.saveFile === 'function') {
      return blobToDataUrl(blob).then(function (dataUrl) {
        var raw = bridge.saveFile(filename, mime || blob.type || 'application/octet-stream', dataUrl);
        var res = JSON.parse(raw || '{}');
        if (res.ok) {
          showToast('บันทึกไว้ที่ ' + (res.location || 'Downloads') + ' แล้ว');
          return true;
        }
        showToast(res.error || 'ไม่สามารถบันทึกไฟล์ได้', { error: true });
        return false;
      }).catch(function (err) {
        showToast(err && err.message ? err.message : 'ไม่สามารถบันทึกไฟล์ได้', { error: true });
        return false;
      });
    }
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 2500);
    if (successMsg) showToast(successMsg);
    return Promise.resolve(true);
  }

  function safeFilename(str) {
    return String(str || 'export')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 60);
  }

  // ---- Toast Notifications ----

  function showToast(message, opts) {
    opts = opts || {};
    var stack = $('toastStack');
    var el = document.createElement('div');
    el.className = 'toast' + (opts.error ? ' toast-error' : '');

    var span = document.createElement('span');
    span.textContent = message;
    el.appendChild(span);

    var dismissed = false;
    var timer = null;

    function remove() {
      if (dismissed) return;
      dismissed = true;
      clearTimeout(timer);
      el.remove();
      if (typeof opts.onExpire === 'function') {
        opts.onExpire();
      }
    }

    if (typeof opts.onUndo === 'function') {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-undo';
      btn.innerHTML = '<svg class="ic" style="width:13px;height:13px"><use href="#i-undo"/></svg>เลิกทำ';
      btn.addEventListener('click', function () {
        if (dismissed) return;
        dismissed = true;
        clearTimeout(timer);
        el.remove();
        opts.onUndo();
        showToast('ยกเลิกการเปลี่ยนแปลงแล้ว');
      });
      el.appendChild(btn);
    }

    stack.appendChild(el);
    var duration = opts.duration || (opts.onUndo ? 6000 : 2800);
    timer = setTimeout(remove, duration);
  }

  // ---- Modal helpers ----

  function openModal(id) {
    var el = $(id);
    if (!el) return;
    el.hidden = false;
    document.body.style.overflow = 'hidden';
    var focusTarget = el.querySelector('input:not([type="hidden"]):not([disabled]), textarea, select');
    if (focusTarget) {
      setTimeout(function () { focusTarget.focus(); }, 30);
    }
  }

  function closeModal(id) {
    var el = $(id);
    if (!el) return;
    el.hidden = true;
    if (id === 'modalMember') {
      ui.activeMemberId = null;
    }
    var anyOpen = document.querySelector('.modal-backdrop:not([hidden]), .lightbox:not([hidden])');
    if (!anyOpen) {
      document.body.style.overflow = '';
    }
  }

  function showConfirm(options) {
    options = options || {};
    $('confirmTitle').textContent = options.title || 'ยืนยันการทำรายการ';
    var msgEl = $('confirmMessage');
    msgEl.textContent = options.message || '';

    var oldInput = $('confirmPromptWrap');
    if (oldInput) oldInput.remove();

    var promptInput = null;
    if (options.promptNumber) {
      var wrap = document.createElement('div');
      wrap.id = 'confirmPromptWrap';
      wrap.className = 'field';
      wrap.style.marginTop = '10px';
      wrap.innerHTML =
        '<label for="confirmPromptInput">' + Store.escapeHtml(options.promptLabel || 'ระบุตัวเลข') + '</label>' +
        '<input type="number" id="confirmPromptInput" min="0" step="0.01" inputmode="decimal" value="' +
        Store.escapeHtml(options.defaultValue !== undefined ? options.defaultValue : '') + '">';
      msgEl.after(wrap);
      promptInput = $('confirmPromptInput');
    }

    var okBtn = $('btnConfirmOk');
    okBtn.textContent = options.okText || 'ยืนยัน';
    okBtn.className = 'btn ' + (options.okClass || 'btn-danger');

    openModal('modalConfirm');
    if (promptInput) {
      setTimeout(function () { promptInput.focus(); promptInput.select(); }, 40);
    }

    return new Promise(function (resolve) {
      ui.confirmResolver = function (accepted) {
        ui.confirmResolver = null;
        closeModal('modalConfirm');
        if (!accepted) {
          resolve(options.promptNumber ? null : false);
          return;
        }
        if (options.promptNumber) {
          var v = Number(promptInput.value);
          resolve(Number.isFinite(v) && v >= 0 ? Store.round2(v) : null);
        } else {
          resolve(true);
        }
      };
    });
  }

  // ---- Theme & Sidebar drawer ----

  function applyTheme(theme) {
    var t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
    var iconUse = $('themeIcon').querySelector('use');
    if (iconUse) iconUse.setAttribute('href', t === 'dark' ? '#i-sun' : '#i-moon');
    var bridge = getAndroidBridge();
    if (bridge && typeof bridge.setTheme === 'function') {
      try { bridge.setTheme(t === 'dark'); } catch (e) { /* ignore */ }
    }
  }

  function openMobileSidebar() {
    $('sidebar').classList.add('open');
    $('sidebarBackdrop').hidden = false;
  }

  function closeMobileSidebar() {
    $('sidebar').classList.remove('open');
    $('sidebarBackdrop').hidden = true;
  }

  // ---- Populate static selects ----

  function initSelectOptions() {
    var catSel = $('fListCategory');
    catSel.innerHTML = Store.CATEGORIES.map(function (c) {
      return '<option value="' + c.id + '">' + Store.escapeHtml(c.label) + '</option>';
    }).join('');

    var methodHtml = Store.PAYMENT_METHODS.map(function (m) {
      return '<option value="' + m.id + '">' + Store.escapeHtml(m.label) + '</option>';
    }).join('');
    $('fPayMethod').innerHTML = methodHtml;
    $('fQsMethod').innerHTML = methodHtml;
  }

  // ---- Rendering: Sidebar ----

  function renderSidebar() {
    var activeLists = state.lists.filter(function (l) { return !l.archived; });
    var archivedLists = state.lists.filter(function (l) { return l.archived; });

    $('archivedCount').textContent = archivedLists.length;
    $('chkShowArchived').checked = Boolean(state.settings.showArchived);

    var totalRemAll = 0;
    var pendingPeopleAll = 0;
    activeLists.forEach(function (l) {
      var s = Store.computeListStats(l);
      totalRemAll = Store.round2(totalRemAll + s.totalRemaining);
      pendingPeopleAll += s.pendingCount;
    });

    var aggAll = Store.aggregateCrossListDebts(state.lists);
    var cdBadge = $('crossDebtBadge');
    if (cdBadge) {
      cdBadge.textContent = aggAll.totalDebtors;
      cdBadge.hidden = aggAll.totalDebtors === 0;
    }

    $('globalSummary').innerHTML =
      '<div class="gs-item">' +
        '<span class="gs-label">รายการที่เปิดอยู่</span>' +
        '<span class="gs-val">' + activeLists.length + ' รายการ</span>' +
      '</div>' +
      '<div class="gs-item">' +
        '<span class="gs-label">ค้างรวม (' + aggAll.totalDebtors + ' คน)</span>' +
        '<span class="gs-val ' + (totalRemAll > 0 ? 'warn' : 'ok') + '">' +
          (totalRemAll > 0 ? Store.formatMoney(totalRemAll) : 'ครบหมด!') +
        '</span>' +
      '</div>';

    var visible = state.settings.showArchived ? state.lists.slice() : activeLists.slice();
    var q = ui.listSearch.trim().toLowerCase();
    if (q) {
      visible = visible.filter(function (l) {
        return l.title.toLowerCase().includes(q) || (l.description || '').toLowerCase().includes(q);
      });
    }

    $('sidebarListCount').textContent = visible.length;
    var nav = $('listsNav');

    if (visible.length === 0) {
      nav.innerHTML = '<div class="nav-empty">' +
        (q ? 'ไม่พบรายการที่ตรงกับคำค้นหา' : 'ยังไม่มีรายการเก็บเงิน') +
      '</div>';
      return;
    }

    nav.innerHTML = visible.map(function (list) {
      var s = Store.computeListStats(list);
      var cat = Store.getCategoryInfo(list.category);
      var isActive = list.id === state.activeListId;
      var cls = 'nav-list-item' +
        (isActive ? ' active' : '') +
        (list.archived ? ' archived' : '') +
        (s.isComplete ? ' done' : '');

      var rightSub = '';
      if (list.archived) {
        rightSub = '<span>เก็บถาวร</span>';
      } else if (s.isComplete) {
        rightSub = '<span class="nav-tag-done">ครบแล้ว</span>';
      } else if (s.isOverdue) {
        rightSub = '<span class="nav-tag-overdue">เลยกำหนด ' + Math.abs(s.dueDelta) + ' วัน</span>';
      } else if (s.totalRemaining > 0) {
        rightSub = '<span class="tabular">ค้าง ' + Store.formatMoney(s.totalRemaining) + '</span>';
      } else {
        rightSub = '<span>รอเพิ่มยอด</span>';
      }

      return (
        '<button type="button" class="' + cls + '" data-list-id="' + Store.escapeHtml(list.id) + '">' +
          '<div class="nav-list-top">' +
            '<div class="nav-list-title-wrap">' +
              '<span class="cat-dot" style="background:' + cat.color + '"></span>' +
              '<span class="nav-list-title">' + Store.escapeHtml(list.title) + '</span>' +
            '</div>' +
            '<span class="nav-list-pct tabular">' + s.pctPaid + '%</span>' +
          '</div>' +
          '<div class="nav-list-bar">' +
            '<div class="nav-list-bar-paid" style="width:' + s.pctFullBar + '%"></div>' +
            '<div class="nav-list-bar-partial" style="width:' + s.pctPartialBar + '%"></div>' +
          '</div>' +
          '<div class="nav-list-sub">' +
            '<span class="tabular">' + s.paidCount + '/' + s.memberCount + ' คน</span>' +
            rightSub +
          '</div>' +
        '</button>'
      );
    }).join('');
  }

  // ---- Rendering: Main Workspace ----

  function renderDemoBanner() {
    var hasDemo = state.lists.some(function (l) { return l.isDemo; });
    $('demoBanner').hidden = !hasDemo || Boolean(state.settings.demoBannerDismissed);
  }

  function getFilteredSortedMembers(list) {
    var q = ui.memberSearch.trim().toLowerCase();
    var filter = ui.memberFilter;
    var items = (list.members || []).map(function (m, idx) {
      return { member: m, t: Store.computeMemberTotals(m), idx: idx };
    });

    items = items.filter(function (entry) {
      var m = entry.member;
      var t = entry.t;
      if (filter === 'paid' && !Store.isPaidStatus(t.status)) return false;
      if (filter === 'partial' && t.status !== 'partial') return false;
      if (filter === 'unpaid' && t.status !== 'unpaid') return false;
      if (filter === 'slip' && t.slipCount === 0) return false;

      if (q) {
        var hay = (m.name + ' ' + (m.note || '') + ' ' + (m.contact || '')).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    var sort = ui.memberSort;
    var rank = { partial: 0, unpaid: 1, waived: 2, paid: 3, overpaid: 4 };
    items.sort(function (a, b) {
      if (sort === 'status') {
        if (rank[a.t.status] !== rank[b.t.status]) return rank[a.t.status] - rank[b.t.status];
        return b.t.remaining - a.t.remaining || a.idx - b.idx;
      }
      if (sort === 'remaining_desc') {
        return b.t.remaining - a.t.remaining || a.idx - b.idx;
      }
      if (sort === 'name_asc') {
        return a.member.name.localeCompare(b.member.name, 'th');
      }
      if (sort === 'paid_date_desc') {
        var da = a.t.lastPaidDate || '';
        var db = b.t.lastPaidDate || '';
        if (da !== db) return db.localeCompare(da);
        return a.idx - b.idx;
      }
      return a.idx - b.idx;
    });

    return items;
  }

  function renderWorkspace() {
    renderDemoBanner();
    var list = getActiveList();

    if (!list) {
      $('emptyWorkspace').hidden = false;
      $('activeWorkspace').hidden = true;
      $('mobileTitle').textContent = 'หารกัน';
      $('btnMobileQr').disabled = true;
      $('btnMobileSummary').disabled = true;
      return;
    }

    $('emptyWorkspace').hidden = true;
    $('activeWorkspace').hidden = false;
    $('mobileTitle').textContent = list.title;
    $('btnMobileQr').disabled = false;
    $('btnMobileSummary').disabled = false;

    var stats = Store.computeListStats(list);
    var cat = Store.getCategoryInfo(list.category);
    var pp = Store.resolvePromptPay(list, state.settings);

    $('printMeta').innerHTML =
      '<span><strong>หารกัน (HanKun)</strong> — รายงานเช็คลิสต์การชำระเงิน</span>' +
      '<span>พิมพ์เมื่อ: ' + Store.formatThaiDateTime(Store.nowLocalDateTime()) + '</span>';

    var badges = [
      '<span class="pill-badge"><span class="cat-dot" style="background:' + cat.color + '"></span>' + Store.escapeHtml(cat.label) + '</span>'
    ];
    if (list.archived) {
      badges.push('<span class="pill-badge archived">เก็บถาวรแล้ว</span>');
    } else if (stats.isComplete) {
      badges.push('<span class="pill-badge complete">เก็บครบทุกคนแล้ว</span>');
    } else if (stats.isOverdue) {
      badges.push('<span class="pill-badge overdue">เลยกำหนด ' + Math.abs(stats.dueDelta) + ' วัน</span>');
    } else if (stats.dueDelta !== null && stats.dueDelta === 0) {
      badges.push('<span class="pill-badge soon">ครบกำหนดวันนี้</span>');
    } else if (stats.dueDelta !== null && stats.dueDelta > 0 && stats.dueDelta <= 3) {
      badges.push('<span class="pill-badge soon">เหลือ ' + stats.dueDelta + ' วัน</span>');
    }
    $('listBadges').innerHTML = badges.join('');

    $('listTitle').textContent = list.title;
    var descEl = $('listDesc');
    if (list.description) {
      descEl.textContent = list.description;
      descEl.hidden = false;
    } else {
      descEl.hidden = true;
    }

    var metaParts = [];
    if (list.dueDate) {
      metaParts.push(
        '<span class="meta-chip"><svg class="ic"><use href="#i-calendar"/></svg>กำหนดชำระ: ' +
        Store.formatThaiDate(list.dueDate) + '</span>'
      );
    }
    if (list.defaultAmount > 0) {
      metaParts.push(
        '<span class="meta-chip"><svg class="ic"><use href="#i-wallet"/></svg>ยอดมาตรฐาน: ' +
        Store.formatMoney(list.defaultAmount) + '/คน</span>'
      );
    }
    if (pp.id) {
      metaParts.push(
        '<span class="meta-chip clickable" id="metaPpTrigger" title="คลิกเพื่อเปิด QR พร้อมเพย์">' +
        '<svg class="ic"><use href="#i-qr"/></svg>พร้อมเพย์: ' +
        Store.escapeHtml(PromptPay.formatId(pp.id)) +
        (pp.name ? ' (' + Store.escapeHtml(pp.name) + ')' : '') +
        '</span>'
      );
    } else {
      metaParts.push(
        '<span class="meta-chip clickable" id="metaPpSetup">' +
        '<svg class="ic"><use href="#i-qr"/></svg>+ ตั้งค่าเลขพร้อมเพย์</span>'
      );
    }
    $('listMetaRow').innerHTML = metaParts.join('');

    var metaTrigger = $('metaPpTrigger');
    if (metaTrigger) metaTrigger.addEventListener('click', function () { openQrModal(null); });
    var metaSetup = $('metaPpSetup');
    if (metaSetup) metaSetup.addEventListener('click', function () { openEditListModal(list); });

    $('btnArchiveList').title = list.archived ? 'นำออกจากเก็บถาวร' : 'เก็บถาวรรายการนี้';

    $('kpiPaid').textContent = Store.formatMoney(stats.totalPaid);
    $('kpiPaidSub').textContent = stats.pctPaid + '% ของเป้าหมาย' +
      (stats.totalWaived > 0 ? ' • ยกเว้น ' + Store.formatMoney(stats.totalWaived) : '') +
      (stats.totalOverpaid > 0 ? ' (เกิน ' + Store.formatMoney(stats.totalOverpaid) + ')' : '');

    var remEl = $('kpiRemaining');
    remEl.textContent = Store.formatMoney(stats.totalRemaining);
    remEl.classList.toggle('has-due', stats.totalRemaining > 0);
    $('kpiRemainingSub').textContent = stats.pendingCount > 0
      ? 'ยังค้าง ' + stats.pendingCount + ' คน' +
        (stats.partialCount > 0 ? ' (จ่ายไม่ครบ ' + stats.partialCount + ')' : '')
      : 'ไม่มียอดค้างชำระ';

    $('kpiCount').textContent = stats.paidCount + ' / ' + stats.memberCount + ' คน';
    $('kpiCountSub').textContent = 'จ่ายไม่ครบ ' + stats.partialCount + ' • ยังไม่จ่าย ' + stats.unpaidCount;

    $('kpiTotal').textContent = Store.formatMoney(stats.totalDue);
    $('kpiTotalSub').textContent = 'สลิปแนบแล้ว ' + stats.totalSlips + ' รูป';

    $('progressPaidBar').style.width = stats.pctFullBar + '%';
    $('progressPartialBar').style.width = stats.pctPartialBar + '%';
    $('progressTrack').setAttribute('aria-valuenow', String(stats.pctPaid));
    $('progressPctLabel').textContent = stats.pctPaid + '%';

    // Underpaid alert banner
    var upBanner = $('underpaidBanner');
    if (stats.partialCount > 0) {
      upBanner.hidden = false;
      $('underpaidBannerText').innerHTML =
        'มีคน<strong>จ่ายไม่ครบ ' + stats.partialCount + ' คน</strong> — ' +
        'โอนมาแล้ว <span class="tabular">' + Store.formatMoney(stats.partialPaidTotal) + '</span> / ' +
        '<span class="tabular">' + Store.formatMoney(stats.partialDueTotal) + '</span> ' +
        '• ยอดขาดรวม <span class="short-amt tabular">' + Store.formatMoney(stats.partialShortfallTotal) + '</span>';
    } else {
      upBanner.hidden = true;
    }

    $('quickAmount').placeholder = list.defaultAmount > 0
      ? Store.formatMoneyPlain(list.defaultAmount) + ' ฿'
      : 'ยอด (฿)';

    $('cntAll').textContent = stats.memberCount;
    $('cntUnpaid').textContent = stats.unpaidCount;
    $('cntPartial').textContent = stats.partialCount;
    $('cntPaid').textContent = stats.paidCount;
    $('cntSlip').textContent = stats.slipMemberCount;

    document.querySelectorAll('#filterChips .chip').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.filter === ui.memberFilter);
    });

    var validIds = new Set(list.members.map(function (m) { return m.id; }));
    Array.from(ui.selectedIds).forEach(function (id) {
      if (!validIds.has(id)) ui.selectedIds.delete(id);
    });

    renderLedgerRows(list);
  }

  function renderLedgerRows(list) {
    var rows = getFilteredSortedMembers(list);
    var tbody = $('ledgerBody');
    var emptyEl = $('ledgerEmpty');

    var selCount = ui.selectedIds.size;
    $('bulkBar').hidden = selCount === 0;
    $('bulkSelectedCount').textContent = selCount;

    var allVisibleSelected = rows.length > 0 && rows.every(function (r) { return ui.selectedIds.has(r.member.id); });
    var someVisibleSelected = rows.some(function (r) { return ui.selectedIds.has(r.member.id); });
    var chkAll = $('chkSelectAll');
    chkAll.checked = allVisibleSelected;
    chkAll.indeterminate = !allVisibleSelected && someVisibleSelected;

    if (rows.length === 0) {
      tbody.innerHTML = '';
      emptyEl.hidden = false;
      if (list.members.length === 0) {
        emptyEl.innerHTML = 'ยังไม่มีรายชื่อในรายการนี้ — พิมพ์ชื่อในช่องด้านบน หรือกด <strong>"เพิ่มหลายคน"</strong> เพื่อวางจาก LINE ได้เลย';
      } else {
        emptyEl.innerHTML = 'ไม่พบรายชื่อตามตัวกรองที่เลือก <button type="button" class="link-btn" id="btnResetFilters">แสดงทั้งหมด</button>';
        var rf = $('btnResetFilters');
        if (rf) {
          rf.addEventListener('click', function () {
            ui.memberFilter = 'all';
            ui.memberSearch = '';
            $('memberSearchInput').value = '';
            renderWorkspace();
          });
        }
      }
      return;
    }

    emptyEl.hidden = true;
    var slipIdsToHydrate = [];

    tbody.innerHTML = rows.map(function (entry) {
      var m = entry.member;
      var t = entry.t;
      var isSelected = ui.selectedIds.has(m.id);
      var isPaid = Store.isPaidStatus(t.status);
      var isPartial = t.status === 'partial';

      var trCls = (isPaid ? 'row-paid ' : '') + (isSelected ? 'row-selected' : '');

      var toggleCls = 'pay-toggle' + (isPaid ? ' is-paid' : (isPartial ? ' is-partial' : ''));
      var toggleInner = isPaid
        ? '<svg class="ic"><use href="#i-check"/></svg>'
        : (isPartial ? '<span class="partial-dot"></span>' : '<svg class="ic"><use href="#i-check"/></svg>');
      var toggleTitle = isPaid
        ? 'คลิกเพื่อเปลี่ยนเป็นยังไม่จ่าย'
        : (isPartial ? 'คลิกเพื่อบันทึกยอดที่เหลือให้ครบ (' + Store.formatMoney(t.remaining) + ')' : 'คลิกเพื่อติ๊กจ่ายครบวันนี้');

      var metaBits = [];
      if (m.contact) metaBits.push('<span class="person-contact">' + Store.escapeHtml(m.contact) + '</span>');
      if (m.note) metaBits.push('<span>' + Store.escapeHtml(m.note) + '</span>');
      if (t.paymentCount > 1) metaBits.push('<span>(' + t.paymentCount + ' งวด)</span>');

      var paidStack = '';
      if (t.status === 'paid') {
        paidStack = '<span class="paid-main is-paid">' + Store.formatMoney(t.paid) + '</span>';
      } else if (t.status === 'waived') {
        paidStack =
          '<span class="paid-main is-paid">' + Store.formatMoney(t.paid) + '</span>' +
          '<span class="paid-sub waived">ยกเว้น ' + Store.formatMoney(t.waived) + '</span>';
      } else if (t.status === 'overpaid') {
        paidStack =
          '<span class="paid-main is-paid">' + Store.formatMoney(t.paid) + '</span>' +
          '<span class="paid-sub over">เกิน ' + Store.formatMoney(t.overpaid) + '</span>';
      } else if (t.status === 'partial') {
        paidStack =
          '<span class="paid-main is-partial">' + Store.formatMoney(t.paid) + '</span>' +
          '<span class="paid-sub">ขาด ' + Store.formatMoney(t.remaining) + '</span>' +
          '<div class="mini-bar"><div class="mini-bar-fill" style="width:' + t.pct + '%"></div></div>';
      } else {
        paidStack =
          '<span class="paid-main is-unpaid">0 ฿</span>' +
          (t.remaining > 0 ? '<span class="paid-sub">ค้าง ' + Store.formatMoney(t.remaining) + '</span>' : '');
      }

      var statusCls = 'status-badge status-' + t.status;
      var dateText = t.lastPaidDate ? Store.formatThaiDate(t.lastPaidDate) : '—';

      var slipHtml = '';
      if (t.slipCount > 0) {
        var firstId = m.slipIds[0];
        var cachedUrl = ui.slipCache.get(firstId);
        if (!cachedUrl) slipIdsToHydrate.push(firstId);
        slipHtml =
          '<button type="button" class="slip-chip has-slip" data-act="view-slip" data-id="' + m.id + '" title="ดูรูปสลิป (' + t.slipCount + ' รูป)">' +
            (cachedUrl
              ? '<img class="slip-thumb-mini" data-slip-thumb="' + firstId + '" src="' + cachedUrl + '" alt="สลิป">'
              : '<img class="slip-thumb-mini" data-slip-thumb="' + firstId + '" alt="สลิป" style="background:var(--border)">') +
            '<span>' + t.slipCount + ' รูป</span>' +
          '</button>';
      } else {
        slipHtml =
          '<button type="button" class="slip-chip" data-act="add-slip" data-id="' + m.id + '" title="แนบรูปสลิปทันที">' +
            '<svg class="ic" style="width:13px;height:13px"><use href="#i-image"/></svg>+ สลิป' +
          '</button>';
      }

      return (
        '<tr class="' + trCls + '" data-member-id="' + m.id + '">' +
          '<td class="col-sel no-print"><input type="checkbox" class="row-sel" data-id="' + m.id + '"' + (isSelected ? ' checked' : '') + ' aria-label="เลือก ' + Store.escapeHtml(m.name) + '"></td>' +
          '<td class="col-check">' +
            '<button type="button" class="' + toggleCls + '" data-act="toggle" data-id="' + m.id + '" title="' + Store.escapeHtml(toggleTitle) + '" aria-label="' + Store.escapeHtml(toggleTitle) + '">' +
              toggleInner +
            '</button>' +
          '</td>' +
          '<td class="col-name">' +
            '<button type="button" class="person-name-btn" data-act="detail" data-id="' + m.id + '">' + Store.escapeHtml(m.name) + '</button>' +
            (metaBits.length ? '<div class="person-meta">' + metaBits.join('') + '</div>' : '') +
          '</td>' +
          '<td class="col-num cell-due">' +
            '<button type="button" class="amt-due-btn" data-act="inline-due" data-id="' + m.id + '" title="คลิกเพื่อแก้ยอดต้องจ่าย">' +
              Store.formatMoney(t.due) +
            '</button>' +
          '</td>' +
          '<td class="col-num cell-paid"><div class="paid-stack">' + paidStack + '</div></td>' +
          '<td class="col-status"><span class="' + statusCls + '">' + Store.statusLabel(t.status) + '</span></td>' +
          '<td class="col-date tabular">' + dateText + '</td>' +
          '<td class="col-slip no-print">' + slipHtml + '</td>' +
          '<td class="col-actions no-print">' +
            '<div class="row-actions">' +
              (isPartial
                ? '<button type="button" class="row-act-btn topup" data-act="topup" data-id="' + m.id + '" title="บันทึกโอนเพิ่มส่วนที่ขาด (' + Store.formatMoney(t.remaining) + ') ให้ครบในคลิกเดียว"><span>เติมครบ</span></button>'
                : (!isPaid && t.due > 0
                  ? '<button type="button" class="row-act-btn short" data-act="quick-short" data-id="' + m.id + '" title="บันทึกกรณีโอนมาไม่ครบยอด"><span>ไม่ครบ</span></button>'
                  : '')) +
              '<button type="button" class="row-act-btn pay" data-act="detail" data-id="' + m.id + '" title="บันทึกจ่าย / ปิดยอดส่วนต่าง / แนบสลิป">' +
                '<svg class="ic"><use href="#i-wallet"/></svg><span>จ่าย</span>' +
              '</button>' +
              '<button type="button" class="row-act-btn qr" data-act="qr" data-id="' + m.id + '" title="สร้าง QR พร้อมเพย์ตามยอดขาด">' +
                '<svg class="ic"><use href="#i-qr"/></svg>' +
              '</button>' +
              '<button type="button" class="row-act-btn" data-act="remind" data-id="' + m.id + '" title="คัดลอกข้อความแจ้งยอดรายคน">' +
                '<svg class="ic"><use href="#i-bell"/></svg>' +
              '</button>' +
              '<button type="button" class="row-act-btn del" data-act="delete" data-id="' + m.id + '" title="ลบรายชื่อ">' +
                '<svg class="ic"><use href="#i-trash"/></svg>' +
              '</button>' +
            '</div>' +
          '</td>' +
        '</tr>'
      );
    }).join('');

    if (slipIdsToHydrate.length > 0) {
      Store.slips.getMany(slipIdsToHydrate).then(function (records) {
        records.forEach(function (rec) {
          ui.slipCache.set(rec.id, rec.dataUrl);
          var img = tbody.querySelector('img[data-slip-thumb="' + rec.id + '"]');
          if (img) img.src = rec.dataUrl;
        });
      });
    }
  }

  function renderAll() {
    renderSidebar();
    renderWorkspace();
    updateKPlusIndicators();
  }

  // ---- Actions: Lists ----

  function openNewListModal() {
    $('modalListTitle').textContent = 'สร้างรายการ / รอบใหม่';
    $('fListId').value = '';
    $('fListTitle').value = '';
    $('fListCategory').value = 'trip';
    $('fListDefaultAmt').value = '';
    $('fListDueDate').value = '';
    $('fListDesc').value = '';
    $('fListPpId').value = state.settings.defaultPromptPayId || '';
    $('fListPpName').value = state.settings.defaultPromptPayName || '';
    $('fListSaveDefaultPp').checked = !state.settings.defaultPromptPayId;
    updatePromptPayHint('fListPpId', 'fListPpHint');
    openModal('modalList');
  }

  function openEditListModal(list) {
    $('modalListTitle').textContent = 'แก้ไขรายละเอียดรายการ';
    $('fListId').value = list.id;
    $('fListTitle').value = list.title;
    $('fListCategory').value = list.category || 'other';
    $('fListDefaultAmt').value = list.defaultAmount > 0 ? list.defaultAmount : '';
    $('fListDueDate').value = list.dueDate || '';
    $('fListDesc').value = list.description || '';
    $('fListPpId').value = list.promptPayId || '';
    $('fListPpName').value = list.promptPayName || '';
    $('fListSaveDefaultPp').checked = false;
    updatePromptPayHint('fListPpId', 'fListPpHint');
    openModal('modalList');
  }

  function updatePromptPayHint(inputId, hintId) {
    var raw = $(inputId).value.trim();
    var hint = $(hintId);
    if (!raw) {
      hint.textContent = '';
      hint.className = 'hint';
      return;
    }
    var info = PromptPay.detectType(raw);
    if (info.valid) {
      hint.textContent = '✓ ' + info.label + ': ' + PromptPay.formatId(raw);
      hint.className = 'hint ok';
    } else {
      hint.textContent = info.reason;
      hint.className = 'hint err';
    }
  }

  function handleSaveList(e) {
    e.preventDefault();
    var title = $('fListTitle').value.trim();
    if (!title) return;

    var ppRaw = $('fListPpId').value.trim();
    if (ppRaw && !PromptPay.detectType(ppRaw).valid) {
      showToast('รูปแบบเลขพร้อมเพย์ไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง', { error: true });
      $('fListPpId').focus();
      return;
    }
    var ppDigits = ppRaw ? PromptPay.detectType(ppRaw).digits : '';
    var ppName = $('fListPpName').value.trim();
    var defAmt = Math.max(0, Store.round2($('fListDefaultAmt').value || 0));

    if ($('fListSaveDefaultPp').checked && ppDigits) {
      state.settings.defaultPromptPayId = ppDigits;
      state.settings.defaultPromptPayName = ppName;
    }

    var editId = $('fListId').value;
    if (editId) {
      var list = state.lists.find(function (l) { return l.id === editId; });
      if (list) {
        list.title = title;
        list.category = $('fListCategory').value;
        list.defaultAmount = defAmt;
        list.dueDate = $('fListDueDate').value;
        list.description = $('fListDesc').value.trim();
        list.promptPayId = ppDigits;
        list.promptPayName = ppName;
        list.isDemo = false;
        list.updatedAt = new Date().toISOString();
      }
      persist();
      closeModal('modalList');
      renderAll();
      showToast('อัปเดตรายการแล้ว');
    } else {
      var newList = {
        id: Store.uid('lst'),
        title: title,
        description: $('fListDesc').value.trim(),
        category: $('fListCategory').value,
        defaultAmount: defAmt,
        dueDate: $('fListDueDate').value,
        promptPayId: ppDigits,
        promptPayName: ppName,
        archived: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        members: []
      };
      state.lists.unshift(newList);
      state.activeListId = newList.id;
      ui.selectedIds.clear();
      ui.memberFilter = 'all';
      ui.memberSearch = '';
      $('memberSearchInput').value = '';
      persist();
      closeModal('modalList');
      closeMobileSidebar();
      renderAll();
      showToast('สร้างรายการ "' + title + '" แล้ว');
      setTimeout(function () { $('quickName').focus(); }, 60);
    }
  }

  function handleArchiveList() {
    var list = getActiveList();
    if (!list) return;
    list.archived = !list.archived;
    if (list.archived && !state.settings.showArchived) {
      var next = state.lists.find(function (l) { return !l.archived; });
      state.activeListId = next ? next.id : null;
    }
    persist();
    renderAll();
    showToast(list.archived ? 'เก็บถาวรรายการแล้ว (ดูได้ที่มุมซ้ายล่าง)' : 'นำรายการออกจากเก็บถาวรแล้ว');
  }

  function handleDeleteList() {
    var list = getActiveList();
    if (!list) return;
    var slipIds = [];
    list.members.forEach(function (m) {
      if (Array.isArray(m.slipIds)) slipIds = slipIds.concat(m.slipIds);
    });

    showConfirm({
      title: 'ลบรายการนี้?',
      message: 'ต้องการลบรายการ "' + list.title + '" (' + list.members.length + ' คน' +
        (slipIds.length ? ', ' + slipIds.length + ' รูปสลิป' : '') + ') ใช่หรือไม่?',
      okText: 'ลบรายการ'
    }).then(function (ok) {
      if (!ok) return;
      var snap = snapshotState();
      Store.slips.getMany(slipIds).then(function (savedSlips) {
        state.lists = state.lists.filter(function (l) { return l.id !== list.id; });
        var visible = state.settings.showArchived
          ? state.lists
          : state.lists.filter(function (l) { return !l.archived; });
        state.activeListId = visible[0] ? visible[0].id : (state.lists[0] ? state.lists[0].id : null);
        ui.selectedIds.clear();
        persist();
        renderAll();
        showToast('ลบรายการ "' + list.title + '" แล้ว', {
          onUndo: function () { restoreSnapshot(snap, savedSlips); },
          onExpire: function () { Store.slips.deleteMany(slipIds); }
        });
      });
    });
  }

  // ---- Actions: Clone Round ----

  function openCloneModal() {
    var list = getActiveList();
    if (!list) return;
    $('cloneSourceName').textContent = list.title;
    $('fCloneTitle').value = list.title + ' (รอบใหม่)';
    $('fCloneDueDate').value = '';
    $('fCloneDefaultAmt').value = list.defaultAmount > 0 ? list.defaultAmount : '';
    $('fCloneFilter').value = 'all';
    $('fCloneAmtMode').value = 'keep';
    $('fCloneCarry').value = 'none';
    $('fCloneResetPay').checked = true;
    $('fCloneKeepNotes').checked = false;
    updateClonePreview();
    openModal('modalClone');
  }

  function updateClonePreview() {
    var list = getActiveList();
    if (!list) return;
    var reset = $('fCloneResetPay').checked;
    $('fCloneCarry').disabled = !reset;

    var preview = Store.cloneListData(list, {
      title: $('fCloneTitle').value || list.title,
      memberFilter: $('fCloneFilter').value,
      amountMode: $('fCloneAmtMode').value,
      carryOver: reset ? $('fCloneCarry').value : 'none',
      resetPayments: reset,
      keepNotes: $('fCloneKeepNotes').checked,
      defaultAmount: $('fCloneDefaultAmt').value || 0
    });
    var s = Store.computeListStats(preview);
    $('clonePreviewInfo').textContent =
      'จะคัดลอกรายชื่อทั้งหมด ' + s.memberCount + ' คน • ยอดรวมเป้าหมาย ' + Store.formatMoney(s.totalDue);
  }

  function handleCloneSubmit(e) {
    e.preventDefault();
    var list = getActiveList();
    if (!list) return;
    var title = $('fCloneTitle').value.trim();
    if (!title) return;

    var cloned = Store.cloneListData(list, {
      title: title,
      dueDate: $('fCloneDueDate').value,
      defaultAmount: $('fCloneDefaultAmt').value || 0,
      memberFilter: $('fCloneFilter').value,
      amountMode: $('fCloneAmtMode').value,
      carryOver: $('fCloneResetPay').checked ? $('fCloneCarry').value : 'none',
      resetPayments: $('fCloneResetPay').checked,
      keepNotes: $('fCloneKeepNotes').checked
    });

    state.lists.unshift(cloned);
    state.activeListId = cloned.id;
    ui.selectedIds.clear();
    ui.memberFilter = 'all';
    persist();
    closeModal('modalClone');
    renderAll();
    showToast('โคลนเป็น "' + cloned.title + '" (' + cloned.members.length + ' คน) แล้ว');
  }

  // ---- Actions: Add / Edit / Toggle / Delete Members ----

  function handleQuickAdd(e) {
    e.preventDefault();
    var list = getActiveList();
    if (!list) return;
    var name = $('quickName').value.trim();
    if (!name) return;
    var rawAmt = $('quickAmount').value.trim();
    var amt = rawAmt !== '' ? Math.max(0, Store.round2(rawAmt)) : Math.max(0, Store.round2(list.defaultAmount));
    var note = $('quickNote').value.trim();

    list.members.push({
      id: Store.uid('mem'),
      name: name,
      contact: '',
      amountDue: amt,
      note: note,
      markedPaid: false,
      markedPaidAt: '',
      payments: [],
      slipIds: [],
      createdAt: new Date().toISOString()
    });
    persist(true);
    $('quickName').value = '';
    $('quickAmount').value = '';
    $('quickNote').value = '';
    $('quickName').focus();
    renderAll();
    showToast('เพิ่ม "' + name + '" แล้ว');
  }

  function toggleMemberPaid(memberId) {
    var list = getActiveList();
    var m = findMember(list, memberId);
    if (!m) return;

    var snap = snapshotState();
    var t = Store.computeMemberTotals(m);
    var nowStr = Store.nowLocalDateTime();
    var msg = '';

    if (Store.isPaidStatus(t.status)) {
      m.payments = [];
      m.markedPaid = false;
      m.markedPaidAt = '';
      msg = 'เปลี่ยน "' + m.name + '" เป็นยังไม่จ่าย';
    } else if (t.status === 'partial') {
      m.payments.push({
        id: Store.uid('pay'),
        amount: t.remaining,
        date: nowStr,
        method: 'promptpay',
        note: 'ชำระส่วนที่เหลือ'
      });
      msg = '"' + m.name + '" จ่ายครบแล้ว (+' + Store.formatMoney(t.remaining) + ')';
    } else {
      if (t.due > 0) {
        m.payments.push({
          id: Store.uid('pay'),
          amount: t.due,
          date: nowStr,
          method: 'promptpay',
          note: ''
        });
      } else {
        m.markedPaid = true;
        m.markedPaidAt = nowStr;
      }
      msg = 'ติ๊กจ่ายครบให้ "' + m.name + '" แล้ว';
    }

    persist(true);
    renderAll();
    showToast(msg, { onUndo: function () { restoreSnapshot(snap); } });
  }

  function startInlineDueEdit(btnEl, memberId) {
    var list = getActiveList();
    var m = findMember(list, memberId);
    if (!m) return;
    var td = btnEl.parentElement;
    if (!td || td.querySelector('input')) return;

    var input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    input.step = '0.01';
    input.inputMode = 'decimal';
    input.value = m.amountDue;
    input.style.width = '96px';
    input.style.textAlign = 'right';
    input.style.padding = '4px 7px';

    var done = false;
    function commit(save) {
      if (done) return;
      done = true;
      if (save) {
        var val = Number(input.value);
        if (Number.isFinite(val) && val >= 0) {
          m.amountDue = Store.round2(val);
          persist(true);
        }
      }
      renderAll();
    }

    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); commit(false); }
    });
    input.addEventListener('blur', function () { commit(true); });

    td.innerHTML = '';
    td.appendChild(input);
    input.focus();
    input.select();
  }

  function deleteMember(memberId) {
    var list = getActiveList();
    var m = findMember(list, memberId);
    if (!m) return;
    var snap = snapshotState();
    var slipIds = (m.slipIds || []).slice();

    Store.slips.getMany(slipIds).then(function (savedSlips) {
      list.members = list.members.filter(function (x) { return x.id !== memberId; });
      ui.selectedIds.delete(memberId);
      persist(true);
      renderAll();
      showToast('ลบ "' + m.name + '" แล้ว', {
        onUndo: function () { restoreSnapshot(snap, savedSlips); },
        onExpire: function () { Store.slips.deleteMany(slipIds); }
      });
    });
  }

  // ---- Bulk selection actions ----

  function bulkMarkPaid() {
    var list = getActiveList();
    if (!list || ui.selectedIds.size === 0) return;
    var snap = snapshotState();
    var nowStr = Store.nowLocalDateTime();
    var changed = 0;

    list.members.forEach(function (m) {
      if (!ui.selectedIds.has(m.id)) return;
      var t = Store.computeMemberTotals(m);
      if (Store.isPaidStatus(t.status)) return;
      if (t.remaining > 0) {
        m.payments.push({
          id: Store.uid('pay'),
          amount: t.remaining,
          date: nowStr,
          method: 'promptpay',
          note: t.status === 'partial' ? 'ชำระส่วนที่เหลือ' : ''
        });
      } else {
        m.markedPaid = true;
        m.markedPaidAt = nowStr;
      }
      changed++;
    });

    ui.selectedIds.clear();
    persist(true);
    renderAll();
    showToast('ติ๊กจ่ายครบแล้ว ' + changed + ' คน', {
      onUndo: function () { restoreSnapshot(snap); }
    });
  }

  function bulkMarkUnpaid() {
    var list = getActiveList();
    if (!list || ui.selectedIds.size === 0) return;
    var snap = snapshotState();
    var count = ui.selectedIds.size;
    list.members.forEach(function (m) {
      if (!ui.selectedIds.has(m.id)) return;
      m.payments = [];
      m.markedPaid = false;
      m.markedPaidAt = '';
    });
    ui.selectedIds.clear();
    persist(true);
    renderAll();
    showToast('รีเซ็ตเป็นยังไม่จ่าย ' + count + ' คน', {
      onUndo: function () { restoreSnapshot(snap); }
    });
  }

  function bulkSetAmount() {
    var list = getActiveList();
    if (!list || ui.selectedIds.size === 0) return;
    showConfirm({
      title: 'ตั้งยอดต้องจ่ายเท่ากัน',
      message: 'กำหนดยอดเงินใหม่ให้ผู้ที่เลือกอยู่ ' + ui.selectedIds.size + ' คน',
      promptNumber: true,
      promptLabel: 'ยอดต้องจ่ายต่อคน (บาท)',
      defaultValue: list.defaultAmount > 0 ? list.defaultAmount : '',
      okText: 'บันทึกยอด',
      okClass: 'btn-primary'
    }).then(function (val) {
      if (val === null) return;
      var snap = snapshotState();
      var count = ui.selectedIds.size;
      list.members.forEach(function (m) {
        if (ui.selectedIds.has(m.id)) m.amountDue = val;
      });
      ui.selectedIds.clear();
      persist(true);
      renderAll();
      showToast('ตั้งยอด ' + Store.formatMoney(val) + ' ให้ ' + count + ' คนแล้ว', {
        onUndo: function () { restoreSnapshot(snap); }
      });
    });
  }

  function bulkDeleteMembers() {
    var list = getActiveList();
    if (!list || ui.selectedIds.size === 0) return;
    var count = ui.selectedIds.size;
    showConfirm({
      title: 'ลบรายชื่อที่เลือก?',
      message: 'ต้องการลบผู้จ่ายที่เลือกทั้งหมด ' + count + ' คนใช่หรือไม่?',
      okText: 'ลบ ' + count + ' คน'
    }).then(function (ok) {
      if (!ok) return;
      var snap = snapshotState();
      var slipIds = [];
      list.members.forEach(function (m) {
        if (ui.selectedIds.has(m.id) && m.slipIds) slipIds = slipIds.concat(m.slipIds);
      });
      Store.slips.getMany(slipIds).then(function (savedSlips) {
        list.members = list.members.filter(function (m) { return !ui.selectedIds.has(m.id); });
        ui.selectedIds.clear();
        persist(true);
        renderAll();
        showToast('ลบแล้ว ' + count + ' คน', {
          onUndo: function () { restoreSnapshot(snap, savedSlips); },
          onExpire: function () { Store.slips.deleteMany(slipIds); }
        });
      });
    });
  }

  // ---- Bulk Add Modal ----

  function openBulkAddModal() {
    var list = getActiveList();
    if (!list) return;
    $('fBulkDefaultAmt').value = list.defaultAmount > 0 ? list.defaultAmount : '';
    $('fBulkText').value = '';
    updateBulkPreview();
    openModal('modalBulkAdd');
  }

  function updateBulkPreview() {
    var defAmt = $('fBulkDefaultAmt').value || 0;
    var parsed = Store.parseBulkLines($('fBulkText').value, defAmt);
    $('bulkPreviewCount').textContent = parsed.length + ' คน';
    $('btnBulkSubmit').disabled = parsed.length === 0;

    var box = $('bulkPreviewList');
    if (parsed.length === 0) {
      box.innerHTML = '<div style="padding:10px;text-align:center;color:var(--text-3)">วางรายชื่อด้านบนเพื่อดูตัวอย่าง</div>';
      return;
    }
    box.innerHTML = parsed.map(function (p, i) {
      return (
        '<div class="bulk-prev-row">' +
          '<div><strong>' + (i + 1) + '. ' + Store.escapeHtml(p.name) + '</strong>' +
            (p.note ? ' <span class="bulk-prev-note">(' + Store.escapeHtml(p.note) + ')</span>' : '') +
          '</div>' +
          '<span class="tabular" style="font-weight:600">' + Store.formatMoney(p.amountDue) + '</span>' +
        '</div>'
      );
    }).join('');
  }

  function handleBulkAddSubmit(e) {
    e.preventDefault();
    var list = getActiveList();
    if (!list) return;
    var parsed = Store.parseBulkLines($('fBulkText').value, $('fBulkDefaultAmt').value || 0);
    if (parsed.length === 0) return;

    parsed.forEach(function (p) {
      list.members.push({
        id: Store.uid('mem'),
        name: p.name,
        contact: '',
        amountDue: p.amountDue,
        note: p.note,
        markedPaid: false,
        markedPaidAt: '',
        payments: [],
        slipIds: [],
        createdAt: new Date().toISOString()
      });
    });
    persist(true);
    closeModal('modalBulkAdd');
    renderAll();
    showToast('เพิ่มรายชื่อใหม่ ' + parsed.length + ' คนเรียบร้อยแล้ว');
  }

  // ---- Split Bill Modal ----

  function getSplitTargetMembers(list, scope) {
    if (!list) return [];
    if (scope === 'selected') {
      return list.members.filter(function (m) { return ui.selectedIds.has(m.id); });
    }
    if (scope === 'unpaid') {
      return list.members.filter(function (m) { return !Store.isPaidStatus(Store.computeMemberTotals(m).status); });
    }
    return list.members.slice();
  }

  function openSplitModal() {
    var list = getActiveList();
    if (!list) return;
    if (list.members.length === 0) {
      showToast('กรุณาเพิ่มรายชื่อก่อนใช้เครื่องมือหารยอด', { error: true });
      return;
    }
    var stats = Store.computeListStats(list);
    $('fSplitTotal').value = stats.totalDue > 0 ? stats.totalDue : '';
    $('fSplitSc').value = '0';
    $('fSplitVat').value = '0';
    $('fSplitVatOnSc').checked = true;
    $('fSplitRound').value = 'ceil1';
    var selOpt = $('fSplitScope').querySelector('option[value="selected"]');
    selOpt.disabled = ui.selectedIds.size === 0;
    selOpt.textContent = 'เฉพาะคนที่ติ๊กเลือก (' + ui.selectedIds.size + ' คน)';
    $('fSplitScope').value = ui.selectedIds.size > 0 ? 'selected' : 'all';
    updateSplitPreview();
    openModal('modalSplit');
  }

  function updateSplitPreview() {
    var list = getActiveList();
    if (!list) return;
    var targets = getSplitTargetMembers(list, $('fSplitScope').value);
    var res = Store.calculateSplit($('fSplitTotal').value || 0, targets.length, {
      serviceChargePct: $('fSplitSc').value || 0,
      vatPct: $('fSplitVat').value || 0,
      vatOnSc: $('fSplitVatOnSc').checked,
      rounding: $('fSplitRound').value
    });

    $('btnSplitApply').disabled = targets.length === 0 || res.grandTotal <= 0;

    var diffText = res.diff > 0
      ? '<span style="color:var(--paid)">เกินบิล +' + Store.formatMoney(res.diff) + ' (จากการปัดขึ้น)</span>'
      : (res.diff < 0 ? '<span style="color:var(--unpaid)">ขาดจากบิล ' + Store.formatMoney(res.diff) + '</span>' : '<span>ตรงยอดบิลพอดี</span>');

    $('splitResultBox').innerHTML =
      '<div class="split-row"><span>ยอดตั้งต้น</span><span class="tabular">' + Store.formatMoney(res.baseTotal) + '</span></div>' +
      (res.scAmount > 0 ? '<div class="split-row"><span>Service Charge (' + $('fSplitSc').value + '%)</span><span class="tabular">+' + Store.formatMoney(res.scAmount) + '</span></div>' : '') +
      (res.vatAmount > 0 ? '<div class="split-row"><span>VAT (' + $('fSplitVat').value + '%)</span><span class="tabular">+' + Store.formatMoney(res.vatAmount) + '</span></div>' : '') +
      '<div class="split-row"><span>ยอดรวมสุทธิ</span><strong class="tabular">' + Store.formatMoney(res.grandTotal) + '</strong></div>' +
      '<div class="split-row"><span>จำนวนคนหาร</span><strong class="tabular">' + res.count + ' คน</strong></div>' +
      '<div class="split-row big"><span>ตกคนละ</span><span class="tabular">' + Store.formatMoney(res.perPerson) + '</span></div>' +
      '<div class="split-row" style="font-size:12px"><span>เก็บได้รวม ' + Store.formatMoney(res.collectedTotal) + '</span>' + diffText + '</div>';
  }

  function handleSplitSubmit(e) {
    e.preventDefault();
    var list = getActiveList();
    if (!list) return;
    var targets = getSplitTargetMembers(list, $('fSplitScope').value);
    var res = Store.calculateSplit($('fSplitTotal').value || 0, targets.length, {
      serviceChargePct: $('fSplitSc').value || 0,
      vatPct: $('fSplitVat').value || 0,
      vatOnSc: $('fSplitVatOnSc').checked,
      rounding: $('fSplitRound').value
    });
    if (targets.length === 0 || res.grandTotal <= 0) return;

    var snap = snapshotState();
    targets.forEach(function (m) { m.amountDue = res.perPerson; });
    if ($('fSplitUpdateDefault').checked) {
      list.defaultAmount = res.perPerson;
    }
    persist(true);
    closeModal('modalSplit');
    renderAll();
    showToast('หารยอดคนละ ' + Store.formatMoney(res.perPerson) + ' ให้ ' + targets.length + ' คนแล้ว', {
      onUndo: function () { restoreSnapshot(snap); }
    });
  }

  // ---- Member Detail / Payment / Slips Modal ----

  function setMemberTab(tab) {
    ui.activeMemberTab = tab;
    document.querySelectorAll('.modal-tab').forEach(function (b) {
      b.classList.toggle('active', b.dataset.mtab === tab);
    });
    document.querySelectorAll('.mtab-panel').forEach(function (p) {
      p.classList.toggle('active', p.id === 'mtab-' + tab);
    });
  }

  function openMemberModal(memberId, initialTab) {
    var list = getActiveList();
    var m = findMember(list, memberId);
    if (!m) return;
    ui.activeMemberId = memberId;
    $('fMemId').value = memberId;
    setMemberTab(initialTab || 'pay');
    renderMemberModalContent();
    openModal('modalMember');
  }

  function renderMemberModalContent() {
    var list = getActiveList();
    var m = findMember(list, ui.activeMemberId);
    if (!m) return;
    var t = Store.computeMemberTotals(m);

    $('modalMemberTitle').textContent = m.name;
    $('modalMemberStatusBadge').innerHTML =
      '<span class="status-badge status-' + t.status + '">' + Store.statusLabel(t.status) + '</span>';

    var thirdLabel = t.overpaid > 0 ? 'จ่ายเกิน (รอทอน)' : (t.waived > 0 && t.remaining === 0 ? 'ยกเว้นส่วนต่าง' : 'ยังขาดอีก');
    var thirdVal = t.overpaid > 0
      ? Store.formatMoney(t.overpaid)
      : (t.waived > 0 && t.remaining === 0 ? Store.formatMoney(t.waived) : Store.formatMoney(t.remaining));
    var thirdCls = t.overpaid > 0 ? 'over' : (t.remaining > 0 ? 'rem' : 'paid');

    $('memberSummaryStrip').innerHTML =
      '<div class="ms-cell"><div class="ms-label">ยอดต้องจ่าย</div><div class="ms-val">' + Store.formatMoney(t.due) + '</div></div>' +
      '<div class="ms-cell"><div class="ms-label">จ่ายแล้ว (' + t.pct + '%)</div><div class="ms-val paid">' + Store.formatMoney(t.paid) + '</div></div>' +
      '<div class="ms-cell"><div class="ms-label">' + thirdLabel + '</div><div class="ms-val ' + thirdCls + '">' + thirdVal + '</div></div>';

    var waiveBox = $('waiveBox');
    if (waiveBox) {
      waiveBox.hidden = t.remaining <= 0;
      if (t.remaining > 0) {
        $('waiveBoxAmount').textContent = Store.formatMoney(t.remaining);
        $('fWaiveReason').value = '';
      }
    }

    var chips = [];
    if (t.remaining > 0) {
      chips.push({ label: 'ครบที่ขาด (' + Store.formatMoneyPlain(t.remaining) + ')', val: t.remaining });
      if (t.remaining >= 20) {
        var half = Store.round2(t.remaining / 2);
        chips.push({ label: '50% (' + Store.formatMoneyPlain(half) + ')', val: half });
      }
    }
    if (t.remaining > 500) chips.push({ label: '500', val: 500 });
    else if (t.remaining > 100) chips.push({ label: '100', val: 100 });

    $('quickAmtChips').innerHTML = chips.map(function (c) {
      return '<button type="button" class="mini-chip" data-pay-chip="' + c.val + '">' + Store.escapeHtml(c.label) + '</button>';
    }).join('');

    $('fPayAmount').value = t.remaining > 0 ? t.remaining : '';
    $('fPayDate').value = Store.nowLocalDateTime();
    $('fPayNote').value = '';

    var histEl = $('paymentHistoryList');
    if (!m.payments || m.payments.length === 0) {
      histEl.innerHTML = '<div class="pay-hist-empty">ยังไม่มีประวัติการชำระเงิน</div>';
    } else {
      var sorted = m.payments.slice().reverse();
      histEl.innerHTML = sorted.map(function (p, idx) {
        var num = m.payments.length - idx;
        var waive = Store.isWaivePayment(p);
        return (
          '<div class="pay-hist-item' + (waive ? ' is-waive' : '') + '">' +
            '<div>' +
              '<div class="pay-hist-amt' + (waive ? ' is-waive' : '') + '">' +
                (waive ? 'ยกเว้น ' + Store.formatMoney(p.amount) + '<span class="waive-tag">ปิดยอดส่วนต่าง</span>' : '+' + Store.formatMoney(p.amount)) +
              '</div>' +
              '<div class="pay-hist-meta">' + (waive ? 'รายการปิดยอด' : 'งวดที่ ' + num) + ' • ' +
                Store.escapeHtml(Store.getMethodLabel(p.method)) +
                (p.date ? ' • ' + Store.formatThaiDateTime(p.date) : '') +
                (p.note ? ' • ' + Store.escapeHtml(p.note) : '') +
              '</div>' +
            '</div>' +
            '<button type="button" class="icon-btn" data-del-pay="' + p.id + '" title="' + (waive ? 'ยกเลิกการปิดยอดส่วนต่าง' : 'ลบรายการจ่ายนี้') + '" aria-label="ลบรายการจ่าย">' +
              '<svg class="ic"><use href="#i-trash"/></svg>' +
            '</button>' +
          '</div>'
        );
      }).join('');
    }

    $('fMemName').value = m.name;
    $('fMemContact').value = m.contact || '';
    $('fMemDue').value = m.amountDue;
    $('fMemNote').value = m.note || '';

    $('tabSlipCount').textContent = (m.slipIds || []).length;
    renderModalSlipGrid(m);
  }

  function renderModalSlipGrid(member) {
    var grid = $('modalSlipGrid');
    var ids = member.slipIds || [];
    if (ids.length === 0) {
      grid.innerHTML = '';
      return;
    }
    Store.slips.getMany(ids).then(function (records) {
      if (ui.activeMemberId !== member.id) return;
      if (records.length === 0) {
        grid.innerHTML = '<div class="pay-hist-empty">ไม่พบไฟล์รูปสลิปในเบราว์เซอร์ (อาจถูกนำเข้าโดยไม่รวมรูป)</div>';
        return;
      }
      grid.innerHTML = records.map(function (rec, idx) {
        ui.slipCache.set(rec.id, rec.dataUrl);
        return (
          '<div class="slip-card">' +
            '<div class="slip-card-img-wrap" data-open-lb="' + idx + '">' +
              '<img src="' + rec.dataUrl + '" alt="สลิป ' + (idx + 1) + '">' +
            '</div>' +
            '<div class="slip-card-foot">' +
              '<span class="slip-card-info" title="' + Store.escapeHtml(rec.name) + '">' +
                Store.formatBytes(rec.size) +
              '</span>' +
              '<button type="button" class="icon-btn" style="width:26px;height:26px" data-del-slip="' + rec.id + '" title="ลบรูปสลิป">' +
                '<svg class="ic" style="width:13px;height:13px"><use href="#i-trash"/></svg>' +
              '</button>' +
            '</div>' +
          '</div>'
        );
      }).join('');
    });
  }

  function handleAddPayment(e) {
    e.preventDefault();
    var list = getActiveList();
    var m = findMember(list, ui.activeMemberId);
    if (!m) return;
    var amt = Store.round2($('fPayAmount').value);
    if (!Number.isFinite(amt) || amt <= 0) {
      showToast('กรุณาระบุยอดเงินมากกว่า 0', { error: true });
      return;
    }

    m.payments.push({
      id: Store.uid('pay'),
      amount: amt,
      date: $('fPayDate').value || Store.nowLocalDateTime(),
      method: $('fPayMethod').value || 'promptpay',
      note: $('fPayNote').value.trim()
    });
    m.markedPaid = false;
    persist(true);
    renderAll();
    renderMemberModalContent();
    showToast('บันทึกยอดรับ ' + Store.formatMoney(amt) + ' แล้ว');
  }

  function handleSaveMemberInfo(e) {
    e.preventDefault();
    var list = getActiveList();
    var m = findMember(list, ui.activeMemberId);
    if (!m) return;
    var name = $('fMemName').value.trim();
    if (!name) return;
    m.name = name;
    m.contact = $('fMemContact').value.trim();
    m.amountDue = Math.max(0, Store.round2($('fMemDue').value || 0));
    m.note = $('fMemNote').value.trim();
    persist(true);
    renderAll();
    renderMemberModalContent();
    showToast('บันทึกข้อมูล "' + name + '" แล้ว');
  }

  function attachSlipFiles(memberId, fileList) {
    var list = getActiveList();
    var m = findMember(list, memberId);
    if (!m || !fileList || fileList.length === 0) return;

    var files = Array.from(fileList).filter(function (f) {
      return !f.type || f.type.startsWith('image/');
    });
    if (files.length === 0) {
      showToast('รองรับเฉพาะไฟล์รูปภาพ (JPG, PNG, WebP)', { error: true });
      return;
    }

    Promise.all(files.map(function (file) {
      return Store.slips.compress(file, 1100, 0.78).then(function (comp) {
        var record = {
          id: Store.uid('slp'),
          listId: list.id,
          memberId: m.id,
          name: comp.name,
          mime: comp.mime,
          size: comp.size,
          width: comp.width,
          height: comp.height,
          createdAt: new Date().toISOString(),
          dataUrl: comp.dataUrl
        };
        return Store.slips.put(record);
      });
    })).then(function (saved) {
      saved.forEach(function (rec) {
        m.slipIds.push(rec.id);
        ui.slipCache.set(rec.id, rec.dataUrl);
      });
      persist(true);
      renderAll();
      if (ui.activeMemberId === m.id) {
        renderMemberModalContent();
      }
      showToast('แนบสลิป ' + saved.length + ' รูปให้ "' + m.name + '" แล้ว');
    }).catch(function (err) {
      showToast(err && err.message ? err.message : 'ไม่สามารถบันทึกรูปสลิปได้', { error: true });
    });
  }

  function deleteSlip(memberId, slipId) {
    var list = getActiveList();
    var m = findMember(list, memberId);
    if (!m) return;
    m.slipIds = (m.slipIds || []).filter(function (id) { return id !== slipId; });
    ui.slipCache.delete(slipId);
    Store.slips.delete(slipId).then(function () {
      persist(true);
      renderAll();
      if (ui.activeMemberId === m.id) renderMemberModalContent();
      showToast('ลบรูปสลิปแล้ว');
    });
  }

  // ---- Lightbox ----

  function openLightbox(memberId, startIdx) {
    var list = getActiveList();
    var m = findMember(list, memberId);
    if (!m || !m.slipIds || m.slipIds.length === 0) return;

    Store.slips.getMany(m.slipIds).then(function (records) {
      if (records.length === 0) {
        showToast('ไม่พบข้อมูลรูปสลิปในเบราว์เซอร์นี้', { error: true });
        return;
      }
      ui.lightbox = {
        memberId: memberId,
        memberName: m.name,
        slips: records,
        index: Math.max(0, Math.min(startIdx || 0, records.length - 1))
      };
      renderLightbox();
      $('slipLightbox').hidden = false;
      document.body.style.overflow = 'hidden';
    });
  }

  function renderLightbox() {
    var lb = ui.lightbox;
    var rec = lb.slips[lb.index];
    if (!rec) return;
    $('lightboxImg').src = rec.dataUrl;
    $('lightboxMeta').textContent =
      lb.memberName + ' — สลิป ' + (lb.index + 1) + '/' + lb.slips.length +
      ' (' + Store.formatBytes(rec.size) + ' • ' + Store.formatThaiDateTime(rec.createdAt) + ')';
    $('btnLbPrev').hidden = lb.slips.length <= 1;
    $('btnLbNext').hidden = lb.slips.length <= 1;
  }

  function closeLightbox() {
    $('slipLightbox').hidden = true;
    $('lightboxImg').src = '';
    var anyOpen = document.querySelector('.modal-backdrop:not([hidden])');
    if (!anyOpen) document.body.style.overflow = '';
  }

  // ---- Waive / Forgive Shortfall ----

  function waiveMemberShortfall(list, member, reason) {
    if (!list || !member) return false;
    var t = Store.computeMemberTotals(member);
    if (t.remaining <= 0) {
      showToast('รายการนี้ไม่มียอดขาดให้ยกเว้นแล้ว');
      return false;
    }
    var snap = snapshotState();
    var waivedAmt = t.remaining;
    member.payments.push({
      id: Store.uid('pay'),
      amount: waivedAmt,
      date: Store.nowLocalDateTime(),
      method: 'waive',
      note: String(reason || '').trim() || 'ยกเว้นส่วนต่าง (ปิดยอด)',
      isWaive: true
    });
    member.markedPaid = false;
    persist(true);
    renderAll();
    if (ui.activeMemberId === member.id) renderMemberModalContent();
    showToast('ปิดยอดให้ "' + member.name + '" (ยกเว้นส่วนต่าง ' + Store.formatMoney(waivedAmt) + ') แล้ว', {
      onUndo: function () {
        restoreSnapshot(snap);
        if (ui.activeMemberId === member.id) renderMemberModalContent();
      }
    });
    return true;
  }

  // ---- Quick Underpaid / Shortfall Modal ----

  function openQuickShortModal(memberId) {
    var list = getActiveList();
    var m = findMember(list, memberId);
    if (!m) return;
    var t = Store.computeMemberTotals(m);
    ui.quickShortMemberId = memberId;

    $('modalQuickShortTitle').textContent = 'บันทึกยอดโอนไม่ครบ — ' + m.name;
    $('qsSummaryStrip').innerHTML =
      '<div class="ms-cell"><div class="ms-label">ยอดต้องจ่าย</div><div class="ms-val">' + Store.formatMoney(t.due) + '</div></div>' +
      '<div class="ms-cell"><div class="ms-label">โอนแล้วก่อนหน้า</div><div class="ms-val paid">' + Store.formatMoney(t.paid) + '</div></div>' +
      '<div class="ms-cell"><div class="ms-label">ยังขาดอยู่</div><div class="ms-val rem">' + Store.formatMoney(t.remaining) + '</div></div>';

    var chips = [];
    if (t.remaining >= 20) {
      var half = Store.round2(t.remaining / 2);
      chips.push({ label: '50% (' + Store.formatMoneyPlain(half) + ')', val: half });
    }
    [20, 50, 100].forEach(function (deduct) {
      if (t.remaining > deduct) {
        var v = Store.round2(t.remaining - deduct);
        chips.push({ label: 'ขาด ' + deduct + ' (' + Store.formatMoneyPlain(v) + ')', val: v });
      }
    });
    $('qsQuickChips').innerHTML = chips.map(function (c) {
      return '<button type="button" class="mini-chip" data-qs-chip="' + c.val + '">' + Store.escapeHtml(c.label) + '</button>';
    }).join('');

    $('fQsAmount').value = '';
    $('fQsMethod').value = 'promptpay';
    $('fQsNote').value = '';
    $('qsWaiveRow').hidden = t.remaining <= 0;
    updateQuickShortDiff();
    openModal('modalQuickShort');
  }

  function updateQuickShortDiff() {
    var list = getActiveList();
    var m = findMember(list, ui.quickShortMemberId);
    var box = $('qsLiveDiff');
    if (!m || !box) return;
    var t = Store.computeMemberTotals(m);
    var entered = Store.round2($('fQsAmount').value || 0);

    if (!Number.isFinite(entered) || entered <= 0) {
      box.className = 'qs-live-diff';
      box.textContent = 'กรอกยอดที่โอนมาจริง ระบบจะคำนวณส่วนต่างที่ขาดให้ทันที';
      return;
    }

    var newSettled = Store.round2(t.settled + entered);
    var newRem = Store.round2(t.due - newSettled);
    var pct = t.due > 0 ? Math.min(100, Math.round((newSettled / t.due) * 100)) : 100;

    if (newRem > 0) {
      box.className = 'qs-live-diff is-short';
      box.textContent = 'โอนไม่ครบ — จะยังขาดอีก ' + Store.formatMoney(newRem) + ' (จ่ายแล้ว ' + pct + '%)';
    } else if (newRem === 0) {
      box.className = 'qs-live-diff is-full';
      box.textContent = 'ครบยอดพอดี! สถานะจะเปลี่ยนเป็น "จ่ายครบแล้ว"';
    } else {
      box.className = 'qs-live-diff is-over';
      box.textContent = 'โอนเกินยอด ' + Store.formatMoney(Math.abs(newRem)) + ' (รอทอน)';
    }
  }

  function submitQuickShort(afterAction) {
    var list = getActiveList();
    var m = findMember(list, ui.quickShortMemberId);
    if (!list || !m) return;
    var amt = Store.round2($('fQsAmount').value);
    if (!Number.isFinite(amt) || amt <= 0) {
      showToast('กรุณาระบุยอดเงินที่โอนมาจริงมากกว่า 0', { error: true });
      $('fQsAmount').focus();
      return;
    }
    var snap = snapshotState();
    m.payments.push({
      id: Store.uid('pay'),
      amount: amt,
      date: Store.nowLocalDateTime(),
      method: $('fQsMethod').value || 'promptpay',
      note: $('fQsNote').value.trim() || 'โอนไม่ครบยอด'
    });
    m.markedPaid = false;
    persist(true);
    closeModal('modalQuickShort');
    renderAll();

    var afterT = Store.computeMemberTotals(m);
    if (afterAction === 'qr' && afterT.remaining > 0) {
      showToast('บันทึก ' + Store.formatMoney(amt) + ' แล้ว (ขาดอีก ' + Store.formatMoney(afterT.remaining) + ')');
      openQrModal(m.id);
    } else if (afterAction === 'remind') {
      var msg = Store.buildSingleReminder(list, m, state.settings);
      copyText(msg).then(function () {
        showToast('บันทึกยอดและคัดลอกข้อความทวงส่วนต่างให้ "' + m.name + '" แล้ว');
      });
    } else {
      var msgTxt = afterT.remaining > 0
        ? 'บันทึกยอด ' + Store.formatMoney(amt) + ' ให้ "' + m.name + '" (ยังขาด ' + Store.formatMoney(afterT.remaining) + ')'
        : 'บันทึกยอด ' + Store.formatMoney(amt) + ' ให้ "' + m.name + '" ครบแล้ว';
      showToast(msgTxt, { onUndo: function () { restoreSnapshot(snap); } });
    }
  }

  // ---- Cross-List Outstanding & Underpaid Overview Modal ----

  function resolveFallbackPromptPay() {
    if (state.settings && state.settings.defaultPromptPayId) {
      return { id: state.settings.defaultPromptPayId, name: state.settings.defaultPromptPayName || '' };
    }
    var active = getActiveList();
    if (active && active.promptPayId) {
      return { id: active.promptPayId, name: active.promptPayName || '' };
    }
    for (var i = 0; i < state.lists.length; i++) {
      if (!state.lists[i].archived && state.lists[i].promptPayId) {
        return { id: state.lists[i].promptPayId, name: state.lists[i].promptPayName || '' };
      }
    }
    return { id: '', name: '' };
  }

  function openCrossDebtModal(initialFilter) {
    ui.crossDebtFilter = initialFilter || 'all';
    ui.crossDebtSearch = '';
    $('cdSearchInput').value = '';
    renderCrossDebtModal();
    closeMobileSidebar();
    openModal('modalCrossDebt');
  }

  function renderCrossDebtModal() {
    var agg = Store.aggregateCrossListDebts(state.lists);

    $('cdKpiStrip').innerHTML =
      '<div class="ms-cell"><div class="ms-label">จำนวนคนที่ยังค้าง</div><div class="ms-val">' + agg.totalDebtors + ' คน</div></div>' +
      '<div class="ms-cell"><div class="ms-label">ขาดจากจ่ายไม่ครบ (' + agg.partialDebtorsCount + ' คน)</div><div class="ms-val" style="color:var(--partial)">' + Store.formatMoney(agg.partialShortfallTotal) + '</div></div>' +
      '<div class="ms-cell"><div class="ms-label">ยอดขาดรวมทุกรายการ</div><div class="ms-val rem">' + Store.formatMoney(agg.totalRemaining) + '</div></div>';

    $('cdCntAll').textContent = agg.totalDebtors;
    $('cdCntPartial').textContent = agg.partialDebtorsCount;
    $('cdCntMulti').textContent = agg.multiListCount;

    document.querySelectorAll('#cdFilterBar .chip').forEach(function (b) {
      b.classList.toggle('active', b.dataset.cdFilter === ui.crossDebtFilter);
    });

    var q = ui.crossDebtSearch.trim().toLowerCase();
    var filtered = agg.debtors.filter(function (d) {
      if (ui.crossDebtFilter === 'partial' && !d.hasPartial) return false;
      if (ui.crossDebtFilter === 'multi' && d.listCount < 2) return false;
      if (q) {
        var hay = (d.displayName + ' ' + (d.contact || '') + ' ' + d.items.map(function (i) { return i.listTitle; }).join(' ')).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    $('btnCdExportCsv').disabled = agg.totalDebtors === 0;
    $('btnCdCopySummary').disabled = filtered.length === 0;
    if ($('btnCdShareSummary')) $('btnCdShareSummary').disabled = filtered.length === 0;

    var listEl = $('cdList');
    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="cd-empty">' +
        (agg.totalDebtors === 0 ? '🎉 ไม่มีคนค้างหรือจ่ายไม่ครบในรายการที่เปิดอยู่เลยครับ!' : 'ไม่พบรายชื่อตามตัวกรองที่เลือก') +
      '</div>';
      return;
    }

    listEl.innerHTML = filtered.map(function (d) {
      var rowsHtml = d.items.map(function (it) {
        var statusTxt = it.status === 'partial'
          ? 'โอนแล้ว ' + Store.formatMoney(it.paid) + ' / ' + Store.formatMoney(it.due) + ' • <span class="rem">ขาด ' + Store.formatMoney(it.remaining) + '</span>'
          : 'ยังไม่จ่าย • <span class="rem">ค้าง ' + Store.formatMoney(it.remaining) + '</span>';
        return (
          '<div class="cd-item-row">' +
            '<div class="cd-item-info">' +
              '<div class="cd-item-title">' + Store.escapeHtml(it.listTitle) +
                (it.isOverdue ? ' <span class="nav-tag-overdue">(เลยกำหนด)</span>' : '') +
              '</div>' +
              '<div class="cd-item-meta">' + statusTxt + '</div>' +
            '</div>' +
            '<div class="cd-item-btns">' +
              '<button type="button" class="btn btn-sm btn-secondary" data-cd-act="goto" data-list-id="' + Store.escapeHtml(it.listId) + '" data-member-id="' + Store.escapeHtml(it.memberId) + '">เปิดดู</button>' +
              '<button type="button" class="btn btn-sm btn-primary" data-cd-act="pay-one" data-list-id="' + Store.escapeHtml(it.listId) + '" data-member-id="' + Store.escapeHtml(it.memberId) + '">เติมครบ</button>' +
            '</div>' +
          '</div>'
        );
      }).join('');

      return (
        '<div class="cd-card">' +
          '<div class="cd-card-head">' +
            '<div class="cd-person-title">' +
              '<span class="cd-person-name">' + Store.escapeHtml(d.displayName) + '</span>' +
              (d.contact ? '<span class="person-contact">' + Store.escapeHtml(d.contact) + '</span>' : '') +
              '<span class="pill-badge">' + d.listCount + ' รายการ</span>' +
              (d.hasPartial ? '<span class="status-badge status-partial">มีจ่ายไม่ครบ</span>' : '') +
            '</div>' +
            '<div class="cd-total-rem">ขาดรวม ' + Store.formatMoney(d.totalRemaining) + '</div>' +
          '</div>' +
          '<div class="cd-items">' + rowsHtml + '</div>' +
          '<div class="cd-card-foot">' +
            '<button type="button" class="btn btn-sm btn-promptpay" data-cd-act="qr-all" data-key="' + Store.escapeHtml(d.key) + '">' +
              '<svg class="ic"><use href="#i-qr"/></svg>QR รวมยอด (' + Store.formatMoneyPlain(d.totalRemaining) + ')' +
            '</button>' +
            '<button type="button" class="btn btn-sm btn-secondary" data-cd-act="remind-all" data-key="' + Store.escapeHtml(d.key) + '">' +
              '<svg class="ic"><use href="#i-copy"/></svg>คัดลอกทวงรวม' +
            '</button>' +
            '<button type="button" class="btn btn-sm btn-primary" data-cd-act="pay-all" data-key="' + Store.escapeHtml(d.key) + '">' +
              '<svg class="ic"><use href="#i-check"/></svg>จ่ายครบทั้งหมด' +
            '</button>' +
          '</div>' +
        '</div>'
      );
    }).join('');
  }

  // ---- PromptPay QR Modal ----

  function openQrCustom(options) {
    options = options || {};
    var pp = options.promptPay || resolveFallbackPromptPay();
    ui.qrContext = {
      memberId: options.memberId || null,
      personName: options.personName || '',
      listTitle: options.listTitle || 'หารกัน'
    };
    $('modalQrTitle').textContent = options.title || ('QR พร้อมเพย์ — ' + (options.personName || options.listTitle || 'หารกัน'));
    $('fQrId').value = pp.id || '';
    $('fQrName').value = pp.name || '';
    $('fQrAmount').value = options.amount > 0 ? options.amount : '';

    var tag = $('qrPersonTag');
    tag.textContent = options.personName ? ('ผู้ชำระ: ' + options.personName + (options.subtitle ? ' (' + options.subtitle + ')' : '')) : ui.qrContext.listTitle;
    tag.hidden = false;

    renderQrPreview();
    openModal('modalQr');
  }

  function openQrModal(memberId) {
    var list = getActiveList();
    if (!list) return;
    var pp = Store.resolvePromptPay(list, state.settings);
    var m = memberId ? findMember(list, memberId) : null;
    var t = m ? Store.computeMemberTotals(m) : null;

    var initialAmt = 0;
    if (m && t) {
      initialAmt = t.remaining > 0 ? t.remaining : (t.due > 0 ? t.due : 0);
    } else if (list.defaultAmount > 0) {
      initialAmt = list.defaultAmount;
    }

    openQrCustom({
      memberId: m ? m.id : null,
      personName: m ? m.name : '',
      listTitle: list.title,
      amount: initialAmt,
      promptPay: pp,
      subtitle: (m && t && t.status === 'partial') ? 'ยอดขาด' : ''
    });
  }

  function renderQrPreview() {
    var rawId = $('fQrId').value.trim();
    var rawAmt = $('fQrAmount').value.trim();
    var name = $('fQrName').value.trim();
    var canvas = $('qrCanvas');
    var errBox = $('qrErrorBox');
    var dlBtn = $('btnQrDownloadPng');
    var shareBtn = $('btnQrSharePng');
    var copyIdBtn = $('btnQrCopyId');

    var info = PromptPay.detectType(rawId);
    if (!info.valid) {
      canvas.hidden = true;
      errBox.hidden = false;
      errBox.textContent = rawId ? info.reason : 'กรุณากรอกเลขพร้อมเพย์ด้านล่างเพื่อสร้าง QR Code';
      $('qrAmountDisplay').textContent = '';
      $('qrAccountDisplay').textContent = name;
      $('qrIdDisplay').textContent = '';
      dlBtn.disabled = true;
      if (shareBtn) shareBtn.disabled = true;
      copyIdBtn.disabled = true;
      return;
    }

    try {
      var numAmt = rawAmt !== '' ? Number(rawAmt) : 0;
      var payload = PromptPay.buildPayload(rawId, numAmt);
      QR.renderToCanvas(canvas, payload, { size: 240, quietZone: 3 });
      canvas.hidden = false;
      errBox.hidden = true;
      dlBtn.disabled = false;
      if (shareBtn) shareBtn.disabled = false;
      copyIdBtn.disabled = false;

      var amtEl = $('qrAmountDisplay');
      if (Number.isFinite(numAmt) && numAmt > 0) {
        amtEl.textContent = Store.formatMoney(numAmt, { alwaysDecimals: true });
        amtEl.className = 'qr-amount-display tabular';
      } else {
        amtEl.textContent = 'ไม่ระบุยอด (สแกนแล้วกรอกเอง)';
        amtEl.className = 'qr-amount-display open';
      }
      $('qrAccountDisplay').textContent = name;
      $('qrIdDisplay').textContent = info.label + ': ' + PromptPay.formatId(rawId);
    } catch (err) {
      canvas.hidden = true;
      errBox.hidden = false;
      errBox.textContent = err.message || 'ไม่สามารถสร้าง QR Code ได้';
      dlBtn.disabled = true;
      if (shareBtn) shareBtn.disabled = true;
    }
  }

  function buildQrShareCardData() {
    var rawId = $('fQrId').value.trim();
    var rawAmt = $('fQrAmount').value.trim();
    var numAmt = rawAmt !== '' ? Number(rawAmt) : 0;
    var shareCanvas = PromptPay.renderShareCard({
      promptPayId: rawId,
      amount: numAmt > 0 ? numAmt : 0,
      accountName: $('fQrName').value.trim(),
      listTitle: ui.qrContext.listTitle,
      personName: ui.qrContext.personName
    });
    var parts = ['promptpay', safeFilename(ui.qrContext.listTitle)];
    if (ui.qrContext.personName) parts.push(safeFilename(ui.qrContext.personName));
    if (numAmt > 0) parts.push(String(Store.round2(numAmt)));
    return { canvas: shareCanvas, filename: parts.join('_') + '.png' };
  }

  function handleDownloadQrPng() {
    try {
      var card = buildQrShareCardData();
      var bridge = getAndroidBridge();
      if (bridge && typeof bridge.saveFile === 'function') {
        var raw = bridge.saveFile(card.filename, 'image/png', card.canvas.toDataURL('image/png'));
        var res = JSON.parse(raw || '{}');
        if (res.ok) showToast('บันทึกรูป QR ไว้ที่ ' + (res.location || 'แกลเลอรี') + ' แล้ว');
        else showToast(res.error || 'ไม่สามารถบันทึกรูป QR ได้', { error: true });
        return;
      }
      if (card.canvas.toBlob) {
        card.canvas.toBlob(function (blob) {
          if (blob) downloadBlob(blob, card.filename, 'image/png', 'บันทึกรูป QR พร้อมเพย์แล้ว');
        }, 'image/png');
      } else {
        var a = document.createElement('a');
        a.href = card.canvas.toDataURL('image/png');
        a.download = card.filename;
        a.click();
        showToast('บันทึกรูป QR พร้อมเพย์แล้ว');
      }
    } catch (err) {
      showToast(err.message || 'ไม่สามารถสร้างรูป QR ได้', { error: true });
    }
  }

  function handleShareQrPng() {
    var bridge = getAndroidBridge();
    if (!bridge || typeof bridge.shareFile !== 'function') return;
    try {
      var card = buildQrShareCardData();
      var raw = bridge.shareFile(card.filename, 'image/png', card.canvas.toDataURL('image/png'), 'แชร์ QR พร้อมเพย์');
      var res = JSON.parse(raw || '{}');
      if (!res.ok) showToast(res.error || 'ไม่สามารถแชร์รูป QR ได้', { error: true });
    } catch (err) {
      showToast(err.message || 'ไม่สามารถสร้างรูป QR ได้', { error: true });
    }
  }

  // ---- LINE Summary Modal ----

  function openSummaryModal(forcedPreset) {
    var list = getActiveList();
    if (!list) return;
    var p = state.settings.summaryPrefs;
    if (typeof forcedPreset === 'string' && forcedPreset) {
      p.preset = forcedPreset;
    }
    $('sumShowAmount').checked = p.showAmount !== false;
    $('sumShowTotals').checked = p.showTotals !== false;
    $('sumShowDueDate').checked = p.showDueDate !== false;
    $('sumShowPromptPay').checked = p.showPromptPay !== false;
    $('sumShowDate').checked = Boolean(p.showDate);
    $('sumShowNote').checked = Boolean(p.showNote);

    document.querySelectorAll('#summaryPresetBar .chip').forEach(function (b) {
      b.classList.toggle('active', b.dataset.preset === (p.preset || 'standard'));
    });

    regenerateSummaryText();
    openModal('modalSummary');
  }

  function regenerateSummaryText() {
    var list = getActiveList();
    if (!list) return;
    var p = state.settings.summaryPrefs;
    p.showAmount = $('sumShowAmount').checked;
    p.showTotals = $('sumShowTotals').checked;
    p.showDueDate = $('sumShowDueDate').checked;
    p.showPromptPay = $('sumShowPromptPay').checked;
    p.showDate = $('sumShowDate').checked;
    p.showNote = $('sumShowNote').checked;
    persist();

    var text = Store.buildLineSummary(list, p, state.settings);
    $('summaryPreviewArea').value = text;
    $('summaryCharCount').textContent = text.length.toLocaleString('th-TH') + ' ตัวอักษร';
  }

  // ---- Backup / Export / Restore ----

  function exportCurrentListCsv() {
    var list = getActiveList();
    if (!list) return;
    var csv = Store.buildListCsv(list);
    downloadBlob(
      csv,
      'เช็คลิสต์_' + safeFilename(list.title) + '_' + Store.todayIso() + '.csv',
      'text/csv;charset=utf-8;',
      'ส่งออกไฟล์ CSV เรียบร้อยแล้ว'
    );
  }

  function exportAllListsCsv() {
    if (state.lists.length === 0) {
      showToast('ยังไม่มีรายการให้ส่งออก', { error: true });
      return;
    }
    var csv = Store.buildAllListsCsv(state.lists);
    downloadBlob(
      csv,
      'สรุปทุกรายการ_หารกัน_' + Store.todayIso() + '.csv',
      'text/csv;charset=utf-8;',
      'ส่งออกสรุปทุกรายการ (.csv) แล้ว'
    );
  }

  function openBackupModal() {
    var totalPeople = state.lists.reduce(function (acc, l) { return acc + l.members.length; }, 0);
    $('btnBackupCsvCurrent').disabled = !getActiveList();
    $('btnBackupCsvAll').disabled = state.lists.length === 0;

    $('storageStatsBox').innerHTML =
      '<div class="stat-mini"><span>จำนวนรายการ</span><strong>' + state.lists.length + ' รายการ</strong></div>' +
      '<div class="stat-mini"><span>รายชื่อทั้งหมด</span><strong>' + totalPeople + ' คน</strong></div>' +
      '<div class="stat-mini"><span>รูปสลิปในเครื่อง</span><strong id="statSlipsVal">กำลังคำนวณ...</strong></div>';

    Store.slips.stats().then(function (st) {
      var el = $('statSlipsVal');
      if (el) el.textContent = st.count + ' รูป (' + Store.formatBytes(st.totalBytes) + ')';
    });

    openModal('modalBackup');
  }

  function handleBackupJson() {
    var includeSlips = $('chkIncludeSlips').checked;
    var slipPromise = includeSlips ? Store.slips.getAll() : Promise.resolve([]);
    slipPromise.then(function (slips) {
      var payload = {
        app: 'hankun',
        schemaVersion: Store.SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        includeSlips: includeSlips,
        state: state,
        slips: slips
      };
      var json = JSON.stringify(payload, null, 2);
      var suffix = includeSlips && slips.length > 0 ? '_with_slips' : '';
      downloadBlob(
        json,
        'hankun_backup_' + Store.todayIso() + suffix + '.json',
        'application/json;charset=utf-8;',
        'ดาวน์โหลดไฟล์สำรองเรียบร้อยแล้ว' + (includeSlips ? ' (รวม ' + slips.length + ' สลิป)' : '')
      );
    });
  }

  function handleRestoreFile(file) {
    if (!file) return;
    var mode = $('fRestoreMode').value;
    var reader = new FileReader();
    reader.onerror = function () { showToast('ไม่สามารถอ่านไฟล์สำรองได้', { error: true }); };
    reader.onload = function () {
      var parsed;
      try {
        parsed = JSON.parse(reader.result);
      } catch (err) {
        showToast('ไฟล์ JSON ไม่ถูกต้อง', { error: true });
        return;
      }

      var incomingState = parsed && parsed.state ? parsed.state : parsed;
      if (!incomingState || !Array.isArray(incomingState.lists)) {
        showToast('ไม่พบข้อมูลรายการที่รองรับในไฟล์นี้', { error: true });
        return;
      }
      var incomingSlips = Array.isArray(parsed.slips) ? parsed.slips : [];
      var includedSlipSet = new Set(incomingSlips.map(function (s) { return s.id; }));

      var cleanIncoming = Store.sanitizeState(incomingState);
      if (parsed.includeSlips === false) {
        cleanIncoming.lists.forEach(function (l) {
          l.members.forEach(function (m) {
            m.slipIds = m.slipIds.filter(function (id) { return includedSlipSet.has(id); });
          });
        });
      }

      var confirmMsg = mode === 'replace'
        ? 'แทนที่ข้อมูลทั้งหมดในเครื่องด้วยไฟล์นี้ (' + cleanIncoming.lists.length + ' รายการ, ' + incomingSlips.length + ' รูปสลิป)?\nข้อมูลเดิมจะถูกลบทิ้งทั้งหมด'
        : 'รวมเพิ่ม ' + cleanIncoming.lists.length + ' รายการ (' + incomingSlips.length + ' รูปสลิป) เข้ากับข้อมูลเดิม?';

      showConfirm({
        title: mode === 'replace' ? 'ยืนยันการแทนที่ข้อมูลทั้งหมด' : 'ยืนยันการนำเข้าข้อมูล',
        message: confirmMsg,
        okText: mode === 'replace' ? 'แทนที่ทั้งหมด' : 'นำเข้าข้อมูล',
        okClass: mode === 'replace' ? 'btn-danger' : 'btn-primary'
      }).then(function (ok) {
        if (!ok) return;
        if (mode === 'replace') {
          Store.slips.clearAll().then(function () {
            ui.slipCache.clear();
            return Promise.all(incomingSlips.map(function (s) {
              if (!s || !s.id || !s.dataUrl) return Promise.resolve();
              ui.slipCache.set(s.id, s.dataUrl);
              return Store.slips.put(s);
            }));
          }).then(function () {
            state = cleanIncoming;
            ui.selectedIds.clear();
            applyTheme(state.settings.theme);
            persist();
            closeModal('modalBackup');
            renderAll();
            showToast('กู้คืนข้อมูลเรียบร้อยแล้ว (' + state.lists.length + ' รายการ)');
          });
        } else {
          var merged = Store.mergeImportedState(state, cleanIncoming, incomingSlips);
          Promise.all(merged.slips.map(function (s) {
            ui.slipCache.set(s.id, s.dataUrl);
            return Store.slips.put(s);
          })).then(function () {
            state = merged.state;
            ui.selectedIds.clear();
            persist();
            closeModal('modalBackup');
            renderAll();
            showToast('นำเข้าเพิ่ม ' + merged.addedCount + ' รายการเรียบร้อยแล้ว');
          });
        }
      });
    };
    reader.readAsText(file);
  }

  function handleFactoryReset() {
    showConfirm({
      title: 'ล้างข้อมูลทั้งหมด?',
      message: 'ทุกรายการ รายชื่อ ประวัติการจ่าย และรูปสลิปทั้งหมดจะถูกลบออกจากเบราว์เซอร์นี้ทันที แนะนำให้สำรองเป็นไฟล์ JSON ก่อน',
      okText: 'ล้างทั้งหมด'
    }).then(function (ok) {
      if (!ok) return;
      Store.slips.clearAll().then(function () {
        ui.slipCache.clear();
        ui.selectedIds.clear();
        state = {
          schemaVersion: Store.SCHEMA_VERSION,
          activeListId: null,
          settings: Object.assign(Store.createDefaultSettings(), {
            theme: state.settings.theme,
            demoBannerDismissed: true
          }),
          lists: []
        };
        persist();
        closeModal('modalBackup');
        renderAll();
        showToast('ล้างข้อมูลทั้งหมดเรียบร้อยแล้ว');
      });
    });
  }

  // ---- Global Settings Modal ----

  function openSettingsModal() {
    $('fSetPpId').value = state.settings.defaultPromptPayId || '';
    $('fSetPpName').value = state.settings.defaultPromptPayName || '';
    updatePromptPayHint('fSetPpId', 'fSetPpHint');
    openModal('modalSettings');
  }

  function handleSaveSettings(e) {
    e.preventDefault();
    var raw = $('fSetPpId').value.trim();
    if (raw && !PromptPay.detectType(raw).valid) {
      showToast('รูปแบบเลขพร้อมเพย์ไม่ถูกต้อง', { error: true });
      $('fSetPpId').focus();
      return;
    }
    state.settings.defaultPromptPayId = raw ? PromptPay.detectType(raw).digits : '';
    state.settings.defaultPromptPayName = $('fSetPpName').value.trim();
    persist();
    closeModal('modalSettings');
    renderWorkspace();
    showToast('บันทึกบัญชีพร้อมเพย์หลักแล้ว');
  }

  // ---- K PLUS Auto-Detection & Free Supabase Cloud Sync ----

  function getCloudSyncConfig() {
    if (!state.settings) state.settings = {};
    if (!state.settings.cloudSync || typeof state.settings.cloudSync !== 'object') {
      state.settings.cloudSync = {
        enabled: false,
        supabaseUrl: '',
        anonKey: '',
        roomCode: '',
        syncSecret: ''
      };
    }
    return state.settings.cloudSync;
  }

  function formatKpTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return n < 10 ? '0' + n : String(n); };
    return p(d.getDate()) + '/' + p(d.getMonth() + 1) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function countPendingIncoming() {
    var log = KPlus ? KPlus.ensureTransferLog(state) : [];
    var cnt = 0;
    for (var i = 0; i < log.length; i++) {
      if (log[i] && log[i].status === 'pending') cnt++;
    }
    return cnt;
  }

  function syncCloudConfigToAndroid() {
    var bridge = getAndroidBridge();
    if (!bridge || typeof bridge.saveCloudConfig !== 'function') return;
    try {
      bridge.saveCloudConfig(JSON.stringify(getCloudSyncConfig()));
    } catch (e) { /* ignore */ }
  }

  function updateKPlusIndicators() {
    if (!KPlus) return;
    var cfg = getCloudSyncConfig();
    var bridge = getAndroidBridge();
    var androidEnabled = false;
    if (bridge && typeof bridge.isNotificationAccessEnabled === 'function') {
      try { androidEnabled = Boolean(bridge.isNotificationAccessEnabled()); } catch (e) { androidEnabled = false; }
    }

    var dotClass = 'kp-dot';
    if (cfg.enabled) {
      if (ui.kplusLastSyncOk === false) dotClass += ' is-err';
      else dotClass += ' is-live';
    } else if (androidEnabled) {
      dotClass += ' is-live';
    } else if (bridge) {
      dotClass += ' is-warn';
    }

    var pending = countPendingIncoming();
    ['kplusStatusDot', 'kplusSidebarDot'].forEach(function (id) {
      var el = $(id);
      if (el) el.className = dotClass;
    });
    ['kplusPendingBadge', 'kplusSidebarBadge'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.hidden = pending === 0;
      el.textContent = String(pending);
    });
    if ($('kpTabPendingCnt')) $('kpTabPendingCnt').textContent = String(pending);
  }

  function handleDetectedTransfer(transfer, opts) {
    if (!KPlus || !transfer) return { action: 'invalid' };
    opts = opts || {};
    var snap = opts.withUndo ? snapshotState() : null;
    var res = KPlus.processIncomingTransfer(state, transfer);
    if (res.action === 'matched') {
      persist(false);
      renderAll();
      if (!$('modalKPlus').hidden) renderKPlusModal();
      showToast(
        'K PLUS เงินเข้า ' + Store.formatMoney(res.record.amount) + ' → ตัดยอดให้ "' + res.record.matchedMemberName + '" แล้ว!',
        snap ? { onUndo: function () { restoreSnapshot(snap); if (!$('modalKPlus').hidden) renderKPlusModal(); } } : undefined
      );
    } else if (res.action === 'pending') {
      persist(false);
      renderAll();
      if (!$('modalKPlus').hidden) renderKPlusModal();
      showToast(
        'K PLUS เงินเข้า ' + Store.formatMoney(res.record.amount) + ' (รอเลือกจับคู่ในกล่อง K PLUS)',
        snap ? { onUndo: function () { restoreSnapshot(snap); if (!$('modalKPlus').hidden) renderKPlusModal(); } } : undefined
      );
    }
    return res;
  }

  function drainAndroidPendingTransfers() {
    var bridge = getAndroidBridge();
    if (!bridge || typeof bridge.getPendingTransfers !== 'function' || !KPlus) return;
    try {
      var raw = bridge.getPendingTransfers();
      var list = JSON.parse(raw || '[]');
      if (!Array.isArray(list) || list.length === 0) return;
      for (var i = list.length - 1; i >= 0; i--) {
        var ev = list[i];
        if (!ev || !ev.eventId) continue;
        var res = handleDetectedTransfer(ev);
        if ((res.action === 'matched' || res.action === 'pending' || res.action === 'duplicate') && typeof bridge.ackTransfer === 'function') {
          bridge.ackTransfer(ev.eventId);
        }
      }
    } catch (e) { /* ignore malformed bridge payload */ }
  }

  function pollCloudTransfers(manual) {
    if (!KPlus) return Promise.resolve();
    var cfg = getCloudSyncConfig();
    if (!cfg.enabled) return Promise.resolve();
    if (ui.kplusSyncInFlight) return Promise.resolve();
    if (!manual && (typeof document !== 'undefined' && document.hidden)) return Promise.resolve();
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      ui.kplusLastSyncOk = false;
      ui.kplusLastSyncMsg = 'ออฟไลน์ — รอเชื่อมต่ออินเทอร์เน็ต';
      updateKPlusIndicators();
      return Promise.resolve();
    }

    ui.kplusSyncInFlight = true;
    return KPlus.cloud.pullTransfers(cfg).then(function (rows) {
      var newlyHandled = 0;
      for (var i = rows.length - 1; i >= 0; i--) {
        var r = handleDetectedTransfer(rows[i]);
        if (r.action === 'matched' || r.action === 'pending') newlyHandled++;
      }
      ui.kplusLastSyncOk = true;
      ui.kplusLastSyncMsg = 'ซิงค์ล่าสุด ' + formatKpTime(new Date().toISOString()) + (newlyHandled > 0 ? ' (พบยอดใหม่ ' + newlyHandled + ' รายการ)' : ' (ยังไม่มีรายการใหม่)');
      if (manual && newlyHandled === 0) {
        showToast('เช็คยอดจากคลาวด์แล้ว — ยังไม่มีรายการใหม่');
      }
    }).catch(function (err) {
      ui.kplusLastSyncOk = false;
      ui.kplusLastSyncMsg = 'ซิงค์ไม่สำเร็จ: ' + (err && err.message ? err.message : 'ตรวจสอบการตั้งค่า');
      if (manual) showToast(ui.kplusLastSyncMsg, { error: true });
    }).finally(function () {
      ui.kplusSyncInFlight = false;
      updateKPlusIndicators();
      if (!$('modalKPlus').hidden) renderKPlusStatusBar();
    });
  }

  function startCloudPoller() {
    if (ui.kplusPollTimer) {
      clearInterval(ui.kplusPollTimer);
      ui.kplusPollTimer = null;
    }
    var cfg = getCloudSyncConfig();
    if (cfg.enabled) {
      pollCloudTransfers(false);
      ui.kplusPollTimer = setInterval(function () {
        pollCloudTransfers(false);
      }, 5000);
    }
    updateKPlusIndicators();
  }

  function switchKPlusTab(tab) {
    ui.activeKPlusTab = tab || 'inbox';
    document.querySelectorAll('#kpTabs .kp-tab').forEach(function (b) {
      b.classList.toggle('active', b.dataset.kptab === ui.activeKPlusTab);
    });
    document.querySelectorAll('#modalKPlus .kp-panel').forEach(function (p) {
      p.classList.toggle('active', p.id === 'kptab-' + ui.activeKPlusTab);
    });
    if (ui.activeKPlusTab === 'guide') {
      renderAndroidRawLog();
    }
  }

  function renderKPlusStatusBar() {
    var bridge = getAndroidBridge();
    if (bridge) {
      var permOk = false;
      try { permOk = typeof bridge.isNotificationAccessEnabled === 'function' && bridge.isNotificationAccessEnabled(); } catch (e) { permOk = false; }
      $('kpAndroidPermDot').className = 'kp-dot ' + (permOk ? 'is-live' : 'is-warn');
      $('kpAndroidPermText').textContent = permOk
        ? 'สิทธิ์อ่านแจ้งเตือน K PLUS: เปิดอยู่พร้อมใช้งาน'
        : 'สิทธิ์อ่านแจ้งเตือน K PLUS: ยังไม่ได้เปิด';
      $('btnKpOpenNotifPerm').textContent = permOk ? 'ตั้งค่าสิทธิ์' : 'เปิดสิทธิ์ตอนนี้';
    }

    var cfg = getCloudSyncConfig();
    var dot = $('kpCloudDot');
    var txt = $('kpCloudPillText');
    var btnNow = $('btnKpSyncNow');
    if (cfg.enabled) {
      btnNow.hidden = false;
      if (ui.kplusLastSyncOk === false) {
        dot.className = 'kp-dot is-err';
        txt.textContent = ui.kplusLastSyncMsg || 'ซิงค์ขึ้นเว็บ: เชื่อมต่อขัดข้อง';
      } else {
        dot.className = 'kp-dot is-live';
        txt.textContent = 'ซิงค์ขึ้นเว็บ: เปิดอยู่ (ห้อง ' + cfg.roomCode + ')' + (ui.kplusLastSyncMsg ? ' • ' + ui.kplusLastSyncMsg : '');
      }
    } else {
      btnNow.hidden = true;
      dot.className = 'kp-dot';
      txt.textContent = 'ซิงค์ขึ้นเว็บ: ปิดอยู่ (ทำงานเฉพาะในเครื่องนี้)';
    }

    if (bridge && typeof bridge.getLastCloudStatus === 'function') {
      try {
        var st = JSON.parse(bridge.getLastCloudStatus() || '{}');
        if (st && st.at) {
          $('kpAndroidCloudStatus').textContent = 'การส่งยอดจากมือถือล่าสุด (' + formatKpTime(st.at) + '): ' + (st.ok ? '✓ ' : '✗ ') + (st.message || '');
        } else {
          $('kpAndroidCloudStatus').textContent = '';
        }
      } catch (e) {
        $('kpAndroidCloudStatus').textContent = '';
      }
    }
  }

  function buildAllUnpaidOptions(cands) {
    var seen = new Set();
    var html = [];
    function pushGroup(label, items) {
      var opts = [];
      items.forEach(function (it) {
        var key = it.listId + '::' + it.memberId;
        if (seen.has(key)) return;
        seen.add(key);
        opts.push(
          '<option value="' + Store.escapeHtml(key) + '">' +
          Store.escapeHtml(it.memberName) + ' (' + Store.escapeHtml(it.listTitle) + ' — ค้าง ' +
          Store.escapeHtml(Store.formatMoney(it.remaining, { alwaysDecimals: true })) + ')</option>'
        );
      });
      if (opts.length > 0) {
        html.push('<optgroup label="' + Store.escapeHtml(label) + '">' + opts.join('') + '</optgroup>');
      }
    }

    pushGroup('ตรงยอดค้างพอดี', cands.exact || []);
    pushGroup('ยอดใกล้เคียง', cands.near || []);

    var others = [];
    (state.lists || []).forEach(function (list) {
      if (!list || list.archived) return;
      (list.members || []).forEach(function (m) {
        var t = Store.computeMemberTotals(m);
        if (t.remaining > 0) {
          others.push({ listId: list.id, listTitle: list.title, memberId: m.id, memberName: m.name, remaining: t.remaining });
        }
      });
    });
    pushGroup('รายชื่ออื่นที่ยังค้าง', others);
    return html.join('');
  }

  function renderKPlusInbox() {
    var list = getActiveList();
    if (list) {
      var unpaidCnt = 0;
      list.members.forEach(function (m) {
        if (!Store.isPaidStatus(Store.computeMemberTotals(m).status)) unpaidCnt++;
      });
      $('kpSatangListHint').textContent = 'รายการปัจจุบัน: "' + list.title + '" (ยังไม่ครบ ' + unpaidCnt + ' คน)';
      $('btnKpAssignSatang').disabled = unpaidCnt === 0;
      $('btnKpClearSatang').disabled = unpaidCnt === 0;
    } else {
      $('kpSatangListHint').textContent = 'ยังไม่ได้เลือกรายการ';
      $('btnKpAssignSatang').disabled = true;
      $('btnKpClearSatang').disabled = true;
    }

    var log = KPlus.ensureTransferLog(state);
    $('btnKpClearLog').disabled = log.length === 0;
    var box = $('kpInboxList');
    if (log.length === 0) {
      box.innerHTML = '<div class="kp-inbox-empty">ยังไม่มีรายการเงินเข้าที่ตรวจพบ — ลองกด "เติมตัวอย่างจากคนยังไม่จ่าย" แล้วกด "จำลองเงินเข้า" ด้านบนได้เลย</div>';
      return;
    }

    box.innerHTML = log.map(function (rec) {
      var cls = rec.status === 'matched' ? 'is-matched' : (rec.status === 'ignored' ? 'is-ignored' : 'is-pending');
      var body = '';
      if (rec.status === 'matched') {
        body = '<div class="kp-inbox-matched">✓ ตัดยอดให้ "' + Store.escapeHtml(rec.matchedMemberName) + '" (' + Store.escapeHtml(rec.matchedListTitle) + ') แล้ว</div>';
      } else if (rec.status === 'ignored') {
        body = '<div class="kp-inbox-meta">ข้ามรายการนี้แล้ว</div>';
      } else {
        var cands = KPlus.findMatchCandidates(state, rec.amount);
        var optHtml = buildAllUnpaidOptions(cands);
        body =
          '<div class="kp-inbox-reason">' + Store.escapeHtml(rec.reason || 'รอเลือกจับคู่') + '</div>' +
          (optHtml
            ? '<div class="kp-assign-row">' +
                '<select class="kp-cand-select" data-event-id="' + Store.escapeHtml(rec.eventId) + '">' + optHtml + '</select>' +
                '<button type="button" class="btn btn-primary btn-xs" data-kp-action="assign" data-event-id="' + Store.escapeHtml(rec.eventId) + '">จับคู่ตัดยอด</button>' +
                '<button type="button" class="btn btn-ghost btn-xs" data-kp-action="ignore" data-event-id="' + Store.escapeHtml(rec.eventId) + '">ข้าม</button>' +
              '</div>'
            : '<div class="kp-assign-row">' +
                '<span class="hint">ไม่มีคนค้างชำระในทุกรายการ</span>' +
                '<button type="button" class="btn btn-ghost btn-xs" data-kp-action="ignore" data-event-id="' + Store.escapeHtml(rec.eventId) + '">ข้าม</button>' +
              '</div>');
      }

      return (
        '<div class="kp-inbox-item ' + cls + '">' +
          '<div class="kp-inbox-top">' +
            '<span class="kp-inbox-amt">+' + Store.escapeHtml(Store.formatMoney(rec.amount, { alwaysDecimals: true })) + '</span>' +
            '<div class="kp-inbox-meta">' +
              '<span class="kp-src-tag">' + Store.escapeHtml(KPlus.formatSourceLabel(rec.source)) + '</span>' +
              '<span>' + Store.escapeHtml(formatKpTime(rec.receivedAt)) + '</span>' +
            '</div>' +
          '</div>' +
          (rec.rawText ? '<div class="kp-inbox-raw">' + Store.escapeHtml(rec.rawText) + '</div>' : '') +
          body +
        '</div>'
      );
    }).join('');
  }

  function renderAndroidRawLog() {
    var bridge = getAndroidBridge();
    var el = $('kpRawLogList');
    if (!el) return;
    if (!bridge || typeof bridge.getRecentNotificationLog !== 'function') {
      el.innerHTML = '';
      return;
    }
    try {
      var rows = JSON.parse(bridge.getRecentNotificationLog() || '[]');
      if (!Array.isArray(rows) || rows.length === 0) {
        el.innerHTML = '<div class="kp-inbox-empty">ยังไม่พบแจ้งเตือนจาก K PLUS บนเครื่องนี้ (เมื่อมีเงินเข้าจะแสดงที่นี่)</div>';
        return;
      }
      el.innerHTML = rows.map(function (r) {
        return (
          '<div class="kp-raw-item ' + (r.accepted ? 'accepted' : '') + '">' +
            '<div class="kp-raw-meta">' +
              '<span>' + Store.escapeHtml((r.source || 'kplus').toUpperCase()) + ' • ' + (r.accepted ? 'จับยอดเงินเข้าสำเร็จ' : 'ข้าม (ไม่ใช่ยอดเงินเข้า)') + '</span>' +
              '<span>' + Store.escapeHtml(formatKpTime(r.at)) + '</span>' +
            '</div>' +
            '<div><strong>' + Store.escapeHtml(r.title || '') + '</strong> ' + Store.escapeHtml(r.body || '') + '</div>' +
          '</div>'
        );
      }).join('');
    } catch (e) {
      el.innerHTML = '<div class="kp-inbox-empty">ไม่สามารถอ่านบันทึกแจ้งเตือนได้</div>';
    }
  }

  function populateKPlusCloudForm() {
    var cfg = getCloudSyncConfig();
    $('fKpCloudEnabled').checked = Boolean(cfg.enabled);
    $('fKpSupabaseUrl').value = cfg.supabaseUrl || '';
    $('fKpAnonKey').value = cfg.anonKey || '';
    $('fKpRoomCode').value = cfg.roomCode || '';
    $('fKpSyncSecret').value = cfg.syncSecret || '';
    $('kpCloudStatusMsg').textContent = '';
    $('kpCloudStatusMsg').className = 'upd-status';
    $('kpBundleBox').hidden = true;
    $('fKpBundleInput').value = '';
  }

  function readKPlusCloudForm() {
    return {
      enabled: $('fKpCloudEnabled').checked,
      supabaseUrl: $('fKpSupabaseUrl').value.trim(),
      anonKey: $('fKpAnonKey').value.trim(),
      roomCode: $('fKpRoomCode').value.trim(),
      syncSecret: $('fKpSyncSecret').value.trim()
    };
  }

  function prefillKPlusSimulator() {
    var list = getActiveList();
    var targetAmt = 350.01;
    var targetName = 'นายสมชาย';
    if (list) {
      for (var i = 0; i < list.members.length; i++) {
        var m = list.members[i];
        var t = Store.computeMemberTotals(m);
        if (t.remaining > 0) {
          targetAmt = t.remaining;
          targetName = m.name;
          break;
        }
      }
    }
    $('fKpSimText').value = 'เงินเข้าบัญชี xxx-x-x1234-x จำนวน ' + targetAmt.toFixed(2) + ' บาท จาก ' + targetName;
  }

  function renderKPlusModal() {
    if (!KPlus) return;
    renderKPlusStatusBar();
    renderKPlusInbox();
    if ($('kpSqlPre') && !$('kpSqlPre').textContent) {
      $('kpSqlPre').textContent = KPlus.SUPABASE_SETUP_SQL;
    }
    if (ui.activeKPlusTab === 'guide') {
      renderAndroidRawLog();
    }
    updateKPlusIndicators();
  }

  function openKPlusModal(initialTab) {
    if (!KPlus) return;
    drainAndroidPendingTransfers();
    populateKPlusCloudForm();
    if (!$('fKpSimText').value.trim()) prefillKPlusSimulator();
    switchKPlusTab(initialTab || ui.activeKPlusTab || 'inbox');
    renderKPlusModal();
    closeMobileSidebar();
    openModal('modalKPlus');
  }

  function encodeSyncBundle(cfg) {
    var json = JSON.stringify({
      hankunSync: 1,
      supabaseUrl: cfg.supabaseUrl,
      anonKey: cfg.anonKey,
      roomCode: cfg.roomCode,
      syncSecret: cfg.syncSecret,
      enabled: true
    });
    return 'HANKUN-SYNC:' + btoa(unescape(encodeURIComponent(json)));
  }

  function decodeSyncBundle(raw) {
    var s = String(raw || '').trim();
    if (!s) throw new Error('กรุณาวางโค้ดชุดตั้งค่าก่อน');
    if (s.indexOf('HANKUN-SYNC:') === 0) {
      var b64 = s.slice('HANKUN-SYNC:'.length).trim();
      s = decodeURIComponent(escape(atob(b64)));
    }
    var obj = JSON.parse(s);
    if (!obj || typeof obj !== 'object') throw new Error('รูปแบบโค้ดไม่ถูกต้อง');
    var v = KPlus.validateCloudConfig({
      enabled: true,
      supabaseUrl: obj.supabaseUrl,
      anonKey: obj.anonKey,
      roomCode: obj.roomCode,
      syncSecret: obj.syncSecret
    });
    if (!v.valid) throw new Error(v.reason);
    return v.config;
  }

  // ---- Event Wiring ----

  function bindEvents() {
    $('btnThemeToggle').addEventListener('click', function () {
      state.settings.theme = state.settings.theme === 'dark' ? 'light' : 'dark';
      applyTheme(state.settings.theme);
      persist();
    });

    $('btnOpenSidebar').addEventListener('click', openMobileSidebar);
    $('btnCloseSidebar').addEventListener('click', closeMobileSidebar);
    $('sidebarBackdrop').addEventListener('click', closeMobileSidebar);
    $('btnMobileQr').addEventListener('click', function () { openQrModal(null); });
    $('btnMobileSummary').addEventListener('click', function () { openSummaryModal(); });

    $('btnNewList').addEventListener('click', openNewListModal);
    $('btnOpenCrossDebt').addEventListener('click', function () { openCrossDebtModal('all'); });
    $('btnOpenKPlus').addEventListener('click', function () { openKPlusModal('inbox'); });
    $('btnSidebarKPlus').addEventListener('click', function () { openKPlusModal('inbox'); });
    $('btnBannerFilterPartial').addEventListener('click', function () {
      ui.memberFilter = ui.memberFilter === 'partial' ? 'all' : 'partial';
      renderWorkspace();
    });
    $('btnBannerCopyShort').addEventListener('click', function () {
      var list = getActiveList();
      if (!list) return;
      var msg = Store.buildLineSummary(list, Object.assign({}, state.settings.summaryPrefs, { preset: 'partial_only' }), state.settings);
      copyText(msg).then(function () {
        showToast('คัดลอกรายชื่อทวงยอดขาด (ส่ง LINE) เรียบร้อยแล้ว');
      });
    });
    $('btnBannerOpenSummary').addEventListener('click', function () { openSummaryModal('partial_only'); });
    $('btnEmptyCreate').addEventListener('click', openNewListModal);
    $('btnEmptyRestore').addEventListener('click', openBackupModal);
    $('listSearchInput').addEventListener('input', function (e) {
      ui.listSearch = e.target.value;
      renderSidebar();
    });
    $('chkShowArchived').addEventListener('change', function (e) {
      state.settings.showArchived = e.target.checked;
      persist();
      renderSidebar();
    });
    $('listsNav').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-list-id]');
      if (!btn) return;
      state.activeListId = btn.dataset.listId;
      ui.selectedIds.clear();
      ui.memberFilter = 'all';
      ui.memberSearch = '';
      $('memberSearchInput').value = '';
      persist();
      closeMobileSidebar();
      renderAll();
    });
    $('btnOpenBackup').addEventListener('click', openBackupModal);
    $('btnOpenSettings').addEventListener('click', openSettingsModal);

    $('btnDismissDemo').addEventListener('click', function () {
      state.settings.demoBannerDismissed = true;
      persist();
      renderDemoBanner();
    });
    $('btnClearDemo').addEventListener('click', function () {
      var snap = snapshotState();
      state.lists = state.lists.filter(function (l) { return !l.isDemo; });
      state.settings.demoBannerDismissed = true;
      if (!state.lists.some(function (l) { return l.id === state.activeListId; })) {
        state.activeListId = state.lists[0] ? state.lists[0].id : null;
      }
      ui.selectedIds.clear();
      persist();
      renderAll();
      showToast('ล้างข้อมูลตัวอย่างแล้ว', {
        onUndo: function () { restoreSnapshot(snap); }
      });
    });

    $('btnListQr').addEventListener('click', function () { openQrModal(null); });
    $('btnLineSummary').addEventListener('click', function () { openSummaryModal(); });
    $('btnExportCsv').addEventListener('click', exportCurrentListCsv);
    $('btnCloneList').addEventListener('click', openCloneModal);
    $('btnPrintList').addEventListener('click', function () {
      var bridge = getAndroidBridge();
      if (bridge && typeof bridge.printPage === 'function') {
        var list = getActiveList();
        bridge.printPage('HanKun-' + safeFilename(list ? list.title : 'Report'));
      } else {
        window.print();
      }
    });
    $('btnEditList').addEventListener('click', function () {
      var list = getActiveList();
      if (list) openEditListModal(list);
    });
    $('btnArchiveList').addEventListener('click', handleArchiveList);
    $('btnDeleteList').addEventListener('click', handleDeleteList);

    $('quickAddForm').addEventListener('submit', handleQuickAdd);
    $('btnBulkAdd').addEventListener('click', openBulkAddModal);
    $('btnSplitBill').addEventListener('click', openSplitModal);

    $('filterChips').addEventListener('click', function (e) {
      var chip = e.target.closest('.chip[data-filter]');
      if (!chip) return;
      ui.memberFilter = chip.dataset.filter;
      renderWorkspace();
    });
    $('memberSearchInput').addEventListener('input', function (e) {
      ui.memberSearch = e.target.value;
      var list = getActiveList();
      if (list) renderLedgerRows(list);
    });
    $('memberSortSelect').addEventListener('change', function (e) {
      ui.memberSort = e.target.value;
      var list = getActiveList();
      if (list) renderLedgerRows(list);
    });

    $('chkSelectAll').addEventListener('change', function (e) {
      var list = getActiveList();
      if (!list) return;
      var rows = getFilteredSortedMembers(list);
      rows.forEach(function (r) {
        if (e.target.checked) ui.selectedIds.add(r.member.id);
        else ui.selectedIds.delete(r.member.id);
      });
      renderLedgerRows(list);
    });
    $('btnBulkClear').addEventListener('click', function () {
      ui.selectedIds.clear();
      var list = getActiveList();
      if (list) renderLedgerRows(list);
    });
    $('btnBulkMarkPaid').addEventListener('click', bulkMarkPaid);
    $('btnBulkMarkUnpaid').addEventListener('click', bulkMarkUnpaid);
    $('btnBulkSetAmount').addEventListener('click', bulkSetAmount);
    $('btnBulkDelete').addEventListener('click', bulkDeleteMembers);

    $('ledgerBody').addEventListener('change', function (e) {
      if (e.target.classList.contains('row-sel')) {
        var id = e.target.dataset.id;
        if (e.target.checked) ui.selectedIds.add(id);
        else ui.selectedIds.delete(id);
        var list = getActiveList();
        if (list) renderLedgerRows(list);
      }
    });
    $('ledgerBody').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-act]');
      if (!btn) return;
      var act = btn.dataset.act;
      var id = btn.dataset.id;
      var list = getActiveList();
      if (!list) return;

      if (act === 'toggle') toggleMemberPaid(id);
      else if (act === 'topup') toggleMemberPaid(id);
      else if (act === 'quick-short') openQuickShortModal(id);
      else if (act === 'detail') openMemberModal(id, 'pay');
      else if (act === 'inline-due') startInlineDueEdit(btn, id);
      else if (act === 'qr') openQrModal(id);
      else if (act === 'delete') deleteMember(id);
      else if (act === 'view-slip') openLightbox(id, 0);
      else if (act === 'add-slip') {
        ui.quickSlipMemberId = id;
        var inp = $('quickSlipInput');
        inp.value = '';
        inp.click();
      } else if (act === 'remind') {
        var m = findMember(list, id);
        if (!m) return;
        var msg = Store.buildSingleReminder(list, m, state.settings);
        copyText(msg).then(function () {
          showToast('คัดลอกข้อความแจ้งยอดคุณ "' + m.name + '" แล้ว');
        });
      }
    });

    $('quickSlipInput').addEventListener('change', function (e) {
      if (ui.quickSlipMemberId && e.target.files && e.target.files.length > 0) {
        attachSlipFiles(ui.quickSlipMemberId, e.target.files);
      }
      ui.quickSlipMemberId = null;
      e.target.value = '';
    });

    document.querySelectorAll('[data-close]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.dataset.close;
        if (id === 'modalConfirm' && ui.confirmResolver) ui.confirmResolver(false);
        else closeModal(id);
      });
    });
    document.querySelectorAll('.modal-backdrop').forEach(function (backdrop) {
      backdrop.addEventListener('click', function (e) {
        if (e.target !== backdrop) return;
        if (backdrop.id === 'modalConfirm' && ui.confirmResolver) ui.confirmResolver(false);
        else closeModal(backdrop.id);
      });
    });

    $('btnConfirmCancel').addEventListener('click', function () {
      if (ui.confirmResolver) ui.confirmResolver(false);
    });
    $('btnConfirmOk').addEventListener('click', function () {
      if (ui.confirmResolver) ui.confirmResolver(true);
    });

    $('formList').addEventListener('submit', handleSaveList);
    $('fListPpId').addEventListener('input', function () { updatePromptPayHint('fListPpId', 'fListPpHint'); });

    $('formClone').addEventListener('submit', handleCloneSubmit);
    ['fCloneTitle', 'fCloneDefaultAmt', 'fCloneFilter', 'fCloneAmtMode', 'fCloneCarry', 'fCloneResetPay', 'fCloneKeepNotes']
      .forEach(function (id) {
        $(id).addEventListener('input', updateClonePreview);
        $(id).addEventListener('change', updateClonePreview);
      });

    $('formBulkAdd').addEventListener('submit', handleBulkAddSubmit);
    $('fBulkText').addEventListener('input', updateBulkPreview);
    $('fBulkDefaultAmt').addEventListener('input', updateBulkPreview);

    $('formSplit').addEventListener('submit', handleSplitSubmit);
    ['fSplitTotal', 'fSplitSc', 'fSplitVat', 'fSplitVatOnSc', 'fSplitScope', 'fSplitRound']
      .forEach(function (id) {
        $(id).addEventListener('input', updateSplitPreview);
        $(id).addEventListener('change', updateSplitPreview);
      });
    document.querySelectorAll('[data-set-sc]').forEach(function (b) {
      b.addEventListener('click', function () { $('fSplitSc').value = b.dataset.setSc; updateSplitPreview(); });
    });
    document.querySelectorAll('[data-set-vat]').forEach(function (b) {
      b.addEventListener('click', function () { $('fSplitVat').value = b.dataset.setVat; updateSplitPreview(); });
    });

    document.querySelectorAll('.modal-tab').forEach(function (tabBtn) {
      tabBtn.addEventListener('click', function () { setMemberTab(tabBtn.dataset.mtab); });
    });
    $('quickAmtChips').addEventListener('click', function (e) {
      var chip = e.target.closest('[data-pay-chip]');
      if (!chip) return;
      $('fPayAmount').value = chip.dataset.payChip;
      $('fPayAmount').focus();
    });
    $('formAddPayment').addEventListener('submit', handleAddPayment);
    $('paymentHistoryList').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-del-pay]');
      if (!btn) return;
      var list = getActiveList();
      var m = findMember(list, ui.activeMemberId);
      if (!m) return;
      var snap = snapshotState();
      var payId = btn.dataset.delPay;
      m.payments = m.payments.filter(function (p) { return p.id !== payId; });
      persist(true);
      renderAll();
      renderMemberModalContent();
      showToast('ลบงวดการชำระเงินแล้ว', {
        onUndo: function () {
          restoreSnapshot(snap);
          if (ui.activeMemberId) renderMemberModalContent();
        }
      });
    });
    $('formMemberInfo').addEventListener('submit', handleSaveMemberInfo);
    $('btnMemOpenQr').addEventListener('click', function () {
      var mid = ui.activeMemberId;
      closeModal('modalMember');
      openQrModal(mid);
    });
    $('btnMemCopyRemind').addEventListener('click', function () {
      var list = getActiveList();
      var m = findMember(list, ui.activeMemberId);
      if (!list || !m) return;
      copyText(Store.buildSingleReminder(list, m, state.settings)).then(function () {
        showToast('คัดลอกข้อความแจ้งยอดแล้ว');
      });
    });

    var dz = $('slipDropZone');
    var mSlipInp = $('modalSlipInput');
    dz.addEventListener('click', function () { mSlipInp.value = ''; mSlipInp.click(); });
    dz.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); mSlipInp.value = ''; mSlipInp.click(); }
    });
    dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('dragover'); });
    dz.addEventListener('dragleave', function () { dz.classList.remove('dragover'); });
    dz.addEventListener('drop', function (e) {
      e.preventDefault();
      dz.classList.remove('dragover');
      if (ui.activeMemberId && e.dataTransfer && e.dataTransfer.files) {
        attachSlipFiles(ui.activeMemberId, e.dataTransfer.files);
      }
    });
    mSlipInp.addEventListener('change', function (e) {
      if (ui.activeMemberId && e.target.files && e.target.files.length > 0) {
        attachSlipFiles(ui.activeMemberId, e.target.files);
      }
      e.target.value = '';
    });
    $('modalSlipGrid').addEventListener('click', function (e) {
      var delBtn = e.target.closest('[data-del-slip]');
      if (delBtn) {
        var slipId = delBtn.dataset.delSlip;
        showConfirm({
          title: 'ลบรูปสลิปนี้?',
          message: 'ต้องการลบรูปสลิปนี้ออกจากเครื่องใช่หรือไม่?',
          okText: 'ลบรูป'
        }).then(function (ok) {
          if (ok && ui.activeMemberId) deleteSlip(ui.activeMemberId, slipId);
        });
        return;
      }
      var imgWrap = e.target.closest('[data-open-lb]');
      if (imgWrap && ui.activeMemberId) {
        openLightbox(ui.activeMemberId, Number(imgWrap.dataset.openLb));
      }
    });

    document.addEventListener('paste', function (e) {
      if ($('modalMember').hidden || !ui.activeMemberId) return;
      var items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      var imgFiles = [];
      for (var i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.startsWith('image/')) {
          var f = items[i].getAsFile();
          if (f) imgFiles.push(f);
        }
      }
      if (imgFiles.length > 0) {
        e.preventDefault();
        attachSlipFiles(ui.activeMemberId, imgFiles);
        setMemberTab('slips');
      }
    });

    $('btnLbClose').addEventListener('click', closeLightbox);
    $('slipLightbox').addEventListener('click', function (e) {
      if (e.target.id === 'slipLightbox' || e.target.classList.contains('lightbox-stage')) {
        closeLightbox();
      }
    });
    $('btnLbPrev').addEventListener('click', function () {
      var lb = ui.lightbox;
      lb.index = (lb.index - 1 + lb.slips.length) % lb.slips.length;
      renderLightbox();
    });
    $('btnLbNext').addEventListener('click', function () {
      var lb = ui.lightbox;
      lb.index = (lb.index + 1) % lb.slips.length;
      renderLightbox();
    });
    $('btnLbDownload').addEventListener('click', function () {
      var rec = ui.lightbox.slips[ui.lightbox.index];
      if (!rec) return;
      var fname = rec.name || ('slip_' + Store.todayIso() + '.jpg');
      var bridge = getAndroidBridge();
      if (bridge && typeof bridge.saveFile === 'function') {
        var raw = bridge.saveFile(fname, rec.mime || 'image/jpeg', rec.dataUrl);
        var res = JSON.parse(raw || '{}');
        if (res.ok) showToast('บันทึกรูปสลิปไว้ที่ ' + (res.location || 'แกลเลอรี') + ' แล้ว');
        else showToast(res.error || 'ไม่สามารถบันทึกรูปสลิปได้', { error: true });
        return;
      }
      var a = document.createElement('a');
      a.href = rec.dataUrl;
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    });
    $('btnLbDelete').addEventListener('click', function () {
      var lb = ui.lightbox;
      var rec = lb.slips[lb.index];
      if (!rec) return;
      showConfirm({
        title: 'ลบรูปสลิปนี้?',
        message: 'ต้องการลบรูปสลิปนี้ออกจากเครื่องใช่หรือไม่?',
        okText: 'ลบรูป'
      }).then(function (ok) {
        if (!ok) return;
        deleteSlip(lb.memberId, rec.id);
        lb.slips.splice(lb.index, 1);
        if (lb.slips.length === 0) {
          closeLightbox();
        } else {
          lb.index = Math.min(lb.index, lb.slips.length - 1);
          renderLightbox();
        }
      });
    });

    ['fQrId', 'fQrAmount', 'fQrName'].forEach(function (id) {
      $(id).addEventListener('input', renderQrPreview);
    });
    $('btnQrClearAmt').addEventListener('click', function () {
      $('fQrAmount').value = '';
      renderQrPreview();
    });
    $('btnQrSaveToList').addEventListener('click', function () {
      var list = getActiveList();
      if (!list) return;
      var raw = $('fQrId').value.trim();
      var info = PromptPay.detectType(raw);
      if (raw && !info.valid) {
        showToast('รูปแบบเลขพร้อมเพย์ไม่ถูกต้อง', { error: true });
        return;
      }
      list.promptPayId = raw ? info.digits : '';
      list.promptPayName = $('fQrName').value.trim();
      persist(true);
      renderWorkspace();
      showToast('บันทึกเลขพร้อมเพย์ลงรายการปัจจุบันแล้ว');
    });
    $('btnQrCopyId').addEventListener('click', function () {
      var info = PromptPay.detectType($('fQrId').value.trim());
      if (!info.valid) return;
      copyText(info.digits).then(function () {
        showToast('คัดลอกเลขพร้อมเพย์ ' + PromptPay.formatId(info.digits) + ' แล้ว');
      });
    });
    $('btnQrCopyMsg').addEventListener('click', function () {
      var raw = $('fQrId').value.trim();
      var amt = Number($('fQrAmount').value);
      var name = $('fQrName').value.trim();
      var lines = [];
      if (ui.qrContext.personName) {
        lines.push('แจ้งโอนเงินคุณ ' + ui.qrContext.personName + ' — รายการ "' + ui.qrContext.listTitle + '"');
      } else {
        lines.push('ช่องทางโอนเงินรายการ "' + ui.qrContext.listTitle + '"');
      }
      if (Number.isFinite(amt) && amt > 0) {
        lines.push('ยอดโอน: ' + Store.formatMoneyPlain(amt) + ' บาท');
      }
      if (raw) {
        lines.push('พร้อมเพย์: ' + PromptPay.formatId(raw) + (name ? ' (' + name + ')' : ''));
      }
      lines.push('โอนแล้วส่งสลิปยืนยันด้วยนะครับ 🙏');
      copyText(lines.join('\n')).then(function () {
        showToast('คัดลอกข้อความแจ้งโอนแล้ว');
      });
    });
    $('btnQrDownloadPng').addEventListener('click', handleDownloadQrPng);
    $('btnQrSharePng').addEventListener('click', handleShareQrPng);

    $('summaryPresetBar').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-preset]');
      if (!btn) return;
      state.settings.summaryPrefs.preset = btn.dataset.preset;
      document.querySelectorAll('#summaryPresetBar .chip').forEach(function (b) {
        b.classList.toggle('active', b === btn);
      });
      regenerateSummaryText();
    });
    ['sumShowAmount', 'sumShowTotals', 'sumShowDueDate', 'sumShowPromptPay', 'sumShowDate', 'sumShowNote']
      .forEach(function (id) { $(id).addEventListener('change', regenerateSummaryText); });
    $('summaryPreviewArea').addEventListener('input', function (e) {
      $('summaryCharCount').textContent = e.target.value.length.toLocaleString('th-TH') + ' ตัวอักษร';
    });
    $('btnCopySummary').addEventListener('click', function () {
      copyText($('summaryPreviewArea').value).then(function () {
        showToast('คัดลอกสรุปส่ง LINE เรียบร้อยแล้ว');
      });
    });
    $('btnShareSummary').addEventListener('click', function () {
      var bridge = getAndroidBridge();
      if (bridge && typeof bridge.shareText === 'function') {
        bridge.shareText($('summaryPreviewArea').value, 'แชร์สรุปการจ่ายเงิน');
      }
    });

    $('btnBackupCsvCurrent').addEventListener('click', exportCurrentListCsv);
    $('btnBackupCsvAll').addEventListener('click', exportAllListsCsv);
    $('btnBackupJson').addEventListener('click', handleBackupJson);
    $('btnPickRestoreFile').addEventListener('click', function () {
      var inp = $('restoreFileInput');
      inp.value = '';
      inp.click();
    });
    $('restoreFileInput').addEventListener('change', function (e) {
      if (e.target.files && e.target.files[0]) {
        handleRestoreFile(e.target.files[0]);
      }
      e.target.value = '';
    });
    $('btnFactoryReset').addEventListener('click', handleFactoryReset);

    $('formSettings').addEventListener('submit', handleSaveSettings);
    $('fSetPpId').addEventListener('input', function () { updatePromptPayHint('fSetPpId', 'fSetPpHint'); });

    // Waive shortfall inside member modal
    $('btnWaiveRemaining').addEventListener('click', function () {
      var list = getActiveList();
      var m = findMember(list, ui.activeMemberId);
      if (!list || !m) return;
      waiveMemberShortfall(list, m, $('fWaiveReason').value);
    });

    // Quick Underpaid Modal events
    $('fQsAmount').addEventListener('input', updateQuickShortDiff);
    $('qsQuickChips').addEventListener('click', function (e) {
      var chip = e.target.closest('[data-qs-chip]');
      if (!chip) return;
      $('fQsAmount').value = chip.dataset.qsChip;
      updateQuickShortDiff();
      $('fQsAmount').focus();
    });
    $('formQuickShort').addEventListener('submit', function (e) {
      e.preventDefault();
      submitQuickShort('close');
    });
    $('btnQsSaveQr').addEventListener('click', function () { submitQuickShort('qr'); });
    $('btnQsSaveRemind').addEventListener('click', function () { submitQuickShort('remind'); });
    $('btnQsWaive').addEventListener('click', function () {
      var list = getActiveList();
      var m = findMember(list, ui.quickShortMemberId);
      if (!list || !m) return;
      if (waiveMemberShortfall(list, m, $('fQsNote').value)) {
        closeModal('modalQuickShort');
      }
    });

    // Cross-List Debt Overview Modal events
    $('cdFilterBar').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-cd-filter]');
      if (!btn) return;
      ui.crossDebtFilter = btn.dataset.cdFilter;
      renderCrossDebtModal();
    });
    $('cdSearchInput').addEventListener('input', function (e) {
      ui.crossDebtSearch = e.target.value;
      renderCrossDebtModal();
    });
    $('cdList').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-cd-act]');
      if (!btn) return;
      var act = btn.dataset.cdAct;
      var agg = Store.aggregateCrossListDebts(state.lists);

      if (act === 'goto') {
        state.activeListId = btn.dataset.listId;
        ui.memberFilter = 'all';
        persist();
        closeModal('modalCrossDebt');
        renderAll();
        openMemberModal(btn.dataset.memberId, 'pay');
        return;
      }
      if (act === 'pay-one') {
        var list = state.lists.find(function (l) { return l.id === btn.dataset.listId; });
        var m = findMember(list, btn.dataset.memberId);
        if (!list || !m) return;
        var t = Store.computeMemberTotals(m);
        if (t.remaining <= 0) return;
        var snap = snapshotState();
        m.payments.push({
          id: Store.uid('pay'),
          amount: t.remaining,
          date: Store.nowLocalDateTime(),
          method: 'promptpay',
          note: t.status === 'partial' ? 'ชำระส่วนที่ขาด' : ''
        });
        list.updatedAt = new Date().toISOString();
        persist();
        renderAll();
        renderCrossDebtModal();
        showToast('บันทึกครบให้ "' + m.name + '" (' + list.title + ') แล้ว', {
          onUndo: function () { restoreSnapshot(snap); renderCrossDebtModal(); }
        });
        return;
      }

      var debtor = agg.debtors.find(function (d) { return d.key === btn.dataset.key; });
      if (!debtor) return;

      if (act === 'qr-all') {
        closeModal('modalCrossDebt');
        openQrCustom({
          personName: debtor.displayName,
          listTitle: 'ยอดค้างรวม ' + debtor.listCount + ' รายการ',
          subtitle: debtor.listCount + ' รายการ',
          amount: debtor.totalRemaining
        });
      } else if (act === 'remind-all') {
        var msg = Store.buildCrossPersonReminder(debtor, state.settings, resolveFallbackPromptPay());
        copyText(msg).then(function () {
          showToast('คัดลอกข้อความทวงยอดรวมคุณ "' + debtor.displayName + '" แล้ว');
        });
      } else if (act === 'pay-all') {
        var snapAll = snapshotState();
        var nowStr = Store.nowLocalDateTime();
        debtor.items.forEach(function (it) {
          var lst = state.lists.find(function (l) { return l.id === it.listId; });
          var mem = findMember(lst, it.memberId);
          if (!lst || !mem) return;
          var mt = Store.computeMemberTotals(mem);
          if (mt.remaining > 0) {
            mem.payments.push({
              id: Store.uid('pay'),
              amount: mt.remaining,
              date: nowStr,
              method: 'promptpay',
              note: 'ชำระรวมยอดค้าง'
            });
            lst.updatedAt = new Date().toISOString();
          }
        });
        persist();
        renderAll();
        renderCrossDebtModal();
        showToast('บันทึกจ่ายครบทุกรายการให้ "' + debtor.displayName + '" (' + Store.formatMoney(debtor.totalRemaining) + ') แล้ว', {
          onUndo: function () { restoreSnapshot(snapAll); renderCrossDebtModal(); }
        });
      }
    });
    $('btnCdCopySummary').addEventListener('click', function () {
      var agg = Store.aggregateCrossListDebts(state.lists);
      var msg = Store.buildCrossAllSummary(agg, state.settings, ui.crossDebtFilter, resolveFallbackPromptPay());
      copyText(msg).then(function () {
        showToast('คัดลอกสรุปยอดค้างรวมส่ง LINE เรียบร้อยแล้ว');
      });
    });
    $('btnCdShareSummary').addEventListener('click', function () {
      var bridge = getAndroidBridge();
      if (!bridge || typeof bridge.shareText !== 'function') return;
      var agg = Store.aggregateCrossListDebts(state.lists);
      var msg = Store.buildCrossAllSummary(agg, state.settings, ui.crossDebtFilter, resolveFallbackPromptPay());
      bridge.shareText(msg, 'แชร์สรุปยอดค้างรวม');
    });
    $('btnCdExportCsv').addEventListener('click', function () {
      var agg = Store.aggregateCrossListDebts(state.lists);
      var csv = Store.buildCrossDebtCsv(agg);
      downloadBlob(csv, 'สรุปคนค้าง_จ่ายไม่ครบ_หารกัน_' + Store.todayIso() + '.csv', 'text/csv;charset=utf-8;', 'ส่งออก CSV ยอดค้างรวมเรียบร้อยแล้ว');
    });

    // K PLUS Auto-Detection & Free Supabase Sync events
    document.querySelectorAll('#kpTabs .kp-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        switchKPlusTab(btn.dataset.kptab);
      });
    });

    $('btnKpOpenNotifPerm').addEventListener('click', function () {
      var bridge = getAndroidBridge();
      if (bridge && typeof bridge.openNotificationAccessSettings === 'function') {
        bridge.openNotificationAccessSettings();
      }
    });

    $('btnKpSyncNow').addEventListener('click', function () {
      pollCloudTransfers(true);
    });

    $('btnKpAssignSatang').addEventListener('click', function () {
      var list = getActiveList();
      if (!list || !KPlus) return;
      var snap = snapshotState();
      var res = KPlus.assignUniqueSatang(list, state.lists, { crossListUnique: true });
      if (res.changed === 0) {
        showToast('ทุกคนที่ยังไม่จ่ายมีเศษสตางค์ไม่ซ้ำกันอยู่แล้ว');
        return;
      }
      persist(true);
      renderAll();
      renderKPlusModal();
      prefillKPlusSimulator();
      showToast('ใส่เศษสตางค์ระบุตัวตนให้ ' + res.changed + ' คนแล้ว (QR อัปเดตอัตโนมัติ)', {
        onUndo: function () { restoreSnapshot(snap); if (!$('modalKPlus').hidden) renderKPlusModal(); }
      });
    });

    $('btnKpClearSatang').addEventListener('click', function () {
      var list = getActiveList();
      if (!list || !KPlus) return;
      var snap = snapshotState();
      var changed = KPlus.clearUniqueSatang(list);
      if (changed === 0) {
        showToast('ไม่มีเศษสตางค์ให้ล้างในรายการนี้');
        return;
      }
      persist(true);
      renderAll();
      renderKPlusModal();
      prefillKPlusSimulator();
      showToast('ล้างเศษสตางค์กลับเป็นจำนวนเต็ม ' + changed + ' คนแล้ว', {
        onUndo: function () { restoreSnapshot(snap); if (!$('modalKPlus').hidden) renderKPlusModal(); }
      });
    });

    $('btnKpSimPrefill').addEventListener('click', prefillKPlusSimulator);

    $('btnKpSimRun').addEventListener('click', function () {
      if (!KPlus) return;
      var txt = $('fKpSimText').value.trim();
      var parsed = KPlus.parseKPlusNotification('K PLUS', txt, 'kplus-sim', Date.now());
      if (!parsed.matched) {
        showToast(parsed.reason || 'ข้อความไม่ตรงรูปแบบแจ้งเตือนเงินเข้า K PLUS', { error: true });
        return;
      }
      parsed.eventId = parsed.eventId + '_' + Math.random().toString(36).slice(2, 6);
      handleDetectedTransfer(parsed, { withUndo: true });
    });

    $('btnKpClearLog').addEventListener('click', function () {
      var log = KPlus.ensureTransferLog(state);
      if (log.length === 0) return;
      var snap = snapshotState();
      state.incomingTransfers = [];
      persist(false);
      renderAll();
      renderKPlusModal();
      showToast('ล้างประวัติรายการเงินเข้าในกล่องนี้แล้ว', {
        onUndo: function () { restoreSnapshot(snap); if (!$('modalKPlus').hidden) renderKPlusModal(); }
      });
    });

    $('kpInboxList').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-kp-action]');
      if (!btn || !KPlus) return;
      var action = btn.dataset.kpAction;
      var eventId = btn.dataset.eventId;
      if (action === 'ignore') {
        var snapIg = snapshotState();
        var log = KPlus.ensureTransferLog(state);
        for (var i = 0; i < log.length; i++) {
          if (log[i].eventId === eventId) { log[i].status = 'ignored'; break; }
        }
        persist(false);
        renderAll();
        renderKPlusModal();
        showToast('ข้ามรายการนี้แล้ว', {
          onUndo: function () { restoreSnapshot(snapIg); if (!$('modalKPlus').hidden) renderKPlusModal(); }
        });
      } else if (action === 'assign') {
        var itemEl = btn.closest('.kp-inbox-item');
        var sel = itemEl && itemEl.querySelector('.kp-cand-select');
        var val = sel ? sel.value : '';
        var parts = val.split('::');
        if (parts.length !== 2) {
          showToast('กรุณาเลือกรายชื่อที่ต้องการจับคู่', { error: true });
          return;
        }
        var snapAs = snapshotState();
        var res = KPlus.assignPendingTransfer(state, eventId, parts[0], parts[1]);
        if (!res.ok) {
          showToast(res.error || 'จับคู่ไม่สำเร็จ', { error: true });
          return;
        }
        persist(false);
        renderAll();
        renderKPlusModal();
        showToast('จับคู่ตัดยอด ' + Store.formatMoney(res.record.amount) + ' ให้ "' + res.record.matchedMemberName + '" แล้ว', {
          onUndo: function () { restoreSnapshot(snapAs); if (!$('modalKPlus').hidden) renderKPlusModal(); }
        });
      }
    });

    $('btnKpToggleKey').addEventListener('click', function () {
      var inp = $('fKpAnonKey');
      var showing = inp.type === 'text';
      inp.type = showing ? 'password' : 'text';
      $('btnKpToggleKey').textContent = showing ? 'แสดง' : 'ซ่อน';
    });

    $('btnKpGenRoom').addEventListener('click', function () {
      var rand = function (len) {
        var chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
        var out = '';
        for (var i = 0; i < len; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
        return out;
      };
      $('fKpRoomCode').value = 'hk-' + rand(6);
      if (!$('fKpSyncSecret').value.trim()) {
        $('fKpSyncSecret').value = rand(12);
      }
    });

    $('btnKpTestCloud').addEventListener('click', function () {
      var cfg = readKPlusCloudForm();
      var stEl = $('kpCloudStatusMsg');
      stEl.textContent = 'กำลังทดสอบการเชื่อมต่อ Supabase...';
      stEl.className = 'upd-status';
      KPlus.cloud.testConnection(cfg).then(function () {
        stEl.textContent = '✓ เชื่อมต่อ Supabase สำเร็จ! พร้อมใช้งานซิงค์อัตโนมัติ';
        stEl.className = 'upd-status is-ok';
      }).catch(function (err) {
        stEl.textContent = '✗ ' + (err && err.message ? err.message : 'เชื่อมต่อไม่สำเร็จ');
        stEl.className = 'upd-status is-warn';
      });
    });

    $('formKpCloud').addEventListener('submit', function (e) {
      e.preventDefault();
      var formCfg = readKPlusCloudForm();
      var stEl = $('kpCloudStatusMsg');
      if (formCfg.enabled) {
        var v = KPlus.validateCloudConfig(formCfg);
        if (!v.valid) {
          stEl.textContent = '✗ ' + v.reason;
          stEl.className = 'upd-status is-warn';
          return;
        }
        state.settings.cloudSync = v.config;
      } else {
        state.settings.cloudSync = {
          enabled: false,
          supabaseUrl: formCfg.supabaseUrl,
          anonKey: formCfg.anonKey,
          roomCode: formCfg.roomCode,
          syncSecret: formCfg.syncSecret
        };
      }
      persist(false);
      syncCloudConfigToAndroid();
      startCloudPoller();
      renderKPlusStatusBar();
      stEl.textContent = formCfg.enabled
        ? '✓ บันทึกและเปิดซิงค์ขึ้นเว็บอัตโนมัติแล้ว (เช็คยอดทุก 5 วินาที)'
        : 'บันทึกแล้ว (ปิดการซิงค์ขึ้นเว็บ)';
      stEl.className = 'upd-status is-ok';
      showToast(formCfg.enabled ? 'เปิดซิงค์ยอดเงินเข้า K PLUS ขึ้นเว็บแล้ว' : 'ปิดการซิงค์ขึ้นเว็บแล้ว');
    });

    $('btnKpCopyBundle').addEventListener('click', function () {
      var formCfg = readKPlusCloudForm();
      var v = KPlus.validateCloudConfig(formCfg);
      if (!v.valid) {
        showToast('กรุณากรอกค่าเชื่อมต่อให้ครบก่อนคัดลอก: ' + v.reason, { error: true });
        return;
      }
      var code = encodeSyncBundle(v.config);
      copyText(code).then(function () {
        showToast('คัดลอกชุดตั้งค่าแล้ว — ส่งเข้า LINE เพื่อวางในอีกเครื่องได้เลย');
      });
    });

    $('btnKpTogglePaste').addEventListener('click', function () {
      $('kpBundleBox').hidden = !$('kpBundleBox').hidden;
      if (!$('kpBundleBox').hidden) $('fKpBundleInput').focus();
    });

    $('btnKpCancelBundle').addEventListener('click', function () {
      $('kpBundleBox').hidden = true;
      $('fKpBundleInput').value = '';
    });

    $('btnKpApplyBundle').addEventListener('click', function () {
      try {
        var parsed = decodeSyncBundle($('fKpBundleInput').value);
        state.settings.cloudSync = parsed;
        persist(false);
        syncCloudConfigToAndroid();
        populateKPlusCloudForm();
        startCloudPoller();
        renderKPlusStatusBar();
        showToast('นำเข้าชุดตั้งค่าและเปิดซิงค์อัตโนมัติเรียบร้อยแล้ว!');
      } catch (err) {
        showToast(err && err.message ? err.message : 'โค้ดตั้งค่าไม่ถูกต้อง', { error: true });
      }
    });

    $('btnKpPushRoom').addEventListener('click', function () {
      var cfg = readKPlusCloudForm();
      var stEl = $('kpCloudStatusMsg');
      stEl.textContent = 'กำลังส่งรายชื่อทั้งหมดขึ้นคลาวด์...';
      stEl.className = 'upd-status';
      KPlus.cloud.pushRoomState(cfg, state).then(function () {
        stEl.textContent = '✓ ส่งรายชื่อทั้งหมดขึ้นคลาวด์แล้ว (' + formatKpTime(new Date().toISOString()) + ')';
        stEl.className = 'upd-status is-ok';
        showToast('ส่งรายชื่อทั้งหมดขึ้นคลาวด์แล้ว');
      }).catch(function (err) {
        stEl.textContent = '✗ ส่งขึ้นคลาวด์ไม่สำเร็จ: ' + (err && err.message ? err.message : '');
        stEl.className = 'upd-status is-warn';
        showToast('ส่งขึ้นคลาวด์ไม่สำเร็จ', { error: true });
      });
    });

    $('btnKpPullRoom').addEventListener('click', function () {
      var cfg = readKPlusCloudForm();
      var v = KPlus.validateCloudConfig(cfg);
      if (!v.valid) {
        showToast(v.reason, { error: true });
        return;
      }
      openConfirm({
        title: 'ดึงรายชื่อทั้งหมดจากคลาวด์?',
        message: 'รายการและยอดชำระในเครื่องนี้จะถูกอัปเดตให้ตรงกับห้อง "' + v.config.roomCode + '" บนคลาวด์ (การตั้งค่าคลาวด์ในเครื่องจะยังคงอยู่ และกด Undo ได้)',
        okText: 'ดึงข้อมูล',
        danger: false
      }).then(function (ok) {
        if (!ok) return;
        KPlus.cloud.pullRoomState(v.config).then(function (res) {
          if (!res || !res.state) {
            showToast('ยังไม่พบข้อมูลรายชื่อในห้อง "' + v.config.roomCode + '" (กดส่งจากอีกเครื่องก่อน)', { error: true });
            return;
          }
          var snap = snapshotState();
          var keepCloud = JSON.parse(JSON.stringify(getCloudSyncConfig()));
          var incoming = Store.sanitizeState(res.state);
          incoming.settings.cloudSync = keepCloud;
          state = incoming;
          persist(false);
          renderAll();
          renderKPlusModal();
          showToast('ดึงรายชื่อจากคลาวด์สำเร็จแล้ว', {
            onUndo: function () { restoreSnapshot(snap); if (!$('modalKPlus').hidden) renderKPlusModal(); }
          });
        }).catch(function (err) {
          showToast('ดึงข้อมูลไม่สำเร็จ: ' + (err && err.message ? err.message : ''), { error: true });
        });
      });
    });

    $('btnKpCopySql').addEventListener('click', function () {
      if (!KPlus) return;
      copyText(KPlus.SUPABASE_SETUP_SQL).then(function () {
        showToast('คัดลอก SQL แล้ว — วางใน Supabase SQL Editor แล้วกด Run ได้เลย');
      });
    });

    $('btnKpRefreshLog').addEventListener('click', renderAndroidRawLog);

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && getCloudSyncConfig().enabled) {
        pollCloudTransfers(false);
      }
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (!$('modalConfirm').hidden && ui.confirmResolver) {
          ui.confirmResolver(false);
          return;
        }
        if (!$('slipLightbox').hidden) {
          closeLightbox();
          return;
        }
        var openModals = document.querySelectorAll('.modal-backdrop:not([hidden])');
        if (openModals.length > 0) {
          closeModal(openModals[openModals.length - 1].id);
          return;
        }
        if ($('sidebar').classList.contains('open')) {
          closeMobileSidebar();
        }
      } else if (!$('slipLightbox').hidden) {
        if (e.key === 'ArrowLeft' && ui.lightbox.slips.length > 1) {
          ui.lightbox.index = (ui.lightbox.index - 1 + ui.lightbox.slips.length) % ui.lightbox.slips.length;
          renderLightbox();
        } else if (e.key === 'ArrowRight' && ui.lightbox.slips.length > 1) {
          ui.lightbox.index = (ui.lightbox.index + 1) % ui.lightbox.slips.length;
          renderLightbox();
        }
      } else if (!$('modalConfirm').hidden && e.key === 'Enter') {
        if (ui.confirmResolver) {
          e.preventDefault();
          ui.confirmResolver(true);
        }
      }
    });
  }

  // Expose top-overlay dismiss handler for Android hardware/gesture Back button
  window.__hankunHandleBack = function () {
    if (!$('modalConfirm').hidden && ui.confirmResolver) {
      ui.confirmResolver(false);
      return true;
    }
    if (!$('slipLightbox').hidden) {
      closeLightbox();
      return true;
    }
    var openModals = document.querySelectorAll('.modal-backdrop:not([hidden])');
    if (openModals.length > 0) {
      closeModal(openModals[openModals.length - 1].id);
      return true;
    }
    if ($('sidebar').classList.contains('open')) {
      closeMobileSidebar();
      return true;
    }
    return false;
  };
  window.__kepkrobHandleBack = window.__hankunHandleBack;

  // Expose native Android K PLUS live transfer & resume hooks
  window.__hankunOnNativeTransfer = function (rawJson) {
    try {
      var ev = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
      if (!ev || !ev.eventId) return;
      handleDetectedTransfer(ev);
      var bridge = getAndroidBridge();
      if (bridge && typeof bridge.ackTransfer === 'function') {
        bridge.ackTransfer(ev.eventId);
      }
    } catch (e) { /* ignore */ }
  };

  window.__hankunOnAndroidResume = function () {
    drainAndroidPendingTransfers();
    updateKPlusIndicators();
    if ($('modalKPlus') && !$('modalKPlus').hidden) {
      renderKPlusModal();
    }
  };

  // ---- Init ----
  if (getAndroidBridge()) {
    document.body.classList.add('is-android');
  }
  initSelectOptions();
  applyTheme(state.settings.theme);
  bindEvents();
  renderAll();
  syncCloudConfigToAndroid();
  drainAndroidPendingTransfers();
  startCloudPoller();
})();
