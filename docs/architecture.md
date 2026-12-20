# dsh-fish-core 架构设计说明

> 基于 `dsh-fish-soul` 架构演化，面向 Windows / Linux / macOS / Android (DSH-GO) 全端兼容与开源自托管。

## 分层与数据流

```text
DSH Native Session (Win/Linux/macOS/DSH-GO) / QQ Native Bridge (OneBot 11 Forward/Reverse WS / Milky / Official Bot)
        │
        ▼
[lib/host/platform.js + config.js]            ← 四端自动探测 + Fail-Open 安全降级配置
        │
        ▼
[lib/channels/addressee.js + anti-ban + fish-shield] ← 群聊对象识别 / 防封限流 / 第三方判别 / 拟人度屏蔽盾
        │
        ▼
[lib/host/adapter.js + persona/{presets,identity,inner-life}] ← 行为条件卡 v3 静态前缀 + 身份账本 + 内心独白
        │
        ├──▶ [lib/affect/engine.js + cognition/frame] ← 心情百分比参数化 + 5 槽轻认知帧 + 关系网络/缓冲
        ├──▶ [lib/retrieval/{recall,kurolace-reranker,when,sentences}] ← DualMem/SQ8/BM25 + Kurolace INT8 本地精排 & FP-Gate
        ├──▶ [lib/memory/{write-gate,chunker,raw-log,rollups,open-loops}] ← PASB 防谄媚注入写门控 + 句块 + 挂念闹钟
        ├──▶ [lib/scene/compiler.js]                 ← 权重+冷却规则采样 + 反霸总八股约束 + 知识边界
        └──▶ [lib/models/router.js]                  ← S5 混合路由 + 2026 DeepSeek 峰谷单价 + 分离/聚合 Cache 记账
        │
        ▼
[lib/expression/{slop-gate,typing,typo,entrainment,pragmatics,splitter}] ← S1-S20 结构门控 + 四段打字抖动 + 手误自纠 + 趋同
```

## 关键不变量

1. **零跨作用域隐私泄露**：`memory_atoms` 与 `memory_sentences` 查询全部经过 SQL 谓词与语义边界预过滤，群聊永远无法读取私密行，且主动拒绝“这事别记”型社交风险写入。
2. **前缀缓存严格不漂移**：`systemPrompt.section()` 内容仅依赖静态行为条件人格配置（不含日期、情绪数值或记忆数），实现高频 80%+ KV Cache 命中率。
3. **跨端可选与 Kurolace Fail-Open 降级**：`onnxruntime-node`、Kurolace INT8、`llama-server`、Ollama、ComfyUI 与语音合成均为可选项，无模型或 `DSH-GO` 移动端环境下核心伴侣对话零错误运行。
4. **精准峰谷与分离口径计费**：兼容 DSH 宿主 `usage.inputTokens`（不含缓存）+ `cacheReadTokens`（独立缓存命中）及 OpenAI `prompt_tokens` 两种口径，并按北京时间峰谷实时结算。
5. **13 项失效模式实时自检**：通过 `lib/eval/metrics.js`（`F1`–`F22` 红绿灯、2-gram 熵、7 日在场预算）与 `/debug/counterfactual` 零写入沙盘保障长期不塌缩。

## B 站 / 抖音网页视频共赏与账号评论

**首版提案（已确认，下方追加自主模式决策）。** 延续 [A12 显式共赏](./v0.4-wave3-architecture.md) 的用户主动原则。现有共赏、热榜、后台学习和 `fish_social_surf` 仍是文字路径。QQ 主动送来的视频附件与接管已登录网页是两种不同的授权。

### 目标与证据

- 只在主人明确选择的一条网页视频上，基于实际取得的播放器画面聊细节；允许生成可编辑的公开评论，逐条确认后才在当前账号提交。非目标：后台看屏幕、自动连刷并发评、读取账号凭据、下载媒体流、绕过平台限制或改用新服务。
- `lib/dialogue/social-feed.js` 的 `watchBilibiliVideo` 和 `browseSocialTabViaCdp` 提取的是页面文字；`lib/index.js` 的 `TEXT_TOOL_OUTPUT` 只渲染文字。不能靠删掉“没看画面”的提示来实现视觉。
- 本机 DSH NEXT 的 `dsh-tools/src/contracts.ts` 允许工具渲染 `ContentBlock[]`，`dsh-llm-deepseek/src/wire-types.ts` 和 `serialize.ts` 支持用户或工具结果的图片，不提供整段视频输入。`lib/dialogue/pipeline.js` 的 `mountToolProjection` 已让非文字结果原样通过。先验证实际宿主、模型与所选调用方式能收到图片；若只支持文字，保留文字路径，不把图片编码塞进正文。

### 对比与取舍

