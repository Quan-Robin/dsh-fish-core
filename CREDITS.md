# 开源致谢与整合改进来源清单（CREDITS）

> **重要声明：`dsh-fish-core` 基于 [`dsh-fish-soul`](https://github.com/Britneycode/dsh-fish-soul)（MIT License）重构与演进。**

本插件在开发过程中整合、借鉴并改进了以下优秀社区插件与开源项目（均完整遵循各自原许可协议）：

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
| **`dsh-memewiki`** | [thawline/dsh-memewiki](https://github.com/thawline/dsh-memewiki) | MIT | 内置整合其 SQLite 梗百科检索能力与串子/接梗引导模板（原 MIT 许可声明完整保留于 `data/UPSTREAM-MEMEWIKI-LICENSE.txt`）。 |
| **`dsh-whale-widget`** | [MeteorNOX/DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget) | MIT | 参考对齐 DeepSeek API 2026 官方人民币峰谷单价（谷价 5 折含周末与法定节假日全天）及 DSH 宿主 `inputTokens` 与 `cacheReadTokens` 分离计量口径。 |
| **`dsh-feiyu-mood`** | [Yuuyuko-uu/dsh-feiyu-mood](https://github.com/Yuuyuko-uu/dsh-feiyu-mood) | See Upstream License | 参考其三层情绪状态机思路，并收敛为仅在动态上下文注入克制的行为调节指令（不向静态前缀泄露浮点情绪数值）。 |
| **`@furongjun1999/dsh-memory`** | [FuRongJun-1999/dsh-memory](https://github.com/FuRongJun-1999/dsh-memory) | MIT | 参考 DSH 插件内存级 SQLite 持久层与中文关键词分段检索实践。 |

---

## 3. 协议适配、世界书与本地可选多模态工具

| 项目名称 | 来源 / 著者 | 许可证 | 用途与合规边界 |
| :--- | :--- | :--- | :--- |
| **SnowLuma (`v2.4.2`)** *(适配接口，不随仓分发)* | [TomyJan/SnowLuma](https://github.com/TomyJan/SnowLuma) | SnowLuma Source-Available Non-Commercial License v1.0 | 依据其许可第 3(d) 与第 5 条，公开仓库不随仓分发 SnowLuma 修改版源码或专有原生二进制，仅开源自包含补丁脚本（`lib/channels/snowluma-patches.js`）与本地按需拉取构建脚本（`scripts/build-embedded-snowluma.mjs`），**仅供个人非商业自托管使用**。 |
| **SillyTavern World Info 规范** | SillyTavern 社区 | AGPL-3.0（仅兼容其 JSON 条目格式，无代码复用） | 兼容导入世界书条目格式（关键词 / `/regex/i` 沙箱定时匹配 / 作用域隔离 / 字符预算上限）。 |
| **llama.cpp & Qwen3-Embedding / BGE-M3** | ggerganov/llama.cpp · QwenLM · BAAI | MIT / Apache-2.0 | **完全可选**的本地 OpenAI 兼容 `/v1/embeddings` 推理支持，也可换用 Ollama 或远程 API 或零安装纯 BM25 模式。 |
| **ComfyUI / Qwen3-TTS / SenseVoiceSmall** | Comfy-Org · QwenLM · FunAudioLLM | GPL-3.0 / Apache-2.0 / MIT | **完全可选**的本地或局域网 HTTP 视觉生图与语音显存协同适配器（默认关闭，不绑定特定路径）。 |
| **DSH / DSH-GO** | DeepSeek Harness 生态 | — | 支持桌面端 Win/Linux/macOS 及移动端 Android `DSH-GO` 运行环境自动识别与能力降级。 |
