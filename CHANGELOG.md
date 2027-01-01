# 更新日志（Changelog）

## [0.4.4]

- **UMCL 零 LLM 热路径元认知闭环（M1–M4）**：
  - **M1 确定性 `TurnMetaState` 与算力闭环**：在 `lib/cognition/metacognition.js` 计算 `fokScore / conflictScore / epistemicRisk / socialVigilance`，驱动低 FOK 高风险静默原话回读、普通闲聊噪声记忆跳过，以及 `ModelRouter` 思考深度动态调节（尊重显式私聊高档与群思考档位锁定）。
  - **M2 因果归因分流**：`evc-governor.js` 将负反馈拆分为「认识论失误 / 语用理解偏差 / 节奏侵入」；记忆纠错不再误罚 EVC 陪伴温度权重，改为降级弱证据置信度、抬高局部 FOK 阈值并记录脱敏纠错模式，正向反馈温和衰减。
  - **M3 Stage 7 出站认识论硬门禁**：`policy-gate.js` 导出 `evaluateOutboundEpistemicGate`，已接入 QQ 网关（`_runFlushGenerate`）、语音通话与 `finishTurn`，硬拦截静默边界泄漏并自然降级 `E3–E5` 越级断言（伪和解），被拦截回复不强化记忆。
  - **M4 睡眠期巩固元认知与稳健性混搭**：区分四类确定性巩固处置、支持按需渐进披露记忆目录（TOC）、损坏快照隔离与元数据自愈，以及群学习批次脱敏防投毒审计。
- **「页边的变化」（Margin Changes）**：支持阅读、观鸟、摄影三类纸样的只读房间差分视图（从有效建议来源精确定位目标变动，读取零写库，撤回保留原稿且不写入公共人格）；鱼缸界面增加按需展开的差分与睡眠巩固摘要。
- **修复数字改口去重误伤**：`addMemory` 判重时校验数字 token 差异，避免高度相似的数字修订被误判为重复。
- **兼容与红线**：数据库保持 Schema v2，静态前缀指纹保持 `501ff9a67c`，热路径零额外 LLM 调用。

## [0.4.3]

- **适配 DSH `0.4.0-rc.2`**：兼容 Workspace v3（`resolveWorkspaceMainDir` / `isSessionInDedicatedWorkspace` / `resolveByPath` / `attachSessionToDedicatedWorkspace`）、`system-prompt/assemble` 的 `result.contexts` 隔离、`compact-checkpoint` 与 `<recent-messages>`，`engines.dsh` 与 `compatibility.dsh` 扩展至 `>=0.4.0-rc.1 <0.5.0-0`。
- **隔离私房作品与公共人格**：自主作品完稿不再写入共用 `preference_ledger`，保留原有公开偏好及其立场与理由；旧库遗留的 `pursuit_complete` 行仅在主人私域可见，不进入群聊或访客私聊的人格摘要。
- **分开身体空窗、动作年龄与用户约定**：新动作起始 `elapsedMin` 归零；跨 `>=75` 分钟空窗完成推进的创作步骤当拍结算；自主追求与私记中断不写入用户侧 `open_loops`，也不制造虚假挂念草稿；重逢统计不再将 `life_events` 中 `kind = 'pursuit'` 与 `pursuit_steps` 重复计数。
- **修复记忆使用判定倒挂**：`markMemoriesUsed` 为值槽型事实（如“A 是/叫/定在 B”）校验独立值 `B` 的正向出现，过滤问句复读、记不清/不确定、否定前导、错误替换值以及用户刚在输入中提供的答案，避免错误回答反而延寿、正确自然回答被遗忘。
- **兼容与数据库**：数据库结构仍为第 2 版，未自动删除旧偏好或重写历史 `access_count`。

## [0.4.2]

