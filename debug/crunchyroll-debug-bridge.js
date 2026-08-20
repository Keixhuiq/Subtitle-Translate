// Crunchyroll debug collector - isolated world.
// Stores bounded debug events in chrome.storage.local under:
//   crunchyrollDebugEvents
//   crunchyrollDebugMeta
(function() {
  'use strict';

  if (!/\bcrunchyroll\.com$/i.test(location.hostname)) return;
  if (window.__crAiDebugCollectorLoaded) return;
  window.__crAiDebugCollectorLoaded = true;

  const MESSAGE_TYPE = '__cr_ai_debug__';
  const MAX_EVENTS = 100;
  const MAX_INTERESTING_EVENTS = 200;
  const MAX_SAMPLE_CHARS_FOR_STORAGE = 12000;
  const MAX_SAMPLE_CHARS_FOR_INTERESTING = 50000;
  const MIRROR_NODE_ID = 'cr-ai-debug-interesting-events';
  const interestingUrlRe = /playback|\/content\/v2\/|\/cms\/|\/objects\/|\/versions\/|\/streams?\/|\/v2\/manifest\/|manifest|\.mpd(?:\?|$)|\.m3u8(?:\?|$)|\.vtt(?:\?|$)|\.ttml(?:\?|$)|subtitle|caption|texttrack|bitmovin/i;
  const uninterestingMediaUrlRe = /\/(?:audio|video)\/|seg-\d+\.m4s(?:\?|$)|\.mp4(?:\?|$)|\.m4s(?:\?|$)|\.m4a(?:\?|$)|\.bif(?:\?|$)/i;
  let events = [];
  let interestingEvents = [];
  let flushTimer = null;
  let seq = 0;

  function compact(value, depth = 0, maxStringChars = MAX_SAMPLE_CHARS_FOR_STORAGE) {
    if (value == null) return value;
    if (typeof value === 'string') {
      return value.length > maxStringChars
        ? value.slice(0, maxStringChars) + '\n...[truncated]'
        : value;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value !== 'object') return String(value);
    if (depth >= 5) return '[MaxDepth]';
    if (Array.isArray(value)) return value.slice(0, 30).map((item) => compact(item, depth + 1, maxStringChars));
    const out = {};
    for (const key of Object.keys(value).slice(0, 80)) {
      out[key] = compact(value[key], depth + 1, maxStringChars);
    }
    return out;
  }

  function payloadUrl(payload) {
    return String((payload && payload.url) ||
      (payload && payload.payload && payload.payload.url) ||
      '');
  }

  function payloadText(payload) {
    try {
      return JSON.stringify(payload || {});
    } catch (e) {
      return String(payload || '');
    }
  }

  function isInteresting(kind, payload) {
    const url = payloadUrl(payload);
    const text = payloadText(payload);
    if (/bitmovin|probe-loaded|collector-loaded|dom-player-snapshot|json-parse/i.test(kind)) return true;
    if (url && uninterestingMediaUrlRe.test(url)) return false;
    if (url && interestingUrlRe.test(url)) return true;
    return /subtitles?|closed.?captions?|captions?|text.?tracks?|hardsubs?|hard.?subs?|adaptive_(?:dash|hls)|dash|mpd|m3u8|vtt|ttml|audio_locale|streams?|versions?/i.test(text);
  }

  function updateMirror() {
    const doc = document;
    if (!doc || !doc.documentElement) return;
    let node = doc.getElementById(MIRROR_NODE_ID);
    if (!node) {
      node = doc.createElement('script');
      node.id = MIRROR_NODE_ID;
      node.type = 'application/json';
      node.dataset.owner = 'netflix-ai-translator-crunchyroll-debug';
      doc.documentElement.appendChild(node);
    }
    node.textContent = JSON.stringify({
      updatedAt: new Date().toISOString(),
      pageUrl: location.href,
      count: interestingEvents.length,
      events: interestingEvents
    });
  }

  function pushEvent(kind, payload, sourceSeq) {
    const event = {
      seq: ++seq,
      sourceSeq: sourceSeq || null,
      ts: new Date().toISOString(),
      kind,
      pageUrl: location.href,
      payload: compact(payload)
    };
    events.push(event);
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
    if (isInteresting(kind, payload)) {
      interestingEvents.push({
        ...event,
        payload: compact(payload, 0, MAX_SAMPLE_CHARS_FOR_INTERESTING)
      });
      if (interestingEvents.length > MAX_INTERESTING_EVENTS) {
        interestingEvents = interestingEvents.slice(-MAX_INTERESTING_EVENTS);
      }
      updateMirror();
    }
    console.debug('[Crunchyroll AI Debug]', kind, event.payload);
    scheduleFlush();
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(flush, 500);
  }

  function flush() {
    flushTimer = null;
    try {
      chrome.storage.local.set({
        crunchyrollDebugEvents: events,
        crunchyrollDebugInterestingEvents: interestingEvents,
        crunchyrollDebugMeta: {
          updatedAt: new Date().toISOString(),
          pageUrl: location.href,
          count: events.length,
          interestingCount: interestingEvents.length,
          mirrorNodeId: MIRROR_NODE_ID
        }
      });
      updateMirror();
    } catch (e) {
      console.warn('[Crunchyroll AI Debug] storage write failed', e);
    }
  }

  function visibleText(el) {
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function attr(el, name) {
    return el.getAttribute(name) || '';
  }

  function snapshotPlayer() {
    const video = document.querySelector('video');
    const menu = document.querySelector('[data-testid="audio-text-track-menu"]');
    const radioItems = [...document.querySelectorAll('[role="menuitemradio"]')].map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        text: visibleText(el),
        ariaLabel: attr(el, 'aria-label'),
        checked: attr(el, 'aria-checked'),
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          w: Math.round(rect.width),
          h: Math.round(rect.height)
        }
      };
    });

    const playerRoot = document.querySelector('[data-testid="player-controls-root"]');
    const interestingControls = [...document.querySelectorAll('[data-testid], [aria-label]')]
      .filter((el) => {
        const s = `${attr(el, 'data-testid')} ${attr(el, 'aria-label')}`.toLowerCase();
        return /track|subtitle|caption|audio|player|playback|quality|speed|timeline/.test(s);
      })
      .slice(0, 80)
      .map((el) => ({
        tag: el.tagName,
        testid: attr(el, 'data-testid'),
        ariaLabel: attr(el, 'aria-label'),
        role: attr(el, 'role'),
        text: visibleText(el).slice(0, 300)
      }));

    return {
      title: document.title,
      video: video ? {
        currentTime: video.currentTime,
        duration: video.duration,
        paused: video.paused,
        readyState: video.readyState,
        currentSrc: video.currentSrc || video.src || '',
        textTracks: video.textTracks ? [...video.textTracks].map((track) => ({
          kind: track.kind,
          label: track.label,
          language: track.language,
          mode: track.mode,
          cues: track.cues ? track.cues.length : null,
          activeCues: track.activeCues ? track.activeCues.length : null
        })) : []
      } : null,
      menuOpen: !!menu,
      playerText: playerRoot ? visibleText(playerRoot).slice(0, 600) : '',
      radioItems,
      interestingControls
    };
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.type !== MESSAGE_TYPE) return;
    pushEvent(data.kind || 'main-event', data.payload || {}, data.seq);
  });

  function recordSnapshot(reason) {
    try {
      pushEvent('dom-player-snapshot', { reason, snapshot: snapshotPlayer() });
    } catch (e) {
      pushEvent('dom-snapshot-error', { reason, error: e && e.message ? e.message : String(e) });
    }
  }

  chrome.storage.local.set({
    crunchyrollDebugEvents: [],
    crunchyrollDebugInterestingEvents: [],
    crunchyrollDebugMeta: {
      updatedAt: new Date().toISOString(),
      pageUrl: location.href,
      count: 0,
      interestingCount: 0,
      mirrorNodeId: MIRROR_NODE_ID,
      status: 'collector-started'
    }
  });
  updateMirror();

  pushEvent('collector-loaded', { pageUrl: location.href });
  recordSnapshot('initial');

  let sampleCount = 0;
  const sampler = setInterval(() => {
    sampleCount++;
    recordSnapshot(`interval-${sampleCount}`);
    if (sampleCount >= 12) clearInterval(sampler);
  }, 2500);

  const observer = new MutationObserver(() => {
    const menu = document.querySelector('[data-testid="audio-text-track-menu"]');
    if (menu) recordSnapshot('track-menu-present');
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  window.addEventListener('beforeunload', flush);
})();
