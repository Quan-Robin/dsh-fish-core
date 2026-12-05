# dsh-fish-core 架构设计说明

> 基于 `dsh-fish-soul` 架构演化，面向 Windows / Linux / macOS / Android (DSH-GO) 全端兼容与开源自托管。

## 分层与数据流

```text
DSH Native Session (Win/Linux/macOS/DSH-GO) / QQ (SnowLuma or Remote OneBot 11)
        │
        ▼
[lib/host/platform.js + config.js]           ← 四端自动探测 (Win/Linux/macOS/Android DSH-GO) + 可选向量/媒体开关
        │
        ▼
[lib/channels/anti-ban.js + fish-shield.js]  ← 防封限流熔断 / 拟人度放行 / 按群自定义第三方判别助手联动 / 群插话节奏控制
        │
        ▼
[lib/host/adapter.js + lib/persona/presets.js] ← 静态鲸鱼娘/自定义人格 section + 人格创作模式动态向导 + 双轨预压缩
        │
        ├──▶ [lib/affect/engine.js]          ← 三层情绪动力学 + 危机硬旁路
        ├──▶ [lib/retrieval/recall.js]       ← SQL 隐私预过滤 + BM25 + 1★-5★ 分级 + 四图边 + 可选向量 (Fail-Open)
        ├──▶ [lib/scene/compiler.js]         ← SceneFrame + 36 规则采样 + 防霸总八股约束
        └──▶ [lib/models/router.js]          ← S5 混合路由 + 2026 DeepSeek 峰谷单价 + 真实分离/聚合 Cache 记账
        │
        ▼
[lib/expression/slop-gate.js + splitter.js]  ← S1-S13 结构化去AI味与防近义词改写绕过 + 气泡切分
```

## 关键不变量

1. **零跨作用域隐私泄露**：`memory_atoms` 查询全部经过 SQL 谓词预过滤，群聊 / 共享路径永远无法读取 `scope = 'private'` 行。
2. **前缀缓存严格不漂移**：`systemPrompt.section()` 内容仅依赖静态人格配置，不嵌入时间、情绪值或记忆条数；对话内「人格模式」通过 `dynamicContext` 临时注入。
3. **跨端可选降级（Graceful Degradation）**：本地 `llama-server`、Ollama、ComfyUI 与语音合成均设为可选，无模型或移动端 `DSH-GO` 环境下核心伴侣对话与四图边记忆零错误运行。
4. **精准峰谷与分离口径计费**：兼容 DSH 宿主 `usage.inputTokens`（不含缓存）+ `cacheReadTokens`（独立缓存命中）及 OpenAI `prompt_tokens` 两种口径，并按北京时间峰谷实时结算。
