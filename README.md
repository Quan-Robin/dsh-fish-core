# dsh-fish-core

![DSH Plugin](https://img.shields.io/badge/DSH-Plugin-0ea5e9) ![License: MIT](https://img.shields.io/badge/License-MIT-green) ![Node >=22.13](https://img.shields.io/badge/Node-%3E%3D22.13-339933) ![Zero Runtime Deps](https://img.shields.io/badge/Runtime_Deps-0-blue) ![SQLite Local-First](https://img.shields.io/badge/SQLite-Local--First-003B57) ![OneBot v11](https://img.shields.io/badge/QQ-OneBot_v11-12B7F5)

> **重要声明：本插件基于 [`dsh-fish-soul`](https://github.com/Britneycode/dsh-fish-soul)（MIT License）架构思想重构并持续演进。**
>
> 关于所有被整合、参考与改进的社区插件与开源项目来源、许可协议与边界声明，请完整查阅 [CREDITS.md](./CREDITS.md)。

面向 **DeepSeek Harness (`DSH Next` / `DSH Core 0.2.2-rc.5` / `DSH-GO` Android)** 的开源持久化伴侣人格与三层记忆核心插件：零 npm 运行时依赖、前缀缓存零损耗、1★–5★ 语义记忆分级与四图边、S5 混合模型路由、精准 DeepSeek 峰谷计费、默认「鲸鱼娘」人设与「人格模式」创作工坊、QQ 群防污染与多模态可选扩展。

---

## 核心特性

1. **内置默认「鲸鱼娘」人格 +「人格模式」创作工坊**
   - 开箱即内置原创、无任何个人隐私的深海鲸鱼娘「小鱼」人设（[lib/persona/presets.js](./lib/persona/presets.js)）。
   - 提供 Web 工作台「✨ 人格模式工坊」与伴侣工具 `fish_persona_studio`：内置创作向导提示词、4 套精选模板、宿主 LLM 一键精修（离线也可规则合成）、JSON 导入/导出，以及**对话内人格共创模式**开关，轻松打造属于你自己的鱼。
2. **精准今日花费与 KV 缓存命中统计**
   - 对齐 DSH 宿主真实 `usage`（`inputTokens` 为未命中缓存输入，独立平级 `cacheReadTokens`，总输入 = `inputTokens + cacheReadTokens + cacheWriteTokens`）与 OpenAI 原生 `prompt_tokens` 双口径。
   - 按 2026 DeepSeek 官方北京时间峰谷时段（工作日 `09:00–12:00` / `14:00–18:00` 峰价，夜间、周末及中国法定节假日全天 5 折谷价）与 `deepseek-flash` / `deepseek-v4-pro` 真实单价入账，并完整监听 `session/event` 对话消费。
3. **1★–5★ 分层记忆、四图边与工作记忆人物快编**
   - 统一 5 档记忆重要度分级（`1★ 轻印象` → `5★ 核心边界`），支持按星级筛选、批量设档与存量重评校准。
   - Tier 1 常驻工作记忆支持按私聊人物 / 群友 / 群空间胶囊快选，并支持**就地快速新建人物与修改称呼、QQ 号、别称、简介和关系阶段**。
   - 时序 / 实体 / 因果 / 语义**四图边**关联 + `0.86` 实时语义去重 + 关系预抢占中文双轨压缩。
4. **Windows / Linux / macOS / Android (DSH-GO) 四端适配 + 向量模型可选**
   - 零 npm 运行时依赖（仅使用 Node `>=22.13` 内置 `node:sqlite`、`fetch`、`WebSocket`、`Intl.Segmenter`）。
   - **本地向量模型完全可选**：不安装任何向量模型或运行在手机端 `DSH-GO` 时，自动 Fail-Open 使用**纯 BM25 + Cue + 实体 + 四图边**零依赖召回。可选支持本地 `llama-server`（18082）、本地 Ollama（11434）或远程 OpenAI 兼容 Embedding API。
5. **QQ 通道、群学习与「其他鱼」防污染盾**
   - 拟人度优先的多维识鱼与防污染盾（`shielded` / `humanlike_ai` / `whitelist` / `suspected` / `ai_candidate` / `normal` 严格互斥分桶）、**按群自定义第三方 AI 判别助手联动**（无任何硬编码特定群机器人）、群学习历史积压自动追平、15–60 分钟随机群偶发插话控制器与防封限流熔断。
   - 对话默认启用 `reasoningEffort: 'high'` 思考链打草稿再开口，避免把内部思路直接发进 QQ（后台提炼与插话决策保持非思考以降低耗时与成本）。
6. **硬件自扫描 + 国内源一键安装提示词**
   - 生图（ComfyUI 8188）与语音（TTS 9881 / STT 9882）页自动扫描本机 CPU/内存/显卡显存与加速后端，各自生成填入本机实测参数且**强制优先国内镜像源**（ModelScope 魔搭、HF-Mirror、清华/阿里云 PyPI、南京大学 PyTorch 镜像）的 DSH 自动安装提示词，支持一键复制给 DSH 自动部署。

---

## 四端支持矩阵与安装指引

| 平台 | 运行模式 | 向量检索建议 | QQ / 媒体边车 |
| :--- | :--- | :--- | :--- |
| **Windows** | DSH Desktop / CLI | **可选**：纯 BM25 / 本地 `llama-server.exe` (18082) / Ollama | 支持内嵌 SnowLuma 原生组件、本地 ComfyUI (8188) 与语音 (9881) |
| **Linux** | DSH Server / Desktop | **可选**：纯 BM25 / 系统 `llama-server` / Ollama / 远程 API | 支持内嵌 SnowLuma（需对应 `.so`）或远程 OneBot WS |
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

## QQ OneBot 11 边车说明（SnowLuma 合规边界）

> 依据上游 [SnowLuma](https://github.com/TomyJan/SnowLuma) 的许可协议第 3(d) 与第 5 条（限制未经书面许可公开再分发修改版源码与专有原生二进制），本公开仓库**不包含** `vendor/snowluma/` 源码或原生组件，仅提供本插件原创的 8 项补丁脚本（[`lib/channels/snowluma-patches.js`](./lib/channels/snowluma-patches.js)）。
>
> - **方式一（自部署补丁）**：个人非商业自托管用户在本地执行下方脚本即可自动拉取官方上游 SnowLuma、在本地私下应用补丁并编译：
>   ```bash
>   node scripts/build-embedded-snowluma.mjs
>   ```
> - **方式二（连接现有 OneBot 11 网关）**：直接在插件设置页填入你自己的正向 OneBot WebSocket 地址（例如 `ws://127.0.0.1:3001`）与令牌即可使用。

## 测试与验证

```bash
# 运行全部单元测试与集成测试
node --test test/*.test.mjs

# 运行离线基准回放评测（64 组夹具）
node eval/replay.mjs

# 检查本地（若已拉取）SnowLuma 8 项源码补丁状态
node scripts/build-embedded-snowluma.mjs --check-only
```

---

## 致谢与许可

- 核心基础来源：**[`dsh-fish-soul`](https://github.com/Britneycode/dsh-fish-soul)**（MIT License）—— 本插件脱胎自其持久化伴侣与生活流架构。
- 全部整合/参考项目清单见 [CREDITS.md](./CREDITS.md)。
- 插件本体代码采用 [MIT License](./LICENSE) 开源；如你在本地按需拉取了第三方 `SnowLuma`（仅供个人非商业自托管），请严格遵守其原始 LICENSE 与 EULA。
