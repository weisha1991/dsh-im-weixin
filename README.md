# dsh-im-weixin

简体中文 | [English](README.en.md)

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/ecosystem-DeepSeek%20Harness-2563eb" alt="DeepSeek Harness 插件"></a>
  <a href="https://deepseek-harness.github.io/deepseek-harness/"><img src="https://img.shields.io/badge/docs-deepseek--harness-0ea5e9" alt="dsh 文档"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-339933" alt="Node.js >=22">
  <img src="https://img.shields.io/badge/dsh-0.3.0--rc.2-orange" alt="dsh 0.3.0-rc.2">
</p>

<p align="center">
  <img src="docs/assets/banner.png" alt="dsh-im-weixin — 面向 DeepSeek Harness 的微信 IM 平台插件" width="100%">
</p>

面向 **DeepSeek Harness（dsh 0.3.x）** 的微信（Weixin iLink）IM 平台插件。

它将微信私聊变成一个 dsh IM 机器人：

- 微信 iLink 扫码登录（与 ZCode 相同的接口：`/ilink/bot/get_bot_qrcode?bot_type=3` + `/get_qrcode_status`）
- 长轮询 `/ilink/bot/getupdates`，持久化游标，并带跨进程轮询锁
- 通过 `/ilink/bot/sendmessage` 发送文本回复（支持 context token，CRLF 规范化）
- 出站图片：`getuploadurl` → AES-128-ECB 加密上传 CDN → `sendmessage` 的 `image_item`
- 入站文本以及图片 / 文件 / 音频 / 视频附件元数据（AES-128-ECB CDN 解密）
- 对齐 ZCode 的命令与体验扩展：`/workspace`、`/model`、`/thoughtlevel`、`/reply`、`/cancel`，最终轮输出渲染器，审批与用户提问桥接
- 仅支持私聊（群聊 / 房间消息会被丢弃）

基于 dsh 原生实验性 IM 栈（`@deepseek-ai/dsh-im-bundle`、`dsh-im-connector`、Satori `im-core`）构建。

与腾讯无关。微信 iLink 机器人协议依据 ZCode 中观察到的行为实现，可能发生变化。

## DeepSeek Harness（dsh）生态