- **整库备份可下载**。设置页检查加密响应，向浏览器请求下载 JSON，清空口令并提示核对下载记录。旧版只看到成功提示的用户，请先确认手里有文件。升级或换机前请保留完整数据目录副本。
- **休眠和预算即时生效**。切换 Core、Living、Lab 后更新生活时钟。只改生活细项不会自动授权 Core 后台运行。休眠、预算暂停期间，生活和环境轮询暂停，提醒不会进入发送或桌面领取流程。恢复时重验时窗，已过期的单次提醒不会补发。
- **领养和关系**。首次领养应用所选模板、称呼和关系起点，已打开的陪伴会话在下一轮使用新卡。重开向导可以调整档位与预算，保留已有角色、关系和通知设置。
- **故事接龙**。私聊接龙按回合摘录双方实际完成的内容。作品、房间和里程碑优先保留最近的完整回合，删除新作品会一并清理对应的接龙摘录。拒记和取消的轮次不加入作品。
- **可选下载**。修复 Node 22 在网络中断早于文件打开时偶发残留 `.part` 的问题，适用于词库、向量模型和精排模型。
- **兼容与已知限制**。包括 0.4.1 的日历修复，数据库仍为第 2 版。未自动重写旧人设或补造旧作品。长期仿真会标出预设兴趣和人工线索，并报告后半程停滞及缺少自然特质的情况。

## [0.4.1]

- **日记和对话摘要不再串天**：与运行 DSH 的设备使用同一本地日历，补写时按日历往前数，不再把夏令时切换日当成固定 24 小时。离线回填与在线日结取材一致。旧摘要撤回时按原始来源重验，不因换时区混入邻日对话。
- **兼容性**：补充跨时区与跨平台回归，未改计费、生活时钟或 QQ 免打扰规则。已有日记不会自动重写。从 0.3.x 升级请先阅读下方 0.4.0 的备份提醒。

## [0.4.0]

- **鱼缸生活**：新手向导和房间、故事、记忆、相处、设置五个入口。可以给正在做的事提建议，等她实际试做，再看桌角的变化。保留开发者实验室。
- **共同作品和分工**：同名作品按稿回查，换手和撤回只影响对应来源。离场时留的临时分工等点名再接；仅有查询、取消或答反不续期。明确负责人不等于确认进度。
- **记忆与重逢**：区分原话、推测、可理解但不主动提的背景。可在回执里核对依据；撤回后收起相关摘录。便携快照保留记忆的使用限制。普通闲聊不会把旧情绪算作刚发生，久别后过期草稿不再等待发送。
- **桌面对话**：在支持的 DSH 宿主上为本轮准备上下文，按实际接纳的用户消息学习，减少取消、重试和上一轮提示残留造成的错位。
- **试验功能与评测**：独立鱼缸槽位、性格体检、通知适配和加密同步模块；新增长期仿真与三种提示组合的对照脚本。接入范围、费用和已知限制见 [README](README.md)。
- **升级提醒**：数据库结构升至第 2 版，升级前先做整库备份。宿主兼容范围未扩大到 DSH 0.4。许可仍为 MIT。

## [0.3.3] - 2026-12-27

### 核心安全、整库热备份与默认收敛（Wave 1 Track A）
- **数据库基线与账号合并修复**（[`lib/memory/db.js`](./lib/memory/db.js)）：引入 `PRAGMA user_version` 版本基线；修复 `ensureMasterPerson` 合并旧 QQ 数据时遗漏 36 张表与表名错配问题；新增 `relationStartMode`（`'stranger'` / `'familiar'`）与中性默认称呼 `'你'`。
- **真正完整的整库加密热备份与灵魂胶囊 v2**（[`lib/memory/full-backup.js`](./lib/memory/full-backup.js)、[`lib/memory/backup.js`](./lib/memory/backup.js)、[`lib/social/soul-capsule.js`](./lib/social/soul-capsule.js)）：基于 `VACUUM INTO` 的全库热备（自动脱敏密钥、移除密文顶层明文 `sha256`、`scrypt` 参数记录 + AES-256-GCM AAD + `PRAGMA quick_check` + 恢复前 `.pre-restore-*.bak` 自动回滚）；`backup.js` 恢复补齐 `event_ledger` / `memory_favorites` / `self_identity`、`overwrite` 覆盖模式及 16 MB 导入上限；灵魂胶囊 v2 同步恢复关系并明确标注无记忆边界。
- **更克制的开箱默认与预算/休眠门控**（[`lib/host/config.js`](./lib/host/config.js)、[`lib/models/router.js`](./lib/models/router.js)、[`lib/persona/presets.js`](./lib/persona/presets.js)、[`lib/scene/compiler.js`](./lib/scene/compiler.js)）：移除默认 NSFW `comfy.unet` 配置，默认关闭 `trollSwitch` 与 Chrome 标签读取，`config.json` 落盘强制 `0o600`；新增 `core / living / lab` 三档运行模式（新装默认 `core`）、日/月预算硬上限与后台暂停、2027 法定节假日谷价表、休眠模式门控、`daily_buddy`/`quiet_listener` 两个非二次元日常模板，以及危机状态下的现实心理援助指引。