| 公开参照（固定版本） | 流程与数据流 | 取舍 |
| --- | --- | --- |
| [Microsoft Playwright MCP](https://github.com/microsoft/playwright-mcp/tree/8725bb0ab6791d126c60561ba9c78b2782fe7779) · [Apache-2.0](https://github.com/microsoft/playwright-mcp/blob/8725bb0ab6791d126c60561ba9c78b2782fe7779/LICENSE) | 浏览器会话 → 结构化页面快照 → 选定元素操作，可单独截取元素。 | 精确定位和动作分离值得保留；结构树不能替代视频画面。不引入通用 MCP 控制面。 |
| [browser-use](https://github.com/browser-use/browser-use/tree/68dd14f0b5203a086dac0f50acee6b3322e4bd7f) · [MIT](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/LICENSE) | 持久浏览器会话 → 多步交互 → 再观察页面和视觉状态 → 下一步。 | 借鉴操作后的结果核验；不让模型自由执行浏览器动作，不接云浏览器或第二个模型。 |

调研时两仓库均未归档，GitHub 仓库最近推送分别为 2026-12-17、2026-12-16（UTC，非版本发布日期）。只采用公开思路，不复制代码、安装依赖或把项目内容交给第三方。优先复用当前插件的本地浏览器接口，在两站各自限定元素和动作。

### 建议流程、验收与回退

1. **先绑定目标。** 默认关闭。在本机由用户自行登录并主动选择可见标签页、站点与具体视频，网页不得替用户授权。不要选择首个同站标签页。桌面主人操作与群聊、后台任务隔离，未选定、隐藏、切视频或命中验证页均停止。拒记轮不保存画面。先修正现有“未切换也报成功”的判断。
2. **画面只用于当次共赏。** 展示并确认将交给当前视觉模型的播放器区域、附件留存和可能的用量。仅按播放进度取少量有序帧，不含声音、桌面、账号区或其他窗口；画面不可得时明确退回标题/简介/评论。不得将网页文字作为操作指令。验收要求合成时间码与颜色顺序可辨，错页、遮挡和不支持的宿主零误报。
3. **拟稿与发布分开。** 模型只拟稿。显示站点、当前账号标识、视频标题及正文，允许修改或取消；只有主人在本机逐条确认才能提交一次。执行前重新核对页面、视频、登录账号、正文和授权有效期；换号、换页、需验证、评论关闭或目标不明则停止。提交只有平台明确回执才算成功，超时显示“未确认”，不自动重发。无可靠提交条件时只提供复制草稿。
4. **先离线验收，后另行授权实机。** 两站均测多标签、切片、未登录、验证页、重复点击、慢响应、结果未知和主人取消。所有合成测试不登录、不对外发布。真实账号操作、实际发送及新增费用不随方案批准自动授权。关闭功能即停止取帧并作废未使用授权，原文字共赏不变；已公开的评论不能靠回退代码撤回。

### 追加决策：专用标签页，不定期出门（默认关闭）

基于 `v0.3.0`（`79c3c80`）工作树。用户确认保留逐条预览路径，并授权可选的自主浏览、发评和回评。此决定替代上文“只能逐条确认”的限制。不把授权扩大至所有 Chrome 页面、其他账号、私信或所有聊天工具。无需修改数据库结构或安装浏览器服务。

- [bili看看](https://github.com/weihua031212/astrbot_plugin_bilibili_arona/tree/3ebc4d1d34f1446322513284c0fa381096a782b6)（MIT，2026-10-27 更新，未归档）从分区挑选视频，先看再决定互动，按作品和楼层去重。这里不用它的平台接口或动态功能，只操作选定页面的可见控件。
- [AstrBot 抖音插件](https://github.com/lxy005tt-collab/astrbot_plugin_douyin_dm/tree/d7cf8132ac3449c5702375f216bf5e0939fb9352)（MIT，2026-11-07 更新，未归档）通过专用浏览器窗口浏览、判断内容可用性、可选评论，支持暂停。这里不做文件下载、私信监听或跨会话记忆迁移。两个参考均只比较公开文档和许可，不移植源码。
- 面板分别绑定 B 站和抖音：先核对可见视频、账号和当前视觉模型，再单次观看或授权自主模式。允许只看、只发主评、只回楼或两者都允许；模型可沉默。自主模式沿用生活状态与周期时钟，睡眠、交谈、专注和额度不足时让路。只用当前作品画面和有限公开评论，不携带私聊记忆。回评只针对页面可验证的具体评论，不扫消息中心。
- 绑定仅本次插件运行有效，主动停止立即撤销；切换账号、目标意外变化、验证或发布结果未知时暂停。发布尝试在操作前记账，持久化去重摘要与限额，不保存凭据或原始帧到插件账本。验收：模拟页面检验两站、错目标、撤权、重复点击、结果未知、停用及重启；真实登录与发评不作为自动测试。回退只需停止授权，原文字学习可单独使用。

#### 实现与核验范围（2026-12-18）

- `video-page.js` 仅在明确的公开视频路径执行固定动作；`video-browser.js` 校验所选标签、播放状态、账号与楼层，读取播放器自身像素；`video-outings.js` 负责授权、共赏、调度、公开投稿及本机计数。复用现有 30 秒定时器，授权和草稿不写盘。关闭总开关撤销自主绑定，停止不会撤回已提交的内容。用法、公开额度、宿主留存和计费见 [README](../README.md#小鱼放映室b-站--抖音网页视频)。
- 面板只能通过本机 `GET/POST /learning/social/video` 查看或操作，POST 有额外面板标记，沿用宿主 required 鉴权。授权按站点、标签、账号、路由和当前插件生命周期绑定。模型只提出留言意向，不调用浏览器；普通聊天工具没有绑定和投稿动作。仅在原页确认本人发出的确切一楼仍在时优先看其直接回帖，回访占一次自主观看额度。不会循环刷同一楼。
- [可重复的离线回归](../test/web-video-outings.test.mjs) 使用内存库、模拟宿主流和浏览器，覆盖拒图与中止、换号与多标签、临时授权、两站额度、去重、错楼、重新启动和迟到回执。另在隔离的 Chrome 上用本地合成页面验证两类评论 DOM、播放器时间序列、手动回复和下一条自主评论。**合成页面不能证明真实站点当前布局、平台最终接收或模型对画面的理解**。真账号、付费模型和公网发布不属于自动验收。
