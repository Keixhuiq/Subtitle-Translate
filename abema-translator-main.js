// ABEMA subtitle observer - MAIN world.
// Captures DASH manifests and WebVTT responses without changing playback data.
(function() {
  'use strict';

  if (!/(^|\.)abema\.tv$/i.test(location.hostname)) return;
  if (window.__abemaAiTranslatorMainLoaded) return;
  window.__abemaAiTranslatorMainLoaded = true;

  const MESSAGE_TYPE = '__abema_ai_translator__';
  const SOURCE = 'abema-translator-main';
  const MAX_TEXT_BYTES = 10 * 1024 * 1024;
  const MANIFEST_RE = /\/manifest\.mpd(?:[?#]|$)/i;
  const VTT_RE = /(?:\/|^)subtitles?[^/?#]*\.vtt(?:[?#]|$)|\.vtt(?:[?#]|$)/i;

  function post(kind, payload) {
    try {
      window.postMessage({
        type: MESSAGE_TYPE,
        source: SOURCE,
        kind,
        payload
      }, '*');
    } catch (e) {
      // Never affect playback.
    }
  }

  function urlOf(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    return '';
  }

  function isInteresting(url, contentType) {
    const value = String(url || '');
    const type = String(contentType || '').toLowerCase();
    return MANIFEST_RE.test(value) ||
      VTT_RE.test(value) ||
      type.includes('application/dash+xml') ||
      type.includes('text/vtt');
  }

  function classify(url, contentType, text) {
    const value = String(url || '');
    const type = String(contentType || '').toLowerCase();
    const head = String(text || '').trimStart().slice(0, 200);
    if (VTT_RE.test(value) || type.includes('text/vtt') || /^WEBVTT(?:\s|$)/i.test(head)) {
      return 'vtt-response';
    }
    if (MANIFEST_RE.test(value) || type.includes('application/dash+xml') || /<MPD(?:\s|>)/i.test(head)) {
      return 'manifest-response';
    }
    return '';
  }

  function publishText(transport, method, url, contentType, text) {
    const value = String(text || '');
    if (!value || value.length > MAX_TEXT_BYTES) return;
    const kind = classify(url, contentType, value);
    if (!kind) return;
    post(kind, {
      transport,
      method: method || 'GET',
      url: String(url || ''),
      contentType: String(contentType || ''),
      text: value
    });
  }

  async function inspectFetchResponse(url, response) {
    if (!response) return;
    const responseUrl = response.url || url;
    const contentType = response.headers && response.headers.get
      ? response.headers.get('content-type') || ''
      : '';
    if (!isInteresting(responseUrl, contentType)) return;
    const length = parseInt(
      response.headers && response.headers.get
        ? response.headers.get('content-length') || ''
        : '',
      10
    );
    if (Number.isFinite(length) && length > MAX_TEXT_BYTES) return;
    try {
      const text = await response.clone().text();
      publishText('fetch', 'GET', responseUrl, contentType, text);
    } catch (e) {
      post('read-error', {
        transport: 'fetch',
        url: String(responseUrl || ''),
        error: e && e.message ? e.message : String(e)
      });
    }
  }

  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = async function() {
      const args = Array.from(arguments);
      const requestUrl = urlOf(args[0]);
      const response = await originalFetch.apply(this, args);
      const contentType = response && response.headers && response.headers.get
        ? response.headers.get('content-type') || ''
        : '';
      if (isInteresting(response && response.url || requestUrl, contentType)) {
        inspectFetchResponse(requestUrl, response).catch(function() {});
      }
      return response;
    };
  }

  async function readXhrText(xhr) {
    if (!xhr) return '';
    if (xhr.responseType === '' || xhr.responseType === 'text') {
      return String(xhr.responseText || '');
    }
    if (xhr.responseType === 'json' && xhr.response) {
      return JSON.stringify(xhr.response);
    }
    if (xhr.responseType === 'arraybuffer' && xhr.response) {
      return new TextDecoder('utf-8').decode(xhr.response);
    }
    if (xhr.responseType === 'blob' && xhr.response && typeof xhr.response.text === 'function') {
      return xhr.response.text();
    }
    if (xhr.responseType === 'document' && xhr.responseXML) {
      return new XMLSerializer().serializeToString(xhr.responseXML);
    }
    return '';
  }

  const xhrProto = XMLHttpRequest.prototype;
  const originalOpen = xhrProto.open;
  const originalSend = xhrProto.send;

  xhrProto.open = function(method, url) {
    this.__abemaAiTranslatorUrl = typeof url === 'string' ? url : '';
    this.__abemaAiTranslatorMethod = method || 'GET';
    return originalOpen.apply(this, arguments);
  };

  xhrProto.send = function() {
    const xhr = this;
    const requestUrl = xhr.__abemaAiTranslatorUrl || '';

    xhr.addEventListener('loadend', async function onDone() {
      xhr.removeEventListener('loadend', onDone);
      if (xhr.status < 200 || xhr.status >= 300) return;
      const responseUrl = xhr.responseURL || requestUrl;
      const contentType = xhr.getResponseHeader('content-type') || '';
      if (!isInteresting(responseUrl, contentType)) return;
      const length = parseInt(xhr.getResponseHeader('content-length') || '', 10);
      if (Number.isFinite(length) && length > MAX_TEXT_BYTES) return;
      try {
        const text = await readXhrText(xhr);
        publishText(
          'xhr',
          xhr.__abemaAiTranslatorMethod || 'GET',
          responseUrl,
          contentType,
          text
        );
      } catch (e) {
        post('read-error', {
          transport: 'xhr',
          url: String(responseUrl || ''),
          error: e && e.message ? e.message : String(e)
        });
      }
    });

    return originalSend.apply(this, arguments);
  };

  post('loaded', { url: location.href });
})();
