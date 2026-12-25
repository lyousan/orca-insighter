(function () {
  'use strict';

  // Future-proof guard: if Orca's native contributes.pages already provides window.orca
  // without the standalone HTTP web shim marker, leave native window.orca untouched.
  if (window.orca && !window.__INSIGHTER_WEB__) {
    return;
  }

  var webMeta = window.__INSIGHTER_WEB__ || {};
  var THEME_STORAGE_KEY = 'insighter:standalone:theme:v1';
  var LOCAL_STORAGE_PREFIX = 'insighter:web-storage:';

  // Capture auth token from injected bootstrap or URL query, then strip ?token= from address bar.
  var token = typeof webMeta.token === 'string' ? webMeta.token : '';
  try {
    var currentUrl = new URL(window.location.href);
    var urlToken = currentUrl.searchParams.get('token');
    if (!token && urlToken) {
      token = urlToken;
    }
    if (currentUrl.searchParams.has('token')) {
      currentUrl.searchParams.delete('token');
      var cleanSearch = currentUrl.searchParams.toString();
      var cleanUrl = currentUrl.pathname + (cleanSearch ? '?' + cleanSearch : '') + currentUrl.hash;
      window.history.replaceState(null, '', cleanUrl);
    }
  } catch {
    // Ignore URL/history errors in restricted environments.
  }

  // ---------- Theme Controller (Dark / Light / System) ----------
  var themeListeners = new Set();
  var mediaQuery =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)')
      : null;

  function normalizeThemeMode(val) {
    if (val === 'light' || val === 'dark' || val === 'system') return val;
    return 'system';
  }

  function readSavedThemeMode() {
    try {
      return normalizeThemeMode(window.localStorage.getItem(THEME_STORAGE_KEY));
    } catch {
      return 'system';
    }
  }

  var themeMode = readSavedThemeMode();

  function resolveTheme(mode) {
    if (mode === 'light') return 'light';
    if (mode === 'dark') return 'dark';
    return mediaQuery && mediaQuery.matches ? 'light' : 'dark';
  }

  function applyThemeToDocument(notify) {
    var resolved = resolveTheme(themeMode);
    var isLight = resolved === 'light';
    document.documentElement.classList.toggle('light', isLight);
    document.documentElement.classList.toggle('dark', !isLight);
    document.documentElement.dataset.themeMode = themeMode;
    document.documentElement.style.colorScheme = resolved;
    if (notify) {
      var payload = { colorScheme: resolved, mode: themeMode };
      themeListeners.forEach(function (cb) {
        try {
          cb(payload);
        } catch {
          // Isolate listener errors
        }
      });
      try {
        window.dispatchEvent(
          new CustomEvent('insighter:theme-change', {
            detail: { mode: themeMode, resolved: resolved },
          })
        );
      } catch {
        // ignore
      }
    }
    return resolved;
  }

  // Apply immediately in <head> before body paint to avoid any theme flash.
  applyThemeToDocument(false);

  if (mediaQuery) {
    var onSystemThemeChange = function () {
      if (themeMode === 'system') {
        applyThemeToDocument(true);
      }
    };
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', onSystemThemeChange);
    } else if (typeof mediaQuery.addListener === 'function') {
      mediaQuery.addListener(onSystemThemeChange);
    }
  }

  window.__INSIGHTER_THEME__ = {
    getMode: function () {
      return themeMode;
    },
    setMode: function (nextMode) {
      themeMode = normalizeThemeMode(nextMode);
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, themeMode);
      } catch {
        // ignore
      }
      return applyThemeToDocument(true);
    },
    getResolved: function () {
      return resolveTheme(themeMode);
    },
  };

  // ---------- HTTP RPC Client ----------
  async function rpcRequest(name, input) {
    var headers = { 'Content-Type': 'application/json' };
    if (token) {
      headers['X-Insighter-Token'] = token;
    }
    var body = input === undefined ? '{}' : JSON.stringify({ input: input });
    var res = await fetch('/api/rpc/' + encodeURIComponent(name), {
      method: 'POST',
      headers: headers,
      credentials: 'same-origin',
      body: body,
    });

    var data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (!res.ok || (data && data.error)) {
      var msg =
        data && data.error && data.error.message
          ? data.error.message
          : 'RPC ' + name + ' failed (HTTP ' + res.status + ')';
      var err = new Error(msg);
      err.code =
        data && data.error && data.error.code
          ? data.error.code
          : 'HTTP_' + String(res.status);
      err.status = res.status;
      throw err;
    }

    return data ? data.output : undefined;
  }

  // ---------- SSE Event Stream with Auto-Reconnect ----------
  var pluginListeners = new Map();
  var settingsListeners = new Set();
  var storageListeners = new Set();
  var eventSource = null;
  var boundSseEvents = new Set();
  var reconnectTimer = null;
  var reconnectAttempt = 0;
  var sseClosed = false;

  function setSseState(nextState) {
    window.__INSIGHTER_SSE_STATE__ = nextState;
    try {
      window.dispatchEvent(
        new CustomEvent('insighter:sse-status', {
          detail: { state: nextState, mode: webMeta.mode || 'cli' },
        })
      );
    } catch {
      // ignore
    }
  }

  function parseSseData(raw) {
    if (typeof raw !== 'string' || !raw.length) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  function dispatchPluginEvent(eventName, payload) {
    var set = pluginListeners.get(eventName);
    if (!set || set.size === 0) return;
    set.forEach(function (cb) {
      try {
        cb(payload);
      } catch {
        // Isolate handler errors
      }
    });
  }

  function bindEventSourceName(es, eventName) {
    if (!es || boundSseEvents.has(eventName)) return;
    boundSseEvents.add(eventName);
    es.addEventListener(eventName, function (ev) {
      dispatchPluginEvent(eventName, parseSseData(ev.data));
    });
  }

  function scheduleReconnect() {
    if (sseClosed || reconnectTimer) return;
    var delay = Math.min(15000, 1000 * Math.pow(2, Math.min(reconnectAttempt, 4)));
    reconnectAttempt += 1;
    setSseState('reconnecting');
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      connectSse();
    }, delay);
  }

  function connectSse() {
    if (sseClosed || typeof window.EventSource !== 'function') {
      setSseState('disconnected');
      return;
    }
    if (eventSource) {
      try {
        eventSource.close();
      } catch {
        // ignore
      }
      eventSource = null;
    }
    boundSseEvents.clear();

    var url = '/api/events' + (token ? '?token=' + encodeURIComponent(token) : '');
    var es;
    try {
      es = new EventSource(url, { withCredentials: true });
    } catch {
      scheduleReconnect();
      return;
    }
    eventSource = es;

    es.addEventListener('open', function () {
      reconnectAttempt = 0;
      setSseState('connected');
    });

    es.addEventListener('ready', function (ev) {
      reconnectAttempt = 0;
      setSseState('connected');
      dispatchPluginEvent('ready', parseSseData(ev.data));
    });

    es.addEventListener('settings.changed', function (ev) {
      var payload = parseSseData(ev.data);
      settingsListeners.forEach(function (cb) {
        try {
          cb(payload);
        } catch {
          // ignore
        }
      });
    });

    es.addEventListener('storage.changed', function (ev) {
      var payload = parseSseData(ev.data);
      storageListeners.forEach(function (cb) {
        try {
          cb(payload);
        } catch {
          // ignore
        }
      });
    });

    // Always bind insight.updated and any already-registered custom plugin events.
    bindEventSourceName(es, 'insight.updated');
    pluginListeners.forEach(function (_, eventName) {
      bindEventSourceName(es, eventName);
    });

    es.onerror = function () {
      if (sseClosed) return;
      try {
        es.close();
      } catch {
        // ignore
      }
      if (eventSource === es) {
        eventSource = null;
      }
      scheduleReconnect();
    };
  }

  setSseState('reconnecting');
  connectSse();

  window.addEventListener('beforeunload', function () {
    sseClosed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (eventSource) {
      try {
        eventSource.close();
      } catch {
        // ignore
      }
      eventSource = null;
    }
  });

  // ---------- LocalStorage Fallback Helpers for orca.storage ----------
  function lsGet(key) {
    try {
      var raw = window.localStorage.getItem(LOCAL_STORAGE_PREFIX + key);
      if (raw === null) return undefined;
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }

  function lsSet(key, value) {
    try {
      window.localStorage.setItem(LOCAL_STORAGE_PREFIX + key, JSON.stringify(value));
    } catch {
      // ignore
    }
  }

  function lsDelete(key) {
    try {
      window.localStorage.removeItem(LOCAL_STORAGE_PREFIX + key);
    } catch {
      // ignore
    }
  }

  function lsKeys() {
    var out = [];
    try {
      for (var i = 0; i < window.localStorage.length; i++) {
        var k = window.localStorage.key(i);
        if (k && k.indexOf(LOCAL_STORAGE_PREFIX) === 0) {
          out.push(k.slice(LOCAL_STORAGE_PREFIX.length));
        }
      }
    } catch {
      // ignore
    }
    return out;
  }

  // ---------- window.orca Standalone Shim ----------
  window.orca = {
    locale: navigator.language || 'en',
    plugin: {
      request: function (name, input) {
        return rpcRequest(name, input);
      },
      on: function (event, handler) {
        if (typeof handler !== 'function') {
          return { dispose: function () {} };
        }
        var set = pluginListeners.get(event);
        if (!set) {
          set = new Set();
          pluginListeners.set(event, set);
        }
        set.add(handler);
        if (eventSource) {
          bindEventSourceName(eventSource, event);
        }
        return {
          dispose: function () {
            set.delete(handler);
          },
        };
      },
    },
    settings: {
      get: function (key) {
        return rpcRequest('settings.get', key === undefined ? undefined : { key: key });
      },
      set: function (key, value) {
        return rpcRequest('settings.set', { key: key, value: value });
      },
      onDidChange: function (cb) {
        if (typeof cb !== 'function') {
          return { dispose: function () {} };
        }
        settingsListeners.add(cb);
        return {
          dispose: function () {
            settingsListeners.delete(cb);
          },
        };
      },
    },
    storage: {
      get: async function (key) {
        try {
          var val = await rpcRequest('storage.get', { key: key });
          return val === null ? undefined : val;
        } catch {
          return lsGet(key);
        }
      },
      set: async function (key, value) {
        lsSet(key, value);
        try {
          await rpcRequest('storage.set', { key: key, value: value });
        } catch {
          // Fallback already written to localStorage
        }
      },
      delete: async function (key) {
        lsDelete(key);
        try {
          await rpcRequest('storage.delete', { key: key });
        } catch {
          // Fallback already deleted from localStorage
        }
      },
      keys: async function () {
        try {
          var res = await rpcRequest('storage.keys');
          return Array.isArray(res) ? res : [];
        } catch {
          return lsKeys();
        }
      },
      onDidChange: function (cb) {
        if (typeof cb !== 'function') {
          return { dispose: function () {} };
        }
        storageListeners.add(cb);
        return {
          dispose: function () {
            storageListeners.delete(cb);
          },
        };
      },
    },
    files: {
      saveAs: async function (opts) {
        var o = opts || {};
        var name = o.suggestedName || 'insighter-export.json';
        var mime = o.mimeType || 'application/octet-stream';
        var data = o.data !== undefined ? o.data : '';
        var blob = new Blob([data], { type: mime });
        var url = URL.createObjectURL(blob);
        try {
          var a = document.createElement('a');
          a.href = url;
          a.download = name;
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          return { status: 'saved' };
        } finally {
          setTimeout(function () {
            URL.revokeObjectURL(url);
          }, 1500);
        }
      },
    },
    shell: {
      openExternal: async function (url) {
        if (typeof url === 'string' && url) {
          window.open(url, '_blank', 'noopener,noreferrer');
          return { status: 'opened' };
        }
        return { status: 'cancelled' };
      },
    },
    on: function (event, cb) {
      if (typeof cb !== 'function') {
        return { dispose: function () {} };
      }
      if (event === 'theme') {
        themeListeners.add(cb);
        return {
          dispose: function () {
            themeListeners.delete(cb);
          },
        };
      }
      // Clean no-op disposable for workspace.changed and other host-only events.
      return { dispose: function () {} };
    },
  };
})();
