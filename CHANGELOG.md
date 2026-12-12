# 更新日志（Changelog）

## [0.2.5] - 2026-12-12

### 移除内置 SnowLuma，全盘原生自有 QQ 连接引擎
- 彻底移除内置 `SnowLuma` 启动器、token 抓取器与构建脚本，统一使用自研 [`OneBotForwardWsChannel`](./lib/channels/onebot-forward-ws.js)、反向 WebSocket、Milky 与官方 QQ Bot 四协议引擎；仅保留独立可选的 [`snowluma-patches.js`](./lib/channels/snowluma-patches.js) 外部兼容补丁检查。
- 废弃 `syncSnowlumaBlocklistFile` 写入路径，统一迁移为 `syncGroupBlocklistFile`（保留兼容别名）。

### 5 层情绪动力学、全量 6 参接入与持久化生理体征（v3 P0）
- 升级 [`lib/affect/appraisal.js`](./lib/affect/appraisal.js) 与 [`lib/affect/engine.js`](./lib/affect/engine.js)：实装 OCC 评估、PAD 三维 `dominance` + 半衰期衰减、72h 心境漂移、`emotion_episodes` 情绪事件与 4 种调节策略；`computeAffectParams` 全部 6 个调制参数（`lenScale`、`bubbleScale`、`emojiP`、`initiativeBias`、`patienceTurns`、`punctDensity`）已全量接入回复、切气泡、表情与主动调度主链路。
- 实装 `activeDates` 硬门槛（挚友 `>= 2` 天、知己/挚爱 `>= 3` 天）与 `applyWeeklyGrowth` 周末人格演化消费。
- 新增 [`lib/persona/body.js`](./lib/persona/body.js)（`body_state` / `body_events` 持久化表），按步长计算饥饿/体力/寒意/疲惫/可选轻病弧线，严格守住 `<= 8%` 提及红线与危机让路。

### 仿生自主生活与私生活引擎（`lib/life/*` + `fishd`）
- 新增全套 [`lib/life/`](./lib/life/engine.js) 15 模块与独立守护进程 [`scripts/fishd.mjs`](./scripts/fishd.mjs)：昼夜 Beta 作息与 7 日防漂移、单调 `sleepPressure`、4 驱力互斥抑制、DMN 空闲充电、`40%–70%` 出神率阈值竞争、真实锚定活动池（`witnessed: true`）、心流+饱腹、4 档 Token 代谢、`private_events`（`<=120` 字泄出+第 3 次追问转话题+双视角日记）、`life_draftbox`（可解释 `repeatRate%`+分享门控）、`(s, p, o)` 事实三元组零矛盾审计与睡眠记忆固化；配套 4 路响应时机决策器 [`lib/respond/timing.js`](./lib/respond/timing.js)（`now | after | afterTask | silent`）。

### 双通道三明治黑话学习、洞察图谱、表情包 pHash+Bandit 与健康告警
- 新增 [`lib/dialogue/batch-learner.js`](./lib/dialogue/batch-learner.js)：适应性切片 + 边界候选识别 + 三明治卡片 2-Pass 学习、贝叶斯置信更新（`0.55–0.95`）及最近 3 批次热词与 KV 事务回滚。
- 表情包仓库升级至 `version: 2`（Nano Banana 3 重绘鲸鱼娘 10 张 + 商店图标），补齐群聊 64 位 pHash 入站采集（500 张/200MB LRU）、Bandit 反馈加权与 7 天 `-6` 连发惩罚。
- 新增 [`lib/memory/insights.js`](./lib/memory/insights.js) 可反驳洞察节点、`raw_logs` 完整性核验与灾备重建、`open_loops` 30 分钟回应确认、`memory_edges` / `cue.weight` 衰减与强化、N37–N46 健康告警与 3 日红灯保守降级。

## [0.2.1] - 2026-12-10

### 人物关系动力学与全量旧数据升级（Relations & Legacy Upgrade）
- **10 阶段 × 12 身份定位 × 4 依恋风格 × 6 维调节滑块**：新增 [`lib/affect/relations.js`](./lib/affect/relations.js)，将原有的 4 档静态关系升级为 10 个连续关系阶段（陌生过客 / 初识 / 泛泛之交 / 聊天搭子 / 熟络朋友 / 互信挚友 / 知己 / 暖意暧昧 / 相依伴侣 / 生分僵持）、12 种关系定位与 4 种依恋表达风格，并接入 `AffectEngine` 动力学、语用校准、反事实沙盘、群聊场景与工作台滑块交互。
- **全特性旧库无损升级引擎**：新增 [`lib/memory/legacy-upgrade.js`](./lib/memory/legacy-upgrade.js)、[`scripts/upgrade-legacy-data.mjs`](./scripts/upgrade-legacy-data.mjs)（`npm run upgrade:legacy`）及 `POST /system/upgrade-legacy`，支持为旧记忆补全主观 `persona_note`、SQ8 向量、图谱共现边、100-token 句块与滚动摘要、群聊风格画像与人物关系账本。

