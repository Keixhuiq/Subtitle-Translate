# AI Subtitle Translator

Chrome / Edge Manifest V3 字幕翻译扩展。当前版本为 **v3.8**，支持 Netflix、Crunchyroll、ABEMA，以及本地字幕导入、全量预翻译和双语字幕导出。

## 功能

- 支持 Gemini、Google 免费翻译、OpenAI 兼容端点和 Anthropic Claude。
- OpenAI 兼容端点可连接官方 API、中转站、one-api、vLLM、Ollama 等兼容 Chat Completions 的服务。
- 支持中文、English、日本語三种目标语言。
- 获取完整字幕轨道后在后台预翻译，播放附近的字幕会进入优先队列。
- 默认使用全自绘双语字幕，可调整字幕位置和固定像素字号。
- 可设置前后 `0–5` 句上下文，改善指代、语气和剧情连贯性。
- 翻译结果缓存在 `chrome.storage.session`，同一浏览器会话内可复用。

## 平台支持

| 平台 | 字幕来源 | 显示方式 | 说明 |
| --- | --- | --- | --- |
| Netflix | TTML / WebVTT | 全自绘双语 | 保留“译文跟随原字幕”的旧版兼容模式 |
| Crunchyroll | ASS | 全自绘原文与译文 | 普通对白使用统一布局，定位字幕保留 ASS 坐标信息 |
| ABEMA | 文本型 WebVTT | 全自绘双语 | 图片型字幕暂不支持，不会把图片地址发送给翻译服务 |
| 本地字幕 | SRT、VTT、ASS/SSA、TTML/DFXP/XML | 全自绘双语 | 文件上限 10 MB，仅在当前标签页生效 |

## 本地字幕与导出

在 Netflix、Crunchyroll 或 ABEMA 播放页打开扩展弹窗，可以：

- 导入本地字幕，并隐藏当前网站字幕。
- 按视频时间轴对本地字幕进行全量预翻译。
- 设置本地字幕时间偏移。
- 恢复网站字幕。
- 导出原文、译文或双语 SRT；在可用时也可下载原始字幕文件。

## 翻译服务设置

打开扩展弹窗可以配置：

- 是否开启翻译。
- API 提供商、API Key 和自定义模型名。
- OpenAI 兼容 endpoint。
- 目标语言和上下文窗口。
- 字幕位置与字号。
- Netflix 旧版兼容显示模式。

自定义 OpenAI endpoint 首次使用时，需要点击“测试连接”授予对应域名权限。API Key 保存在 `chrome.storage.local`，不会同步到其他设备；待翻译字幕会发送到所选翻译服务。

## 工作方式

- Netflix：`interceptor.js` 在页面主世界捕获字幕响应，`bridge.js` 解析、调度翻译并渲染字幕。
- Crunchyroll：`crunchyroll-translator-main.js` 获取播放与字幕线索，`crunchyroll-translator.js` 解析 ASS、调度翻译并渲染字幕。
- ABEMA：`abema-translator-main.js` 获取播放清单与 WebVTT 线索，`abema-translator.js` 解析、翻译并渲染文本字幕。
- `subtitle-file-utils.js` 提供本地字幕解析和 SRT 导出能力。
- `background.js` 负责翻译请求、超时、重试、缓存及自定义端点权限检查。

## 安装

1. 下载 Release ZIP 并解压，或克隆本仓库。
2. 打开 `chrome://extensions/` 或 Edge 扩展管理页。
3. 开启“开发者模式”。
4. 选择“加载已解压的扩展程序”。
5. 选择仓库根目录，也就是包含 `manifest.json` 的文件夹。

## 文件结构

```text
manifest.json                       # Manifest V3 配置
background.js                       # 翻译请求、缓存、重试、端点权限
interceptor.js                      # Netflix MAIN world 字幕拦截
bridge.js                           # Netflix 字幕解析、调度和渲染
crunchyroll-translator-main.js      # Crunchyroll MAIN world 探测
crunchyroll-translator.js           # Crunchyroll ASS 解析、翻译和渲染
abema-translator-main.js            # ABEMA MAIN world 探测
abema-translator.js                 # ABEMA WebVTT 解析、翻译和渲染
subtitle-file-utils.js              # 本地字幕解析与 SRT 导出
popup.html / popup.js               # 设置、导入、导出和连接测试
debug/                              # Crunchyroll 调试探针，默认不加载
```

## 注意事项

- 播放页需要存在可用字幕轨道，扩展才能自动捕获网站字幕。
- Crunchyroll 在切换翻译或隐藏原字幕状态后，需要刷新播放页或切换剧集才能完全生效。
- ABEMA 当前只支持文本型 WebVTT；图片型字幕需要 OCR，当前版本不会处理。
- Google 免费翻译使用非官方接口，可能随时失效。
- Gemini、OpenAI 兼容端点和 Claude 可能产生 API 费用，请留意用量。
- `debug/` 内探针未在正式 `manifest.json` 中注册；仅在排查 Crunchyroll 播放或字幕初始化问题时临时启用，排查后应立即移除。
