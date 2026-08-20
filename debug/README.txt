这两个文件是 Crunchyroll 字幕链路的调试探针,正式 manifest.json 未注册它们,
默认不随扩展加载。需要排查 CR 播放/字幕初始化时,手动在 manifest.json 的
content_scripts 里临时加入(MAIN world 用 -main,isolated 用 -bridge),
排查完务必移除——它们会把网络响应样本写进 chrome.storage.local,仅供调试。

crunchyroll-debug-main.js   : MAIN world 探针,记录 playback/字幕请求与 bitmovin 初始化线索(已脱敏 token/签名)
crunchyroll-debug-bridge.js : isolated world 收集器,把事件存进 chrome.storage.local 的 crunchyrollDebug* 键
