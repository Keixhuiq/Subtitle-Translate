// Crunchyroll ASS subtitle translator - isolated world.
// Uses the existing background translate API and renders its own overlay.
(function() {
  'use strict';

  if (!/\bcrunchyroll\.com$/i.test(location.hostname)) return;
  if (window.__crAiTranslatorBridgeLoaded) return;
  window.__crAiTranslatorBridgeLoaded = true;

  const MESSAGE_TYPE = '__cr_ai_translator__';
  const PROMPT_VERSION = 'cr-ass-v1';
  const DEFAULT_CONTEXT_RADIUS = 3;
  const WINDOW_BACK = 3;
  const WINDOW_AHEAD = 18;
  const MAX_BULK_IN_FLIGHT = 1;
  const MAX_URGENT_IN_FLIGHT = 3;
  const MAX_ASS_BYTES = 10 * 1024 * 1024;
  const STATUS_NODE_ID = 'cr-ai-translator-status';

  let settings = null;
  let track = null;
  let overlay = null;
  let frameId = null;
  let activeCueKey = null;
  let activeCueIndex = -1;
  let playbackCandidates = [];
  let loadingUrls = new Set();
  let translated = new Map();
  let pending = new Set();
  let urgentQueue = [];
  let bulkQueue = [];
  let urgentInFlight = 0;
  let bulkInFlight = 0;
  let bulkStarted = false;
  let lastRenderKey = '';
  let manualSubtitleOffset = 0;
  let lastAutomaticTrack = null;
  let trackGeneration = 0;
  let statusActiveKey = null;
  let lastError = '';
  let status = {
    loadedAt: new Date().toISOString(),
    pageUrl: location.href,
    state: 'loading'
  };

  function updateStatus(patch) {
    status = {
      ...status,
      ...patch,
      updatedAt: new Date().toISOString(),
      pageUrl: location.href,
      // CR 站点固定语义,避免用 displayMode 误导(displayMode 只服务 Netflix)
      crMode: 'custom-dual',
      nativeSubtitleSuppressed: !!(settings && settings.enabled),
      crSubPosition: Number.isFinite(parseInt(settings && settings.subPosition, 10))
        ? parseInt(settings.subPosition, 10) : 10,
      subtitleFontSize: subtitleFontSize(),
      manualSubtitleOffset,
      queue: {
        urgent: urgentQueue.length,
        bulk: bulkQueue.length,
        pending: pending.size,
        urgentInFlight,
        bulkInFlight
      },
      translationsDone: translated.size,
      lastError
    };

    try {
      let node = document.getElementById(STATUS_NODE_ID);
      if (!node) {
        node = document.createElement('script');
        node.id = STATUS_NODE_ID;
        node.type = 'application/json';
        node.dataset.owner = 'netflix-ai-translator-crunchyroll';
        document.documentElement.appendChild(node);
      }
      node.textContent = JSON.stringify(status);
    } catch (e) {
      // Status is diagnostic only.
    }
  }

  function hashStr(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(36);
  }

  function normText(text) {
    return (text || '')
      .replace(/\u3000/g, ' ')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function roundTime(t) {
    return Math.round(t * 10) / 10;
  }

  function cueKeyOf(cue) {
    return hashStr(`${roundTime(cue.start)}|${roundTime(cue.end)}|${normText(cue.text)}`);
  }

  function contextRadius() {
    const v = parseInt(settings && settings.contextWindow, 10);
    return Number.isFinite(v) && v >= 0 ? v : DEFAULT_CONTEXT_RADIUS;
  }

  function subtitleScalePercent(source = settings) {
    const unified = parseInt(source && source.subtitleScale, 10);
    const split = [source && source.originalSubtitleScale, source && source.translatedSubtitleScale]
      .map((value) => parseInt(value, 10))
      .filter(Number.isFinite);
    const hasDifferentSplit = split.length > 0 &&
      (!Number.isFinite(unified) || split.some((value) => value !== unified));
    const value = hasDifferentSplit
      ? split.reduce((sum, item) => sum + item, 0) / split.length
      : (Number.isFinite(unified) ? unified : (split[0] || 100));
    return Math.max(50, Math.min(150, Math.round(value / 5) * 5));
  }

  function subtitleFontSize(source = settings) {
    const current = parseInt(source && source.subtitleFontSize, 10);
    if (Number.isFinite(current)) return Math.max(12, Math.min(60, current));
    return Math.max(12, Math.min(60, Math.round(30 * subtitleScalePercent(source) / 100)));
  }

  // CR 固定为「全自绘双语」(custom-dual),不读全局 displayMode。
  // popup 的 overlay/below 只服务 Netflix——CR 原文是 libass 画在画面层的,
  // 跟随/继承原字幕样式都不成立,让 below 影响 CR 行序只会造成状态与行为混乱。
  // 行序固定:原文(上) + 译文(下)。要改顺序改这一个常量即可。
  const CR_ORIG_ON_TOP = true;

  function origOnTop() {
    return CR_ORIG_ON_TOP;
  }

  function postMainSettings() {
    try {
      window.postMessage({
        type: MESSAGE_TYPE,
        source: 'crunchyroll-translator-bridge',
        kind: 'settings',
        payload: {
          enabled: !!(settings && settings.enabled),
          displayMode: settings && settings.displayMode || 'overlay'
        }
      }, '*');
    } catch (e) {
      // Main-world settings are best-effort.
    }
  }

  function sendTranslate(text, context) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: 'translate', text, context, settings }, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, text: '', code: 'msg_error', retriable: true });
          return;
        }
        resolve(response || { ok: false, text: '', code: 'no_response', retriable: false });
      });
    });
  }

  async function loadSettings() {
    const data = await chrome.storage.local.get([
      'enabled', 'apiProvider', 'apiKeys', 'customModels', 'openaiEndpoint',
      'displayMode', 'targetLang', 'subPosition', 'contextWindow', 'subtitleFontSize', 'subtitleScale',
      'originalSubtitleScale', 'translatedSubtitleScale'
    ]);
    settings = {
      enabled: !!data.enabled,
      apiProvider: data.apiProvider || 'gemini',
      apiKeys: data.apiKeys || {},
      customModels: data.customModels || {},
      openaiEndpoint: data.openaiEndpoint || '',
      displayMode: data.displayMode || 'overlay',
      targetLang: data.targetLang || 'zh',
      subPosition: Number.isFinite(parseInt(data.subPosition, 10)) ? parseInt(data.subPosition, 10) : 10,
      subtitleFontSize: Number.isFinite(parseInt(data.subtitleFontSize, 10))
        ? Math.max(12, Math.min(60, parseInt(data.subtitleFontSize, 10))) : undefined,
      subtitleScale: Number.isFinite(parseInt(data.subtitleScale, 10)) ? parseInt(data.subtitleScale, 10) : 100,
      originalSubtitleScale: Number.isFinite(parseInt(data.originalSubtitleScale, 10))
        ? parseInt(data.originalSubtitleScale, 10) : undefined,
      translatedSubtitleScale: Number.isFinite(parseInt(data.translatedSubtitleScale, 10))
        ? parseInt(data.translatedSubtitleScale, 10) : undefined,
      contextWindow: Number.isFinite(parseInt(data.contextWindow, 10)) ? parseInt(data.contextWindow, 10) : DEFAULT_CONTEXT_RADIUS
    };
    updateStatus({
      state: settings.enabled ? 'settings-loaded-enabled' : 'settings-loaded-disabled',
      enabled: settings.enabled,
      apiProvider: settings.apiProvider,
      targetLang: settings.targetLang,
      displayMode: settings.displayMode
    });
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message && message.action === 'subtitleFileStatus') {
      sendResponse(crunchyrollSubtitleFileStatus());
      return;
    }
    if (message && message.action === 'subtitleFileImport') {
      try {
        importLocalSubtitle(message.fileName, message.text);
        sendResponse({ ok: true, status: crunchyrollSubtitleFileStatus() });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
      return;
    }
    if (message && message.action === 'subtitleFileSetOffset') {
      if (!track || track.sourceKind !== 'manual') {
        sendResponse({ ok: false, error: '当前没有本地字幕轨' });
        return;
      }
      manualSubtitleOffset = Math.max(-10, Math.min(10, Number(message.offset) || 0));
      lastRenderKey = '';
      sendResponse({ ok: true, status: crunchyrollSubtitleFileStatus() });
      return;
    }
    if (message && message.action === 'subtitleFileClear') {
      clearLocalSubtitle();
      sendResponse({ ok: true, status: crunchyrollSubtitleFileStatus() });
      return;
    }
    if (message && message.action === 'subtitleFileExport') {
      try {
        sendResponse(crunchyrollExportSubtitle(message.kind));
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
      return;
    }
    if (message && message.action === 'updateSettings') {
      const previousTarget = settings && settings.targetLang;
      settings = { ...(settings || {}), ...(message.settings || {}) };
      if (previousTarget && previousTarget !== settings.targetLang && track) {
        resetTrackRuntime();
      }
      updateStatus({
        state: settings.enabled ? 'settings-updated-enabled' : 'settings-updated-disabled',
        enabled: !!settings.enabled,
        apiProvider: settings.apiProvider,
        targetLang: settings.targetLang,
        displayMode: settings.displayMode
      });
      postMainSettings();
      if (!settings.enabled) {
        clearOverlay();
      } else {
        // overlay 与 below 都走全自绘(隐藏原文 + 自绘双语),仅行序不同。
        // 切换显示模式只需重置 renderKey 强制重排,无需区分分支。
        lastRenderKey = '';
        startBulkPretranslate();
        ensureLoop();
      }
      sendResponse({ ok: true });
    }
  });

  function parseAssTime(value) {
    const m = String(value || '').trim().match(/^(\d+):(\d{2}):(\d{2})(?:[.,](\d{1,3}))?$/);
    if (!m) return null;
    const h = parseInt(m[1], 10) || 0;
    const min = parseInt(m[2], 10) || 0;
    const sec = parseInt(m[3], 10) || 0;
    const frac = m[4] || '0';
    const ms = parseInt(frac.padEnd(3, '0').slice(0, 3), 10) || 0;
    return h * 3600 + min * 60 + sec + ms / 1000;
  }

  function splitAssFields(text, count) {
    const out = [];
    let rest = text;
    for (let i = 0; i < count - 1; i++) {
      const idx = rest.indexOf(',');
      if (idx < 0) {
        out.push(rest);
        rest = '';
      } else {
        out.push(rest.slice(0, idx));
        rest = rest.slice(idx + 1);
      }
    }
    out.push(rest);
    return out;
  }

  function cleanAssText(text) {
    return normText(String(text || '')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N|\\n/g, ' ')
      .replace(/\\h/g, ' ')
      .replace(/<[^>]+>/g, ' '));
  }

  function assInt(value, fallback) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
  }

  function assFloat(value, fallback) {
    const n = parseFloat(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function parseAssOverrideTags(rawText) {
    const raw = String(rawText || '');
    const tags = Array.from(raw.matchAll(/\{([^}]*)\}/g)).map((m) => m[1]).join('\\');
    const an = tags.match(/\\an([1-9])/i);
    const pos = tags.match(/\\pos\s*\(\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/i);
    const move = tags.match(/\\move\s*\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
    const fs = tags.match(/\\fs([\d.]+)/i);
    return {
      alignment: an ? assInt(an[1], null) : null,
      pos: pos ? { x: assFloat(pos[1], 0), y: assFloat(pos[2], 0) } :
        (move ? { x: assFloat(move[1], 0), y: assFloat(move[2], 0) } : null),
      fontSize: fs ? assFloat(fs[1], null) : null,
      explicitLineCount: Math.max(1, raw.split(/\\N|\\n/).length)
    };
  }

  function parseStyle(fields, format) {
    const lower = format.map((name) => name.toLowerCase());
    function get(name, fallback) {
      const i = lower.indexOf(name.toLowerCase());
      return i >= 0 && fields[i] !== undefined && fields[i] !== '' ? fields[i] : fallback;
    }
    const name = get('name', 'Default');
    return {
      name,
      fontName: get('fontname', 'Arial'),
      fontSize: assFloat(get('fontsize', '40'), 40),
      alignment: assInt(get('alignment', '2'), 2),
      marginL: assInt(get('marginl', '10'), 10),
      marginR: assInt(get('marginr', '10'), 10),
      marginV: assInt(get('marginv', '40'), 40)
    };
  }

  function parseAss(rawText) {
    const cues = [];
    const lines = String(rawText || '').replace(/\r/g, '').split('\n');
    let inEvents = false;
    let inStyles = false;
    let format = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
    let styleFormat = [
      'Name', 'Fontname', 'Fontsize', 'PrimaryColour', 'SecondaryColour', 'OutlineColour',
      'BackColour', 'Bold', 'Italic', 'Underline', 'StrikeOut', 'ScaleX', 'ScaleY',
      'Spacing', 'Angle', 'BorderStyle', 'Outline', 'Shadow', 'Alignment',
      'MarginL', 'MarginR', 'MarginV', 'Encoding'
    ];
    const styles = new Map();
    const scriptInfo = { playResX: 1920, playResY: 1080 };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const playResX = line.match(/^PlayResX\s*:\s*(\d+)/i);
      if (playResX) scriptInfo.playResX = assInt(playResX[1], scriptInfo.playResX);
      const playResY = line.match(/^PlayResY\s*:\s*(\d+)/i);
      if (playResY) scriptInfo.playResY = assInt(playResY[1], scriptInfo.playResY);
      if (/^\[v4\+?\s+styles\]$/i.test(line)) {
        inStyles = true;
        inEvents = false;
        continue;
      }
      if (/^\[events\]$/i.test(line)) {
        inEvents = true;
        inStyles = false;
        continue;
      }
      if (/^\[.+\]$/.test(line)) {
        inEvents = false;
        inStyles = false;
        continue;
      }
      if (inStyles) {
        if (/^format\s*:/i.test(line)) {
          styleFormat = line.replace(/^format\s*:/i, '').split(',').map((s) => s.trim());
          continue;
        }
        if (/^style\s*:/i.test(line)) {
          const body = line.replace(/^style\s*:/i, '');
          const fields = splitAssFields(body, styleFormat.length);
          const style = parseStyle(fields, styleFormat);
          styles.set(style.name, style);
        }
        continue;
      }
      if (!inEvents) continue;
      if (/^format\s*:/i.test(line)) {
        format = line.replace(/^format\s*:/i, '').split(',').map((s) => s.trim());
        continue;
      }
      if (!/^dialogue\s*:/i.test(line)) continue;

      const body = line.replace(/^dialogue\s*:/i, '');
      const fields = splitAssFields(body, format.length);
      const lowerFormat = format.map((name) => name.toLowerCase());
      const start = parseAssTime(fields[lowerFormat.indexOf('start')]);
      const end = parseAssTime(fields[lowerFormat.indexOf('end')]);
      const textIndex = lowerFormat.indexOf('text');
      const rawCueText = textIndex >= 0 ? fields[textIndex] : fields[fields.length - 1];
      const text = cleanAssText(rawCueText);
      if (text && start !== null && end !== null && end > start) {
        const styleName = fields[lowerFormat.indexOf('style')] || 'Default';
        const style = styles.get(styleName) || styles.get('Default') || parseStyle(['Default'], ['Name']);
        const overrides = parseAssOverrideTags(rawCueText);
        const dialogueMarginV = assInt(fields[lowerFormat.indexOf('marginv')], 0);
        cues.push({
          start,
          end,
          text,
          rawText: rawCueText,
          style: {
            ...style,
            alignment: overrides.alignment || style.alignment,
            marginV: dialogueMarginV > 0 ? dialogueMarginV : style.marginV,
            fontSize: overrides.fontSize || style.fontSize
          },
          pos: overrides.pos,
          explicitLineCount: overrides.explicitLineCount
        });
      }
    }

    cues.sort((a, b) => a.start - b.start);
    return { cues, scriptInfo };
  }

  function inferLocaleFromUrl(url) {
    const text = decodeURIComponent(String(url || ''));
    const m = text.match(/\/(?:dash|hls|subtitles?)\/([a-z]{2}(?:-[A-Z]{2})?)\//i) ||
      text.match(/[-_/]([a-z]{2}(?:-[A-Z]{2})?)[-_/][^/]*\.ass/i) ||
      text.match(/[?&](?:locale|language|lang)=([a-z]{2}(?:-[A-Z]{2})?)/i);
    return m ? m[1] : '';
  }

  function findAssCandidates(root) {
    const out = [];
    const seen = new Set();

    function visit(value, path, parent) {
      if (value == null) return;
      if (typeof value === 'string') {
        if (/\.ass(?:\?|$)/i.test(value) && !seen.has(value)) {
          seen.add(value);
          out.push({
            url: value,
            locale: inferLocaleFromUrl(value) || parentLocale(parent) || localeFromPath(path),
            path: path.join('.')
          });
        }
        return;
      }
      if (typeof value !== 'object') return;
      if (Array.isArray(value)) {
        value.forEach((item, index) => visit(item, path.concat(String(index)), value));
        return;
      }
      for (const key of Object.keys(value)) {
        visit(value[key], path.concat(key), value);
      }
    }

    function parentLocale(parent) {
      if (!parent || typeof parent !== 'object' || Array.isArray(parent)) return '';
      for (const key of ['locale', 'language', 'languageCode', 'lang', 'srclang']) {
        if (typeof parent[key] === 'string') return parent[key];
      }
      return '';
    }

    function localeFromPath(path) {
      for (let i = path.length - 1; i >= 0; i--) {
        if (/^[a-z]{2}(?:-[A-Z]{2})?$/i.test(path[i])) return path[i];
      }
      return '';
    }

    visit(root, [], null);
    return out;
  }

  function chooseCandidate(candidates) {
    if (!candidates || candidates.length === 0) return null;
    const target = (settings && settings.targetLang || '').toLowerCase();
    const normalized = candidates.map((c) => ({ ...c, localeLower: String(c.locale || '').toLowerCase() }));
    const preferred = normalized.find((c) => c.localeLower === 'en-us') ||
      normalized.find((c) => c.localeLower.startsWith('en')) ||
      normalized.find((c) => target && !c.localeLower.startsWith(target)) ||
      normalized[0];
    return preferred || null;
  }

  async function loadAssCandidate(candidate, force = false) {
    if (!candidate || !candidate.url || loadingUrls.has(candidate.url)) return;
    if (!force && track && track.sourceKind === 'manual') return;
    loadingUrls.add(candidate.url);
    try {
      // Crunchyroll CDN signs subtitle URLs in the query string and returns
      // Access-Control-Allow-Origin: *. Credentialed CORS would be rejected.
      const response = await fetch(candidate.url, { credentials: 'omit' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const len = parseInt(response.headers.get('content-length') || '', 10);
      if (Number.isFinite(len) && len > MAX_ASS_BYTES) throw new Error('ASS too large');
      const text = await response.text();
      ingestAss(candidate.url, text, candidate.locale || inferLocaleFromUrl(candidate.url), 'auto');
    } catch (e) {
      lastError = `fetch ASS failed: ${e && e.message ? e.message : String(e)}`;
      updateStatus({ state: 'ass-fetch-error', selectedAssUrl: candidate.url });
      console.warn('[Crunchyroll AI Translator] failed to fetch ASS', candidate.url, e && e.message ? e.message : e);
    }
  }

  function ingestPlayback(url, text) {
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {
      lastError = `playback JSON parse failed: ${e && e.message ? e.message : String(e)}`;
      updateStatus({ state: 'playback-json-error', playbackUrl: url });
      console.warn('[Crunchyroll AI Translator] playback JSON parse failed', e && e.message ? e.message : e);
      return;
    }
    const candidates = findAssCandidates(json);
    if (candidates.length === 0) {
      lastError = 'no ASS candidates in playback response';
      updateStatus({ state: 'no-ass-candidates', playbackUrl: url, candidatesCount: 0 });
      console.warn('[Crunchyroll AI Translator] no ASS candidates in playback response', url);
      return;
    }
    playbackCandidates = candidates;
    console.log('[Crunchyroll AI Translator] ASS candidates', candidates.map((c) => ({ locale: c.locale, url: c.url })));
    const selected = chooseCandidate(candidates);
    updateStatus({
      state: 'ass-candidate-selected',
      playbackUrl: url,
      candidatesCount: candidates.length,
      candidates: candidates.slice(0, 12).map((c) => ({ locale: c.locale, url: c.url, path: c.path })),
      selectedAssUrl: selected && selected.url,
      selectedLocale: selected && selected.locale
    });
    if (!track || track.sourceKind !== 'manual') loadAssCandidate(selected);
  }

  function resetTrackRuntime() {
    trackGeneration++;
    activeCueKey = null;
    activeCueIndex = -1;
    lastRenderKey = '';
    translated = new Map();
    pending = new Set();
    urgentQueue = [];
    bulkQueue = [];
    urgentInFlight = 0;
    bulkInFlight = 0;
    bulkStarted = false;
  }

  function activateTrack(nextTrack) {
    track = nextTrack;
    resetTrackRuntime();
    console.log('[Crunchyroll AI Translator] subtitle track loaded', {
      sourceKind: track.sourceKind,
      url: track.url,
      locale: track.locale,
      cues: track.cues.length
    });
    updateStatus({
      state: settings && settings.enabled ? 'subtitle-loaded-enabled' : 'subtitle-loaded-disabled',
      assUrl: track.url,
      assLocale: track.locale,
      sourceKind: track.sourceKind,
      fileName: track.fileName || '',
      format: track.originalFormat || 'ass',
      cueCount: track.cues.length,
      firstCue: track.cues[0] ? { start: track.cues[0].start, end: track.cues[0].end, text: track.cues[0].text } : null
    });
    startBulkPretranslate();
    ensureLoop();
  }

  function ingestAss(url, text, locale, sourceKind = 'auto') {
    const parsed = parseAss(text);
    const cues = parsed.cues || [];
    if (cues.length === 0) {
      lastError = 'ASS parsed no cues';
      updateStatus({ state: 'ass-parse-empty', assUrl: url, assBytes: String(text || '').length });
      console.warn('[Crunchyroll AI Translator] ASS parsed no cues', url);
      return;
    }

    const key = `${location.pathname}:${locale || inferLocaleFromUrl(url) || hashStr(url)}:${hashStr(cues.map((c) => `${roundTime(c.start)}|${roundTime(c.end)}|${normText(c.text)}`).join('|'))}`;
    if (track && track.key === key) return;

    const nextTrack = {
      key,
      url,
      locale: locale || inferLocaleFromUrl(url),
      cues,
      cueKeys: cues.map(cueKeyOf),
      scriptInfo: parsed.scriptInfo || { playResX: 1920, playResY: 1080 },
      sourceKind,
      fileName: sourceKind === 'manual' ? String(url || 'subtitle.ass') : `crunchyroll-${locale || inferLocaleFromUrl(url) || 'subtitle'}.ass`,
      originalFormat: 'ass',
      rawText: String(text || '')
    };
    if (sourceKind === 'auto') lastAutomaticTrack = nextTrack;
    if (sourceKind === 'auto' && track && track.sourceKind === 'manual') return;
    activateTrack(nextTrack);
  }

  function importLocalSubtitle(fileName, rawText) {
    if (!globalThis.SubtitleFileUtils) throw new Error('字幕文件组件未加载');
    const format = globalThis.SubtitleFileUtils.detectFormat(fileName, rawText);
    const parsed = format === 'ass' ? parseAss(rawText) : globalThis.SubtitleFileUtils.parse(rawText, fileName);
    const cues = parsed.cues || [];
    if (!cues.length) throw new Error('未识别到有效字幕，请检查文件格式和编码');
    if (track && track.sourceKind !== 'manual') lastAutomaticTrack = track;
    const key = `${location.pathname}:manual:${hashStr(cues.map((cue) => `${roundTime(cue.start)}|${roundTime(cue.end)}|${normText(cue.text)}`).join('|'))}`;
    manualSubtitleOffset = 0;
    activateTrack({
      key,
      url: fileName || 'subtitle',
      locale: 'local',
      cues,
      cueKeys: cues.map(cueKeyOf),
      scriptInfo: parsed.scriptInfo || { playResX: 1920, playResY: 1080 },
      sourceKind: 'manual',
      fileName: fileName || 'subtitle',
      originalFormat: format,
      rawText: String(rawText || '')
    });
  }

  function clearLocalSubtitle() {
    if (!track || track.sourceKind !== 'manual') return;
    manualSubtitleOffset = 0;
    clearOverlay();
    if (lastAutomaticTrack) {
      activateTrack(lastAutomaticTrack);
      return;
    }
    track = null;
    resetTrackRuntime();
    const selected = chooseCandidate(playbackCandidates);
    if (selected) {
      loadingUrls.delete(selected.url);
      loadAssCandidate(selected, true);
    }
  }

  function findCueIndex(cues, time) {
    let lo = 0;
    let hi = cues.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cue = cues[mid];
      if (time < cue.start - 0.08) hi = mid - 1;
      else if (time > cue.end + 0.08) lo = mid + 1;
      else return mid;
    }
    return -1;
  }

  function buildContext(trackRef, index) {
    if (!trackRef) return null;
    const radius = contextRadius();
    const before = [];
    const after = [];
    for (let i = Math.max(0, index - radius); i < index; i++) before.push(trackRef.cues[i].text);
    for (let i = index + 1; i <= Math.min(trackRef.cues.length - 1, index + radius); i++) after.push(trackRef.cues[i].text);
    return { before, after };
  }

  function enqueue(index, priority) {
    if (!track || index < 0 || index >= track.cues.length) return;
    const key = track.cueKeys[index];
    if (translated.has(key) || pending.has(key)) return;
    const item = { index, key, generation: trackGeneration };
    const queue = priority === 'urgent' ? urgentQueue : bulkQueue;
    if (!queue.some((x) => x.key === key)) queue.push(item);
    pumpQueues();
  }

  function enqueueWindow(center) {
    if (!track || center < 0) return;
    const lo = Math.max(0, center - WINDOW_BACK);
    const hi = Math.min(track.cues.length - 1, center + WINDOW_AHEAD);
    for (let i = lo; i <= hi; i++) enqueue(i, 'urgent');
  }

  function startBulkPretranslate() {
    if (!settings || !settings.enabled || !track || bulkStarted) return;
    bulkStarted = true;
    const video = document.querySelector('video');
    const startTime = video
      ? (video.currentTime || 0) + (track.sourceKind === 'manual' ? manualSubtitleOffset : 0)
      : 0;
    const startIndex = Math.max(0, findCueIndexAtOrBefore(track.cues, startTime));
    for (let i = startIndex; i < track.cues.length; i++) enqueue(i, 'bulk');
    for (let i = 0; i < startIndex; i++) enqueue(i, 'bulk');
    updateStatus({ state: 'bulk-queued', cueCount: track.cues.length });
  }

  function findCueIndexAtOrBefore(cues, time) {
    let lo = 0;
    let hi = cues.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= time) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function pumpQueues() {
    if (!settings || !settings.enabled || !track) return;
    while (urgentInFlight < MAX_URGENT_IN_FLIGHT && urgentQueue.length > 0) {
      dispatchTranslation(urgentQueue.shift(), 'urgent');
    }
    while (bulkInFlight < MAX_BULK_IN_FLIGHT && bulkQueue.length > 0 && urgentQueue.length === 0) {
      dispatchTranslation(bulkQueue.shift(), 'bulk');
    }
  }

  async function dispatchTranslation(item, tier) {
    if (!track || !item || item.generation !== trackGeneration) return;
    const generation = item.generation;
    const trackRef = track;
    const translatedStore = translated;
    const pendingStore = pending;
    const cue = trackRef.cues[item.index];
    if (!cue) return;
    if (translatedStore.has(item.key) || pendingStore.has(item.key)) return;

    pendingStore.add(item.key);
    if (tier === 'urgent') urgentInFlight++;
    else bulkInFlight++;

    try {
      const response = await sendTranslate(cue.text, buildContext(trackRef, item.index));
      if (generation !== trackGeneration) return;
      if (response && response.ok && response.text) {
        translatedStore.set(item.key, response.text);
        if (translatedStore.size <= 3 || translatedStore.size % 25 === 0 || item.key === activeCueKey) {
          updateStatus({
            state: 'translation-progress',
            ...(item.key === activeCueKey ? { activeTranslated: true } : {})
          });
        }
      } else if (tier === 'urgent') {
        lastError = `translate failed: ${(response && (response.code || response.error)) || 'unknown'}`;
        updateStatus({ state: 'translation-error', activeCueIndex });
        setTimeout(() => {
          if (generation === trackGeneration) enqueue(item.index, 'urgent');
        }, 2000);
      }
    } finally {
      pendingStore.delete(item.key);
      if (generation !== trackGeneration) return;
      if (tier === 'urgent') urgentInFlight = Math.max(0, urgentInFlight - 1);
      else bulkInFlight = Math.max(0, bulkInFlight - 1);
      if (item.key === activeCueKey) lastRenderKey = '';
      pumpQueues();
    }
  }

  function desiredOverlayHost() {
    return document.fullscreenElement ||
      document.querySelector('#player-container') ||
      document.querySelector('.video-player-wrapper') ||
      document.querySelector('[data-testid="player-controls-root"]') ||
      (document.querySelector('video') && document.querySelector('video').parentElement) ||
      document.documentElement;
  }

  function ensureOverlayHostPosition(host) {
    if (!host || host === document.documentElement || host === document.body) return;
    const computed = getComputedStyle(host);
    if (computed.position === 'static') host.style.position = 'relative';
  }

  function ensureOverlay() {
    const host = desiredOverlayHost();
    ensureOverlayHostPosition(host);
    if (overlay && overlay.isConnected) {
      if (host && overlay.parentElement !== host) host.appendChild(overlay);
      return overlay;
    }
    overlay = document.createElement('div');
    overlay.id = 'cr-ai-translator-overlay';
    overlay.style.cssText = [
      'position:absolute',
      'left:0',
      'top:0',
      'width:0',
      'z-index:2147483647',
      'pointer-events:none',
      'text-align:center',
      'display:none',
      'font-family:Arial,"Noto Sans CJK SC","Microsoft YaHei",sans-serif',
      'font-weight:700',
      'text-shadow:2px 2px 4px rgba(0,0,0,.95),0 0 2px rgba(0,0,0,.95)'
    ].join(';');
    (host || document.documentElement).appendChild(overlay);
    return overlay;
  }

  function clearOverlay() {
    if (overlay) {
      overlay.textContent = '';
      overlay.style.display = 'none';
    }
    lastRenderKey = '';
  }

  // ============================================================================
  // 原文隐藏:CR 不靠 DOM/CSS,在 MAIN world 完成,这层无隐藏逻辑。
  // ============================================================================
  // CR 原文由 bitmovin 内部 ASS 渲染器(libass/wasm)画在画面层,不进 DOM、
  // 不是浏览器原生 TextTrack(::cue 无效)、MutationObserver 读不到。唯一可靠手段是
  // 「源头阻断」:crunchyroll-translator-main.js 清空 playback JSON 的字幕轨字段,
  // 渲染器拿到空轨就画不出原文。旧版那套 bmpui-*/caption-overlay 选择器 +
  // opacity 覆盖是死代码(永不命中),已删。这层(isolated world)不再有任何隐藏函数。

  function applySubtitleLineStyle(el, fontSize, color, weight) {
    el.style.fontSize = `${fontSize}px`;
    el.style.lineHeight = '1.25';
    el.style.fontWeight = weight || '700';
    el.style.color = color;
    el.style.maxWidth = '100%';
    el.style.textAlign = 'center';
    el.style.whiteSpace = 'normal';
    el.style.overflowWrap = 'break-word';
  }

  function alignmentVertical(alignment) {
    const a = assInt(alignment, 2);
    if (a >= 7) return 'top';
    if (a >= 4) return 'middle';
    return 'bottom';
  }

  function alignmentHorizontal(alignment) {
    const a = assInt(alignment, 2);
    if ([1, 4, 7].includes(a)) return 'left';
    if ([3, 6, 9].includes(a)) return 'right';
    return 'center';
  }

  function estimateWrappedLines(text, fontSize, maxWidth) {
    const raw = normText(text);
    if (!raw) return 1;
    const avgCharWidth = fontSize * (/[\u3040-\u30ff\u3400-\u9fff]/.test(raw) ? 0.95 : 0.56);
    const charsPerLine = Math.max(8, Math.floor(maxWidth / Math.max(1, avgCharWidth)));
    return Math.max(1, Math.ceil(raw.length / charsPerLine));
  }

  // video 元素盒子里的真实画面区(扣掉 letterbox 黑边)。
  // ASS 的 PlayResX/Y 坐标系对应的是「画面」,不是 video 元素盒子;视频宽高比与
  // 盒子不一致时会出现黑边,直接用 getBoundingClientRect 做缩放基准会整体偏移
  // (尤其垂直方向的 marginV)。这是 CR 自绘位置「跟不准」的最大来源。
  function videoContentRect(video) {
    const fullscreenHost = document.fullscreenElement;
    const useFullscreenRect = fullscreenHost && fullscreenHost.contains(video);
    const r = useFullscreenRect
      ? fullscreenHost.getBoundingClientRect()
      : video.getBoundingClientRect();
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh || r.width <= 0 || r.height <= 0) {
      return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
    }
    const boxAR = r.width / r.height;
    const vidAR = vw / vh;
    let w = r.width, h = r.height, x = r.left, y = r.top;
    if (boxAR > vidAR) {
      // 盒子比画面更宽 -> 左右黑边
      w = r.height * vidAR;
      x = r.left + (r.width - w) / 2;
    } else if (boxAR < vidAR) {
      // 盒子比画面更高 -> 上下黑边
      h = r.width / vidAR;
      y = r.top + (r.height - h) / 2;
    }
    return { left: x, top: y, width: w, height: h, right: x + w, bottom: y + h };
  }

  // 全自绘布局:原文与译文都是我们画的,作为一个整体块,按 ASS 解析出的锚点
  // (底部 marginV / \pos / 对齐)定位。不再做「译文避开原文」的闪避——原文已被
  // main world 的空 ASS 替换隐藏,画面里没有 libass 原文可避让。
  //   overlay: 译文(上) + 原文(下)
  //   below:   原文(上) + 译文(下)
  // 返回块的 top/left/width 及两行字号。
  function cueLayout(cue, rect, transFont, translatedText) {
    const scriptInfo = (track && track.scriptInfo) || { playResX: 1920, playResY: 1080 };
    const playResX = Math.max(1, scriptInfo.playResX || 1920);
    const playResY = Math.max(1, scriptInfo.playResY || 1080);
    const style = cue.style || {};
    const scaleX = rect.width / playResX;
    const scaleY = rect.height / playResY;

    // The custom renderer uses one responsive font size for both lines.
    // Per-cue ASS font sizes made otherwise identical fullscreen dialogue jump vertically.
    const origFont = transFont;
    const origLineH = origFont * 1.25;
    const transLineH = transFont * 1.25;
    const blockMaxWidth = rect.width * 0.9;

    const origLines = Math.max(
      cue.explicitLineCount || 1,
      estimateWrappedLines(cue.text, origFont, blockMaxWidth)
    );
    const transLines = estimateWrappedLines(translatedText || '...', transFont, blockMaxWidth);
    const origH = origLines * origLineH;
    const transH = transLines * transLineH;
    const gap = Math.max(4, Math.round(transFont * 0.18));
    const blockH = origH + gap + transH;

    const marginV = Math.max(0, style.marginV || 40) * scaleY;
    const vertical = alignmentVertical(style.alignment);

    // subPosition:用户在 popup 设的「底部距离百分比」(默认 10)。
    // 仅作用于「普通底部对白」(无 \pos 且对齐为 bottom);\pos / 顶部 / 中部的
    // ASS 特效字(场景字、招牌)继续严格跟随 ASS 坐标,避免破坏定位。
    const userBottomPct = Number.isFinite(parseInt(settings && settings.subPosition, 10))
      ? parseInt(settings.subPosition, 10)
      : 10;
    const userMarginV = rect.height * (userBottomPct / 100);

    const stableBottom = !cue.pos && vertical === 'bottom';

    // Special ASS cues retain block-based positioning. Ordinary bottom dialogue
    // uses a fixed boundary: original grows upward and translation grows downward.
    // Its anchor therefore never depends on the current cue's wrapped line count.
    let blockBottom, blockTop;
    if (cue.pos) {
      const y = rect.top + cue.pos.y * scaleY;
      if (vertical === 'top') blockTop = y;
      else if (vertical === 'middle') blockTop = y - blockH / 2;
      else blockTop = y - blockH;
    } else if (vertical === 'top') {
      blockTop = rect.top + marginV;
    } else if (vertical === 'middle') {
      blockTop = rect.top + (rect.height - blockH) / 2;
    } else {
      // Reserve two translated lines below the fixed boundary. One-line and
      // two-line dialogue keep the same original/translation meeting point.
      blockBottom = rect.bottom - userMarginV;
      blockTop = blockBottom - (transLineH * 2) - (gap / 2);
    }
    if (stableBottom) {
      blockTop = Math.max(rect.top + origLineH + 4, Math.min(rect.bottom - transLineH - 4, blockTop));
    } else {
      blockTop = Math.max(rect.top + 4, Math.min(rect.bottom - blockH - 4, blockTop));
    }

    // 水平:默认居中 90% 宽;带 \pos 的按对齐锚定 x
    let width = blockMaxWidth;
    let left = rect.left + rect.width * 0.05;
    if (cue.pos) {
      const x = rect.left + cue.pos.x * scaleX;
      const horizontal = alignmentHorizontal(style.alignment);
      if (horizontal === 'left') left = x;
      else if (horizontal === 'right') left = x - width;
      else left = x - width / 2;
      left = Math.max(rect.left + rect.width * 0.02, Math.min(rect.right - width - rect.width * 0.02, left));
    }

    return {
      top: blockTop,
      left,
      width,
      origFont,
      transFont,
      gap,
      stableBottom
    };
  }

  function render(cue, translatedText, waiting) {
    const video = document.querySelector('video');
    const node = ensureOverlay();
    if (!video || !cue) {
      clearOverlay();
      return;
    }

    // 用真实画面区(扣 letterbox),不是 video 盒子
    const rect = videoContentRect(video);
    if (rect.width <= 0 || rect.height <= 0) {
      clearOverlay();
      return;
    }

    const transFont = subtitleFontSize();
    const text = translatedText || (waiting ? '...' : '');
    const layout = cueLayout(cue, rect, transFont, text);
    const parentRect = (node.parentElement || document.documentElement).getBoundingClientRect();
    const left = layout.left - parentRect.left;
    const top = layout.top - parentRect.top;
    const renderKey = `cr-dual|${cueKeyOf(cue)}|${translatedText || ''}|${waiting}|${Math.round(rect.left)}|${Math.round(rect.top)}|${Math.round(rect.width)}|${Math.round(rect.height)}|${transFont}|${Math.round(left)}|${Math.round(top)}|${Math.round(layout.width)}|${(settings && settings.subPosition) || 10}`;
    if (renderKey === lastRenderKey) {
      return;
    }
    lastRenderKey = renderKey;

    node.style.left = `${Math.round(left)}px`;
    node.style.top = `${Math.round(top)}px`;
    node.style.bottom = 'auto';
    node.style.width = `${Math.round(layout.width)}px`;
    node.style.fontSize = '';
    node.style.lineHeight = '';
    if (layout.stableBottom) {
      node.style.display = 'block';
      node.style.height = '0';
      node.style.flexDirection = '';
      node.style.alignItems = '';
      node.style.gap = '0';
    } else {
      node.style.display = 'flex';
      node.style.height = 'auto';
      node.style.flexDirection = 'column';
      node.style.alignItems = 'center';
      node.style.gap = `${layout.gap}px`;
    }

    node.textContent = '';
    node.style.color = '';

    // 全自绘双语两行:译文(黄/译完前淡白)与原文(白)。
    // CR 固定行序 origOnTop():原文(上) + 译文(下)。原文由我们画,无 libass 原文可避让。
    const transDiv = document.createElement('div');
    transDiv.textContent = text;
    applySubtitleLineStyle(
      transDiv,
      layout.transFont,
      translatedText ? '#ffcc00' : 'rgba(255,255,255,.82)',
      '700'
    );

    const origDiv = document.createElement('div');
    origDiv.textContent = cue.text;
    applySubtitleLineStyle(origDiv, layout.origFont, '#ffffff', '700');

    if (layout.stableBottom) {
      const halfGap = Math.max(2, Math.round(layout.gap / 2));
      for (const line of [origDiv, transDiv]) {
        line.style.position = 'absolute';
        line.style.left = '0';
        line.style.width = '100%';
      }
      if (origOnTop()) {
        origDiv.style.bottom = `${halfGap}px`;
        transDiv.style.top = `${halfGap}px`;
      } else {
        transDiv.style.bottom = `${halfGap}px`;
        origDiv.style.top = `${halfGap}px`;
      }
    }

    if (origOnTop()) {
      node.appendChild(origDiv);   // 原文上
      node.appendChild(transDiv);  // 译文下
    } else {
      node.appendChild(transDiv);  // 译文上
      node.appendChild(origDiv);   // 原文下
    }
  }

  function tick() {
    frameId = null;
    try {
      if (!settings || !settings.enabled || !track || !track.cues.length) {
        clearOverlay();
        return;
      }

      const video = document.querySelector('video');
      if (!video) {
        clearOverlay();
        setTimeout(ensureLoop, 500);
        return;
      }

      const timelineTime = (video.currentTime || 0) + (track.sourceKind === 'manual' ? manualSubtitleOffset : 0);
      const idx = findCueIndex(track.cues, timelineTime);
      if (idx < 0) {
        activeCueKey = null;
        activeCueIndex = -1;
        clearOverlay();
        ensureLoop();
        return;
      }

      const cue = track.cues[idx];
      const key = track.cueKeys[idx];
      activeCueKey = key;
      activeCueIndex = idx;
      if (statusActiveKey !== key) {
        statusActiveKey = key;
        updateStatus({
          state: 'active-cue',
          activeCueIndex: idx,
          activeCue: {
            start: cue.start,
            end: cue.end,
            text: cue.text.slice(0, 160)
          },
          activeTranslated: translated.has(key)
        });
      }
      enqueueWindow(idx);
      const text = translated.get(key);
      render(cue, text, pending.has(key) || !text);
    } finally {
      ensureLoop();
    }
  }

  function crunchyrollSubtitleFileStatus() {
    return {
      ok: true,
      supported: true,
      platform: 'Crunchyroll',
      enabled: !!settings?.enabled,
      hasTrack: !!track,
      manual: track?.sourceKind === 'manual',
      fileName: track?.fileName || '',
      format: track?.originalFormat || 'ass',
      cueCount: track?.cues?.length || 0,
      translated: translated.size,
      total: track?.cues?.length || 0,
      offset: manualSubtitleOffset,
      canExportOriginal: !!track?.rawText
    };
  }

  function crunchyrollExportSubtitle(kind) {
    if (!track) throw new Error('尚未加载字幕轨道');
    const exportKind = kind || 'bilingual';
    if ((exportKind === 'translated' || exportKind === 'bilingual') && translated.size < track.cues.length) {
      throw new Error(`翻译尚未完成（${translated.size}/${track.cues.length}），请完成后再导出`);
    }
    const base = globalThis.SubtitleFileUtils.baseName(track.fileName || document.title || 'crunchyroll-subtitle');
    if (exportKind === 'original') {
      if (!track.rawText) throw new Error('当前轨道没有可下载的原始文件');
      const extension = track.originalFormat === 'ttml' ? 'ttml' : (track.originalFormat || 'txt');
      return { ok: true, text: track.rawText, mime: 'text/plain;charset=utf-8', fileName: `${base}-original.${extension}` };
    }
    const text = globalThis.SubtitleFileUtils.toSrt(
      track.cues,
      (cue) => translated.get(cueKeyOf(cue)) || '',
      exportKind
    );
    return { ok: true, text, mime: 'application/x-subrip;charset=utf-8', fileName: `${base}-${exportKind}.srt` };
  }

  function ensureLoop() {
    if (!settings || !settings.enabled || !track) return;
    if (!frameId) frameId = requestAnimationFrame(tick);
  }

  // 记录 main world 的 playback 改写诊断,写进 #cr-ai-translator-status 供观测
  let rewriteDiag = {};

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.type !== MESSAGE_TYPE) return;
    // 只认 main world 发来的;bridge 自己发的 settings 不在这里处理(source 不同)
    if (data.source !== 'crunchyroll-translator-main') return;
    const p = data.payload || {};

    if (data.kind === 'playback-response') {
      ingestPlayback(p.url, p.text);
    } else if (data.kind === 'ass-response') {
      ingestAss(p.url, p.text, inferLocaleFromUrl(p.url), 'auto');
    } else if (data.kind === 'settings-ready') {
      rewriteDiag = { ...rewriteDiag, settingsReady: true, settingsReadyEnabled: p.enabled };
      updateStatus({ state: 'main-settings-ready', mainRewrite: rewriteDiag });
    } else if (data.kind === 'rewrite-playback-attempt') {
      rewriteDiag = {
        ...rewriteDiag,
        lastAttempt: { transport: p.transport, waitedMs: p.waitedMs, settingsTimedOut: p.settingsTimedOut, suppress: p.suppress }
      };
      updateStatus({ state: 'main-rewrite-attempt', mainRewrite: rewriteDiag });
    } else if (data.kind === 'rewrite-playback-success') {
      rewriteDiag = {
        ...rewriteDiag,
        lastResult: 'success',
        clearedFields: p.clearedFields,
        assUrlsBefore: p.assUrlsBefore,
        waitedMs: p.waitedMs,
        transport: p.transport
      };
      updateStatus({ state: 'main-rewrite-success', mainRewrite: rewriteDiag });
      console.log('[Crunchyroll AI Translator] 原字幕已隐藏:playback 字幕轨清空', rewriteDiag);
    } else if (data.kind === 'rewrite-playback-skipped') {
      rewriteDiag = {
        ...rewriteDiag,
        lastResult: 'skipped',
        skipReason: p.reason,
        skipHint: p.hint || '',
        transport: p.transport,
        assUrlsBefore: p.assUrlsBefore
      };
      updateStatus({ state: 'main-rewrite-skipped', mainRewrite: rewriteDiag });
      console.warn('[Crunchyroll AI Translator] playback 改写跳过 -> 原字幕可能仍显示:', p.reason, p.hint || '');
    } else if (data.kind === 'rewrite-error') {
      rewriteDiag = { ...rewriteDiag, lastResult: 'error', error: p.error };
      updateStatus({ state: 'main-rewrite-error', mainRewrite: rewriteDiag });
    }
  });

  loadSettings()
    .then(() => {
      postMainSettings();
      console.log('[Crunchyroll AI Translator] loaded', { enabled: settings.enabled, targetLang: settings.targetLang });
      startBulkPretranslate();
      ensureLoop();
    })
    .catch((e) => console.warn('[Crunchyroll AI Translator] settings load failed', e && e.message ? e.message : e));
})();