### 鲸鱼娘表情包、全量表情标签与自然发送频率（Stickers & Emoji Tags）
- **10 张原创 Q 版鲸鱼娘表情包 + 商店图标**：内置于 [`assets/stickers/`](./assets/stickers/manifest.json) 与 [`assets/icon-180.png`](./assets/icon-180.png)（MIT 零版权风险），覆盖开心贴贴、害羞捂脸、气鼓鼓、委屈蹭蹭、困困晚安、偷笑坏笑、无语盯、惊讶懵、加油点赞与摸鱼躺平。
- **180+ QQ 系统表情标签库 & StickerPackStore**：扩充 [`lib/channels/onebot.js`](./lib/channels/onebot.js) 中的 `FACE_NAMES` 与 `findFaceIdsByTag` 检索；新增 [`lib/media/stickers.js`](./lib/media/stickers.js)，支持中文口语意图桥接、`[表情包:关键词]` 与 `![描述](_stickers/@感觉)` 兼容解析、危机零发送与低落柔化门控、Top-6 随机轮换（私聊 38% / 群聊 24% / 2 分钟冷却）与 `fish_send_sticker` 工具。
- **旧版 `dsh-fish-soul` 表情包导入与打标工作流**：新增 [`scripts/import-fish-soul-stickers.mjs`](./scripts/import-fish-soul-stickers.mjs)（`npm run import:stickers`）及工作台「鲸鱼娘表情包与标签库」折叠面板，支持从本地 `~/.dsh/fish-soul/workspace/_stickers` 无损 SHA-1 去重导入、文件名/视觉模型自动补标与在线标签编辑。

### DSH 插件清单与市场兼容（Manifests & pnpm 11）
- 新增根清单 [`dsh.plugin.json`](./dsh.plugin.json) 与市场截图声明 [`screenshots.json`](./screenshots.json)。
- 修复 pnpm 11 安装兼容性：将带 `postinstall` 构建脚本的 `onnxruntime-node` 从 `optionalDependencies` 调整为可选 `peerDependenciesMeta` 声明，避免 `dsh plugin add` 在严格构建策略下报错 `ERR_PNPM_IGNORED_BUILDS`（本地已安装 Kurolace 运行时仍自动热加载生效）。

## [0.2.0] - 2026-12-10

### 核心架构与检索（Retrieval & Memory）
- **Kurolace INT8 ONNX 本地神经精排与 FP-Gate**：接入 `kurolace-reranker-tiny-zh-v1`（24MB INT8 量化模型，纯 JS WordPiece 分词 + 可选 `onnxruntime-node`），默认开启实机跨编码器重排与假阳性拒答闸门（FP-Gate）；模型或原生依赖缺失时自动 Fail-Open 回退混合检索。新增 `npm run setup:kurolace` 与 `/reranker/status`、`/reranker/test` 接口。
- **DualMem 双相记忆与 PASB 防污染写门控**：新增 `memory_atoms.persona_note` 主观第一人称记忆摘要；`lib/memory/write-gate.js` 基于持久化 PASB 阈值拦截谄媚注入、提示词注入与复读废话，保护记忆库长期纯净。
- **3B-Sent 句子级检索 + SQ8 量化向量 + 时序区间感知**：新增 `lib/retrieval/sentences.js`、`lib/retrieval/when.js`、`lib/memory/chunker.js`（100 token 句块 + `episode_blocks`）、`lib/memory/raw-log.js`、`lib/memory/rollups.js` 与 `lib/memory/open-loops.js`（前瞻挂念定时检查），强化时间/因果记忆召回与跨轮断点恢复（`session_checkpoints`）。

### 拟人表达、关系与人格（Living Companion）
- **行为条件卡 v3（Behavioral Character Card V3）**：全面重写 `lib/persona/presets.js` 开源默认人格卡与模板，采用第一人称行为条件反射（替代否定式词堆砌与形容词堆叠），并内置 `knowledgeBounds`、`cadenceProfile`（短/中长/长句混排）与 `seedIdentity` 初始偏好。
- **自我身份账本与内心独白**：新增 `lib/persona/identity.js`（立场 / 偏好 / 怪癖 / 价值观 / `person_edges` / 共同仪式 `rituals`）与 `lib/persona/inner-life.js`（私密念头与纪念日/压力缓冲胶囊）。
- **四段式打字延迟、可控手误自纠与词汇趋同**：新增 `lib/expression/typing.js`（读/想/打字/气泡间隔四段抖动）、`lib/expression/typo.js`（仅限非实体安全词的可控手误与撤回自纠）、`lib/expression/entrainment.js`（EMA 趋同 `α <= 0.35`）、`lib/expression/pragmatics.js`（8 态语用校准与可读性规范）。
- **S1–S20 防 AI 味结构指纹闸门**：补齐 S16 百科腔、S17 工具/数据库泄漏、S18 分条说教、S19 连串表情与 S20 情感绑架/内疚诱导红线，并按高危单条直接拦截。
- **语感基座语料自举训练**：新增 `scripts/bootstrap-corpus-train.mjs`（`npm run train:bootstrap`），支持拉取开放现代汉语对话语料（LCCC / KdConv / NaturalConv），经方言/剧场腔/AI味清洗与 Kurolace 打分后均衡写入示例库与分层记忆。

### 可观测性与 UI 重构（Observability & Minimalist UI）
- **全量极简渐进式 UI 重构**：重写 `lib/panel.css` 与 `lib/client.js`，完整保留 6 大主分组 / 16 个子页面全部复杂功能，默认收起高级调参与历史明细卡片（支持顶部一键「展开高级 / 精简收起」），并严格适配深色/浅色模式与 `420px` 移动端窄屏零溢出。
- **13 项健康红绿灯与调试面板**：新增 `lib/eval/metrics.js`（`F1`–`F22` 失效红绿灯、2-gram 回复熵、7 日在场预算），并在工作台新增「系统 13 项健康红绿灯」「自我身份账本（`/identity`）」与「反事实情绪沙盘（`/debug/counterfactual`）」面板。
- **基准与盲测套件**：新增 `eval/persona-ab.mjs` 与 `test/v2`~`test/v6` 全套回归验证。
