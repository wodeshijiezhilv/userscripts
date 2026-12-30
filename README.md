# userscripts

Melissa 自用的脚本猫（ScriptCat）用户脚本，开源以便自动更新。

## 脚本

### YouTube 植入广告跳过（LLM 版）
`youtube-adguard-llm.user.js` — 读取 YouTube / B站字幕，用大语言模型
（默认智谱 GLM-4.5-Flash 免费模型）识别视频内植入/口播广告并自动跳过。
支持多供应商故障转移 / 轮询。API Key 只保存在本地脚本存储中，不进仓库。

安装：https://raw.githubusercontent.com/wodeshijiezhilv/userscripts/main/youtube-adguard-llm.user.js

### 万能复制解锁（全站）
`universal-copy-unlock.user.js` — 所有网站解除禁止选中、禁止复制、
禁止右键菜单等限制。Alt+Shift+C 开关，Alt+Shift+X 强力模式。
默认排除 localhost / 127.0.0.1（自家应用右键菜单不受影响）。
无远程规则、无数据收集。

安装：https://raw.githubusercontent.com/wodeshijiezhilv/userscripts/main/universal-copy-unlock.user.js

## 更新
脚本头带 @updateURL / @downloadURL，脚本猫会定期检测本仓库新版本并提示更新。

## 许可证
GPL-3.0-only
