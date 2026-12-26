# dsh-fish-core · 小鱼伴侣内核

把 DSH 里的一段对话变成可以接着聊的日常。小鱼会记住你愿意留下的事，你也能在面板里查记忆、改称呼、纠正误会。**只想聊天，不用接 QQ、开麦、登录视频网站或下载模型。**

```sh
dsh plugin --profile web add dsh-fish-core
```

适用于已配置对话模型的 DeepSeek Harness（DSH）。需要 Node.js 22.13+，推荐 24；宿主版本范围见 [package.json](package.json)。命令安装到 `web` 配置，请在同一配置中打开 DSH。

## 装完后 3 步开聊

1. **确认插件已加载。** 重启使用 `web` 配置的 DSH，打开插件面板，找到「小鱼伴侣内核」。找不到时先检查安装和启动用的 profile 是否一致。
2. **新建一段对话。** 在预设里选「小鱼陪伴 · 日常对话」。只在你自己的私聊里使用「小鱼陪伴 · 主人专属」，它可按设置开放更多宿主工具。
3. **从一件小事开始。** 试试「以后叫我小橘吧，今天第一次把面包烤成功了」。聊过几轮后，在人物或记忆面板核对称呼和记录。后台整理需要时间，记错了可以直接纠正或在面板编辑。

> [!IMPORTANT]
> **先认准包名。** `dsh-fish-core` 是独立的长线陪伴插件，不是 `dsh.fish` / `dsh-fish` 的升级包，也不要求安装它们。不要让多个伴侣插件同时接管同一会话。
>
> **陪伴会话有排他边界。** 为避免串人设、重复记忆和工具提示挤占对话，小鱼主动剥离 `mnemon`、`hindsight`、`dsh-memory` 等第三方记忆、技能以及 `mcp:` 等外部注入内容。这不是卸载其他插件，也不会搬运其历史库。要使用完整编程工具或这些技能，请另开普通 DSH 会话。

![小鱼总览：状态、用量和记忆概况](assets/screenshots/overview-dark.png)

### 选一档适合自己的节奏

**三档模式随 v0.3.3 Wave 1 合入，新装默认是安静的 Core。** 如果你安装的仍是 v0.3.2，不会看到这项切换，请分别核对学习、生活与浏览器读取设置；升级后也请复查已有的显式授权。

| 模式 | 适合谁 | 后台做什么 |
| --- | --- | --- |
| **Core** | 只想开口时有人回应 | 以对话和记忆为主；新装不主动开启生活时钟、深度复盘或定时浏览。 |
| **Living** | 想让她有自己的作息 | 可按设置加入生活节律、陪伴状态、日记和复盘；网页学习另行开启。 |
| **Lab** | 愿意逐项试验高级功能 | 可按设置启用更多后台学习和媒体联动。切换档位不代表同意公开发言。 |

<details>
<summary>看看人物关系和贴纸管理</summary>

人物面板可以核对称呼、关系和记忆。私聊与群聊的对象请分开管理。

![人物与关系面板](assets/screenshots/relations-panel.png)

内置 10 张鲸鱼娘贴纸。可以调整标签、自动发送频率，或导入自己的表情包。

![贴纸列表、触发和标签设置](assets/screenshots/stickers-panel.png)

截图仅示意界面；词库数量和已开启的能力取决于本机设置。

</details>

## 风控、隐私、局域网 HTTPS 与合规免责说明

