// Crunchyroll debug probe - MAIN world.
// This file only records playback/subtitle initialization clues. It does not
// change playback, subtitles, or translation behavior.
(function() {
  'use strict';

  if (!/\bcrunchyroll\.com$/i.test(location.hostname)) return;
  if (window.__crAiDebugProbeLoaded) return;
  window.__crAiDebugProbeLoaded = true;

  const MESSAGE_TYPE = '__cr_ai_debug__';
  const MAX_BODY_CHARS = 40000;
  const MAX_BODY_BYTES = 2 * 1024 * 1024;
  const interestingUrlRe = /playback|\/content\/v2\/|\/cms\/|\/objects\/|\/versions\/|\/streams?\/|manifest|\.mpd(?:\?|$)|\.m3u8(?:\?|$)|\.vtt(?:\?|$)|\.ttml(?:\?|$)|subtitle|caption|texttrack|crunchyrollcdn|bitmovin/i;
  const interestingTextRe = /subtitles?|closed.?captions?|captions?|text.?tracks?|hardsubs?|hard.?subs?|adaptive_(?:dash|hls)|dash|mpd|m3u8|vtt|ttml|audio_locale|playback|streams?|versions?/i;
  const binaryUrlRe = /\/(?:audio|video)\/|seg-\d+\.m4s(?:\?|$)|\.mp4(?:\?|$)|\.m4s(?:\?|$)|\.m4a(?:\?|$)/i;
  let seq = 0;

  function post(kind, payload) {
    try {
      window.postMessage({
        type: MESSAGE_TYPE,
        source: 'crunchyroll-debug-main',
        kind,
        seq: ++seq,
        ts: Date.now(),
        href: sanitizeUrl(location.href),
        payload: sanitizePayload(payload)
      }, '*');
    } catch (e) {
      // Debug probe must never affect playback.
    }
  }

  function sanitizeUrl(raw) {
    if (!raw || typeof raw !== 'string') return raw;
    try {
      const u = new URL(raw, location.href);
      for (const key of [...u.searchParams.keys()]) {
        u.searchParams.set(key, '<redacted>');
      }
      u.hash = '';
      return u.toString();
    } catch (e) {
      return String(raw).replace(/\?.*$/, '?<redacted>');
    }
  }

  function sanitizeText(text) {
    if (typeof text !== 'string') return text;
    return text
      .slice(0, MAX_BODY_CHARS)
      .replace(/https?:\/\/[^\s"'<>\\)]+/g, (m) => sanitizeUrl(m))
      .replace(/("(?:access_)?token"\s*:\s*")[^"]+/gi, '$1<redacted>')
      .replace(/("(?:refresh_)?token"\s*:\s*")[^"]+/gi, '$1<redacted>')
      .replace(/("(?:authorization|signature|policy|hmac|key_pair_id|key-pair-id)"\s*:\s*")[^"]+/gi, '$1<redacted>')
      .replace(/((?:access_token|refresh_token|token|authorization|signature|policy|hmac|key-pair-id)=)[^&\s"']+/gi, '$1<redacted>');
  }

  function sanitizePayload(value, depth = 0, seen = new WeakSet()) {
    if (value == null) return value;
    if (typeof value === 'string') return sanitizeText(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
    if (typeof value !== 'object') return String(value);
    if (seen.has(value)) return '[Circular]';
    if (depth >= 4) return summarizeObject(value);
    seen.add(value);
    if (Array.isArray(value)) {
      return value.slice(0, 12).map((item) => sanitizePayload(item, depth + 1, seen));
    }
    const out = {};
    for (const key of Object.keys(value).slice(0, 50)) {
      if (/token|authorization|signature|policy|hmac|keypair|key-pair/i.test(key)) {
        out[key] = '<redacted>';
      } else if (/url|uri|src|href/i.test(key) && typeof value[key] === 'string') {
        out[key] = sanitizeUrl(value[key]);
      } else {
        out[key] = sanitizePayload(value[key], depth + 1, seen);
      }
    }
    return out;
  }

  function summarizeObject(value) {
    try {
      return {
        type: Object.prototype.toString.call(value),
        keys: Object.keys(value).slice(0, 30)
      };
    } catch (e) {
      return '[Object]';
    }
  }

  function headersObject(headers) {
    const out = {};
    try {
      headers.forEach((value, key) => {
        if (!/cookie|authorization|token/i.test(key)) out[key] = value;
      });
    } catch (e) {
      // Ignore.
    }
    return out;
  }

  function responseInfo(url, response, transport) {
    const headers = headersObject(response.headers);
    return {
      transport,
      url: sanitizeUrl(url),
      status: response.status,
      redirected: response.redirected,
      type: response.type,
      contentType: headers['content-type'] || headers['Content-Type'] || '',
      contentLength: headers['content-length'] || headers['Content-Length'] || '',
      headers
    };
  }

  function shouldReadResponse(url, contentType, contentLength) {
    const ct = (contentType || '').toLowerCase();
    if (binaryUrlRe.test(url)) return false;
    if (ct.startsWith('video/') || ct.startsWith('audio/')) return false;
    if (ct.includes('octet-stream')) return false;
    const len = parseInt(contentLength || '', 10);
    if (Number.isFinite(len) && len > MAX_BODY_BYTES) return false;
    return interestingUrlRe.test(url) ||
      /json|xml|text|vtt|ttml|mpegurl|dash/i.test(ct);
  }

  function matchedKeywords(text) {
    const keys = [
      'subtitle', 'subtitles', 'caption', 'captions', 'closedCaptions',
      'textTracks', 'text_tracks', 'hardSubs', 'hardsubs', 'mpd', 'm3u8',
      'vtt', 'ttml', 'dash', 'streams', 'versions', 'audio_locale'
    ];
    const lower = String(text || '').toLowerCase();
    return keys.filter((key) => lower.includes(key.toLowerCase()));
  }

  async function inspectFetchResponse(url, response) {
    const info = responseInfo(url, response, 'fetch');
    if (interestingUrlRe.test(url)) post('network-response', info);

    if (!shouldReadResponse(url, info.contentType, info.contentLength)) return;
    try {
      const text = await response.clone().text();
      if (!interestingUrlRe.test(url) && !interestingTextRe.test(text)) return;
      post('network-response-text', {
        ...info,
        matchedKeywords: matchedKeywords(text),
        sample: text
      });
    } catch (e) {
      post('network-response-read-error', {
        ...info,
        error: e && e.message ? e.message : String(e)
      });
    }
  }

  const originalFetch = window.fetch;
  window.fetch = async function(...args) {
    const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
    if (interestingUrlRe.test(url)) post('network-request', { transport: 'fetch', url: sanitizeUrl(url) });
    const response = await originalFetch.apply(this, args);
    inspectFetchResponse(url, response).catch(() => {});
    return response;
  };

  const xhrProto = XMLHttpRequest.prototype;
  const originalOpen = xhrProto.open;
  const originalSend = xhrProto.send;

  xhrProto.open = function(method, url) {
    this.__crAiDebugUrl = typeof url === 'string' ? url : '';
    this.__crAiDebugMethod = method;
    return originalOpen.apply(this, arguments);
  };

  xhrProto.send = function() {
    const xhr = this;
    const url = xhr.__crAiDebugUrl || '';
    if (interestingUrlRe.test(url)) {
      post('network-request', {
        transport: 'xhr',
        method: xhr.__crAiDebugMethod,
        url: sanitizeUrl(url)
      });
    }

    xhr.addEventListener('loadend', function onDone() {
      xhr.removeEventListener('loadend', onDone);
      const contentType = xhr.getResponseHeader('content-type') || '';
      const contentLength = xhr.getResponseHeader('content-length') || '';
      const info = {
        transport: 'xhr',
        method: xhr.__crAiDebugMethod,
        url: sanitizeUrl(url),
        status: xhr.status,
        responseType: xhr.responseType,
        contentType,
        contentLength
      };

      if (interestingUrlRe.test(url)) post('network-response', info);
      if (!shouldReadResponse(url, contentType, contentLength)) return;

      try {
        let text = null;
        if (xhr.responseType === '' || xhr.responseType === 'text') {
          text = xhr.responseText;
        } else if (xhr.responseType === 'json' && xhr.response) {
          text = JSON.stringify(xhr.response);
        }
        if (text && (interestingUrlRe.test(url) || interestingTextRe.test(text))) {
          post('network-response-text', {
            ...info,
            matchedKeywords: matchedKeywords(text),
            sample: text
          });
        }
      } catch (e) {
        post('network-response-read-error', {
          ...info,
          error: e && e.message ? e.message : String(e)
        });
      }
    });

    return originalSend.apply(this, arguments);
  };

  const originalJsonParse = JSON.parse;
  JSON.parse = function(text, reviver) {
    const parsed = originalJsonParse.apply(this, arguments);
    try {
      if (typeof text === 'string' &&
          text.length <= MAX_BODY_BYTES &&
          interestingTextRe.test(text)) {
        post('json-parse', {
          matchedKeywords: matchedKeywords(text),
          sample: text
        });
      }
    } catch (e) {
      // Ignore.
    }
    return parsed;
  };

  function patchBitmovinGlobal(value) {
    try {
      post('window-bitmovin-set', summarizeObject(value));
      const playerNs = value && value.player;
      const Player = playerNs && playerNs.Player;
      if (typeof Player !== 'function' || Player.__crAiDebugWrapped) return;
      function WrappedPlayer(...args) {
        post('bitmovin-player-constructor', { args });
        const instance = Reflect.construct(Player, args, new.target || WrappedPlayer);
        patchPlayerInstance(instance);
        return instance;
      }
      WrappedPlayer.prototype = Player.prototype;
      Object.setPrototypeOf(WrappedPlayer, Player);
      WrappedPlayer.__crAiDebugWrapped = true;
      playerNs.Player = WrappedPlayer;
    } catch (e) {
      post('bitmovin-patch-error', { error: e && e.message ? e.message : String(e) });
    }
  }

  function patchPlayerInstance(instance) {
    if (!instance || instance.__crAiDebugWrapped) return;
    instance.__crAiDebugWrapped = true;
    for (const method of ['load', 'loadSource', 'setSource']) {
      if (typeof instance[method] !== 'function') continue;
      const original = instance[method];
      instance[method] = function(...args) {
        post('bitmovin-source-method', { method, args });
        return original.apply(this, args);
      };
    }
  }

  try {
    let bitmovinValue = window.bitmovin;
    Object.defineProperty(window, 'bitmovin', {
      configurable: true,
      get() { return bitmovinValue; },
      set(value) {
        bitmovinValue = value;
        patchBitmovinGlobal(value);
      }
    });
    if (bitmovinValue) patchBitmovinGlobal(bitmovinValue);
  } catch (e) {
    post('bitmovin-global-hook-error', { error: e && e.message ? e.message : String(e) });
  }

  post('probe-loaded', {
    url: sanitizeUrl(location.href),
    userAgent: navigator.userAgent
  });
})();
