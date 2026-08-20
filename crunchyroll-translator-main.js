// Crunchyroll subtitle interceptor - MAIN world.
// 职责:拦截 /playback/v3 响应,(a) 把原始 playback JSON 转给 isolated world 用于
// 下载/翻译/自绘;(b) 在启用时「清空给播放器的字幕轨」,让 bitmovin 内部 ASS
// 渲染器拿不到原文,从而隐藏原字幕。
//
// 本轮重写(依据运行态证据):
//   1. MAIN world 不能用 chrome.storage —— 删除自读 storage 的死代码。
//      改为:fetch playback 命中时,最多等待 isolated bridge 的 settings 消息
//      WAIT_SETTINGS_MS,再决定是否改写;等不到则按 CR 目标默认 suppress。
//   2. 不再把 ASS URL 替换成 blob: —— bitmovin/worker 链路可能拒收 blob 字幕。
//      改为直接清空 playback JSON 里的字幕轨字段(subtitles/captions/...)。
//   3. XHR 只能读、不能改写 responseText —— 若 playback 走 XHR,记录 transport
//      并 post 出去,status 里据此提示「需要更早的 source-config hook」。
//   4. 全套可观测日志:settings-ready / rewrite-playback-attempt /
//      rewrite-playback-success / rewrite-playback-skipped,带字幕轨计数与等待耗时。
(function() {
  'use strict';

  if (!/\bcrunchyroll\.com$/i.test(location.hostname)) return;
  if (window.__crAiTranslatorMainLoaded) return;
  window.__crAiTranslatorMainLoaded = true;

  const MESSAGE_TYPE = '__cr_ai_translator__';
  const MAX_TEXT_BYTES = 10 * 1024 * 1024;
  const playbackRe = /\/playback\/v3\/[^/]+\/web\/chrome/i;
  const assRe = /\.ass(?:\?|$)/i;

  // 等待 isolated bridge settings 的最长时间(ms)。bridge 一加载就会 postMainSettings,
  // 正常几十毫秒内到;给 600ms 上限覆盖慢启动。
  const WAIT_SETTINGS_MS = 600;

  // 可能承载字幕轨的 JSON key(大小写不敏感匹配)。清空它们 = 给播放器空字幕。
  const SUBTITLE_KEY_RE = /^(subtitles?|captions?|closed_?captions?|text_?tracks?|hard_?subs?)$/i;

  let mainSettings = null;          // null = 尚未从 bridge 收到 settings
  let settingsResolvers = [];       // 等待 settings 的 fetch playback 的 resolve 列表

  function settingsReady() { return mainSettings !== null; }

  // 是否要隐藏原字幕:settings 已到 -> 看 enabled;settings 未到(等超时)-> 默认隐藏
  // (CR 的支持目标就是自绘双语;宁可多隐藏,popup 关闭翻译时 bridge 会发 settings 纠正)。
  function shouldSuppress() {
    if (!settingsReady()) return true;     // 默认 suppress(等不到 settings 时)
    return !!mainSettings.enabled;
  }

  // 返回一个 promise:settings 已就绪立即 resolve;否则等 bridge 消息或超时
  function awaitSettings() {
    if (settingsReady()) return Promise.resolve({ waitedMs: 0, timedOut: false });
    const t0 = performance.now();
    return new Promise((resolve) => {
      let done = false;
      const finish = (timedOut) => {
        if (done) return;
        done = true;
        resolve({ waitedMs: Math.round(performance.now() - t0), timedOut });
      };
      settingsResolvers.push(() => finish(false));
      setTimeout(() => finish(true), WAIT_SETTINGS_MS);
    });
  }

  function post(kind, payload) {
    try {
      window.postMessage({ type: MESSAGE_TYPE, source: 'crunchyroll-translator-main', kind, payload }, '*');
    } catch (e) {
      // Never affect playback.
    }
  }

  function urlOf(input) {
    return typeof input === 'string' ? input : (input && input.url) || '';
  }

  function responseInit(response, contentType) {
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    if (contentType) headers.set('content-type', contentType);
    return { status: response.status, statusText: response.statusText, headers };
  }

  // 递归清空 playback JSON 里的字幕轨字段。返回 {json, cleared, before}:
  //   cleared = 被清空的字幕轨字段数;before = 清空前这些字段里的 ASS URL 数(可观测)
  function stripSubtitleTracks(root) {
    let cleared = 0;
    let assUrlsBefore = 0;

    function countAssUrls(value, depth) {
      if (value == null || depth > 6) return;
      if (typeof value === 'string') { if (assRe.test(value)) assUrlsBefore++; return; }
      if (typeof value !== 'object') return;
      if (Array.isArray(value)) { for (const v of value) countAssUrls(v, depth + 1); return; }
      for (const k of Object.keys(value)) countAssUrls(value[k], depth + 1);
    }

    function walk(value, depth) {
      if (value == null || typeof value !== 'object' || depth > 6) return value;
      if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1));
      const out = {};
      for (const key of Object.keys(value)) {
        if (SUBTITLE_KEY_RE.test(key)) {
          countAssUrls(value[key], 0);
          // 用与原类型一致的空容器替换(数组->[],对象->{}),避免播放器读到 undefined 崩
          out[key] = Array.isArray(value[key]) ? [] : {};
          cleared++;
        } else {
          out[key] = walk(value[key], depth + 1);
        }
      }
      return out;
    }

    const json = walk(root, 0);
    return { json, cleared, assUrlsBefore };
  }

  function shouldRead(url, response) {
    if (!url) return false;
    if (!playbackRe.test(url) && !assRe.test(url)) return false;
    const len = parseInt((response.headers && response.headers.get('content-length')) || '', 10);
    return !Number.isFinite(len) || len <= MAX_TEXT_BYTES;
  }

  // fetch 路径:可改写响应。playback 命中时等 settings,再决定清空字幕轨。
  async function inspectAndMaybeRewriteResponse(url, response, transport) {
    if (!shouldRead(url, response)) return response;
    let text;
    try {
      text = await response.clone().text();
    } catch (e) {
      post('read-error', { transport, url, error: e && e.message ? e.message : String(e) });
      return response;
    }
    if (!text || text.length > MAX_TEXT_BYTES) return response;

    if (playbackRe.test(url)) {
      // 先把原始 playback 交给 isolated world(它据此下载真 ASS 翻译自绘)
      post('playback-response', { transport, url, text });

      // 等 settings(已就绪则 0ms),再决定改写
      const { waitedMs, timedOut } = await awaitSettings();
      post('rewrite-playback-attempt', { transport, url, waitedMs, settingsTimedOut: timedOut, suppress: shouldSuppress() });

      if (!shouldSuppress()) {
        post('rewrite-playback-skipped', { transport, url, reason: 'suppress=false', waitedMs });
        return response;
      }
      try {
        const parsed = JSON.parse(text);
        const { json, cleared, assUrlsBefore } = stripSubtitleTracks(parsed);
        if (cleared === 0) {
          // 没找到标准字幕轨字段:可能字段名非常规。回退到老策略——把 ASS URL 直接抹空字符串。
          post('rewrite-playback-skipped', {
            transport, url, reason: 'no-subtitle-fields-found', assUrlsBefore, waitedMs
          });
          return response;
        }
        post('rewrite-playback-success', {
          transport, url, clearedFields: cleared, assUrlsBefore, waitedMs
        });
        return new Response(JSON.stringify(json), responseInit(response, 'application/json'));
      } catch (e) {
        post('rewrite-error', { transport, url, error: e && e.message ? e.message : String(e), waitedMs });
        return response;
      }
    }

    if (assRe.test(url)) {
      // 播放器自己的 ASS 请求若恰好走了页面 fetch,这里能兜底:转给 isolated 用,
      // 并(若 suppress)把 Dialogue 清空。但这是兜底,不是主路径(主路径靠清空 playback 字幕轨)。
      post('ass-response', { transport, url, text });
      if (shouldSuppress()) {
        const blanked = String(text || '').replace(/^Dialogue\s*:.*(?:\r?\n|$)/gmi, '');
        return new Response(blanked, responseInit(response, 'text/plain;charset=utf-8'));
      }
    }
    return response;
  }

  const originalFetch = window.fetch;
  window.fetch = async function(...args) {
    const url = urlOf(args[0]);
    const response = await originalFetch.apply(this, args);
    if (!playbackRe.test(url) && !assRe.test(url)) return response;
    return inspectAndMaybeRewriteResponse(url, response, 'fetch').catch(() => response);
  };

  // XHR 路径:只能读、不能改写 responseText。playback 若走 XHR,我们无法在这层隐藏原文,
  // 必须 post 出去让 isolated world 在 status 里提示(需要更早的 source-config hook)。
  const xhrProto = XMLHttpRequest.prototype;
  const originalOpen = xhrProto.open;
  const originalSend = xhrProto.send;

  xhrProto.open = function(method, url) {
    this.__crAiTranslatorUrl = typeof url === 'string' ? url : '';
    this.__crAiTranslatorMethod = method;
    return originalOpen.apply(this, arguments);
  };

  xhrProto.send = function() {
    const xhr = this;
    const url = xhr.__crAiTranslatorUrl || '';
    const interesting = playbackRe.test(url) || assRe.test(url);

    if (interesting) {
      xhr.addEventListener('loadend', function onDone() {
        xhr.removeEventListener('loadend', onDone);
        if (xhr.status < 200 || xhr.status >= 300) return;
        try {
          let text = null;
          if (xhr.responseType === '' || xhr.responseType === 'text') text = xhr.responseText;
          else if (xhr.responseType === 'json' && xhr.response) text = JSON.stringify(xhr.response);
          if (!text || text.length > MAX_TEXT_BYTES) return;

          if (playbackRe.test(url)) {
            post('playback-response', { transport: 'xhr', method: xhr.__crAiTranslatorMethod, url, text });
            // 关键告警:playback 走 XHR,本层改写不了响应 -> 原文无法在此隐藏
            post('rewrite-playback-skipped', {
              transport: 'xhr', url,
              reason: 'xhr-cannot-rewrite-responseText',
              hint: 'playback 走 XHR;隐藏需改走更早的 source-config hook,或实现可改写 XHR proxy'
            });
          } else if (assRe.test(url)) {
            post('ass-response', { transport: 'xhr', method: xhr.__crAiTranslatorMethod, url, text });
          }
        } catch (e) {
          post('read-error', { transport: 'xhr', method: xhr.__crAiTranslatorMethod, url, error: e && e.message ? e.message : String(e) });
        }
      });
    }
    return originalSend.apply(this, arguments);
  };

  // 接收 isolated bridge 的 settings:更新 mainSettings 并唤醒所有等待中的 fetch
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.type !== MESSAGE_TYPE || data.source !== 'crunchyroll-translator-bridge') return;
    if (data.kind === 'settings') {
      const first = mainSettings === null;
      mainSettings = {
        enabled: !!(data.payload && data.payload.enabled),
        displayMode: (data.payload && data.payload.displayMode) || 'overlay'
      };
      if (first) post('settings-ready', { enabled: mainSettings.enabled, displayMode: mainSettings.displayMode });
      const resolvers = settingsResolvers;
      settingsResolvers = [];
      for (const r of resolvers) { try { r(); } catch (e) {} }
    }
  });

  post('loaded', { url: location.href });
})();
