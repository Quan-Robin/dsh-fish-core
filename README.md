# dsh-fish-core

![DSH Plugin](https://img.shields.io/badge/DSH-Plugin-0ea5e9) ![Version: 0.3.2](https://img.shields.io/badge/Version-0.3.2-0ea5e9) ![License: MIT](https://img.shields.io/badge/License-MIT-green) ![Node >=22.13](https://img.shields.io/badge/Node-%3E%3D22.13-339933) ![SQLite Local-First](https://img.shields.io/badge/SQLite-Local--First-003B57) ![OneBot v11](https://img.shields.io/badge/QQ-OneBot_v11-12B7F5)

> **重要声明：本插件基于 [`dsh-fish-soul`](https://github.com/Britneycode/dsh-fish-soul)（MIT License）架构思想重构并持续演进。**
>
> 关于所有被整合、参考与改进的社区插件与开源项目来源、许可协议与边界声明，请完整查阅 [CREDITS.md](./CREDITS.md) 与 [CHANGELOG.md](./CHANGELOG.md)。

面向 **DeepSeek Harness (`DSH 0.3.0-rc.3` / `0.2.2-rc.1+` / `DSH-GO` Android)** 的本地持久化伴侣核心插件：**Zero-Leak 静态前缀缓存**、**DualMem + PASB 防污染三层记忆**、**Kurolace INT8 ONNX 本地跨编码器精排与拒答闸门**、**FBC-Loop 2.0 连续仿生认知闭环（三态旧印象重审 / 冲突灰区原话回读 / 私聊外围闪念 / 可审阅梦境提案 / 可逆突触捕获 / 双锚点 DMN / EVC 仲裁）**、**群聊上下文连续性与撤回全链路隔离**、**DSH WebServer Peer 权限门控**、**5 层情绪与关系动力学**、**极简渐进式工作台 UI** 与 **QQ / B站·抖音养人味 / 语音通话舱**。

---

## 核心特性

1. **行为条件卡 v3（Behavioral CCv3）+ 自我身份账本 +「人格模式」创作工坊**
   - 开箱即内置原创、零隐私的深海鲸鱼娘「小鱼」人设与 4 套模板（[lib/persona/presets.js](./lib/persona/presets.js)），全面改写为第一人称行为条件反射 + `knowledgeBounds` 知识边界 + `cadenceProfile` 短/中/长句混排节奏 + `seedIdentity`。
   - 新增「自我身份账本」（[lib/persona/identity.js](./lib/persona/identity.js)）：持久化立场（stances）、偏好（preferences）、怪癖（quirks）、价值观（values）与人物关系网络（`person_edges`），并配对极简工作台编辑器（`GET/POST /identity`）。
2. **Kurolace INT8 ONNX 本地神经精排 + DualMem 与 PASB 防污染写门控**
   - 可选接入 [`kurolace-reranker-tiny-zh-v1`](https://huggingface.co/kurolace/kurolace-reranker-tiny-zh-v1)（Apache-2.0，仅 ~24MB INT8 ONNX + 纯 JS WordPiece），提供真实跨编码器语义重排与假阳性拒答闸门（FP-Gate）；无原生运行时环境时自动 Fail-Open 降级。
   - **DualMem + PASB 写门控**：新增 `memory_atoms.persona_note` 主观印象摘要、3B-Sent 句子级索引 + SQ8 量化向量、时序解析（`when.js`）、前瞻挂念 `open_loops` 与反谄媚/防注入写门控（`write-gate.js`）。
3. **拟人表达链路、S1–S20 门控与 13 项健康红绿灯观测**
   - 集成四段式打字延迟（`typing.js`）、安全词可控手误自纠（`typo.js`）、EMA 轻度词汇趋同（`entrainment.js`）、8 态情绪语用校准（`pragmatics.js`）与群聊对象识别（`addressee.js`）。
   - `slop-gate.js` 升级至 **S1–S20** 结构指纹门控（覆盖“作为/身为 AI”空格变体、行内/圆圈编号、百科腔、工具泄漏与内疚诱导红线），并内置 **13 项失效模式红绿灯**（`F1`–`F22`）与反事实心情/场景沙盘（`POST /debug/counterfactual`）。
4. **极简渐进式工作台 UI + 现代语料库首轮自举**
   - 完整重构 `lib/panel.css` 与 `lib/client.js`：保留全部 16 个子工作台功能，高级参数与明细面板默认收起、支持顶部一键「展开高级 / 精简收起」，完整适配宿主深/浅色主题与移动端窄屏 `DSH-GO`。
   - 提供开放现代都市口语自举脚本 `npm run train:bootstrap`（自动拉取与过滤 LCCC / KdConv / NaturalConv），助力零配置养出自然语感。
5. **鲸鱼娘表情包、180+ QQ 表情标签、精准今日花费与多模态协同**
   - 内置 10 张原创 Q 版鲸鱼娘表情包（[`assets/stickers/`](./assets/stickers/manifest.json)）、180+ QQ 系统表情标签（`onebot.js`）与 [`StickerPackStore`](./lib/media/stickers.js)，支持按语境/情绪主动触发、`fish_send_sticker` 工具与 `npm run import:stickers` 本地无损迁移旧 `dsh-fish-soul` 表情包并补标。
   - 对齐 DSH 宿主真实 `inputTokens` + `cacheReadTokens` 分离计量与 2026 DeepSeek 官方峰谷 5 折计费；支持 Win/Linux/macOS/Android 四端 Fail-Open。
   - 内置 QQ 多协议通道（OneBot/Milky/官方 Bot）、防污染「其他鱼」屏蔽盾、高拟人模型语感陪练工坊、刷 B 站/抖音热榜弹幕（含伴侣主动 `fish_social_surf` / `fish_read_forward` 工具）与 ComfyUI / TTS / STT 显存协同。

---

## 四端支持矩阵与安装指引

| 平台 | 运行模式 | 向量检索建议 | QQ / 媒体边车 |
| :--- | :--- | :--- | :--- |
| **Windows** | DSH Desktop / CLI | **可选**：纯 BM25 / 本地 `llama-server.exe` (18082) / Ollama | 自有四协议 QQ 引擎、本地 ComfyUI (8188) 与语音 (9881) |
| **Linux** | DSH Server / Desktop | **可选**：纯 BM25 / 系统 `llama-server` / Ollama / 远程 API | 自有四协议 QQ 引擎或远程 OneBot WS |
| **macOS** | DSH Desktop / CLI | **可选**：纯 BM25 / `brew install llama.cpp` / Ollama | 支持对应 `.dylib` 或远程 OneBot WS / 远程语音 HTTP |
| **Android (DSH-GO)** | 移动端本地或远程控制 | **推荐纯 BM25 轻量模式** 或 **远程 Embedding API** | 通过 OneBot `ws://` / HTTP URL 连接局域网电脑端边车 |

### 快速配置向量模式（可选）

```bash
# 查看当前平台识别与已检测的本地向量环境
node scripts/install-embedding.mjs --check

# 方案 A：零安装纯 BM25 + 四图边轻量模式（推荐移动端或无独显设备）
node scripts/install-embedding.mjs --mode bm25

# 方案 B：接入本地 Ollama（如已执行 ollama pull bge-m3）
node scripts/install-embedding.mjs --mode ollama --model bge-m3

# 方案 C：接入远程 OpenAI 兼容 Embedding API（适合 DSH-GO / 轻薄本）
node scripts/install-embedding.mjs --mode remote --url https://your-endpoint/v1 --model BAAI/bge-m3 --api-key YOUR_KEY

# 方案 D：配置本地 llama-server + 下载可选 GGUF（如 Qwen3-Embedding-0.6B）
node scripts/install-embedding.mjs --mode local-llama --model qwen3 --download
```

---

## QQ 连接引擎与可选独立补丁说明

> 本插件全盘采用自研零依赖四协议连接引擎（OneBot 11 正向 WS `OneBotForwardWsChannel` / OneBot 反向 WS / Milky / 官方 Bot），不再内嵌或托管外部 SnowLuma 进程。
>
> - **直接连接任意 OneBot 11 服务端**：直接在插件设置页填入你自己的正向 OneBot WebSocket 地址（例如 `ws://127.0.0.1:3001`）与令牌即可使用，或切换至反向 WS / Milky / 官方 Bot。
> - **可选独立补丁清单（[`lib/channels/snowluma-patches.js`](./lib/channels/snowluma-patches.js)）**：保留独立静态补丁定义供需要给个人自托管上游目录打补丁时通过控制台「系统」面板手动核验/应用。

### QQ 短视频怎么看

- 私聊直接发视频；群聊在同一条视频消息中 @ 小鱼，或由发送人引用自己的视频再 @ 小鱼（后者需要桥接端支持 `get_msg`）。仅处理当前对话对象明确递给小鱼的最新一段，旁听、转发中的视频和普通网页链接不自动取画面。
- 宿主进程的 PATH 需有支持 `fd` 输入的 `ffmpeg` 和 `ffprobe`，可用 `ffmpeg -hide_banner -protocols` 和 `ffprobe -hide_banner -protocols` 检查。支持 QQ 媒体链接、内联字节、可换取前两者的资源 ID；不读取消息指定的本地路径。限 MP4/MOV 或 WebM/Matroska、20 MiB、0.1–180 秒、约 4K 以内。
- 本机最多抽取 3 张按时间排列的画面（与图片共享 3 张预算），不含声音。画面和普通图片一样由 DSH 附件服务保存，交给原有视觉模型，可能计入视觉用量。拒记轮不处理视频。宿主不接收附件、无解码器或素材不符合限制时只按文字回应，不声称看过视频。
- 排查：`GET /status` 的 `qq.diagnostics.recent` 中 `kind: video` 只记录帧数或失败类别。`frames:3` 表示解码完成，不代表宿主已接收；`decoder_unavailable` 检查 FFmpeg 安装，`no_source` 检查 QQ 桥接端是否提供可用来源。

### 小鱼放映室：B 站 / 抖音网页视频

入口：**QQ 通道 → 视频学习 → 小鱼放映室**。使用本机 DSH 面板即可，不需要 QQ 在线。原来的热榜、弹幕和语感学习仍然只读文字；开启文字学习不代表授权发评论。

1. 准备支持图像附件的 DSH 与视觉模型。使用自己控制的独立 Chrome 窗口和专用浏览器资料目录，沿用「模型语感陪练」的本机调试连接（默认 `127.0.0.1:9222`），不要把端口暴露到网络。插件不启动浏览器、不接管登录。请自行打开网页版 B 站视频详情或抖音视频 / 推荐页，保持播放器可见。希望互动时请先登录并展开评论区。
2. 在「热榜、弹幕与语感学习」中确认已打开「Chrome 标签页读取」。点「选择视频页」，每个平台最多选一页，先核对视频、账号和模型。**一起看这条**只看当前视频；如果小鱼想留言，会显示 10 分钟有效的可编辑草稿，可以放弃。没有识别到明确的已登录账号时只看不发。
3. **自主浏览默认不启动。** 打开「定时自动冲浪」并保存后，可单独选「让小鱼自己看」。要让她直接公开发言，按需打开「自主发评」「自主回评」，点击「授权自主浏览和发言」。只在已选页面和账号生效，不再逐条确认。她可以不说话、发主评或回复具体一楼；下次划走之前，如果原页还能核实自己的留言和新回帖，会优先考虑接一次话，不扫私信或通知中心。
4. 本机时间 08:00–23:00，首次约 3–15 分钟，之后约 35–110 分钟一次；聊天、睡眠和专注时推迟。两站合计每天最多 **8 次自主视觉请求尝试、3 次公开提交尝试**（含手动提交和回执不明）。画面交给宿主前计自主用量，按下发布前计提交用量。只把计数和有限去重摘要写入插件账本。
5. 点「停止并解绑」立即停止后续动作，重启插件也会失去授权。关闭 Chrome 读取会解除全部绑定，关闭定时冲浪会停止自主绑定；不自动恢复。换号、手动换片、验证或结果不明会暂停。回执仅表示在原页看到了本人新增的对应文字，不表示已通过平台审核；遇到未确认请到原页核对，切勿直接重发。已提交内容不会因停止而撤回。

每次只把标题、播放器自身 1–3 张无声静帧和至多 8 条公开评论交给面板所示模型；回访时会附上小鱼先前那一条公开留言。不带私人聊天记录。DSH 的附件服务会存储图片，模型可能计费。主人可在允许记忆的私聊里问「刚刚看了什么」，`fish_social_surf` 的 `watched_video` 只返回绑定期间近两小时的观看摘要。播放器受保护、跨域不可读、验证、网页改版或无法确认楼层时，相关动作不会继续；不下载原片、不截桌面。请遵守所用平台的账号与自动化规则。

## 使用边界

- 主动提醒目前经 QQ 投递。面板支持主人私聊和群聊，加入队列不等于送达。旧桌面提醒可在面板取消。只用 DSH 桌面时，可在具备 Schedule 服务的宿主中使用「自动化任务」，选择要接收指令的对话，宿主需在投递时运行。两套队列互不迁移。
- 手工纠错遇到同主题的多条记录，需要指定要替换的记忆。后台整理会另存新陈述并保留旧条目。删除联系人会同时移除明确归属该人的个人记忆、关系和提醒，不清理外部聊天日志或无个人归属的群资料。
- 允许学习且回复已确认时，插件在本地保存近期回复形式、规则及用过的梗编号，供重开后避重。这份记录不含回复原文，最多保留 200 个会话范围，14 天后不再读取。生活记录是角色模拟，整理片单或翻收藏不代表真实观看视频。

## 测试与验证

```bash
# 检查并一键拉取 Kurolace INT8 ONNX 本地精排模型 (~24MB，可选)
node scripts/install-kurolace.mjs --download --check

# 运行现代都市汉语多长度对话基座训练（可选，需先准备或拉取开源语料）
node scripts/bootstrap-corpus-train.mjs --apply

# 一键为已有数据库执行 v0.2.1 全特性无损升级（可选）
npm run upgrade:legacy

# 导入本地旧版 dsh-fish-soul 表情包并自动派生标签（可选）
npm run import:stickers

# 运行全部单元测试与集成测试（真实 ONNX 测试需要本地运行库和权重）
node --test test/*.test.mjs

# 运行离线基准回放评测（64 组夹具）
node eval/replay.mjs

# 运行行为 A/B、Prefix 稳定性、情绪迁移与 Kurolace 精排评测 (D1-D5)
node eval/persona-ab.mjs

# 可选：独立 24h 仿生生活守护 / 确定性一日回放
node scripts/fishd.mjs --replay-day 2026-12-12 --seed 42
```

---

## 致谢与许可

- 核心基础来源：**[`dsh-fish-soul`](https://github.com/Britneycode/dsh-fish-soul)**（MIT License）—— 本插件脱胎自其持久化伴侣与生活流架构。
- 全部整合/参考项目清单见 [CREDITS.md](./CREDITS.md)。
- 插件本体代码采用 [MIT License](./LICENSE) 开源。