| 开启前 | 需要知道的事 |
| --- | --- |
| QQ | 非官方协议可能违反平台条款，带来验证、限流、禁言甚至**冻结账号**的风险。优先考虑官方 Bot；仅接入你有权管理的账号与群。防重复和限速不能保证账号安全。 |
| 群聊学习 | 允许学习后，插件可在本地记录消息、发言与用词统计、称呼、群内表达和记忆；部分风格可按设置带入私聊。后台提炼可能调用模型。先告知参与者并取得必要同意，不适合学习的群请屏蔽或关闭学习。 |
| 模型、附件与备份 | 本地保存不代表全程离线。对话片段、图片、声音或视频静帧可能交给配置的模型、语音服务和 DSH 附件服务，可能计费。删除本地联系人不等于删除群资料、平台历史、备份或服务方副本。 |
| B 站 / 抖音 | 自动发评、回评使用**你登录的身份**，可能触发平台风控或发出不合适的内容。建议先只看、再逐条预览；独立授权后才允许自主公开提交。停止授权不会撤回已发布的内容。 |
| 局域网连麦 | 浏览器通常禁止 `http://192.168.x.x` 等非安全上下文使用麦克风。请用受信证书和带访问控制的 **HTTPS 反代**（如 Caddy / Tailscale Serve）访问 DSH，或在本机用 `localhost`。不要反代 Chrome 调试端口。无需开麦也能用下方文字试测框。 |

本项目不是 QQ、B 站或抖音的官方客户端。请遵守当地法律、平台规则和所用模型、素材的许可，核对授权范围与费用。角色的生活与情绪属于模拟，不表示真实经历；回复、记忆和送达结果都可能有误。软件按 [MIT 许可](LICENSE) 原样提供，不承诺免风控或不间断服务。

## 按需开启的功能

### 梗百科与本地模型

在**插件包所在目录**或源码根目录运行。数据目录优先取 `FISH_CORE_DATA_DIR`，否则使用 `$DSH_HOME/fish-core`（默认 `~/.dsh/fish-core`）。请让终端和运行 DSH 的账号使用同一数据目录。

```sh
# 只检查，不下载、不切换配置
node scripts/install-memewiki.mjs --check
node scripts/install-kurolace.mjs --check
node scripts/install-embedding.mjs --check

# 可选：公开梗百科，约 17.7 MB；也可改用下方的镜像命令
npm run setup:memewiki
# node scripts/install-memewiki.mjs --download --mirror jsdelivr
```

词库不随 npm 包安装。没有词库时，公共查梗、编辑和同步不可用，但你单独教给小鱼的词仍保存在主库。查找顺序：指定路径 → `<dataDir>/data/memes.db` → 源码开发副本 → 本机桌面版 `dsh-memewiki`。本地修改过的词库与快照不同是正常的；安装脚本不会直接覆盖它。

<details>
<summary>可选：改善记忆排序或切换向量检索</summary>

```sh
# 中文精排约 24 MB，需另装兼容的 onnxruntime-node
node scripts/install-kurolace.mjs --download --mirror hf-mirror

# 以下三种向量配置任选其一，命令会写入当前插件配置
node scripts/install-embedding.mjs --mode bm25
node scripts/install-embedding.mjs --mode ollama --model bge-m3
node scripts/install-embedding.mjs --mode local-llama --model qwen3 --download
```

轻量检索不需要额外进程。Ollama 需先准备好模型；最后一项需要本机 `llama-server`，可将 `qwen3` 换成 `bge-m3`，各约 0.64 GB。也可通过设置接入兼容的远程向量接口，注意数据去向。Kurolace 可选 `hf` 或 `hf-mirror`；词库可选 `github`、`jsdelivr` 或兼容 GitHub Raw 路径的 HTTPS 镜像根地址。

三个下载器使用固定提交和 SHA-256。临时文件只有通过校验才会替换目标；失败请核对来源，不要照抄报错中的实际摘要。仅在你已从可信渠道独立核实摘要时，才用 `--expected-sha256` 指定 64 位十六进制值。Kurolace 的该参数只用于 ONNX，词表另用 `--expected-vocab-sha256`。`--check` 和 `--download` 分开执行。

</details>

### QQ 与语音

在「QQ 通道」选择官方 Bot、OneBot 11 正向 / 反向 WebSocket 或 Milky，按所选桥接服务填写地址和授权信息。先确认连接、允许的群与接话条件，再在测试会话中验证。不要在公开问题中粘贴令牌。插件不内置或托管 SnowLuma。

