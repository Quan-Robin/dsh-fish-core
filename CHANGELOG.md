# 更新日志（Changelog）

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
