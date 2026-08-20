// Shared local subtitle parsing and SRT export helpers.
(function() {
  'use strict';

  if (globalThis.SubtitleFileUtils) return;

  function normText(text) {
    return String(text || '')
      .replace(/\u3000/g, ' ')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\r/g, '')
      .trim();
  }

  function parseClock(value) {
    const text = String(value || '').trim().replace(',', '.');
    const secondsMatch = text.match(/^(\d+(?:\.\d+)?)s$/i);
    if (secondsMatch) return parseFloat(secondsMatch[1]);
    const millisMatch = text.match(/^(\d+(?:\.\d+)?)ms$/i);
    if (millisMatch) return parseFloat(millisMatch[1]) / 1000;
    const ticksMatch = text.match(/^(\d+)t$/i);
    if (ticksMatch) return parseInt(ticksMatch[1], 10) / 10000000;
    const match = text.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
    if (!match) return null;
    const hours = parseInt(match[1] || '0', 10);
    const minutes = parseInt(match[2] || '0', 10);
    const seconds = parseInt(match[3] || '0', 10);
    const millis = parseInt((match[4] || '0').padEnd(3, '0').slice(0, 3), 10);
    return hours * 3600 + minutes * 60 + seconds + millis / 1000;
  }

  function detectFormat(fileName, rawText) {
    const name = String(fileName || '').toLowerCase();
    const head = String(rawText || '').trimStart().slice(0, 500).toLowerCase();
    if (/\.(ass|ssa)$/.test(name) || head.includes('[events]')) return 'ass';
    if (/\.vtt$/.test(name) || head.startsWith('webvtt')) return 'vtt';
    if (/\.(ttml|dfxp|xml)$/.test(name) || head.startsWith('<?xml') || /<tt[\s>]/.test(head)) return 'ttml';
    if (/\.srt$/.test(name) || /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(head)) return 'srt';
    return 'unknown';
  }

  function parseSrtOrVtt(rawText) {
    const cues = [];
    const blocks = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split(/\n{2,}/);
    const timePattern = /((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})/;
    for (const block of blocks) {
      const lines = block.split('\n');
      const timeIndex = lines.findIndex((line) => timePattern.test(line));
      if (timeIndex < 0) continue;
      const match = lines[timeIndex].match(timePattern);
      const start = parseClock(match && match[1]);
      const end = parseClock(match && match[2]);
      const text = normText(lines.slice(timeIndex + 1).join('\n').replace(/<[^>]+>/g, ''));
      if (text && start !== null && end !== null && end > start) cues.push({ start, end, text });
    }
    return cues;
  }

  function parseTtml(rawText) {
    const cues = [];
    try {
      const doc = new DOMParser().parseFromString(String(rawText || ''), 'text/xml');
      if (doc.querySelector('parsererror')) return cues;
      const nodes = Array.from(doc.querySelectorAll('p[begin], span[begin]'));
      for (const node of nodes) {
        const start = parseClock(node.getAttribute('begin'));
        let end = parseClock(node.getAttribute('end'));
        if (end === null) {
          const duration = parseClock(node.getAttribute('dur'));
          if (start !== null && duration !== null) end = start + duration;
        }
        const text = normText(node.textContent);
        if (text && start !== null && end !== null && end > start) cues.push({ start, end, text });
      }
    } catch (e) {
      return [];
    }
    return cues;
  }

  function splitAssFields(text, count) {
    const fields = [];
    let rest = text;
    for (let i = 0; i < count - 1; i++) {
      const index = rest.indexOf(',');
      if (index < 0) {
        fields.push(rest);
        rest = '';
      } else {
        fields.push(rest.slice(0, index));
        rest = rest.slice(index + 1);
      }
    }
    fields.push(rest);
    return fields;
  }

  function cleanAssText(text) {
    return normText(String(text || '')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N|\\n/g, '\n')
      .replace(/\\h/g, ' ')
      .replace(/<[^>]+>/g, ''));
  }

  function parseAss(rawText) {
    const cues = [];
    const scriptInfo = { playResX: 1920, playResY: 1080 };
    let inEvents = false;
    let format = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
    for (const rawLine of String(rawText || '').replace(/\r/g, '').split('\n')) {
      const line = rawLine.trim();
      const playResX = line.match(/^PlayResX\s*:\s*(\d+)/i);
      const playResY = line.match(/^PlayResY\s*:\s*(\d+)/i);
      if (playResX) scriptInfo.playResX = parseInt(playResX[1], 10) || scriptInfo.playResX;
      if (playResY) scriptInfo.playResY = parseInt(playResY[1], 10) || scriptInfo.playResY;
      if (/^\[events\]$/i.test(line)) { inEvents = true; continue; }
      if (/^\[.+\]$/.test(line)) { inEvents = false; continue; }
      if (!inEvents) continue;
      if (/^format\s*:/i.test(line)) {
        format = line.replace(/^format\s*:/i, '').split(',').map((part) => part.trim());
        continue;
      }
      if (!/^dialogue\s*:/i.test(line)) continue;
      const fields = splitAssFields(line.replace(/^dialogue\s*:/i, ''), format.length);
      const lower = format.map((name) => name.toLowerCase());
      const rawCueText = fields[lower.indexOf('text')] || fields[fields.length - 1];
      const start = parseClock(fields[lower.indexOf('start')]);
      const end = parseClock(fields[lower.indexOf('end')]);
      const text = cleanAssText(rawCueText);
      if (!text || start === null || end === null || end <= start) continue;
      const posMatch = rawCueText.match(/\\pos\(\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/i);
      const alignMatch = rawCueText.match(/\\an([1-9])/i);
      const fontMatch = rawCueText.match(/\\fs([\d.]+)/i);
      const marginIndex = lower.indexOf('marginv');
      cues.push({
        start,
        end,
        text,
        rawText: rawCueText,
        style: {
          alignment: alignMatch ? parseInt(alignMatch[1], 10) : 2,
          marginV: marginIndex >= 0 ? (parseInt(fields[marginIndex], 10) || 40) : 40,
          fontSize: fontMatch ? parseFloat(fontMatch[1]) : 40
        },
        pos: posMatch ? { x: parseFloat(posMatch[1]), y: parseFloat(posMatch[2]) } : null,
        explicitLineCount: Math.max(1, (rawCueText.match(/\\N|\\n/g) || []).length + 1)
      });
    }
    return { cues, scriptInfo };
  }

  function parse(rawText, fileName) {
    const format = detectFormat(fileName, rawText);
    let result;
    if (format === 'ass') result = parseAss(rawText);
    else if (format === 'ttml') result = { cues: parseTtml(rawText), scriptInfo: null };
    else if (format === 'srt' || format === 'vtt') result = { cues: parseSrtOrVtt(rawText), scriptInfo: null };
    else result = { cues: [], scriptInfo: null };
    result.cues.sort((a, b) => a.start - b.start || a.end - b.end);
    return { format, ...result };
  }

  function formatSrtTime(seconds) {
    const total = Math.max(0, Math.round(Number(seconds || 0) * 1000));
    const hours = Math.floor(total / 3600000);
    const minutes = Math.floor((total % 3600000) / 60000);
    const secs = Math.floor((total % 60000) / 1000);
    const millis = total % 1000;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
  }

  function toSrt(cues, translationFor, kind) {
    const mode = ['source', 'translated', 'bilingual'].includes(kind) ? kind : 'bilingual';
    return (cues || []).map((cue, index) => {
      const translated = typeof translationFor === 'function' ? translationFor(cue) : '';
      let text = cue.text;
      if (mode === 'translated') text = translated || '[未翻译]';
      else if (mode === 'bilingual') text = translated ? `${cue.text}\n${translated}` : `${cue.text}\n[未翻译]`;
      return `${index + 1}\n${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}\n${text}`;
    }).join('\n\n') + '\n';
  }

  function baseName(fileName) {
    const value = String(fileName || 'subtitle').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
    return value.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim() || 'subtitle';
  }

  globalThis.SubtitleFileUtils = {
    detectFormat,
    parse,
    parseAss,
    toSrt,
    baseName
  };
})();
