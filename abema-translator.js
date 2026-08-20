// ABEMA WebVTT subtitle translator - isolated world.
// Reuses the extension background translator and draws a synchronized bilingual overlay.
(function() {
  'use strict';

  if (!/(^|\.)abema\.tv$/i.test(location.hostname)) return;
  if (window.__abemaAiTranslatorBridgeLoaded) return;
  window.__abemaAiTranslatorBridgeLoaded = true;

  const MESSAGE_TYPE = '__abema_ai_translator__';
  const MAIN_SOURCE = 'abema-translator-main';
  const DEFAULT_CONTEXT_RADIUS = 3;
  const WINDOW_BACK = 3;
  const WINDOW_AHEAD = 18;
  const MAX_BULK_IN_FLIGHT = 1;
  const MAX_URGENT_IN_FLIGHT = 3;
  const MAX_TEXT_BYTES = 10 * 1024 * 1024;
  const STATUS_NODE_ID = 'abema-ai-translator-status';
  const OVERLAY_ID = 'abema-ai-translator-overlay';
  const MPEGTS_WRAP_SECONDS = Math.pow(2, 33) / 90000;

  let settings = null;
  let track = null;
  let lastAutomaticTrack = null;
  let overlay = null;
  let frameId = null;
  let activeCueKey = null;
  let activeCueIndex = -1;
  let statusActiveKey = null;
  let translated = new Map();
  let pending = new Set();
  let urgentQueue = [];
  let bulkQueue = [];
  let urgentInFlight = 0;
  let bulkInFlight = 0;
  let bulkStarted = false;
  let trackGeneration = 0;
  let lastRenderKey = '';
  let manualSubtitleOffset = 0;
  let currentPageKey = location.pathname;
  let lastError = '';
  let unsupportedReason = '';
  let manifestCandidates = [];
  let loadingUrls = new Set();
  let seenVttKeys = new Set();
  let originalTrackModes = new WeakMap();
  let nativeTrackSignature = '';
  let status = {
    loadedAt: new Date().toISOString(),
    pageUrl: location.href,
    state: 'loading'
  };

  function hashStr(str) {
    let h = 0x811c9dc5;
    const value = String(str || '');
    for (let i = 0; i < value.length; i++) {
      h ^= value.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(36);
  }

  function normText(text) {
    return String(text || '')
      .replace(/\u3000/g, ' ')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function roundTime(value) {
    return Math.round(Number(value || 0) * 10) / 10;
  }

  function cueKeyOf(cue) {
    return hashStr(
      String(roundTime(cue.start)) + '|' +
      String(roundTime(cue.end)) + '|' +
      normText(cue.text)
    );
  }

  function subtitleScalePercent(source) {
    const valueSource = source || settings || {};
    const unified = parseInt(valueSource.subtitleScale, 10);
    const split = [
      valueSource.originalSubtitleScale,
      valueSource.translatedSubtitleScale
    ].map(function(value) {
      return parseInt(value, 10);
    }).filter(Number.isFinite);
    const hasDifferentSplit = split.length > 0 &&
      (!Number.isFinite(unified) || split.some(function(value) {
        return value !== unified;
      }));
    const value = hasDifferentSplit
      ? split.reduce(function(sum, item) { return sum + item; }, 0) / split.length
      : (Number.isFinite(unified) ? unified : (split[0] || 100));
    return Math.max(50, Math.min(150, Math.round(value / 5) * 5));
  }

  function subtitleFontSize(source) {
    const valueSource = source || settings || {};
    const current = parseInt(valueSource.subtitleFontSize, 10);
    if (Number.isFinite(current)) return Math.max(12, Math.min(60, current));
    return Math.max(12, Math.min(60, Math.round(30 * subtitleScalePercent(valueSource) / 100)));
  }

  function contextRadius() {
    const value = parseInt(settings && settings.contextWindow, 10);
    return Number.isFinite(value) && value >= 0 ? value : DEFAULT_CONTEXT_RADIUS;
  }

  function updateStatus(patch) {
    status = {
      ...status,
      ...patch,
      updatedAt: new Date().toISOString(),
      pageUrl: location.href,
      pageKey: currentPageKey,
      enabled: !!(settings && settings.enabled),
      platform: 'ABEMA',
      nativeSubtitleSuppressed: !!(settings && settings.enabled && track),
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
      lastError,
      unsupportedReason
    };

    try {
      let node = document.getElementById(STATUS_NODE_ID);
      if (!node) {
        node = document.createElement('script');
        node.id = STATUS_NODE_ID;
        node.type = 'application/json';
        node.dataset.owner = 'ai-subtitle-translator-abema';
        document.documentElement.appendChild(node);
      }
      node.textContent = JSON.stringify(status);
    } catch (e) {
      // Diagnostic status must never affect playback.
    }
  }

  function sendTranslate(text, context) {
    return new Promise(function(resolve) {
      chrome.runtime.sendMessage({
        action: 'translate',
        text,
        context,
        settings
      }, function(response) {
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
      'enabled',
      'apiProvider',
      'apiKeys',
      'customModels',
      'openaiEndpoint',
      'displayMode',
      'targetLang',
      'subPosition',
      'contextWindow',
      'subtitleFontSize',
      'subtitleScale',
      'originalSubtitleScale',
      'translatedSubtitleScale'
    ]);
    settings = {
      enabled: !!data.enabled,
      apiProvider: data.apiProvider || 'gemini',
      apiKeys: data.apiKeys || {},
      customModels: data.customModels || {},
      openaiEndpoint: data.openaiEndpoint || '',
      displayMode: data.displayMode || 'overlay',
      targetLang: data.targetLang || 'zh',
      subPosition: Number.isFinite(parseInt(data.subPosition, 10))
        ? parseInt(data.subPosition, 10)
        : 10,
      contextWindow: Number.isFinite(parseInt(data.contextWindow, 10))
        ? parseInt(data.contextWindow, 10)
        : DEFAULT_CONTEXT_RADIUS,
      subtitleFontSize: Number.isFinite(parseInt(data.subtitleFontSize, 10))
        ? Math.max(12, Math.min(60, parseInt(data.subtitleFontSize, 10)))
        : undefined,
      subtitleScale: Number.isFinite(parseInt(data.subtitleScale, 10))
        ? parseInt(data.subtitleScale, 10)
        : 100,
      originalSubtitleScale: Number.isFinite(parseInt(data.originalSubtitleScale, 10))
        ? parseInt(data.originalSubtitleScale, 10)
        : undefined,
      translatedSubtitleScale: Number.isFinite(parseInt(data.translatedSubtitleScale, 10))
        ? parseInt(data.translatedSubtitleScale, 10)
        : undefined
    };
    updateStatus({
      state: settings.enabled ? 'settings-loaded-enabled' : 'settings-loaded-disabled',
      apiProvider: settings.apiProvider,
      targetLang: settings.targetLang
    });
  }

  function parseClock(value) {
    const text = String(value || '').trim().replace(',', '.');
    const match = text.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
    if (!match) return null;
    const hours = parseInt(match[1] || '0', 10);
    const minutes = parseInt(match[2] || '0', 10);
    const seconds = parseInt(match[3] || '0', 10);
    const millis = parseInt((match[4] || '0').padEnd(3, '0').slice(0, 3), 10);
    return hours * 3600 + minutes * 60 + seconds + millis / 1000;
  }

  function readTimestampMap(rawText) {
    const match = String(rawText || '').match(/^X-TIMESTAMP-MAP\s*=\s*([^\r\n]+)$/mi);
    if (!match) return null;
    const localMatch = match[1].match(/(?:^|,)\s*LOCAL:([^,\s]+)/i);
    const mpegMatch = match[1].match(/(?:^|,)\s*MPEGTS:(\d+)/i);
    if (!localMatch || !mpegMatch) {
      return { raw: match[0], valid: false, reason: 'missing-local-or-mpegts' };
    }
    const local = parseClock(localMatch[1]);
    const mpegTs = Number(mpegMatch[1]);
    if (local === null || !Number.isFinite(mpegTs)) {
      return { raw: match[0], valid: false, reason: 'invalid-local-or-mpegts' };
    }
    return {
      raw: match[0],
      valid: true,
      local,
      mpegTs,
      rawOffset: mpegTs / 90000 - local
    };
  }

  function resolveTimestampMap(cues, timestampMap) {
    if (!timestampMap || !timestampMap.valid || !cues.length) {
      return { cues, timestampMap, applied: false };
    }
    let offset = timestampMap.rawOffset;
    const video = document.querySelector('video');
    const reference = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
    while (offset - reference > MPEGTS_WRAP_SECONDS / 2) offset -= MPEGTS_WRAP_SECONDS;
    while (reference - offset > MPEGTS_WRAP_SECONDS / 2) offset += MPEGTS_WRAP_SECONDS;

    if (Math.abs(offset) < 0.001) {
      return {
        cues,
        timestampMap: { ...timestampMap, resolvedOffset: 0 },
        applied: false
      };
    }

    const shiftedFirst = cues[0].start + offset;
    const shiftedLast = cues[cues.length - 1].end + offset;
    const duration = video && Number.isFinite(video.duration) ? video.duration : null;
    const plausible = shiftedLast >= -5 &&
      (!Number.isFinite(duration) || shiftedFirst <= duration + 120);
    if (!plausible) {
      return {
        cues,
        timestampMap: {
          ...timestampMap,
          resolvedOffset: offset,
          valid: false,
          reason: 'resolved-offset-outside-media-timeline'
        },
        applied: false,
        unresolved: true
      };
    }

    return {
      cues: cues.map(function(cue) {
        return {
          ...cue,
          start: cue.start + offset,
          end: cue.end + offset
        };
      }),
      timestampMap: { ...timestampMap, resolvedOffset: offset },
      applied: true
    };
  }

  function cuePayloads(rawText) {
    const out = [];
    const blocks = String(rawText || '')
      .replace(/^\uFEFF/, '')
      .replace(/\r/g, '')
      .split(/\n{2,}/);
    const timePattern = /(?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*-->\s*(?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3}/;
    for (const block of blocks) {
      const lines = block.split('\n');
      const timeIndex = lines.findIndex(function(line) {
        return timePattern.test(line);
      });
      if (timeIndex >= 0) out.push(lines.slice(timeIndex + 1).join('\n').trim());
    }
    return out;
  }

  function imageVttInfo(rawText) {
    const payloads = cuePayloads(rawText);
    if (!payloads.length) return { imageBased: false, total: 0, imageLike: 0 };
    const imagePattern = /(?:<img\b|data:image\/|https?:\/\/\S+\.(?:png|jpe?g|webp)(?:[?#]\S*)?|(?:png|jpe?g|webp)#xywh=|#xywh=|sprite)/i;
    const imageLike = payloads.filter(function(payload) {
      return imagePattern.test(payload);
    }).length;
    return {
      imageBased: imageLike >= Math.max(1, Math.ceil(payloads.length * 0.2)),
      total: payloads.length,
      imageLike
    };
  }

  function resetTrackRuntime(preserveTranslations) {
    trackGeneration++;
    activeCueKey = null;
    activeCueIndex = -1;
    statusActiveKey = null;
    lastRenderKey = '';
    if (!preserveTranslations) translated = new Map();
    pending = new Set();
    urgentQueue = [];
    bulkQueue = [];
    urgentInFlight = 0;
    bulkInFlight = 0;
    bulkStarted = false;
  }

  function activateTrack(nextTrack, preserveTranslations) {
    track = nextTrack;
    unsupportedReason = '';
    lastError = '';
    resetTrackRuntime(!!preserveTranslations);
    updateStatus({
      state: settings && settings.enabled ? 'subtitle-loaded-enabled' : 'subtitle-loaded-disabled',
      sourceKind: track.sourceKind,
      subtitleUrl: track.url,
      locale: track.locale,
      fileName: track.fileName || '',
      format: track.originalFormat || 'vtt',
      cueCount: track.cues.length,
      timestampMap: track.timestampMap || null
    });
    suppressNativeTracks();
    startBulkPretranslate();
    ensureLoop();
  }

  function ingestVtt(url, rawText, sourceKind) {
    const text = String(rawText || '');
    const kind = sourceKind || 'auto';
    if (!text || text.length > MAX_TEXT_BYTES) return;
    if (!globalThis.SubtitleFileUtils) {
      lastError = 'WebVTT parser is not loaded';
      updateStatus({ state: 'vtt-parser-missing' });
      return;
    }

    const imageInfo = imageVttInfo(text);
    if (imageInfo.imageBased) {
      unsupportedReason = '检测到图片型 WebVTT，当前版本仅支持文本字幕；需要 OCR 才能翻译。';
      lastError = '';
      updateStatus({
        state: 'unsupported-image-vtt',
        subtitleUrl: url,
        imageCueCount: imageInfo.imageLike,
        cuePayloadCount: imageInfo.total
      });
      return;
    }

    const parsed = globalThis.SubtitleFileUtils.parse(text, url || 'subtitles.vtt');
    let cues = parsed.cues || [];
    if (!cues.length) {
      lastError = 'WebVTT parsed no text cues';
      updateStatus({
        state: 'vtt-parse-empty',
        subtitleUrl: url,
        vttBytes: text.length
      });
      return;
    }

    const timestampMap = readTimestampMap(text);
    const resolved = resolveTimestampMap(cues, timestampMap);
    if (resolved.unresolved) {
      unsupportedReason = '字幕时间映射超出媒体时间轴，正在等待浏览器 TextTrack 备用轨道。';
      updateStatus({
        state: 'timestamp-map-unresolved',
        subtitleUrl: url,
        timestampMap: resolved.timestampMap
      });
      return;
    }
    cues = resolved.cues;

    const dedupeKey = String(url || location.pathname) + ':' +
      hashStr(cues.map(function(cue) {
        return String(roundTime(cue.start)) + '|' +
          String(roundTime(cue.end)) + '|' +
          normText(cue.text);
      }).join('|'));
    if (seenVttKeys.has(dedupeKey)) return;
    seenVttKeys.add(dedupeKey);

    const nextTrack = {
      key: location.pathname + ':vtt:' + hashStr(dedupeKey),
      url: url || 'subtitles.vtt',
      locale: 'ja',
      cues,
      cueKeys: cues.map(cueKeyOf),
      sourceKind: kind,
      fileName: kind === 'manual' ? String(url || 'subtitles.vtt') : 'abema-ja.vtt',
      originalFormat: 'vtt',
      rawText: text,
      timestampMap: resolved.timestampMap || timestampMap || null
    };
    if (kind === 'auto') lastAutomaticTrack = nextTrack;
    if (kind === 'auto' && track && track.sourceKind === 'manual') return;
    activateTrack(nextTrack, false);
  }

  function parseManifest(manifestUrl, rawText) {
    const text = String(rawText || '');
    const candidates = [];
    try {
      const doc = new DOMParser().parseFromString(text, 'application/xml');
      if (!doc.querySelector('parsererror')) {
        const adaptationSets = Array.from(doc.querySelectorAll('AdaptationSet'));
        for (const set of adaptationSets) {
          const mimeType = String(set.getAttribute('mimeType') || '').toLowerCase();
          if (mimeType !== 'text/vtt' && !set.querySelector('Representation[mimeType="text/vtt"]')) continue;
          const language = set.getAttribute('lang') || set.getAttribute('label') || '';
          const baseUrls = Array.from(set.querySelectorAll('BaseURL'));
          for (const node of baseUrls) {
            const value = String(node.textContent || '').trim();
            if (!value) continue;
            try {
              candidates.push({
                url: new URL(value, manifestUrl).href,
                language
              });
            } catch (e) {}
          }
        }
      }
    } catch (e) {}

    if (!candidates.length) {
      const matches = text.match(/<BaseURL[^>]*>([^<]+\.vtt(?:\?[^<]*)?)<\/BaseURL>/gi) || [];
      for (const item of matches) {
        const valueMatch = item.match(/>([^<]+)</);
        if (!valueMatch) continue;
        try {
          candidates.push({ url: new URL(valueMatch[1].trim(), manifestUrl).href, language: '' });
        } catch (e) {}
      }
    }

    const unique = [];
    const seen = new Set();
    for (const candidate of candidates) {
      if (!seen.has(candidate.url)) {
        seen.add(candidate.url);
        unique.push(candidate);
      }
    }
    manifestCandidates = unique;
    updateStatus({
      state: unique.length ? 'manifest-vtt-found' : 'manifest-no-text-vtt',
      manifestUrl,
      manifestVttCandidates: unique.map(function(candidate) {
        return { url: candidate.url, language: candidate.language };
      })
    });

    if (unique.length) {
      setTimeout(function() {
        if (!track || track.sourceKind === 'native') {
          const preferred = unique.find(function(candidate) {
            return /^ja(?:-|$)/i.test(candidate.language || '');
          }) || unique[0];
          loadVttCandidate(preferred.url);
        }
      }, 500);
    }
  }

  async function loadVttCandidate(url) {
    if (!url || loadingUrls.has(url)) return;
    if (track && track.sourceKind === 'manual') return;
    loadingUrls.add(url);
    try {
      const response = await fetch(url, { credentials: 'omit' });
      if (!response.ok) throw new Error('HTTP ' + String(response.status));
      const length = parseInt(response.headers.get('content-length') || '', 10);
      if (Number.isFinite(length) && length > MAX_TEXT_BYTES) {
        throw new Error('WebVTT is larger than 10 MB');
      }
      const text = await response.text();
      ingestVtt(response.url || url, text, 'auto');
    } catch (e) {
      lastError = 'fetch WebVTT failed: ' + (e && e.message ? e.message : String(e));
      updateStatus({ state: 'vtt-fetch-error', subtitleUrl: url });
    }
  }

  function automaticTextTracks() {
    const out = [];
    const videos = Array.from(document.querySelectorAll('video'));
    for (const video of videos) {
      const tracks = Array.from(video.textTracks || []);
      for (const textTrack of tracks) {
        const kind = String(textTrack.kind || '').toLowerCase();
        if (kind !== 'captions' && kind !== 'subtitles') continue;
        out.push({ video, textTrack });
      }
    }
    return out;
  }

  function restoreNativeTracks() {
    for (const item of automaticTextTracks()) {
      if (!originalTrackModes.has(item.textTrack)) continue;
      try {
        item.textTrack.mode = originalTrackModes.get(item.textTrack) || 'hidden';
      } catch (e) {}
    }
    originalTrackModes = new WeakMap();
  }

  function suppressNativeTracks() {
    const shouldSuppress = !!(settings && settings.enabled && track);
    for (const item of automaticTextTracks()) {
      const textTrack = item.textTrack;
      if (!originalTrackModes.has(textTrack)) {
        originalTrackModes.set(textTrack, textTrack.mode || 'hidden');
      }
      try {
        if (shouldSuppress) {
          if (textTrack.mode !== 'disabled') textTrack.mode = 'disabled';
        } else if (originalTrackModes.has(textTrack)) {
          textTrack.mode = originalTrackModes.get(textTrack) || 'hidden';
        }
      } catch (e) {}
    }
  }

  function collectNativeCues(textTrack) {
    try {
      const list = textTrack && textTrack.cues ? Array.from(textTrack.cues) : [];
      return list.map(function(cue) {
        return {
          start: Number(cue.startTime),
          end: Number(cue.endTime),
          text: normText(cue.text)
        };
      }).filter(function(cue) {
        return cue.text &&
          Number.isFinite(cue.start) &&
          Number.isFinite(cue.end) &&
          cue.end > cue.start;
      });
    } catch (e) {
      return [];
    }
  }

  function scanNativeTracks() {
    checkPageChange();
    if (track && (track.sourceKind === 'auto' || track.sourceKind === 'manual')) {
      suppressNativeTracks();
      return;
    }

    let best = null;
    for (const item of automaticTextTracks()) {
      const cues = collectNativeCues(item.textTrack);
      if (!cues.length) continue;
      const language = item.textTrack.language || '';
      const score = cues.length + (/^ja(?:-|$)/i.test(language) ? 100000 : 0);
      if (!best || score > best.score) {
        best = { ...item, cues, language, score };
      }
    }
    if (!best) return;

    const imageLike = best.cues.filter(function(cue) {
      return /(?:data:image\/|https?:\/\/\S+\.(?:png|jpe?g|webp)|#xywh=)/i.test(cue.text);
    }).length;
    if (imageLike >= Math.max(1, Math.ceil(best.cues.length * 0.2))) {
      unsupportedReason = '检测到图片型浏览器字幕轨，当前版本仅支持文本字幕。';
      updateStatus({ state: 'unsupported-native-image-track', imageCueCount: imageLike });
      return;
    }

    const signature = hashStr(best.cues.map(function(cue) {
      return String(roundTime(cue.start)) + '|' +
        String(roundTime(cue.end)) + '|' +
        cue.text;
    }).join('|'));
    if (signature === nativeTrackSignature) return;
    nativeTrackSignature = signature;

    const nextTrack = {
      key: location.pathname + ':native:' + signature,
      url: 'video.textTracks',
      locale: best.language || 'ja',
      cues: best.cues,
      cueKeys: best.cues.map(cueKeyOf),
      sourceKind: 'native',
      fileName: 'abema-native-track',
      originalFormat: 'vtt',
      rawText: '',
      timestampMap: null
    };
    lastAutomaticTrack = nextTrack;
    activateTrack(nextTrack, !!(track && track.sourceKind === 'native'));
  }

  function importLocalSubtitle(fileName, rawText) {
    if (!globalThis.SubtitleFileUtils) throw new Error('字幕文件组件未加载');
    const parsed = globalThis.SubtitleFileUtils.parse(rawText, fileName);
    const cues = parsed.cues || [];
    if (!cues.length) throw new Error('未识别到有效字幕，请检查文件格式和编码');
    if (track && track.sourceKind !== 'manual') lastAutomaticTrack = track;
    manualSubtitleOffset = 0;
    activateTrack({
      key: location.pathname + ':manual:' + hashStr(cues.map(cueKeyOf).join('|')),
      url: fileName || 'subtitle',
      locale: 'local',
      cues,
      cueKeys: cues.map(cueKeyOf),
      sourceKind: 'manual',
      fileName: fileName || 'subtitle',
      originalFormat: parsed.format,
      rawText: String(rawText || ''),
      timestampMap: null
    }, false);
  }

  function clearLocalSubtitle() {
    if (!track || track.sourceKind !== 'manual') return;
    manualSubtitleOffset = 0;
    clearOverlay();
    if (lastAutomaticTrack) {
      activateTrack(lastAutomaticTrack, false);
      return;
    }
    track = null;
    resetTrackRuntime(false);
    restoreNativeTracks();
    for (const candidate of manifestCandidates) {
      loadingUrls.delete(candidate.url);
    }
    if (manifestCandidates[0]) loadVttCandidate(manifestCandidates[0].url);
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

  function findCueIndexAtOrBefore(cues, time) {
    let lo = 0;
    let hi = cues.length - 1;
    let answer = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= time) {
        answer = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return answer;
  }

  function buildContext(trackRef, index) {
    if (!trackRef) return null;
    const radius = contextRadius();
    const before = [];
    const after = [];
    for (let i = Math.max(0, index - radius); i < index; i++) {
      before.push(trackRef.cues[i].text);
    }
    for (let i = index + 1; i <= Math.min(trackRef.cues.length - 1, index + radius); i++) {
      after.push(trackRef.cues[i].text);
    }
    return { before, after };
  }

  function enqueue(index, priority) {
    if (!track || index < 0 || index >= track.cues.length) return;
    const key = track.cueKeys[index];
    if (translated.has(key) || pending.has(key)) return;
    const item = { index, key, generation: trackGeneration };
    const queue = priority === 'urgent' ? urgentQueue : bulkQueue;
    if (!queue.some(function(candidate) { return candidate.key === key; })) {
      queue.push(item);
    }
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

  function pumpQueues() {
    if (!settings || !settings.enabled || !track) return;
    while (urgentInFlight < MAX_URGENT_IN_FLIGHT && urgentQueue.length > 0) {
      dispatchTranslation(urgentQueue.shift(), 'urgent');
    }
    while (
      bulkInFlight < MAX_BULK_IN_FLIGHT &&
      bulkQueue.length > 0 &&
      urgentQueue.length === 0
    ) {
      dispatchTranslation(bulkQueue.shift(), 'bulk');
    }
  }

  async function dispatchTranslation(item, tier) {
    if (!track || !item || item.generation !== trackGeneration) return;
    const generation = item.generation;
    const trackRef = track;
    const cue = trackRef.cues[item.index];
    if (!cue || translated.has(item.key) || pending.has(item.key)) return;

    pending.add(item.key);
    if (tier === 'urgent') urgentInFlight++;
    else bulkInFlight++;

    try {
      const response = await sendTranslate(cue.text, buildContext(trackRef, item.index));
      if (generation !== trackGeneration) return;
      if (response && response.ok && response.text) {
        translated.set(item.key, response.text);
        if (
          translated.size <= 3 ||
          translated.size % 25 === 0 ||
          item.key === activeCueKey
        ) {
          updateStatus({
            state: 'translation-progress',
            activeTranslated: item.key === activeCueKey
          });
        }
      } else if (tier === 'urgent') {
        lastError = 'translate failed: ' +
          String(response && (response.code || response.error) || 'unknown');
        updateStatus({ state: 'translation-error', activeCueIndex });
        setTimeout(function() {
          if (generation === trackGeneration) enqueue(item.index, 'urgent');
        }, 2000);
      }
    } finally {
      pending.delete(item.key);
      if (generation !== trackGeneration) return;
      if (tier === 'urgent') urgentInFlight = Math.max(0, urgentInFlight - 1);
      else bulkInFlight = Math.max(0, bulkInFlight - 1);
      if (item.key === activeCueKey) lastRenderKey = '';
      pumpQueues();
    }
  }

  function videoContentRect(video) {
    const rect = video.getBoundingClientRect();
    const videoWidth = video.videoWidth;
    const videoHeight = video.videoHeight;
    if (!videoWidth || !videoHeight || rect.width <= 0 || rect.height <= 0) {
      return {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        right: rect.right,
        bottom: rect.bottom
      };
    }
    const boxRatio = rect.width / rect.height;
    const videoRatio = videoWidth / videoHeight;
    let width = rect.width;
    let height = rect.height;
    let left = rect.left;
    let top = rect.top;
    if (boxRatio > videoRatio) {
      width = rect.height * videoRatio;
      left = rect.left + (rect.width - width) / 2;
    } else if (boxRatio < videoRatio) {
      height = rect.width / videoRatio;
      top = rect.top + (rect.height - height) / 2;
    }
    return {
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height
    };
  }

  function desiredOverlayHost(video) {
    const fullscreen = document.fullscreenElement;
    if (fullscreen && (!video || fullscreen.contains(video))) return fullscreen;
    return document.documentElement;
  }

  function ensureOverlay(video) {
    const host = desiredOverlayHost(video);
    if (!overlay || !overlay.isConnected) {
      overlay = document.createElement('div');
      overlay.id = OVERLAY_ID;
      overlay.dataset.owner = 'ai-subtitle-translator-abema';
      overlay.style.cssText = [
        'position:fixed',
        'left:0',
        'bottom:0',
        'width:0',
        'z-index:2147483647',
        'pointer-events:none',
        'display:none',
        'text-align:center',
        'font-family:Arial,"Noto Sans CJK SC","Microsoft YaHei",sans-serif',
        'font-weight:700',
        'line-height:1.25',
        'text-shadow:2px 2px 4px rgba(0,0,0,.95),0 0 2px rgba(0,0,0,.95)'
      ].join(';');
    }
    if (overlay.parentElement !== host) host.appendChild(overlay);
    return overlay;
  }

  function clearOverlay() {
    if (overlay) {
      overlay.textContent = '';
      overlay.style.display = 'none';
    }
    lastRenderKey = '';
  }

  function subtitleLine(text, color, fontSize) {
    const node = document.createElement('div');
    node.textContent = text;
    node.style.fontSize = String(fontSize) + 'px';
    node.style.lineHeight = '1.25';
    node.style.fontWeight = '700';
    node.style.color = color;
    node.style.maxWidth = '100%';
    node.style.textAlign = 'center';
    node.style.whiteSpace = 'pre-wrap';
    node.style.overflowWrap = 'break-word';
    return node;
  }

  function render(cue, translatedText, waiting) {
    const video = document.querySelector('video');
    if (!video) {
      clearOverlay();
      return;
    }
    const node = ensureOverlay(video);
    const rect = videoContentRect(video);
    if (rect.width <= 0 || rect.height <= 0) {
      clearOverlay();
      return;
    }

    const fontSize = subtitleFontSize();
    const bottomPercent = Number.isFinite(parseInt(settings && settings.subPosition, 10))
      ? parseInt(settings.subPosition, 10)
      : 10;
    const bottom = Math.max(
      0,
      window.innerHeight - rect.bottom + rect.height * bottomPercent / 100
    );
    const translatedValue = translatedText || (waiting ? '…' : '');
    const renderKey = [
      cueKeyOf(cue),
      translatedValue,
      Math.round(rect.left),
      Math.round(rect.width),
      Math.round(bottom),
      fontSize
    ].join('|');
    if (renderKey === lastRenderKey) return;
    lastRenderKey = renderKey;

    node.style.left = String(Math.round(rect.left + rect.width * 0.05)) + 'px';
    node.style.width = String(Math.round(rect.width * 0.9)) + 'px';
    node.style.bottom = String(Math.round(bottom)) + 'px';
    node.style.display = 'block';
    node.textContent = '';
    node.appendChild(subtitleLine(cue.text, '#ffffff', fontSize));
    node.appendChild(
      subtitleLine(
        translatedValue,
        translatedText ? '#ffcc00' : 'rgba(255,255,255,.82)',
        fontSize
      )
    );
  }

  function checkPageChange() {
    if (location.pathname === currentPageKey) return;
    currentPageKey = location.pathname;
    track = null;
    lastAutomaticTrack = null;
    manifestCandidates = [];
    loadingUrls = new Set();
    seenVttKeys = new Set();
    nativeTrackSignature = '';
    manualSubtitleOffset = 0;
    unsupportedReason = '';
    lastError = '';
    resetTrackRuntime(false);
    restoreNativeTracks();
    clearOverlay();
    updateStatus({ state: 'page-changed-waiting-subtitle' });
  }

  function ensureLoop() {
    if (!settings || !settings.enabled || !track) return;
    if (!frameId) frameId = requestAnimationFrame(tick);
  }

  function tick() {
    frameId = null;
    try {
      checkPageChange();
      if (!settings || !settings.enabled || !track || !track.cues.length) {
        clearOverlay();
        return;
      }

      suppressNativeTracks();
      const video = document.querySelector('video');
      if (!video) {
        clearOverlay();
        setTimeout(ensureLoop, 500);
        return;
      }
      const timelineTime = (video.currentTime || 0) +
        (track.sourceKind === 'manual' ? manualSubtitleOffset : 0);
      const index = findCueIndex(track.cues, timelineTime);
      if (index < 0) {
        activeCueKey = null;
        activeCueIndex = -1;
        clearOverlay();
        return;
      }

      const cue = track.cues[index];
      const key = track.cueKeys[index];
      activeCueKey = key;
      activeCueIndex = index;
      if (statusActiveKey !== key) {
        statusActiveKey = key;
        updateStatus({
          state: 'active-cue',
          activeCueIndex: index,
          activeCue: {
            start: cue.start,
            end: cue.end,
            text: cue.text.slice(0, 160)
          },
          activeTranslated: translated.has(key)
        });
      }
      enqueueWindow(index);
      const translatedText = translated.get(key);
      render(cue, translatedText, pending.has(key) || !translatedText);
    } finally {
      ensureLoop();
    }
  }

  function subtitleFileStatus() {
    return {
      ok: true,
      supported: true,
      platform: 'ABEMA',
      enabled: !!(settings && settings.enabled),
      hasTrack: !!track,
      manual: !!(track && track.sourceKind === 'manual'),
      fileName: track && track.fileName || '',
      format: track && track.originalFormat || 'vtt',
      cueCount: track && track.cues ? track.cues.length : 0,
      translated: translated.size,
      total: track && track.cues ? track.cues.length : 0,
      offset: manualSubtitleOffset,
      canExportOriginal: !!(track && track.rawText),
      state: status.state,
      error: unsupportedReason || lastError || ''
    };
  }

  function exportSubtitle(kind) {
    if (!track) throw new Error('尚未加载字幕轨道');
    const exportKind = kind || 'bilingual';
    if (
      (exportKind === 'translated' || exportKind === 'bilingual') &&
      translated.size < track.cues.length
    ) {
      throw new Error(
        '翻译尚未完成（' +
        String(translated.size) + '/' +
        String(track.cues.length) +
        '），请完成后再导出'
      );
    }
    const base = globalThis.SubtitleFileUtils.baseName(
      track.fileName || document.title || 'abema-subtitle'
    );
    if (exportKind === 'original') {
      if (!track.rawText) throw new Error('当前轨道没有可下载的原始文件');
      return {
        ok: true,
        text: track.rawText,
        mime: 'text/vtt;charset=utf-8',
        fileName: base + '-original.vtt'
      };
    }
    const text = globalThis.SubtitleFileUtils.toSrt(
      track.cues,
      function(cue) { return translated.get(cueKeyOf(cue)) || ''; },
      exportKind
    );
    return {
      ok: true,
      text,
      mime: 'application/x-subrip;charset=utf-8',
      fileName: base + '-' + exportKind + '.srt'
    };
  }

  chrome.runtime.onMessage.addListener(function(message, sender, sendResponse) {
    if (message && message.action === 'subtitleFileStatus') {
      sendResponse(subtitleFileStatus());
      return;
    }
    if (message && message.action === 'subtitleFileImport') {
      try {
        importLocalSubtitle(message.fileName, message.text);
        sendResponse({ ok: true, status: subtitleFileStatus() });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
      return;
    }
    if (message && message.action === 'subtitleFileSetOffset') {
      if (!track || track.sourceKind !== 'manual') {
        sendResponse({ ok: false, error: '当前没有本地字幕轨道' });
        return;
      }
      manualSubtitleOffset = Math.max(-10, Math.min(10, Number(message.offset) || 0));
      lastRenderKey = '';
      sendResponse({ ok: true, status: subtitleFileStatus() });
      return;
    }
    if (message && message.action === 'subtitleFileClear') {
      clearLocalSubtitle();
      sendResponse({ ok: true, status: subtitleFileStatus() });
      return;
    }
    if (message && message.action === 'subtitleFileExport') {
      try {
        sendResponse(exportSubtitle(message.kind));
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
      return;
    }
    if (message && message.action === 'updateSettings') {
      const previousTarget = settings && settings.targetLang;
      settings = { ...(settings || {}), ...(message.settings || {}) };
      if (previousTarget && previousTarget !== settings.targetLang && track) {
        resetTrackRuntime(false);
      }
      updateStatus({
        state: settings.enabled ? 'settings-updated-enabled' : 'settings-updated-disabled',
        apiProvider: settings.apiProvider,
        targetLang: settings.targetLang
      });
      if (!settings.enabled) {
        restoreNativeTracks();
        clearOverlay();
      } else {
        suppressNativeTracks();
        lastRenderKey = '';
        startBulkPretranslate();
        ensureLoop();
      }
      sendResponse({ ok: true });
    }
  });

  window.addEventListener('message', function(event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.type !== MESSAGE_TYPE || data.source !== MAIN_SOURCE) return;
    const payload = data.payload || {};
    if (data.kind === 'manifest-response') {
      parseManifest(payload.url, payload.text);
    } else if (data.kind === 'vtt-response') {
      ingestVtt(payload.url, payload.text, 'auto');
    } else if (data.kind === 'read-error') {
      lastError = 'page response read failed: ' + String(payload.error || 'unknown');
      updateStatus({ state: 'main-read-error', responseUrl: payload.url || '' });
    } else if (data.kind === 'loaded') {
      updateStatus({ state: 'main-observer-loaded' });
    }
  });

  document.addEventListener('fullscreenchange', function() {
    lastRenderKey = '';
    if (settings && settings.enabled) ensureLoop();
  });

  setInterval(scanNativeTracks, 1000);
  setInterval(checkPageChange, 500);

  loadSettings()
    .then(function() {
      updateStatus({
        state: settings.enabled ? 'ready-waiting-subtitle' : 'ready-disabled'
      });
      scanNativeTracks();
      startBulkPretranslate();
      ensureLoop();
      console.log('[ABEMA AI Translator] loaded', {
        enabled: settings.enabled,
        targetLang: settings.targetLang
      });
    })
    .catch(function(error) {
      lastError = error && error.message ? error.message : String(error);
      updateStatus({ state: 'settings-load-error' });
      console.warn('[ABEMA AI Translator] settings load failed', lastError);
    });
})();
