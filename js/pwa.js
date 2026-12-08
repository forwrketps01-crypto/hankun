/* PWA + ปุ่ม "เช็คเวอร์ชัน" / "อัปเดตโปรแกรม" — หารกัน (HanKun)
 * - เช็คเวอร์ชันล่าสุดจาก Git (GitHub repo: js/version.js บน branch main + commit ล่าสุด)
 * - บนเว็บ (https): อัปเดตผ่าน Service Worker ให้ได้เวอร์ชันที่ deploy แล้ว
 * - เปิดจากโฟลเดอร์ (file://) หรือ Private repo: แนะนำ OPEN-HANKUN.bat / UPDATE.bat (git pull)
 */
(function () {
  'use strict';

  var REPO = 'forwrketps01-crypto/hankun';
  var BRANCH = 'main';
  var RAW_VERSION_URL = 'https://raw.githubusercontent.com/' + REPO + '/' + BRANCH + '/js/version.js';
  var COMMIT_API_URL = 'https://api.github.com/repos/' + REPO + '/commits/' + BRANCH;

  var CURRENT = window.HANKUN_VERSION || { version: '0.0.0', date: '', notes: [] };
  var isAndroidApp = Boolean(typeof window !== 'undefined' && window.AndroidBridge);
  var isWeb = !isAndroidApp && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1');
  var swSupported = 'serviceWorker' in navigator && isWeb;
  var swReg = null;
  var refreshing = false;
  var state = { git: null, deployed: null, commit: null, checkedAt: 0 };

  function $(id) { return document.getElementById(id); }

  function cmpVersion(a, b) {
    var pa = String(a || '0').split('.'), pb = String(b || '0').split('.');
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      var x = parseInt(pa[i], 10) || 0, y = parseInt(pb[i], 10) || 0;
      if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  }

  function parseVersionJs(text) {
    var v = /version:\s*'([0-9]+\.[0-9]+\.[0-9]+)'/.exec(text);
    if (!v) throw new Error('อ่านเลขเวอร์ชันจาก Git ไม่ได้');
    var d = /date:\s*'([^']*)'/.exec(text);
    var notes = [];
    var block = /notes:\s*\[([\s\S]*?)\]/.exec(text);
    if (block) {
      var re = /'((?:\\.|[^'\\])*)'/g, m;
      while ((m = re.exec(block[1]))) notes.push(m[1].replace(/\\(.)/g, '$1'));
    }
    return { version: v[1], date: d ? d[1] : '', notes: notes };
  }

  function fetchText(url) {
    return fetch(url, { cache: 'no-store' }).then(function (res) {
      if (!res.ok) {
        var err = new Error('HTTP ' + res.status);
        err.status = res.status;
        throw err;
      }
      return res.text();
    });
  }

  function fetchGitVersion() {
    return fetchText(RAW_VERSION_URL + '?t=' + Date.now()).then(parseVersionJs);
  }

  function fetchGitCommit() {
    return fetch(COMMIT_API_URL, { cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } })
      .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
      .then(function (c) {
        return {
          sha: String(c.sha || '').slice(0, 7),
          message: String((c.commit && c.commit.message) || '').split('\n')[0],
          author: (c.commit && c.commit.author && c.commit.author.name) || (c.author && c.author.login) || '-',
          date: (c.commit && c.commit.author && c.commit.author.date) || '',
          url: c.html_url || ('https://github.com/' + REPO)
        };
      });
  }

  function fetchDeployed() {
    if (!isWeb) return Promise.resolve(null);
    return fetchText('./version.json?t=' + Date.now()).then(function (t) {
      var info = JSON.parse(t);
      return typeof info.version === 'string' ? info : null;
    }).catch(function () { return null; });
  }

  function formatDateTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
  }

  function fillNotes(ul, notes) {
    if (!ul) return;
    ul.textContent = '';
    (notes || []).forEach(function (n) {
      var li = document.createElement('li');
      li.textContent = String(n);
      ul.appendChild(li);
    });
    ul.hidden = !(notes && notes.length);
  }

  function setStatus(text, tone) {
    var el = $('updStatus');
    if (!el) return;
    el.textContent = text;
    el.className = 'upd-status' + (tone ? ' is-' + tone : '');
  }

  function setFooter(text, tone) {
    var el = $('updFooterState');
    if (!el) return;
    el.textContent = text;
    el.className = 'upd-footer-state' + (tone ? ' is-' + tone : '');
  }

  function setBadge(on) {
    var b = $('updBadge');
    if (b) b.hidden = !on;
  }

  function availableVersion() {
    if (isWeb && state.deployed) return state.deployed;
    return state.git;
  }

  function hasUpdate() {
    var a = availableVersion();
    return !!(a && cmpVersion(a.version, CURRENT.version) > 0);
  }

  function render() {
    var git = state.git, commit = state.commit;
    var remote = git || state.deployed;

    var gitBox = $('updGitBox');
    if (gitBox) {
      gitBox.hidden = !git;
      if (git) {
        $('updGitVer').textContent = 'v' + git.version + (git.date ? ' (' + git.date + ')' : '');
        $('updGitWho').textContent = commit ? commit.author + ' · ' + formatDateTime(commit.date) : '-';
        $('updGitMsg').textContent = commit ? commit.message : '';
        var link = $('updGitLink');
        link.href = commit ? commit.url : 'https://github.com/' + REPO + '/commits/' + BRANCH;
      }
    }

    var newer = remote && cmpVersion(remote.version, CURRENT.version) > 0;
    var upd = hasUpdate();
    var avail = availableVersion();

    var latestBox = $('updLatestBox');
    if (latestBox) {
      latestBox.hidden = !newer;
      if (newer) {
        $('updLatestVer').textContent = 'v' + remote.version + (remote.date ? ' (' + remote.date + ')' : '');
        fillNotes($('updLatestNotes'), remote.notes);
      }
    }

    var apply = $('btnUpdApply');
    if (apply) { apply.hidden = !(upd && isWeb); apply.disabled = false; }
    var local = $('updLocalBox');
    if (local) local.hidden = !(newer && !isWeb && !isAndroidApp);

    setBadge(!!newer);

    if (!remote) return;
    if (!newer) {
      setStatus('คุณใช้เวอร์ชันล่าสุดแล้ว (v' + CURRENT.version + ')', 'ok');
      setFooter('ล่าสุดแล้ว', 'ok');
    } else if (isAndroidApp) {
      setStatus('มีเวอร์ชันใหม่ v' + remote.version + ' — สามารถ build APK ใหม่จาก UPDATE.bat / build-apk.ps1', 'new');
      setFooter('มี v' + remote.version, 'new');
    } else if (!isWeb) {
      setStatus('มีเวอร์ชันใหม่ v' + remote.version + ' ใน Git — อัปเดตด้วยวิธีด้านล่าง', 'new');
      setFooter('มี v' + remote.version, 'new');
    } else if (upd && cmpVersion(avail.version, remote.version) >= 0) {
      setStatus('มีเวอร์ชันใหม่ v' + remote.version + ' พร้อมอัปเดต', 'new');
      setFooter('มี v' + remote.version, 'new');
    } else {
      setStatus('มีเวอร์ชันใหม่ v' + remote.version + ' ใน Git — เว็บกำลังอัปเดต (ประมาณ 1–2 นาที) แล้วกดเช็คเวอร์ชันอีกครั้ง', 'warn');
      setFooter('กำลังเผยแพร่ v' + remote.version, 'new');
    }
  }

  var checking = null;
  function checkNow(quiet) {
    if (checking) return checking;
    if (!navigator.onLine) {
      if (!quiet) setStatus('ไม่ได้เชื่อมต่ออินเทอร์เน็ต — ลองใหม่เมื่อออนไลน์', 'warn');
      setFooter('ออฟไลน์');
      return Promise.resolve();
    }
    var btns = [$('btnUpdCheck'), $('btnCheckVersion')];
    btns.forEach(function (b) { if (b) b.disabled = true; });
    if (!quiet) setStatus('กำลังเช็คเวอร์ชันจาก Git…');
    setFooter('กำลังเช็ค…');

    var gitErrStatus = 0;
    checking = Promise.all([
      fetchGitVersion().catch(function (e) { gitErrStatus = e && e.status ? e.status : -1; return null; }),
      fetchGitCommit().catch(function () { return null; }),
      fetchDeployed()
    ]).then(function (r) {
      state.git = r[0];
      state.commit = r[1];
      state.deployed = r[2];
      state.checkedAt = Date.now();
      if (state.git || state.deployed) {
        render();
      } else if (gitErrStatus === 404 || gitErrStatus === 401 || gitErrStatus === 403) {
        if (!quiet) setStatus('repo นี้เป็น Private — เช็คและอัปเดตผ่าน UPDATE.bat หรือ git pull ในเครื่องได้โดยตรง', 'ok');
        setFooter('Private repo');
        var local = $('updLocalBox');
        if (local && !isWeb && !isAndroidApp) local.hidden = false;
      } else {
        if (!quiet) setStatus('เช็คเวอร์ชันไม่สำเร็จ ลองใหม่อีกครั้ง', 'warn');
        setFooter('เช็คไม่สำเร็จ');
      }
    }).then(function () {
      btns.forEach(function (b) { if (b) b.disabled = false; });
      checking = null;
    });
    return checking;
  }

  function waitForWaiting(reg, timeoutMs) {
    return new Promise(function (resolve) {
      if (reg.waiting) return resolve(reg.waiting);
      var done = false;
      var timer = setTimeout(function () { if (!done) { done = true; resolve(reg.waiting || null); } }, timeoutMs);
      function watch(w) {
        if (!w) return;
        w.addEventListener('statechange', function () {
          if (w.state === 'installed' && !done) { done = true; clearTimeout(timer); resolve(w); }
          if (w.state === 'redundant' && !done) { done = true; clearTimeout(timer); resolve(null); }
        });
      }
      watch(reg.installing);
      reg.addEventListener('updatefound', function () { watch(reg.installing); });
    });
  }

  function applyUpdate() {
    var btn = $('btnUpdApply');
    if (btn) btn.disabled = true;
    setStatus('กำลังดาวน์โหลดเวอร์ชันใหม่…');
    if (!swReg || !navigator.serviceWorker.controller) { location.reload(); return; }
    swReg.update().catch(function () {}).then(function () {
      return waitForWaiting(swReg, 20000);
    }).then(function (worker) {
      if (worker) {
        setStatus('กำลังเริ่มเวอร์ชันใหม่…');
        worker.postMessage({ type: 'SKIP_WAITING' });
      } else {
        location.reload();
      }
    });
  }

  function openUpdateModal(autoApply) {
    var m = $('modalUpdate');
    if (!m) return;
    $('updCurVer').textContent = 'v' + CURRENT.version + (CURRENT.date ? ' (' + CURRENT.date + ')' : '');
    fillNotes($('updCurNotes'), CURRENT.notes);
    $('updMode').textContent = isAndroidApp
      ? 'แอป Android (ออฟไลน์)'
      : (isWeb
        ? (navigator.serviceWorker && navigator.serviceWorker.controller ? 'ออนไลน์ · ใช้งานออฟไลน์ได้' : 'ออนไลน์')
        : 'เปิดจากโฟลเดอร์ในเครื่อง');
    render();
    m.hidden = false;
    document.body.style.overflow = 'hidden';
    checkNow(false).then(function () {
      var remote = state.git || state.deployed;
      if (autoApply && isWeb && remote && hasUpdate() && cmpVersion(availableVersion().version, remote.version) >= 0) {
        applyUpdate();
      }
    });
  }

  function copyPullCommand() {
    var btn = $('btnUpdCopyCmd');
    var done = function () {
      if (btn) {
        btn.textContent = 'คัดลอกแล้ว';
        setTimeout(function () { btn.textContent = 'คัดลอกคำสั่ง'; }, 1500);
      }
    };
    if (isAndroidApp && window.AndroidBridge && typeof window.AndroidBridge.copyText === 'function') {
      window.AndroidBridge.copyText('git pull');
      done();
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText('git pull').then(done).catch(function () {});
    }
  }

  function initMenu() {
    var ver = $('appVersionLabel');
    if (ver) ver.textContent = 'v' + CURRENT.version;
    var chk = $('btnCheckVersion');
    if (chk) chk.addEventListener('click', function () { openUpdateModal(false); });
    var open = $('btnOpenUpdate');
    if (open) open.addEventListener('click', function () { openUpdateModal(true); });
    var chk2 = $('btnUpdCheck');
    if (chk2) chk2.addEventListener('click', function () { checkNow(false); });
    var apply = $('btnUpdApply');
    if (apply) apply.addEventListener('click', applyUpdate);
    var copy = $('btnUpdCopyCmd');
    if (copy) copy.addEventListener('click', copyPullCommand);
  }

  function showUpdateBar(worker) {
    if ($('pwaUpdateBar')) return;
    var bar = document.createElement('div');
    bar.id = 'pwaUpdateBar';
    bar.className = 'pwa-update-bar no-print';
    bar.setAttribute('role', 'status');

    var text = document.createElement('span');
    text.textContent = 'มีเวอร์ชันใหม่ของ "หารกัน"';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pwa-update-btn';
    btn.textContent = 'อัปเดตตอนนี้';
    btn.addEventListener('click', function () {
      btn.disabled = true;
      worker.postMessage({ type: 'SKIP_WAITING' });
    });

    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'pwa-update-close';
    close.setAttribute('aria-label', 'ปิด');
    close.textContent = '×';
    close.addEventListener('click', function () { bar.remove(); });

    bar.appendChild(text);
    bar.appendChild(btn);
    bar.appendChild(close);
    document.body.appendChild(bar);
    setBadge(true);
  }

  function initServiceWorker() {
    if (!swSupported) return;

    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (refreshing) return;
      refreshing = true;
      location.reload();
    });

    navigator.serviceWorker.register('./sw.js', { scope: './' }).then(function (reg) {
      swReg = reg;
      if (reg.waiting && navigator.serviceWorker.controller) showUpdateBar(reg.waiting);

      reg.addEventListener('updatefound', function () {
        var nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', function () {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) showUpdateBar(nw);
        });
      });

      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') reg.update().catch(function () {});
      });
    }).catch(function (err) {
      console.warn('[HanKun] ลงทะเบียน Service Worker ไม่สำเร็จ:', err);
    });

    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persisted().then(function (already) {
        if (!already) navigator.storage.persist().catch(function () {});
      }).catch(function () {});
    }
  }

  function boot() {
    initMenu();
    initServiceWorker();
    if (!isAndroidApp) {
      checkNow(true);
    } else {
      setFooter('Android APK');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
