// popup.js v3.8
// 新增：
// 1. OpenAI 兼容端点：可自定义 Endpoint（中转站 / one-api / vLLM / Ollama 等），
//    自定义域名通过 optional_host_permissions 动态授权（必须在 popup 的用户手势里
//    调 chrome.permissions.request，service worker 里调不了）
// 2. "测试连接"按钮：授权 + 发一句 Hello 验证 key/endpoint/模型配置
// 3. 显示模式选择：双语替换 / 原字幕下方（继承样式）

const DEFAULT_MODELS = {
  gemini: 'gemini-3.1-flash-lite',
  openai: 'gpt-4o-mini',
  claude: 'claude-haiku-4-5-20251001'
};

const BUILTIN_ORIGINS = [
  'https://translate.googleapis.com',
  'https://generativelanguage.googleapis.com',
  'https://api.anthropic.com',
  'https://api.openai.com'
];

document.addEventListener('DOMContentLoaded', async () => {
  const $ = (id) => document.getElementById(id);
  const elements = {
    enableToggle: $('enableToggle'),
    apiProvider: $('apiProvider'),
    apiKey: $('apiKey'),
    apiKeyGroup: $('apiKeyGroup'),
    customModel: $('customModel'),
    customModelGroup: $('customModelGroup'),
    modelHint: $('modelHint'),
    endpointGroup: $('endpointGroup'),
    openaiEndpoint: $('openaiEndpoint'),
    testGroup: $('testGroup'),
    testBtn: $('testBtn'),
    testResult: $('testResult'),
    displayMode: $('displayMode'),
    targetLang: $('targetLang'),
    subPosition: $('subPosition'),
    positionValue: $('positionValue'),
    contextWindow: $('contextWindow'),
    contextValue: $('contextValue'),
    subtitleFontSize: $('subtitleFontSize'),
    fontSizeValue: $('fontSizeValue'),
    modeCurrent: $('modeCurrent'),
    legacyModeDetails: $('legacyModeDetails'),
    subtitleFileInput: $('subtitleFileInput'),
    importSubtitleBtn: $('importSubtitleBtn'),
    clearSubtitleBtn: $('clearSubtitleBtn'),
    subtitleOffset: $('subtitleOffset'),
    offsetValue: $('offsetValue'),
    exportKind: $('exportKind'),
    downloadSubtitleBtn: $('downloadSubtitleBtn'),
    subtitleFileStatus: $('subtitleFileStatus')
  };

  // 内存中的 per-provider 数据
  let apiKeys = {};
  let customModels = {};
  let currentSubtitleStatus = null;

  function currentProvider() {
    return elements.apiProvider.value;
  }

  function refreshProviderFields() {
    const provider = currentProvider();
    const isAI = provider !== 'google';
    elements.apiKeyGroup.style.display = isAI ? 'block' : 'none';
    elements.customModelGroup.style.display = isAI ? 'block' : 'none';
    elements.endpointGroup.style.display = provider === 'openai' ? 'block' : 'none';
    elements.testGroup.style.display = isAI ? 'block' : 'none';
    elements.testResult.textContent = '';
    if (isAI) {
      elements.apiKey.value = apiKeys[provider] || '';
      elements.customModel.value = customModels[provider] || '';
      elements.customModel.placeholder = `默认: ${DEFAULT_MODELS[provider]}`;
      elements.modelHint.textContent = provider === 'openai'
        ? `留空使用 ${DEFAULT_MODELS.openai}；自定义端点请填该端点支持的模型名`
        : `留空使用默认模型 ${DEFAULT_MODELS[provider]}`;
    }
  }

  // 输入时实时写回内存对象
  elements.apiKey.addEventListener('input', () => {
    apiKeys[currentProvider()] = elements.apiKey.value.trim();
  });
  elements.customModel.addEventListener('input', () => {
    const v = elements.customModel.value.trim();
    if (v) customModels[currentProvider()] = v;
    else delete customModels[currentProvider()];
  });

  elements.subPosition.addEventListener('input', () => {
    elements.positionValue.textContent = elements.subPosition.value;
  });

  elements.contextWindow.addEventListener('input', () => {
    elements.contextValue.textContent = elements.contextWindow.value;
  });

  elements.subtitleFontSize.addEventListener('input', () => {
    elements.fontSizeValue.textContent = elements.subtitleFontSize.value;
  });

  function refreshModeSummary() {
    const legacy = elements.displayMode.value === 'below';
    elements.modeCurrent.textContent = legacy
      ? 'Netflix 旧版兼容模式（译文跟随原字幕）'
      : '全自绘双语（推荐）';
    elements.legacyModeDetails.open = legacy;
  }

  elements.apiProvider.addEventListener('change', refreshProviderFields);
  elements.displayMode.addEventListener('change', refreshModeSummary);

  function gatherSettings() {
    return {
      enabled: elements.enableToggle.checked,
      apiProvider: elements.apiProvider.value,
      apiKeys,
      customModels,
      openaiEndpoint: elements.openaiEndpoint.value.trim(),
      displayMode: elements.displayMode.value,
      targetLang: elements.targetLang.value,
      subPosition: parseInt(elements.subPosition.value, 10),
      contextWindow: parseInt(elements.contextWindow.value, 10),
      subtitleFontSize: parseInt(elements.subtitleFontSize.value, 10)
    };
  }

  function isSupportedPlayerUrl(value) {
    try {
      const hostname = new URL(String(value || '')).hostname.toLowerCase();
      return hostname === 'netflix.com' ||
        hostname.endsWith('.netflix.com') ||
        hostname === 'crunchyroll.com' ||
        hostname.endsWith('.crunchyroll.com') ||
        hostname === 'abema.tv' ||
        hostname.endsWith('.abema.tv');
    } catch (e) {
      return false;
    }
  }

  async function activeTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const active = tabs[0] || null;
    if (active && isSupportedPlayerUrl(active.url)) return active;
    // popup.html 也可作为独立标签页打开，便于调试或持续查看翻译进度。
    // 此时回退到同一窗口最近访问的受支持播放页。
    if (active && String(active.url || '').startsWith(chrome.runtime.getURL(''))) {
      const candidates = await chrome.tabs.query({ currentWindow: true });
      return candidates
        .filter((tab) => isSupportedPlayerUrl(tab.url))
        .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0] || null;
    }
    return active;
  }

  async function sendToPlayer(message) {
    const tab = await activeTab();
    if (!tab || !tab.id) throw new Error('没有活动播放页');
    return chrome.tabs.sendMessage(tab.id, message);
  }

  function decodeSubtitleBuffer(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    if (bytes[0] === 0xFE && bytes[1] === 0xFF) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return new TextDecoder('utf-8').decode(bytes.subarray(3));
    return new TextDecoder('utf-8').decode(bytes);
  }

  function setFileUi(status) {
    currentSubtitleStatus = status || null;
    const supported = !!status?.supported;
    const hasTrack = supported && !!status.hasTrack;
    const manual = hasTrack && !!status.manual;
    elements.importSubtitleBtn.disabled = !supported;
    elements.clearSubtitleBtn.disabled = !manual;
    elements.subtitleOffset.disabled = !manual;
    elements.exportKind.disabled = !hasTrack;
    elements.downloadSubtitleBtn.disabled = !hasTrack;
    if (!supported) {
      elements.subtitleFileStatus.textContent = '请在 Netflix、Crunchyroll 或 ABEMA 播放页使用。';
      return;
    }
    const offset = Number(status.offset || 0);
    elements.subtitleOffset.value = String(offset);
    elements.offsetValue.textContent = offset.toFixed(1);
   if (!hasTrack) {
      elements.subtitleFileStatus.textContent = status.error
        ? `${status.platform}: ${status.error}`
        : `${status.platform}: 正在等待完整字幕轨道。`;
     return;
   }
    const progress = Number.isFinite(status.translated) && Number.isFinite(status.total)
      ? `，已翻译 ${status.translated}/${status.total}` : '';
    const origin = manual ? `本地：${status.fileName || '字幕文件'}` : '网站字幕';
    const disabledHint = status.enabled ? '' : ' · 翻译开关未开启';
    const exportHint = status.translated < status.total ? ' · 双语/译文需等待全部翻译完成' : '';
    elements.subtitleFileStatus.textContent = `${status.platform} · ${origin} · ${status.format || '未知格式'} · ${status.cueCount || 0} 条${progress}${disabledHint}${exportHint}`;
    const originalOption = elements.exportKind.querySelector('option[value="original"]');
    if (originalOption) originalOption.disabled = !status.canExportOriginal;
    if (!status.canExportOriginal && elements.exportKind.value === 'original') elements.exportKind.value = 'bilingual';
    refreshDownloadAvailability();
  }

  function refreshDownloadAvailability() {
    const status = currentSubtitleStatus;
    const hasTrack = !!status?.hasTrack;
    const kind = elements.exportKind.value;
    const needsCompleteTranslation = kind === 'translated' || kind === 'bilingual';
    const translationComplete = hasTrack && status.total > 0 && status.translated >= status.total;
    elements.downloadSubtitleBtn.disabled = !hasTrack || (needsCompleteTranslation && !translationComplete);
    elements.downloadSubtitleBtn.title = needsCompleteTranslation && !translationComplete
      ? `请等待全部翻译完成（${status?.translated || 0}/${status?.total || 0}）`
      : '';
  }

  async function refreshSubtitleStatus() {
    try {
      const response = await sendToPlayer({ action: 'subtitleFileStatus' });
      setFileUi(response);
    } catch (e) {
      setFileUi(null);
    }
  }

  elements.importSubtitleBtn.addEventListener('click', () => elements.subtitleFileInput.click());
  elements.subtitleFileInput.addEventListener('change', async () => {
    const file = elements.subtitleFileInput.files && elements.subtitleFileInput.files[0];
    elements.subtitleFileInput.value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      elements.subtitleFileStatus.textContent = '文件超过 10 MB，未导入。';
      return;
    }
    elements.subtitleFileStatus.textContent = '正在解析并载入字幕...';
    try {
      const text = decodeSubtitleBuffer(await file.arrayBuffer());
      const response = await sendToPlayer({ action: 'subtitleFileImport', fileName: file.name, text });
      if (!response?.ok) throw new Error(response?.error || '字幕导入失败');
      setFileUi(response.status);
    } catch (e) {
      elements.subtitleFileStatus.textContent = `导入失败：${e.message}`;
    }
  });

  elements.subtitleOffset.addEventListener('input', () => {
    elements.offsetValue.textContent = Number(elements.subtitleOffset.value).toFixed(1);
  });
  elements.subtitleOffset.addEventListener('change', async () => {
    try {
      const response = await sendToPlayer({
        action: 'subtitleFileSetOffset',
        offset: Number(elements.subtitleOffset.value)
      });
      if (!response?.ok) throw new Error(response?.error || '偏移设置失败');
      setFileUi(response.status);
    } catch (e) {
      elements.subtitleFileStatus.textContent = `设置失败：${e.message}`;
    }
  });

  elements.clearSubtitleBtn.addEventListener('click', async () => {
    try {
      const response = await sendToPlayer({ action: 'subtitleFileClear' });
      if (!response?.ok) throw new Error(response?.error || '恢复失败');
      setFileUi(response.status);
    } catch (e) {
      elements.subtitleFileStatus.textContent = `恢复失败：${e.message}`;
    }
  });

  elements.downloadSubtitleBtn.addEventListener('click', async () => {
    try {
      const response = await sendToPlayer({ action: 'subtitleFileExport', kind: elements.exportKind.value });
      if (!response?.ok) throw new Error(response?.error || '字幕导出失败');
      const blob = new Blob([response.text], { type: response.mime || 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = response.fileName || 'subtitle.srt';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      elements.subtitleFileStatus.textContent = `已生成 ${link.download}`;
    } catch (e) {
      elements.subtitleFileStatus.textContent = `下载失败：${e.message}`;
    }
  });
  elements.exportKind.addEventListener('change', refreshDownloadAvailability);

  // ===== 测试连接（含自定义端点动态授权） =====
  elements.testBtn.addEventListener('click', async () => {
    elements.testResult.textContent = '测试中...';
    elements.testResult.style.color = '#888';
    const settings = gatherSettings();

    // 自定义 OpenAI 端点：先确保 host 权限。
    // permissions.request 必须发生在用户手势调用栈里，所以放在 popup 而不是 background。
    if (settings.apiProvider === 'openai' && settings.openaiEndpoint) {
      let origin;
      try {
        origin = new URL(settings.openaiEndpoint).origin;
      } catch (e) {
        elements.testResult.textContent = '❌ Endpoint 不是合法 URL（需带 http:// 或 https://）';
        elements.testResult.style.color = '#e87c7c';
        return;
      }
      if (!BUILTIN_ORIGINS.includes(origin)) {
        try {
          const granted = await chrome.permissions.request({ origins: [origin + '/*'] });
          if (!granted) {
            elements.testResult.textContent = `❌ 未授权访问 ${origin}`;
            elements.testResult.style.color = '#e87c7c';
            return;
          }
        } catch (e) {
          elements.testResult.textContent = `❌ 授权失败: ${e.message}`;
          elements.testResult.style.color = '#e87c7c';
          return;
        }
      }
    }

    try {
      const resp = await chrome.runtime.sendMessage({ action: 'test', settings });
      if (resp?.ok) {
        elements.testResult.textContent = `✅ 连接成功，返回: ${(resp.result || '').slice(0, 50)}`;
        elements.testResult.style.color = '#7ce87c';
      } else {
        elements.testResult.textContent = `❌ ${resp?.error || '未知错误'}`;
        elements.testResult.style.color = '#e87c7c';
      }
    } catch (e) {
      elements.testResult.textContent = `❌ ${e.message}`;
      elements.testResult.style.color = '#e87c7c';
    }
  });

  // ===== 加载设置（含 sync → local 迁移） =====
  let data = await chrome.storage.local.get(
    ['enabled', 'apiProvider', 'apiKeys', 'customModels', 'openaiEndpoint',
     'displayMode', 'targetLang', 'subPosition', 'contextWindow', 'subtitleFontSize', 'subtitleScale',
     'originalSubtitleScale', 'translatedSubtitleScale']
  );

  if (data.apiProvider === undefined && data.enabled === undefined) {
    // local 是空的，尝试迁移旧的 sync 数据
    try {
      const old = await chrome.storage.sync.get(
        ['enabled', 'apiProvider', 'apiKey', 'targetLang', 'subPosition', 'batchSize']
      );
      if (old.apiProvider !== undefined || old.enabled !== undefined) {
        data = {
          enabled: old.enabled,
          apiProvider: old.apiProvider,
          targetLang: old.targetLang,
          subPosition: old.subPosition,
          apiKeys: {}
        };
        if (old.apiKey && old.apiProvider && old.apiProvider !== 'google') {
          data.apiKeys[old.apiProvider] = old.apiKey;
        }
        await chrome.storage.local.set(data);
        console.log('[AI翻译 popup] 已从 storage.sync 迁移设置');
      }
    } catch (e) { /* 忽略 */ }
  }

  elements.enableToggle.checked = data.enabled || false;
  elements.apiProvider.value = data.apiProvider || 'gemini';
  apiKeys = data.apiKeys || {};
  customModels = data.customModels || {};
  elements.openaiEndpoint.value = data.openaiEndpoint || '';
  elements.displayMode.value = data.displayMode || 'overlay';
  elements.targetLang.value = data.targetLang || 'zh';

  const pos = parseInt(data.subPosition, 10) || 10;
  elements.subPosition.value = pos;
  elements.positionValue.textContent = pos;

  const ctx = Number.isFinite(parseInt(data.contextWindow, 10)) ? parseInt(data.contextWindow, 10) : 3;
  elements.contextWindow.value = ctx;
  elements.contextValue.textContent = ctx;

  const legacyScale = Number.isFinite(parseInt(data.subtitleScale, 10)) ? parseInt(data.subtitleScale, 10) : 100;
  const splitScales = [data.originalSubtitleScale, data.translatedSubtitleScale]
    .map((value) => parseInt(value, 10))
    .filter(Number.isFinite);
  const migratedScale = splitScales.length
    ? Math.round((splitScales.reduce((sum, value) => sum + value, 0) / splitScales.length) / 5) * 5
    : legacyScale;
  const scale = Math.max(50, Math.min(150, migratedScale));
  const migratedFontSize = Math.round(30 * scale / 100);
  const fontSize = Number.isFinite(parseInt(data.subtitleFontSize, 10))
    ? Math.max(12, Math.min(60, parseInt(data.subtitleFontSize, 10)))
    : Math.max(12, Math.min(60, migratedFontSize));
  elements.subtitleFontSize.value = fontSize;
  elements.fontSizeValue.textContent = fontSize;

  refreshProviderFields();
  refreshModeSummary();
  refreshSubtitleStatus();
  setInterval(refreshSubtitleStatus, 1000);

  // ===== 保存设置 =====
  document.getElementById('saveBtn').addEventListener('click', () => {
    const settings = gatherSettings();

    chrome.storage.local.set(settings, () => {
      const btn = document.getElementById('saveBtn');
      btn.textContent = '✅ 已保存！';
      setTimeout(() => btn.textContent = '💾 保存设置', 1500);

      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0]) {
          // Netflix、Crunchyroll 与 ABEMA 页面都有 content script,能收到 updateSettings。
          // 其他页面没有,会报 "Receiving end does not exist",属正常,吞掉即可
          // (下次进入受支持站点时 bridge 会自己从 storage 读取)。
          chrome.tabs.sendMessage(tabs[0].id, { action: "updateSettings", settings })
            .catch(() => {});
        }
      });
    });
  });
});