打开「实时语音通话舱」，先用文字试测，再连接麦克风。语音转写和朗读依赖已配置的服务。遇到浏览器权限错误，请先看上面的 HTTPS 说明；点「挂断麦克风」停止采集。

<details>
<summary>QQ 发来的视频为什么只能看见文字？</summary>

- 私聊直接发视频；群聊在同一条消息中 @ 小鱼，或由发送人引用自己的视频再 @ 小鱼（桥接端需支持 `get_msg`）。旁听、转发和普通网页链接不会自动取画面。
- 宿主 PATH 要有支持 `fd` 输入的 `ffmpeg` 与 `ffprobe`。只处理受支持的 MP4/MOV 或 WebM/Matroska，限 20 MiB、0.1–180 秒、约 4K 以内。不读取消息指定的本地路径。
- 只取最多 3 张无声静帧，与图片共用预算。拒记轮、无解码器、视觉模型或宿主不接收附件时，不能按视频画面作答。可检查 `GET /status` 的 `qq.diagnostics.recent`：`decoder_unavailable` 检查解码器，`no_source` 检查桥接端。帧数不等于宿主已接收。

</details>

### 小鱼放映室：B 站 / 抖音网页视频

> [!CAUTION]
> **高危：Chrome 的 `--remote-debugging-port=9222` 可以控制浏览器。严禁给日常登录网银、邮箱或主号的浏览器直接开 9222。** 必须使用独立的 `--user-data-dir`，只监听本机回环，不转发端口，也不要在专用窗口里登录无关账号。仅需要日常聊天时不要启动它。

Windows PowerShell（标准安装位置，独立资料目录）：

```powershell
$chrome = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
$profileDir = Join-Path $env:LOCALAPPDATA 'DSH-Fish\Chrome-Video-Only'
& $chrome "--user-data-dir=$profileDir" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --no-first-run
```

1. 在专用窗口打开 B 站视频详情或抖音视频 / 推荐页，保持播放器可见。需要互动时自行登录专用账号并展开评论。进入 **QQ 通道 → 视频学习 → 小鱼放映室**，此功能不要求 QQ 在线。
2. 允许「Chrome 标签页读取」，点「选择视频页」，每站最多一页。核对账号与模型后，选「一起看这条」。想留言时可先检查、修改或放弃 10 分钟有效的草稿。没有识别到登录账号时只看不发。
3. 「定时自动冲浪」与公开发言分开授权。可仅选「让小鱼自己看」；如勾选自主发评或回评并确认「授权自主浏览和发言」，之后**不再逐条确认**。点「停止并解绑」终止后续动作，重启后需重新授权。用完关闭专用浏览器。

<details>
<summary>自动互动频率、模型看到了什么、如何处理回执不明</summary>

本机时间 08:00–23:00，首次约 3–15 分钟，之后约 35–110 分钟一次，聊天、睡眠和专注时推迟。两站合计每日最多 8 次自主视觉请求尝试、3 次公开提交尝试（含手动提交及回执不明）。每轮模型可见标题、播放器 1–3 张无声静帧和至多 8 条公开评论；回访可附上先前那条公开留言，不扫私信或通知中心。不能读取受保护的播放器时不会通过下载原片或截桌面代替。

切换账号、手动换片、平台要求验证或提交结果不明时会暂停。回执说明原页出现了对应文字，并不代表平台审核通过。**先去原页核对，切勿直接重发。**

</details>

## 贡献与许可

[贡献与本地测试](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [架构与设计取舍](docs/architecture.md) · [更新记录](CHANGELOG.md)

本项目基于 [dsh-fish-soul](https://github.com/Britneycode/dsh-fish-soul) 演进，代码采用 [MIT](LICENSE)。第三方软件、模型和可选词库另有来源与使用条件，见 [第三方声明](THIRD_PARTY_NOTICES.md) 和 [致谢](CREDITS.md)。
