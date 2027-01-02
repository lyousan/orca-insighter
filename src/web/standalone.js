(function () {
  'use strict';

  if (
    document.documentElement.dataset.surface !== 'standalone' ||
    document.documentElement.dataset.standaloneMounted === 'true'
  ) {
    return;
  }
  document.documentElement.dataset.standaloneMounted = 'true';

  const isOrcaPage = document.documentElement.dataset.hostSurface === 'orca-page';
  const webMeta = window.__INSIGHTER_WEB__ || {};

  const LABELS = {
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

  const TABS = ['overview', 'sessions', 'flow', 'requests', 'settings'];

  const ICON_SUN =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4.5"/><line x1="12" y1="2" x2="12" y2="4"/><line x1="12" y1="20" x2="12" y2="22"/><line x1="4.93" y1="4.93" x2="6.34" y2="6.34"/><line x1="17.66" y1="17.66" x2="19.07" y2="19.07"/><line x1="2" y1="12" x2="4" y2="12"/><line x1="20" y1="12" x2="22" y2="12"/><line x1="4.93" y1="19.07" x2="6.34" y2="17.66"/><line x1="17.66" y1="6.34" x2="19.07" y2="4.93"/></svg>';
  const ICON_MOON =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';

  function hooks() {
    return window.__INSIGHTER_HOOKS__ || null;
  }

  function currentLang() {
    const h = hooks();
    if (h && typeof h.getLanguage === 'function') {
      return h.getLanguage() === 'zh' ? 'zh' : 'en';
    }
    return (navigator.language || 'en').toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en';
  }

  function str(key) {
    const dict = LABELS[currentLang()] || LABELS.en;
    return dict[key] || LABELS.en[key] || key;
  }

  const root = document.documentElement;
  const panel = hooks();
  const rail = document.createElement('nav');
  rail.id = 'icon-rail';
  document.body.prepend(rail);

  const paths = {
    overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    sessions: 'M4 4h16v13H9l-5 4z M8 9h8 M8 13h5',
    flow: 'M9 3h6v5H9z M12 8v4 M5 16v-4h14v4 M2 16h6v5H2z M16 16h6v5h-6z',
    requests: 'M3 6h2 M9 6h12 M3 12h2 M9 12h12 M3 18h2 M9 18h12',
    settings: 'M3 6h3 M10 6h11 M6 4h4v4H6z M3 12h11 M18 12h3 M14 10h4v4h-4z M3 18h3 M10 18h11 M6 16h4v4H6z',
  };

  function railButton(name, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'st-btn-' + name;
    button.addEventListener('click', action);
    rail.appendChild(button);
    return button;
  }

  function goTab(tab) {
    panel.switchTab(tab);
    document.querySelector('.content').scrollTop = 0;
    requestAnimationFrame(panel.onLayoutChange);
  }

  const tabs = TABS.map((tab, index) => {
    const button = railButton(tab, () => goTab(tab));
    button.dataset.tab = tab;
    button.setAttribute('aria-keyshortcuts', String(index + 1));
    button.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor"
      stroke-width="1.65" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="${paths[tab]}"/></svg>`;
    return button;
  });

  const spacer = document.createElement('div');
  spacer.className = 'rail-spacer';
  rail.appendChild(spacer);
  const language = railButton('lang', () => panel.setLanguage(currentLang() === 'zh' ? 'en' : 'zh'));
  if (!isOrcaPage) {
    const dot = document.createElement('span');
    dot.id = 'st-sse-dot';
    rail.appendChild(dot);
    railButton('theme', () => {
      const theme = window.__INSIGHTER_THEME__;
      if (theme) theme.setMode(theme.getResolved() === 'light' ? 'dark' : 'light');
      syncThemeUI();
    });
    window.addEventListener('insighter:sse-status', event => {
      sseState = event.detail.state;
      syncSseUI();
    });
    window.addEventListener('insighter:theme-change', syncThemeUI);
  }
  rail.append(document.getElementById('btn-export'), document.getElementById('btn-refresh'));

  let sseState = window.__INSIGHTER_SSE_STATE__ || 'reconnecting';

  function syncSseUI() {
    const dot = document.getElementById('st-sse-dot');
    if (!dot) return;
    dot.classList.remove('reconnecting', 'disconnected');
    if (sseState === 'reconnecting') dot.classList.add('reconnecting');
    else if (sseState === 'disconnected') dot.classList.add('disconnected');
    const key =
      sseState === 'connected'
        ? 'sseConnected'
        : sseState === 'disconnected'
          ? 'sseDisconnected'
          : 'sseReconnecting';
    const modeTag = webMeta.mode === 'worker' ? 'Orca' : 'CLI';
    dot.title = str(key) + ' · ' + modeTag;
  }

  function syncThemeUI() {
    const btn = document.getElementById('st-btn-theme');
    if (!btn) return;
    const resolved =
      window.__INSIGHTER_THEME__ && typeof window.__INSIGHTER_THEME__.getResolved === 'function'
        ? window.__INSIGHTER_THEME__.getResolved()
        : document.documentElement.classList.contains('light')
          ? 'light'
          : 'dark';
    const isLight = resolved === 'light';
    btn.innerHTML = isLight ? ICON_MOON : ICON_SUN;
    btn.title = isLight ? str('themeSwitchToDark') : str('themeSwitchToLight');
    btn.setAttribute('aria-label', btn.title);
  }

  function syncRail() {
    root.dataset.tab = panel.getActiveTab();
    tabs.forEach((button, index) => {
      const tab = button.dataset.tab;
      button.title = str(tab) + ' (' + (index + 1) + ')';
      button.setAttribute('aria-label', str(tab));
      button.setAttribute('aria-current', tab === root.dataset.tab ? 'page' : 'false');
    });
    language.title = str('langToggleTitle');
    language.textContent = currentLang() === 'zh' ? 'EN' : '中';
    if (!isOrcaPage) {
      syncSseUI();
      syncThemeUI();
      document.title = str(root.dataset.tab) + ' · ' + str('appTitle');
    }
  }

  document.addEventListener('keydown', event => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    if (event.target.matches('input, textarea, select') || event.target.isContentEditable) return;
    if (/^[1-5]$/.test(event.key)) {
      event.preventDefault();
      goTab(TABS[Number(event.key) - 1]);
    } else if (event.key.toLowerCase() === 'r') {
      event.preventDefault();
      void panel.refresh();
    }
  });

  panel.subscribe(syncRail);
  window.matchMedia('(min-width: 680px)').addEventListener('change', panel.onLayoutChange);
  syncRail();
  requestAnimationFrame(panel.onLayoutChange);
})();
