# 开源致谢与整合改进来源清单（CREDITS）

> **重要声明：`dsh-fish-core` 基于 [`dsh-fish-soul`](https://github.com/Britneycode/dsh-fish-soul)（MIT License）重构与演进。**

代码与数据的归属见 [第三方声明](THIRD_PARTY_NOTICES.md)。仅供参考的设计、独立安装的软件和模型仍按各自上游条款使用。

---

## 1. 核心基座与直接演进来源

| 项目名称 | 仓库 / 著者 | 许可证 | 本插件的整合与改进内容 |
| :--- | :--- | :--- | :--- |
| **`dsh-fish-soul`** *(核心来源)* | [Britneycode/dsh-fish-soul](https://github.com/Britneycode/dsh-fish-soul) | MIT | 继承其 DSH 伴侣人格挂载、单人物私有隔离、显式纠错、`ChatDigester` 后置消化、夜记、防污染与后台 `ctx.llm.stream` 容错调用契约；改进为 100% 字节静态前缀缓存、1★–5★ 记忆分级、四图边、拟人度自适应放行与「人格模式」工坊。 |

---

## 2. 生态记忆、梗词库与计费机制参考

| 项目名称 | 仓库 / 著者 | 许可证 | 本插件的整合与改进内容 |
| :--- | :--- | :--- | :--- |
| **`dsh-mnemon`** | [omdsh-dev/dsh-mnemon](https://github.com/omdsh-dev/dsh-mnemon) | MIT | 借鉴并融合 Tier 1 常驻工作记忆乐观锁 (`revision`)、Tier 2 Search-Then-Read 叙事笔记、Tier 3 关系与图谱四图边 (`temporal`/`entity`/`causal`/`semantic`) 及召回噪声裁剪策略。 |
| **`dsh-memewiki`** | [thawline/dsh-memewiki](https://github.com/thawline/dsh-memewiki) | MIT | 整合其 SQLite 梗百科检索能力与接梗引导模板；词库改为按需下载，不随 npm 包分发（原 MIT 许可声明完整保留于 `data/UPSTREAM-MEMEWIKI-LICENSE.txt`）。 |
| **`dsh-whale-widget`** | [MeteorNOX/DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget) | MIT | 参考对齐 DeepSeek API 2026 官方人民币峰谷单价（谷价 5 折含周末与法定节假日全天）及 DSH 宿主 `inputTokens` 与 `cacheReadTokens` 分离计量口径。 |
| **`dsh-feiyu-mood`** | [Yuuyuko-uu/dsh-feiyu-mood](https://github.com/Yuuyuko-uu/dsh-feiyu-mood) | [Yuuyuko-uu 插件许可 1.2](https://github.com/Yuuyuko-uu/dsh-feiyu-mood/blob/main/LICENSE)（非 MIT） | 仅参考三层情绪状态机思路，零代码复用；本插件自行实现动态上下文调节。 |
| **`@furongjun1999/dsh-memory`** | [FuRongJun-1999/dsh-memory](https://github.com/FuRongJun-1999/dsh-memory) | MIT | 参考 DSH 插件内存级 SQLite 持久层与中文关键词分段检索实践。 |

---

## 3. 协议适配、世界书与本地可选多模态工具

| 项目名称 | 来源 / 著者 | 许可证 | 用途与合规边界 |
| :--- | :--- | :--- | :--- |
| **SnowLuma (`v2.4.2`)** *(适配接口，不随仓分发)* | [TomyJan/SnowLuma](https://github.com/TomyJan/SnowLuma) | SnowLuma Source-Available Non-Commercial License v1.0 | 依据其许可第 3(d) 与第 5 条，公开仓库不随仓分发 SnowLuma 修改版源码或专有原生二进制，提供自包含补丁脚本（`lib/channels/snowluma-patches.js`），**仅供个人非商业自托管使用**。 |
| **SillyTavern World Info 规范** | SillyTavern 社区 | AGPL-3.0（仅兼容其 JSON 条目格式，无代码复用） | 兼容导入世界书条目格式（关键词 / `/regex/i` 沙箱定时匹配 / 作用域隔离 / 字符预算上限）。 |
| **llama.cpp & Qwen3-Embedding / BGE-M3** | ggerganov/llama.cpp · QwenLM · BAAI | MIT / Apache-2.0 | **完全可选**的本地 OpenAI 兼容 `/v1/embeddings` 推理支持，也可换用 Ollama 或远程 API 或零安装纯 BM25 模式。 |
| **ComfyUI / Qwen3-TTS / SenseVoiceSmall** | Comfy-Org · QwenLM · FunAudioLLM | GPL-3.0 / Apache-2.0 / MIT | **完全可选**的本地或局域网 HTTP 视觉生图与语音显存协同适配器（默认关闭，不绑定特定路径）。 |
| **`dsh-mood`** | [JMX-4869/dsh-mood](https://github.com/JMX-4869/dsh-mood) | MIT | 参考连续情绪漂移、越阈调节参数与绝不篡改他方静态人格段落原则。 |
| **`dsh-whale-memory`** | [ljm-233/dsh-whale-memory](https://github.com/ljm-233/dsh-whale-memory) | MIT | 参考事实有效期区间与冲突保留历史行思路。 |
| **`dsh-seed-of-memory`** | [ruiyuanyisu/dsh-seed-of-memory](https://github.com/ruiyuanyisu/dsh-seed-of-memory) | MIT | 参考信念/记忆置信度半衰期衰减与可解释取代链。 |
| **`mneme`** | [slow-stack/mneme](https://github.com/slow-stack/mneme) | MIT | 参考会话间隙的后台巩固（Rollup/Consolidation）机制。 |

---

## 4. 本地神经精排、开放语料与学术方法参考（v0.2.0）

| 项目 / 资源 | 来源 / 著者 | 许可证 | 用途与合规边界 |
| :--- | :--- | :--- | :--- |
| **`kurolace-reranker-tiny-zh-v1`** | [kurolace](https://huggingface.co/kurolace/kurolace-reranker-tiny-zh-v1) · ONNX Runtime | Apache-2.0 / MIT | **可选**本地 24MB INT8 ONNX 中文交叉编码器精排与假阳性拒答闸门（通过 `scripts/install-kurolace.mjs` 按需下载至用户目录，不随源码分发二进制）。 |
| **`LCCC` / `KdConv` / `NaturalConv`** | Tsinghua CoAI · Tencent AI Lab | MIT / Apache-2.0 / Open Research | 通过 `scripts/bootstrap-corpus-train.mjs` 按需拉取，经去方言、去剧场腔、去 AI 味及长度分布均衡清洗后用于首轮日常口语语感自举（语料不随仓打包）。 |
| **`SillyTavern` Character Card V3 / DualMem / PASB / Silicon Retention** | 开源社区与公开学术文献 | AGPL-3.0（仅兼容格式与研究思想，无代码复用） | 借鉴行为条件式角色卡设计、`persona_note` 主观记忆、反谄媚与注入写门控及“记忆非永久删除、按可信度自然淡出”认知架构。 |
