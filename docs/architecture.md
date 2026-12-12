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