本项目是一个 **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）插件 / bundle**。
[dsh](https://deepseek-harness.github.io/deepseek-harness/) 是 DeepSeek AI 开源的 agent harness，基于 everything-is-a-plugin 架构，由 [Cordis](https://github.com/cordiverse/cordis) 驱动。安装并运行 dsh：

```bash
npx @deepseek-ai/dsh web
```

`dsh-im-weixin` 接入以下 dsh 扩展点：

- **dsh IM bundle**：`@deepseek-ai/dsh-im-bundle` 提供实验性 IM host，`@deepseek-ai/dsh-im-connector`
  提供平台注册 / 机器人记录 / dispatch，Satori（`@deepseek-ai/cordis-plugin-im-core`）提供适配器 API。
- **dsh IM 服务与钩子**：`ctx.im`（`im/message` 瀑布流、输出渲染器注册表、托管会话、
  `approval/request`、`user-questions/request`）、`ctx.imConnector`（机器人注册表和 `weixin` 平台注册）、
  `ctx.workspaceRegistry` 以及 `ctx.llm`（默认模型发现和 `/model`、`/thoughtlevel` 命令）。
- **dsh profile bundle patch**：`cordis.patch.yml` 禁用上游 `im-connector-ui` 行，并插入微信平台、扩展和修补后的
  IM 机器人 UI，使微信在现有「机器人」页面中显示为「微信」。
- **dsh UI**：浏览器 UI bundle 派生自 dsh `@deepseek-ai/dsh-client-ui-im-connector`（0.3.0-rc.2）；
  详见 `THIRD_PARTY_NOTICES.md`。

> dsh 目前处于 developer preview，不同版本间可能引入破坏性变更。本插件固定适配
> `dsh 0.3.0-rc.2`（peer 范围 `>=0.3.0-rc.2 <0.4.0`）。

<p align="center">
  <img src="docs/assets/features.png" alt="通过微信扫码、切换工作区、审批工具调用" width="100%">
</p>

## 工作原理

<p align="center">
  <img src="docs/assets/workflow.png" alt="微信私聊控制 dsh 编码 agent" width="100%">
</p>

微信私聊消息通过 iLink 长轮询到达，由 `WeixinBot` 解码为 Satori 会话，经 dsh IM host 准入，
由配置的 dsh agent 回答，最终助手回复通过 `/ilink/bot/sendmessage` 发回微信。

## 环境要求

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）`0.3.0-rc.2`（peer 范围 `>=0.3.0-rc.2 <0.4.0`）
- Node.js 22 或更高版本
- 同一 dsh profile 中已安装 [`@deepseek-ai/dsh-im-bundle`](https://www.npmjs.com/package/@deepseek-ai/dsh-im-bundle) `0.3.0-rc.2`
- 安装和运行 DeepSeek Harness 请参考 [dsh 文档](https://deepseek-harness.github.io/deepseek-harness/)

## 目录结构

```
lib/ilink.js              iLink 协议客户端（注册、消息、发送、附件解密）
lib/state.js              游标 + 跨进程轮询锁，位于 $DSH_HOME/im-weixin
lib/adapter.js            Satori 适配器（私聊、纯文本模式、长轮询运行时）
lib/platform.js           im-connector 平台注册（`weixin`）、扫码 provision、就绪检查
lib/extensions.js         渲染器 + IM 命令 + 审批 / 提问桥接 + 工作区 / dispatch 默认值
lib/im-connector-host.js  上游 IM 机器人 host controller（remote.imConnector），原样复制
lib/client.js             修补后的上游 IM 机器人浏览器 UI（由 scripts/build-client.mjs 生成）
cordis.patch.yml          禁用上游 im-connector-ui；插入平台、扩展和修补后的 UI
scripts/build-client.mjs  对 vendor/im-connector-*.upstream.js 应用固定的微信 UI 补丁
vendor/                   固定的 dsh 0.3.0-rc.2 上游 IM UI bundle
test/                     node:test 单元 / 集成测试
```

## 安装

### 从本地检出安装

```bash
git clone https://github.com/weisha1991/dsh-im-weixin.git
cd dsh-im-weixin

# 使用已发布的 dsh CLI 安装（固定 dsh 为 0.3.0-rc.2）
npx @deepseek-ai/dsh@0.3.0-rc.2 plugin --profile web add @deepseek-ai/dsh-im-bundle@0.3.0-rc.2
npx @deepseek-ai/dsh@0.3.0-rc.2 plugin --profile web add link:$(pwd)
npx @deepseek-ai/dsh@0.3.0-rc.2 --profile web --port 0 --no-open
```

如果你从源码检出运行 dsh，将 `npx @deepseek-ai/dsh@0.3.0-rc.2` 替换为
`node /path/to/deepseek-harness/apps/cli/lib/bin.js`。

由于包声明了 `dsh.bundle.patch`，profile manifest 会自动把 `dsh-im-weixin` 加入 `dsh.profile.bundles`。

### 桌面端 dsh profile

桌面端 dsh 由 Electron 应用管理其 profile。要安装本插件，请在
`$DSH_HOME/profiles/desktop/package.json` 的依赖和 `dsh.profile.bundles` 中加入
`@deepseek-ai/dsh-im-bundle` 和 `dsh-im-weixin`（支持 `link:` 路径），然后在该 profile 目录执行
`pnpm install` 并重启 dsh。

## UI 集成

插件保留 dsh 唯一的 **机器人** 侧边栏入口（不新增单独的微信入口）：

- `cordis.patch.yml` 禁用上游 `im-connector-ui` 行。
- 包根提供相同的 host controller（`imConnectorController`）和修补后的浏览器 bundle。
- 对固定的 0.3.0-rc.2 bundle 应用的补丁：
  - 平台 `weixin` 显示为 **微信**，带绿色「微」标记；
  - 在 添加机器人 → 下一步 选择微信后直接进入扫码（`扫码创建机器人`）；
  - 微信 provisioning 使用固定标签 `微信机器人`、`admitOwner: false`，不显示通用 Agent / dispatch 表单；
  - host 扩展自动填充默认工作区和 dispatch（见「默认值与配置」）。
- 其他平台（QQ、飞书 / Lark）保持上游 UI 行为。

在 `vendor/` 中更新上游 bundle 后重建客户端：

```bash
npm run build:client
```

## 默认值与配置

扩展插件会自动配置新的微信机器人，但不会写死某台机器的工作区或模型：

- **默认工作区**：如果不存在匹配的工作区，会创建 / 注册
  `$DSH_HOME/workspaces/weixin-default` 为 **微信默认**；已存在名为 **微信默认** 的工作区会被复用。
- **默认 dispatch**（针对尚无 dispatcher 的微信机器人）：
  - provider / model：如果配置了 `defaultProvider` / `defaultModel` 则使用它们；否则使用
    `ctx.llm` 返回的第一个 provider 和 model；
  - 工作目录：`defaultCwd`，否则使用微信默认工作区；
  - agent preset：`defaultAgentPreset`（默认 `standard`），`output: 'weixin'`，`delivery: 'steer'`。
  - 如果无法解析出 provider / model，机器人会保持无 dispatcher 状态并记录警告；
    请在 UI 中编辑机器人或设置下方插件选项。
- **项目访问范围**（bot options 中的 `workspaceScope`，编辑弹窗显示为「项目访问范围」）：
  `all`（默认）允许 `/workspace` 在已注册工作区间切换；`single` 锁定为配置的工作目录。
- **回复颗粒度**（bot options 中的 `replyMode`，显示为「机器人回复颗粒度」）：
  - `assistant_changes` — 标准回复 / standard：最终助手文本
  - `assistant_toolcalls_changes` — 完整回复 / full：助手文本加工具调用（工具详情会截断）
  - `summary_changes` — 摘要回复 / summary：仅最后一段助手文本
  - 也可以通过 `/reply <standard|full|summary>` 控制。
- **群聊**：设计上不支持。

可选插件配置可以在 profile 的 `cordis.patch.yml` 中为 `im-weixin-extensions` 行提供：

```yaml
- id: im-weixin-extensions
  config:
    workspacePath: /path/to/weixin-workspace
    workspaceTitle: 微信默认
    defaultProvider: your-provider
    defaultModel: your-model
    defaultCwd: /path/to/working-directory
    defaultAgentPreset: standard
```

所有字段都是可选的；空值会启用上述自动发现行为。

## 能力与 ZCode 差异

| ZCode 功能 | dsh-im-weixin | 说明 |
|---|---|---|
| 扫码登录 / 机器人 token | 支持（`platform.provision`） | `qrcode_img_content` 以二维码显示 |
| 长轮询 + 游标 | 支持 | 游标存储于 `$DSH_HOME/im-weixin/<hash>.json`；锁防止两个进程同时轮询；dsh IM intake 按 bot + event id 对重投事件去重 |
| 文本发送 + context_token | 支持 | `client_id` 由 dsh 幂等键派生 |
| 输入中状态 | 支持 | `/getconfig` ticket + `/sendtyping` |
| 入站图片 / 文件解密 | 支持 | AES-128-ECB，通过 `satori:` 内部路由提供 |
| 出站媒体 | 仅图片 | 图片走 `getuploadurl` + AES-128-ECB CDN 上传；视频 / 音频 / 文件不支持 |
| `/new`, `/clear`, `/stop`, `/status`, `/help`, `/compact` | 内置 `dsh-im-session-commands` | |
| `/workspace`, `/project`, `/项目` | 支持 | 更新 bot `access.dispatch.cwd`；`workspaceScope` 为 `single` 时禁用 |
| `/model`, `/模型` | 支持 | 编号选择或 `/model provider/model`；实时切换 agent 模型 |
| `/thoughtlevel`, `/think`, `/思考` | 支持 | 使用 `agent.model.select()` 及 provider 列出的强度 |
| `/cancel`, `/取消` | 支持 | 取消待定选择 |
| 流式 / 最终回复 | 输出渲染器 `weixin` | 每轮发布最终助手文本；若 agent 已调用 `im_send` / `im_reply` / `im_send_file` 则跳过 |
| 权限审批 | `approval/request` 桥接 | 在绑定聊天中回复 `/approve`、`/deny` |
| ask_user_question | `user-questions/request` 桥接 | 回复编号或 `/answer ...` |
| 群聊 | 不支持 | 解码阶段丢弃，不进入会话 |

## 测试

```bash
npm install
npm test
```

测试覆盖二维码状态归一化、注册请求 / 响应结构、入站解析、附件 AES 解密、getupdates 游标、
sendmessage 请求体、输入中状态、游标 / 锁持久化、文本模式与分片、适配器解码 / 发送、平台
provision / check、渲染器、`/workspace` / `/model`、审批与用户提问桥接、跨聊天 dispatcher
隔离以及默认 dispatch 发现。

## 说明

- 协议逻辑改编自 ZCode 的 Apache-2.0 微信 provider（`zai-org/ZCode`，commit `82a618d43999f50b22115cfba5d602ec2c6b9e8b`）。
- 修补后的 IM 机器人 UI 和 host controller 派生自 DeepSeek Harness（MIT）；见 `THIRD_PARTY_NOTICES.md`。
- 所有请求都通过 `ctx.http`，以便应用 dsh 的代理策略；`im-http` 行超时为 120s，匹配 90s 的微信长轮询。
- `im-connector-host.js` / `client.js` 固定于 dsh 0.3.0-rc.2，并由 CI 验证与 `scripts/build-client.mjs` 构建结果一致。
- 当存在 `ctx.workspaceRegistry` 服务时，扩展插件会尝试通过 `ctx.workspaceRegistry.create()` 注册默认工作区；如果已有同标题工作区则复用。

## 许可证

MIT © 2026 weisha1991。第三方归属信息见 `LICENSE` 和 `THIRD_PARTY_NOTICES.md`。
