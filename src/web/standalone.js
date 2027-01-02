(function () {
  'use strict';

  if (
    document.documentElement.dataset.surface !== 'standalone' ||
    document.documentElement.dataset.standaloneMounted === 'true'
  ) {
    return;
  }
  document.documentElement.dataset.standaloneMounted = 'true';

  var isOrcaPage = document.documentElement.dataset.hostSurface === 'orca-page';
  var webMeta = window.__INSIGHTER_WEB__ || {};

  var LABELS = {
    zh: {
      overview: '概览',
      sessions: '会话',
      flow: '编排',
      requests: '请求',
      settings: '设置',
      sseConnected: '实时已连接',
      sseReconnecting: '正在重连…',
      sseDisconnected: '连接已断开',
      themeSwitchToLight: '切换到浅色模式',
      themeSwitchToDark: '切换到深色模式',
      langToggleTitle: '切换语言 (中 / EN)',
      refresh: '刷新数据 (R)',
      export: '导出脱敏快照 (JSON)',
      appTitle: 'Insighter for Orca',
    },
    en: {
      overview: 'Overview',
      sessions: 'Sessions',
      flow: 'Flow',
      requests: 'Requests',
      settings: 'Settings',
      sseConnected: 'Live connected',
      sseReconnecting: 'Reconnecting…',
      sseDisconnected: 'Disconnected',
      themeSwitchToLight: 'Switch to light theme',
      themeSwitchToDark: 'Switch to dark theme',
      langToggleTitle: 'Switch language (ZH / EN)',
      refresh: 'Refresh data (R)',
      export: 'Export redacted snapshot (JSON)',
      appTitle: 'Insighter for Orca',
    },
  };

  var TABS = ['overview', 'sessions', 'flow', 'requests', 'settings'];

  var ICON_SUN =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4.5"/><line x1="12" y1="2" x2="12" y2="4"/><line x1="12" y1="20" x2="12" y2="22"/><line x1="4.93" y1="4.93" x2="6.34" y2="6.34"/><line x1="17.66" y1="17.66" x2="19.07" y2="19.07"/><line x1="2" y1="12" x2="4" y2="12"/><line x1="20" y1="12" x2="22" y2="12"/><line x1="4.93" y1="19.07" x2="6.34" y2="17.66"/><line x1="17.66" y1="6.34" x2="19.07" y2="4.93"/></svg>';
  var ICON_MOON =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';

  function hooks() {
    return window.__INSIGHTER_HOOKS__ || null;
  }

  function currentLang() {
    var h = hooks();
    if (h && typeof h.getLanguage === 'function') {
      return h.getLanguage() === 'zh' ? 'zh' : 'en';
    }
    return (navigator.language || 'en').toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en';
  }

  function str(key) {
    var dict = LABELS[currentLang()] || LABELS.en;
    return dict[key] || LABELS.en[key] || key;
  }

  function activeTab() {
    var h = hooks();
    if (h && typeof h.getActiveTab === 'function') {
      return h.getActiveTab();
    }
    var btn = document.querySelector('.tab-btn.active');
    return (btn && btn.dataset && btn.dataset.tab) || 'overview';
  }

  function triggerReflow() {
    requestAnimationFrame(function () {
      window.dispatchEvent(new Event('resize'));
      var h = hooks();
      if (h && typeof h.onLayoutChange === 'function') {
        h.onLayoutChange();
      }
    });
  }

  function goTab(targetTab) {
    var h = hooks();
    if (h && typeof h.switchTab === 'function') {
      h.switchTab(targetTab);
    } else {
      var orig = document.querySelector('.tab-btn[data-tab="' + targetTab + '"]');
      if (orig) orig.click();
    }
    syncTabAndTitle();
    triggerReflow();
  }

  var headerWrap = null;
  var headerRight = null;
  var utilsEl = null;
  var tabsNav = document.createElement('nav');
  tabsNav.id = 'standalone-tabs';
  tabsNav.className = 'st-tabs';
  tabsNav.setAttribute('role', 'tablist');
  tabsNav.setAttribute('aria-label', 'Views');
  tabsNav.innerHTML = TABS.map(function (tab) {
    return (
      '<button type="button" class="st-tab" data-st-tab="' +
      tab +
      '" data-st-i18n="' +
      tab +
      '"></button>'
    );
  }).join('');

  var stickyTop = document.getElementById('sticky-top');
  var wsBar = document.getElementById('ws-context-bar');
  var clearBtn = document.getElementById('btn-clear-filters');
  var warnBtn = document.getElementById('warn-toggle');
  var rightSlot = null;
  var tabsInHeader = false;
  var tabsWrapped = false;

  if (isOrcaPage) {
    // Native Orca full page: Orca's RailPageHeader owns the top header and theme switch,
    // and native IPC replaces SSE. Mount only tabs + compact utility controls in the scope bar.
    utilsEl = document.createElement('div');
    utilsEl.id = 'st-utils';
    utilsEl.className = 'st-utils';
    utilsEl.innerHTML =
      '<button type="button" class="st-util-btn" id="st-btn-lang"></button>' +
      '<button type="button" class="st-util-btn" id="st-btn-export">' +
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>' +
      '</button>' +
      '<button type="button" class="st-util-btn" id="st-btn-refresh">' +
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>' +
      '</button>';

    document.documentElement.style.setProperty('--st-header-h', '0px');

    if (wsBar) {
      var leftSlot = document.createElement('div');
      leftSlot.className = 'st-scope-left';
      while (wsBar.firstChild) {
        leftSlot.appendChild(wsBar.firstChild);
      }
      if (clearBtn) leftSlot.appendChild(clearBtn);
      if (warnBtn) leftSlot.appendChild(warnBtn);
      wsBar.appendChild(leftSlot);

      rightSlot = document.createElement('div');
      rightSlot.className = 'st-scope-right';
      rightSlot.appendChild(tabsNav);
      rightSlot.appendChild(utilsEl);
      wsBar.appendChild(rightSlot);
      document.documentElement.dataset.tabsPos = 'scope';
    } else if (stickyTop) {
      rightSlot = document.createElement('div');
      rightSlot.className = 'st-scope-right';
      rightSlot.appendChild(tabsNav);
      rightSlot.appendChild(utilsEl);
      stickyTop.appendChild(rightSlot);
      document.documentElement.dataset.tabsPos = 'scope';
    } else {
      var fallbackWrap = document.createElement('div');
      fallbackWrap.className = 'st-scope-right';
      fallbackWrap.appendChild(tabsNav);
      fallbackWrap.appendChild(utilsEl);
      document.body.insertBefore(fallbackWrap, document.body.firstChild);
      document.documentElement.dataset.tabsPos = 'scope';
    }
  } else {
    // ---------- Build Slim Top Branding Header + Merged Scope/Tabs Row (HTTP Web Mode) ----------
    headerWrap = document.createElement('div');
    headerWrap.id = 'standalone-header';
    headerWrap.className = 'st-header-wrap';

    headerWrap.innerHTML =
      '<div class="st-header">' +
      '<div class="st-brand">' +
      '<img class="st-brand-logo" src="/assets/icon.png" alt="Insighter" onerror="this.style.display=\'none\'" />' +
      '<h1 class="st-brand-title">Insighter</h1>' +
      '<span class="st-sse-dot" id="st-sse-dot" aria-label="Connection status"></span>' +
      '</div>' +
      '<div class="st-header-right" id="st-header-right">' +
      '<div class="st-utils" id="st-utils">' +
      '<button type="button" class="st-util-btn" id="st-btn-theme"></button>' +
      '<button type="button" class="st-util-btn" id="st-btn-lang"></button>' +
      '<button type="button" class="st-util-btn" id="st-btn-export">' +
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>' +
      '</button>' +
      '<button type="button" class="st-util-btn" id="st-btn-refresh">' +
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>' +
      '</button>' +
      '</div>' +
      '</div>' +
      '</div>';

    document.body.insertBefore(headerWrap, document.body.firstChild);

    headerRight = document.getElementById('st-header-right');
    utilsEl = document.getElementById('st-utils');

    if (wsBar) {
      var webLeftSlot = document.createElement('div');
      webLeftSlot.className = 'st-scope-left';
      while (wsBar.firstChild) {
        webLeftSlot.appendChild(wsBar.firstChild);
      }
      if (clearBtn) webLeftSlot.appendChild(clearBtn);
      if (warnBtn) webLeftSlot.appendChild(warnBtn);
      wsBar.appendChild(webLeftSlot);

      rightSlot = document.createElement('div');
      rightSlot.className = 'st-scope-right';
      rightSlot.appendChild(tabsNav);
      wsBar.appendChild(rightSlot);
      document.documentElement.dataset.tabsPos = 'scope';
    } else if (headerRight && utilsEl) {
      headerRight.insertBefore(tabsNav, utilsEl);
      tabsInHeader = true;
      document.documentElement.dataset.tabsPos = 'header';
    }
  }

  function syncHeaderHeight() {
    if (isOrcaPage) {
      document.documentElement.style.setProperty('--st-header-h', '0px');
      var sh = stickyTop ? stickyTop.offsetHeight || 52 : 0;
      document.documentElement.style.setProperty('--st-sticky-h', sh + 'px');
      return;
    }
    var h = headerWrap ? headerWrap.offsetHeight || 50 : 0;
    document.documentElement.style.setProperty('--st-header-h', h + 'px');
  }

  var placementRaf = 0;
  function syncTabsPlacement() {
    if (isOrcaPage) {
      if (!wsBar || !rightSlot) return;
      var pageBarW = wsBar.clientWidth || window.innerWidth || 0;
      var pageTabsW = tabsNav.scrollWidth || tabsNav.offsetWidth || 320;
      var pageUtilsW = utilsEl ? utilsEl.offsetWidth || 108 : 0;
      var pageLeftNeeded = 528;
      if (clearBtn && !clearBtn.classList.contains('hidden')) {
        pageLeftNeeded += (clearBtn.offsetWidth || 56) + 8;
      }
      if (warnBtn && !warnBtn.classList.contains('hidden')) {
        pageLeftNeeded += (warnBtn.offsetWidth || 64) + 8;
      }
      var enterWrapThreshold = pageLeftNeeded + pageTabsW + pageUtilsW + 24;
      var returnUnwrapThreshold = pageLeftNeeded + pageTabsW + pageUtilsW + 48;
      var wantWrap = tabsWrapped
        ? pageBarW < returnUnwrapThreshold
        : pageBarW < enterWrapThreshold;
      if (wantWrap !== tabsWrapped) {
        tabsWrapped = wantWrap;
        document.documentElement.dataset.tabsPos = tabsWrapped ? 'wrap' : 'scope';
      }
      syncHeaderHeight();
      return;
    }

    if (!wsBar || !rightSlot || !headerRight || !utilsEl) return;
    var barW = wsBar.clientWidth || window.innerWidth || 0;
    var tabsW = tabsNav.scrollWidth || tabsNav.offsetWidth || 320;
    // Comfortable unclipped width for Project + Workspace + DateRange + visible action pills
    var leftNeeded = 528;
    if (clearBtn && !clearBtn.classList.contains('hidden')) {
      leftNeeded += (clearBtn.offsetWidth || 56) + 8;
    }
    if (warnBtn && !warnBtn.classList.contains('hidden')) {
      leftNeeded += (warnBtn.offsetWidth || 64) + 8;
    }
    var enterHeaderThreshold = leftNeeded + tabsW + 24;
    var returnScopeThreshold = leftNeeded + tabsW + 48;
    var wantHeader = tabsInHeader ? barW < returnScopeThreshold : barW < enterHeaderThreshold;

    if (wantHeader && !tabsInHeader) {
      headerRight.insertBefore(tabsNav, utilsEl);
      rightSlot.classList.add('hidden');
      tabsInHeader = true;
      document.documentElement.dataset.tabsPos = 'header';
      syncHeaderHeight();
    } else if (!wantHeader && tabsInHeader) {
      rightSlot.appendChild(tabsNav);
      rightSlot.classList.remove('hidden');
      tabsInHeader = false;
      document.documentElement.dataset.tabsPos = 'scope';
      syncHeaderHeight();
    }
  }

  function scheduleTabsPlacement() {
    if (placementRaf) return;
    placementRaf = requestAnimationFrame(function () {
      placementRaf = 0;
      syncTabsPlacement();
      syncHeaderHeight();
    });
  }

  syncHeaderHeight();
  if (typeof ResizeObserver === 'function') {
    var layoutRo = new ResizeObserver(scheduleTabsPlacement);
    if (isOrcaPage) {
      if (stickyTop) layoutRo.observe(stickyTop);
    } else if (headerWrap) {
      layoutRo.observe(headerWrap);
    }
    if (wsBar) layoutRo.observe(wsBar);
  } else {
    window.addEventListener('resize', scheduleTabsPlacement);
  }

  // ---------- Sync Helpers ----------
  var sseState = window.__INSIGHTER_SSE_STATE__ || 'reconnecting';

  function syncSseUI() {
    var dot = document.getElementById('st-sse-dot');
    if (!dot) return;
    dot.classList.remove('reconnecting', 'disconnected');
    if (sseState === 'reconnecting') dot.classList.add('reconnecting');
    else if (sseState === 'disconnected') dot.classList.add('disconnected');
    var key =
      sseState === 'connected'
        ? 'sseConnected'
        : sseState === 'disconnected'
          ? 'sseDisconnected'
          : 'sseReconnecting';
    var modeTag = webMeta.mode === 'worker' ? 'Orca' : 'CLI';
    dot.title = str(key) + ' · ' + modeTag;
  }

  function syncThemeUI() {
    var btn = document.getElementById('st-btn-theme');
    if (!btn) return;
    var resolved =
      window.__INSIGHTER_THEME__ && typeof window.__INSIGHTER_THEME__.getResolved === 'function'
        ? window.__INSIGHTER_THEME__.getResolved()
        : document.documentElement.classList.contains('light')
          ? 'light'
          : 'dark';
    var isLight = resolved === 'light';
    btn.innerHTML = isLight ? ICON_MOON : ICON_SUN;
    btn.title = isLight ? str('themeSwitchToDark') : str('themeSwitchToLight');
    btn.setAttribute('aria-label', btn.title);
  }

  function syncLangUI() {
    var lang = currentLang();
    document.querySelectorAll('[data-st-i18n]').forEach(function (el) {
      el.textContent = str(el.dataset.stI18n);
    });
    var langBtn = document.getElementById('st-btn-lang');
    if (langBtn) {
      langBtn.textContent = lang === 'zh' ? '中' : 'EN';
      langBtn.title = str('langToggleTitle');
      langBtn.setAttribute('aria-label', str('langToggleTitle'));
    }
    var refBtn = document.getElementById('st-btn-refresh');
    if (refBtn) {
      refBtn.title = str('refresh');
      refBtn.setAttribute('aria-label', str('refresh'));
    }
    var expBtn = document.getElementById('st-btn-export');
    if (expBtn) {
      expBtn.title = str('export');
      expBtn.setAttribute('aria-label', str('export'));
    }
    syncThemeUI();
    syncSseUI();
  }

  function syncTabAndTitle() {
    var tab = activeTab();
    document.documentElement.dataset.pageTab = tab;
    tabsNav.querySelectorAll('.st-tab').forEach(function (btn) {
      var isAct = btn.dataset.stTab === tab;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-current', isAct ? 'page' : 'false');
    });
    var tabLabel = str(tab);
    var scopeName = '';
    var h = hooks();
    if (h && typeof h.getScopeLabel === 'function') {
      scopeName = h.getScopeLabel() || '';
    }
    document.title = scopeName
      ? tabLabel + ' · ' + scopeName + ' — ' + str('appTitle')
      : tabLabel + ' — ' + str('appTitle');
  }

  function syncAll() {
    syncLangUI();
    syncTabAndTitle();
    scheduleTabsPlacement();
  }

  function syncScrolledAttr() {
    var y = window.scrollY || document.documentElement.scrollTop || 0;
    document.documentElement.dataset.scrolled = y > 2 ? 'true' : 'false';
  }

  // ---------- Event Wiring ----------
  tabsNav.querySelectorAll('.st-tab').forEach(function (btn) {
    btn.addEventListener('click', function () {
      goTab(btn.dataset.stTab);
    });
  });

  var themeBtn = document.getElementById('st-btn-theme');
  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      if (window.__INSIGHTER_THEME__ && typeof window.__INSIGHTER_THEME__.setMode === 'function') {
        var resolved = window.__INSIGHTER_THEME__.getResolved();
        window.__INSIGHTER_THEME__.setMode(resolved === 'light' ? 'dark' : 'light');
      }
      syncThemeUI();
    });
  }

  var langBtn = document.getElementById('st-btn-lang');
  if (langBtn) {
    langBtn.addEventListener('click', function () {
      var nextLang = currentLang() === 'zh' ? 'en' : 'zh';
      var h = hooks();
      if (h && typeof h.setLanguage === 'function') {
        h.setLanguage(nextLang);
      } else {
        var orig = document.querySelector('.dim-btn[data-setlang="' + nextLang + '"]');
        if (orig) orig.click();
      }
      syncAll();
    });
  }

  var refreshBtn = document.getElementById('st-btn-refresh');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', function () {
      refreshBtn.classList.add('spinning');
      var h = hooks();
      var p = h && typeof h.refresh === 'function' ? Promise.resolve(h.refresh()) : Promise.resolve();
      if (!h) {
        var orig = document.getElementById('btn-refresh');
        if (orig) orig.click();
      }
      p.finally(function () {
        refreshBtn.classList.remove('spinning');
      });
    });
  }

  var exportBtn = document.getElementById('st-btn-export');
  if (exportBtn) {
    exportBtn.addEventListener('click', function () {
      var h = hooks();
      if (h && typeof h.exportSnapshot === 'function') {
        void h.exportSnapshot();
      } else {
        var orig = document.getElementById('btn-export');
        if (orig) orig.click();
      }
    });
  }

  window.addEventListener('insighter:sse-status', function (ev) {
    if (ev && ev.detail && ev.detail.state) {
      sseState = ev.detail.state;
      syncSseUI();
    }
  });

  window.addEventListener('insighter:theme-change', function () {
    syncThemeUI();
  });

  window.addEventListener('scroll', syncScrolledAttr, { passive: true });
  syncScrolledAttr();

  // Silent keyboard shortcuts: 1-5 switch views, r refreshes
  document.addEventListener('keydown', function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var target = e.target;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }
    if (e.key >= '1' && e.key <= '5') {
      var tab = TABS[Number(e.key) - 1];
      if (tab) {
        e.preventDefault();
        goTab(tab);
      }
    } else if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      var h2 = hooks();
      if (h2 && typeof h2.refresh === 'function') {
        void h2.refresh();
      }
    }
  });

  // Subscribe to panel hook updates (tab switches, language changes, scope updates)
  var hInit = hooks();
  if (hInit && typeof hInit.subscribe === 'function') {
    hInit.subscribe(function () {
      syncAll();
    });
  } else {
    document.querySelectorAll('.tab-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        setTimeout(syncTabAndTitle, 0);
      });
    });
  }

  // Re-sync Sessions master-detail split when crossing 980px breakpoint
  if (typeof window.matchMedia === 'function') {
    var splitMql = window.matchMedia('(min-width: 980px)');
    var onSplitChange = function () {
      triggerReflow();
    };
    if (typeof splitMql.addEventListener === 'function') {
      splitMql.addEventListener('change', onSplitChange);
    } else if (typeof splitMql.addListener === 'function') {
      splitMql.addListener(onSplitChange);
    }
  }

  syncAll();
  triggerReflow();
})();
