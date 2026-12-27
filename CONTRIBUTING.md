# 参与开发

先用小范围、可复现的用例说明问题。安全问题按 [SECURITY.md](SECURITY.md) 私下报告，不要提交真实聊天、用户数据库、浏览器资料、模型权重或密钥。

## 本地验证

需要 Node.js **22.13+**（建议 24）与 npm。克隆后进入仓库根目录即可；基础测试仅使用 Node 内置模块，宿主和 ONNX 依赖均为可选项，无须登录平台或下载完整词库。

```sh
npm test
node --test test/v27-packaging-hygiene-and-voice-worklet.test.mjs
node scripts/install-memewiki.mjs --check
node scripts/install-kurolace.mjs --check
npm pack --dry-run --json
```

- `npm test` 执行所有 `test/*.test.mjs`。部分集成测试需要在本机环回地址监听临时端口。需要公开词义的测试在临时目录构造 SQLite 夹具，不会把词库写回仓库。单跑旧的激活或学习来源套件时也要预载夹具，例如：

  ```sh
  node --import ./test/v27-packaging-hygiene-and-voice-worklet.test.mjs --test test/learning-provenance.test.mjs test/plugin-activation.test.mjs
  ```

- 真机精排可选：开发环境安装 `onnxruntime-node`，再按 [README](README.md) 下载匹配权重。没有权重时该项会明确跳过；有权重但运行库不匹配应排查，不要改成跳过。视频实测另需支持 `fd` 的 FFmpeg / FFprobe。
- 打包看压缩后的 `size`（不是 `unpackedSize`），应小于 **2,500,000 字节**，且不含 `data/memes.db`、本机配置或临时文件。保留 PNG 商店图标、授权声明与可选安装脚本。
- 需要操作真实宿主时先备份，另设空的 `FISH_CORE_DATA_DIR`，使用独立测试配置。不要让自动化用例实际发消息、发表评论或请求付费模型。

## 提交变更

1. 从最新 `main` 分出主题分支。跨模块、存储格式、账号权限或依赖变动先开议题，说明影响、兼容与回退方式。
2. 保持补丁聚焦。修复附失败复现与回归测试；界面变动附脱敏的桌面和窄屏对照。新增素材或外部参考要说明来源、许可与复用范围，并同步 [致谢](CREDITS.md) 和 [第三方声明](THIRD_PARTY_NOTICES.md)。
3. 提 PR 前运行相关测试、`npm test`、`git diff --check` 和打包预检。PR 写明动机、行为变化、测试环境、失败或跳过项和未验证的真实服务。CI 在 Linux、Windows、macOS 上分别检查 Node 22 和 24。
4. 不附发布包，不顺手升级版本或发布。提交的原创贡献须可按本项目 [MIT 许可](LICENSE) 分发。