### v0.3.2 实测反例全量修复（v28）
- **关系与反馈归因**（[`lib/affect/engine.js`](./lib/affect/engine.js)、[`lib/cognition/evc-governor.js`](./lib/cognition/evc-governor.js)）：修复无意义重复词/标点刷亲密与 `isMaster` 强制拉回 `close` 覆盖手动设定问题；修复 EVC 纠错投诉反奖、中性转折词误加分及跨会话/跨联系人学习桶污染。
- **原话溯源、诊断一致性与共玩沉淀**（[`lib/retrieval/evidence-backread.js`](./lib/retrieval/evidence-backread.js)、[`lib/retrieval/recall.js`](./lib/retrieval/recall.js)、[`lib/dialogue/pipeline.js`](./lib/dialogue/pipeline.js)、[`lib/social/shared-space.js`](./lib/social/shared-space.js)）：修复原话回读逐句说话人归属与手动录入记忆伪造 `【对方原话】`；修复 `debugHybridRecall` 601 条窗口偏差并将同会话记忆去重提交延后至实际完成轮；共玩故事接龙收局与续玩保留真实故事正文。

### 分发瘦身、开源合规、CI 与连麦升级（Wave 1 Track B）
- **开源规范与跨平台 CI**（[`LICENSE`](./LICENSE)、[`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)、[`SECURITY.md`](./SECURITY.md)、[`CONTRIBUTING.md`](./CONTRIBUTING.md)、[`.github/workflows/ci.yml`](./.github/workflows/ci.yml)）：还原纯标准 MIT `LICENSE` 并独立拆分第三方声明，补齐安全报告、贡献指南、Issue 模板及 Windows/macOS/Linux × Node 22/24 CI 流水线。
- **安装包瘦身与固定提交 SHA-256 校验**（[`scripts/install-memewiki.mjs`](./scripts/install-memewiki.mjs)、[`scripts/install-kurolace.mjs`](./scripts/install-kurolace.mjs)、[`scripts/install-embedding.mjs`](./scripts/install-embedding.mjs)）：移除 17.7 MB `data/memes.db` 改为按需校验安装，10 张内置鲸鱼娘贴纸转 WebP（`icon-180.png` 保持 PNG），npm 包体积由 ~9.3 MB 压至 < 2.5 MB；三大下载器统一绑定固定 commit 与 SHA-256 原子校验。
- **入门文档与语音通话升级**（[`README.md`](./README.md)、[`lib/embodiment/voice-call-html.js`](./lib/embodiment/voice-call-html.js)）：重写面向陌生用户的 3 步开聊指南、界面截图、排他边界与 Chrome 9222 安全警示；语音通话舱迁移至 `AudioWorkletNode` 并拦截非 HTTPS 局域网误调麦克风。

## [0.3.2] - 2026-12-26

### FBC-Loop 2.0 连续认知升级（v25）
- **三态假设重审**（[`lib/cognition/assumption-reopen.js`](./lib/cognition/assumption-reopen.js)）：支持 `assumed → reopened → revised` 温和重审与硬反驳 `refuted` 分流，72h TTL / 最多提及 2 次自动冷却，并接入事务级级联撤销。
- **冲突灰区按需原话回读**（[`lib/retrieval/evidence-backread.js`](./lib/retrieval/evidence-backread.js)）：仅在质疑、极性冲突或存在待核实旧印象时回读 `event_ledger`（含 `±1` 邻句与 `【对方原话】`/`【个人总结】`/`【群里听来的】` 来源标记，DB 缺失时按同隔离门控回退 `raw_logs`），严守群撤回/遗忘截断/拒记与跨分区零泄露。
- **私聊外围闪念探测**（[`lib/cognition/peripheral-probe.js`](./lib/cognition/peripheral-probe.js)）：绕过主查询 `fpGate` 捕捉低显隐性关联，执行 `isLiveAtom` 死区拦截、6 轮冷却与 `<= 240` 字联合硬预算，并接入 `GET /cognition/telemetry` `v2` 指标。

### 群聊上下文连续性、撤回全链路隔离与来源纯化（v25）
- 新增 [`lib/memory/group-turns.js`](./lib/memory/group-turns.js) 索引群内问答事件、引用回执与群专属名片，在保持 10 条动态窗口预算的同时防止高密度旁聊挤出相关对话。
- 群撤回与显式遗忘全链路联动：同步拦截引用回源、合并转发本地定位、日结汇编、学习缓冲/在途提炼、插话上下文，并级联撤销 FBC-Loop 2.0 突触标记、洞察与待审梦境提案；强化宿主会话绑定校验、群内 `X-Ray` 回合隔离与单源深度复盘防串群。

### 检索、表达、情绪预期、可审阅梦境与只读诊断增强（v26）
- **检索与去重**：[`lib/retrieval/recall.js`](./lib/retrieval/recall.js) 新增低区分度向量自动降权与字面锚点保护；[`lib/dialogue/pipeline.js`](./lib/dialogue/pipeline.js) 新增 `memory.sessionDedupeTurns` 同会话跨轮记忆 ID 去重（豁免纠错/边界/承诺与质疑核对轮）。
- **语音、切分与取消语义**：[`lib/media/voice.js`](./lib/media/voice.js) 修复流式 `0xFFFFFFFF` WAV 头并补齐 QQ 整秒静音尾；[`lib/expression/splitter.js`](./lib/expression/splitter.js) 改为中文标点优先切分；[`lib/models/llm-caller.js`](./lib/models/llm-caller.js) 导出 `isAbortError` 隔离外部取消与超时重试。
- **连续时间期待与可审阅梦境**：新增 [`lib/affect/expectation.js`](./lib/affect/expectation.js) 4 档连续时间回复期待与反心情投射约束；新增 [`lib/memory/dream-proposals.js`](./lib/memory/dream-proposals.js) 与 `/cognition/dreams*` 路由支持提案生成/采纳/拒绝/事务级撤回；新增只读诊断命令 `npm run diagnose`（[`scripts/diagnose-host.mjs`](./scripts/diagnose-host.mjs)）及 DSH `workspaceRegistry`/`workspaces` 别名兼容。

## [0.3.1] - 2026-12-20

### 群聊自动禁言防护体系与私交/PTC 隔离（v22–v24）
- **6 项群聊防禁言机制**：新增出站 `/` 与精确 `#sl` 命令全角转义（含 `INVALID_REPLY` 降级保护）、10 秒短窗突发限流（自动 `4/10s` 防撞 5 条/10s 线）、20 分钟/20 条全非真人连续链预警/刹车与禁言后等真人破链、错误文本外泄拦截（`运行出错`/`余额不足`/`429`）与 3 次/小时熔断、软/硬屏蔽直接回复解耦，以及 `group_ban` 取证快照与真人 `@` 自动解禁探测。
- **群内私交同步与群聊关系演进**：安全将私聊昵称/备注/熟络信号带入群内同场识别（严守私聊记忆与隐私隔离）；修复群聊关系演进与敌意/求助信号优先级。
- **DSH 0.3 作用域工具挂载与 PTC 零注入**：改用 `ctx.tools.include` 作用域挂载，确保标准编程会话与 PTC 模式零 `fish_*` 注入，并在陪伴会话中屏蔽无关插件与 PTC 注入。

### QQ 短视频与「小鱼放映室」（B 站 / 抖音网页视频共赏）
- 新增 [`lib/channels/qq-video.js`](./lib/channels/qq-video.js) 支持 QQ 私聊及群聊明确递送的短视频抽帧共赏（复用宿主附件与视觉模型，拒记轮不处理）。
- 新增 [`lib/dialogue/video-browser.js`](./lib/dialogue/video-browser.js)、[`lib/dialogue/video-outings.js`](./lib/dialogue/video-outings.js) 与 [`lib/dialogue/video-page.js`](./lib/dialogue/video-page.js)，在工作台提供 B 站 / 抖音专用标签页视觉观看、可编辑公开评论草稿及显式授权下的低频自主浏览/回评（默认关闭，含额度、换号/验证暂停与防重投保护）。

### 稳定性修复、向量回填限速与配置/文案清理（R1–R8）
- 落地 8 项审查收尾修复（R1–R8）：拒记轮原日志与旧引用隔离、联系人删档/撤回出站清理、共享空间与工具上下文隔离、调度器单次闹钟防饿死、语音通话打断防陈旧回放、后台认知读取实时配置与 `/config` 补齐分组保存。
- 接线 `embedding.rebuildRatePerMin` 为 60 秒滑动窗口**仅存量回填限速**（实时新记忆队列不限速，`0` 为不限速），移除 3 项未接线且过时/高风险默认配置（`memory.compactionTriggerRatio`、`memory.compactionKeepTail`、`memory.retentionDays`），并全面更新工作台 Flash-1214 模型与学习面板文案。

## [0.3.0] - 2026-12-19

### DSH 0.3.0-rc.3 宿主兼容、权限门控与分类声明
- 适配 DSH `0.3.0-rc.3` 运行时与 React 19 经典 ES5 客户端；`engines.dsh` 与 `compatibility.dsh` 升级为带显式预发布分支的 `>=0.2.2-rc.1 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0`，并在 `package.json` / `dsh.plugin.json` 补齐 `category: "identity"`。
- 非只读诊断类 HTTP 路由通过 [`lib/host/gate.js`](./lib/host/gate.js) 强制执行 DSH WebServer Peer 鉴权门控；新增主人专属日常陪伴预设。

### Flash-1214 拟人化、群聊 G1–G6 生态控制与深学 H1–H5
- 升级默认全栈 Flash-1214 思考分层路由，补强群聊语境生态控制、节奏混排与深度学习流程。

### 陪伴溯源与隐私撤回（Track A + Track B / B-2）
- 实装作品作者归属校验、跨频道分工交接、30 天选择性时间遗忘与联系人遗忘全表事务清理。
- 补齐 12 项陪伴审计漏口修复（工作记忆有效窗、拒绝话题停问收敛、QQ 私聊断点隔离、只读心境衰减预览、共看会话过期清理与事件池休息保底等）。

### FBC-Loop 功能级仿生认知闭环与 Track A+ 接线
- **C1 可逆突触标记与逆向捕获**：[`lib/cognition/synaptic-tag.js`](./lib/cognition/synaptic-tag.js) 消费 6 维 OCC 显著性，支持精确分区正向打标、确定性关联桥与 PRP 逆向捕获账本（`memory_capture_ledger`），源原子失效/删除时同事务精确回滚。
- **C2 双锚点建构性 DMN 与睡眠心境闭环**：[`lib/life/dmn.js`](./lib/life/dmn.js) 接入重要度加权蓄能、2-hop 阻尼 PPR（[`graph.js`](./lib/memory/graph.js)）与只读日摘远锚兜底（[`rollups.js`](./lib/memory/rollups.js)）；`private_thoughts` 追加溯源列与读写双校验；修复睡眠巩固 `residualMoodPct` 持久化写回与 `tick.js` `affectEngine` 透传。
- **C3 / C4 伴侣 EVC 仲裁与五脑区脱敏遥测**：[`lib/cognition/evc-governor.js`](./lib/cognition/evc-governor.js) 复用 Beta-Bernoulli Bandit 更新骨架实现硬钳制跨轮结果信用；扩展 `SoulEventBus`、`GET /cognition/telemetry` 与工作台默认折叠的 SVG 五脑区状态环。
- **Track A+ 记忆与检索接线**：`store.js`、`temporal-forgetting.js`、`recall.js`、`open-loops.js` 与 `rollups.js` 全量接入事务级撤回、30 天捕获防误归档保护与 14 天衰减微加成（`<= +0.03`）。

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
