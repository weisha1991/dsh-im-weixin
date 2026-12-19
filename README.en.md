# dsh-im-weixin

English | [简体中文](README.md)

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/ecosystem-DeepSeek%20Harness-2563eb" alt="DeepSeek Harness plugin"></a>
  <a href="https://deepseek-harness.github.io/deepseek-harness/"><img src="https://img.shields.io/badge/docs-deepseek--harness-0ea5e9" alt="dsh documentation"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-339933" alt="Node.js >=22">
  <img src="https://img.shields.io/badge/dsh-0.3.0--rc.2-orange" alt="dsh 0.3.0-rc.2">
</p>

<p align="center">
  <img src="docs/assets/banner.png" alt="dsh-im-weixin — WeChat IM platform for DeepSeek Harness" width="100%">
</p>

WeChat (Weixin iLink) IM platform plugin for **DeepSeek Harness (dsh 0.3.x)**.

It turns a WeChat private chat into a dsh IM bot:

- Weixin iLink QR login (same endpoints ZCode uses: `/ilink/bot/get_bot_qrcode?bot_type=3` + `/get_qrcode_status`)
- long polling `/ilink/bot/getupdates` with persisted cursor and a cross-process polling lock
- text replies via `/ilink/bot/sendmessage` (context-token aware, CRLF normalized)
- outbound images: `getuploadurl` → AES-128-ECB encrypted CDN upload → `sendmessage` `image_item`
- inbound text plus image / file / audio / video attachment metadata (AES-128-ECB CDN decryption)
- ZCode-parity commands and UX extensions: `/workspace`, `/model`, `/thoughtlevel`, `/reply`, `/cancel`, final-turn output renderer, approval and user-question bridges
- private chats only (group/room messages are dropped)

Built on dsh's native experimental IM stack (`@deepseek-ai/dsh-im-bundle`, `dsh-im-connector`, Satori `im-core`).

Not affiliated with Tencent. The Weixin iLink bot protocol is used as observed in ZCode and may change.

## DeepSeek Harness (dsh) ecosystem

This project is a **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) plugin/bundle**.
[dsh](https://deepseek-harness.github.io/deepseek-harness/) is DeepSeek AI's open-source agent harness, built on an
everything-is-a-plugin architecture powered by [Cordis](https://github.com/cordiverse/cordis). Install and run dsh with:

```bash
npx @deepseek-ai/dsh web
```

`dsh-im-weixin` plugs into the following dsh extension points:

- **dsh IM bundle**: `@deepseek-ai/dsh-im-bundle` provides the experimental IM host, `@deepseek-ai/dsh-im-connector`
  provides platform registration / bot records / dispatch, and Satori (`@deepseek-ai/cordis-plugin-im-core`) provides the
  adapter API.
- **dsh IM services & hooks**: `ctx.im` (`im/message` waterfall, output renderer registry, hosted sessions,
  `approval/request`, `user-questions/request`), `ctx.imConnector` (bot registry and platform `weixin` registration),
  `ctx.workspaceRegistry`, and `ctx.llm` (default model discovery and `/model` / `/thoughtlevel` commands).
- **dsh profile bundle patch**: `cordis.patch.yml` disables the upstream `im-connector-ui` row and inserts the Weixin
  platform, extensions, and patched IM bots UI so Weixin appears as 「微信」 inside the existing 「机器人」 page.
- **dsh UI**: the browser UI bundle is derived from dsh `@deepseek-ai/dsh-client-ui-im-connector` (0.3.0-rc.2);
  see `THIRD_PARTY_NOTICES.md`.

> dsh is currently in developer preview and may introduce breaking changes between releases. This plugin is pinned to
> `dsh 0.3.0-rc.2` (peer range `>=0.3.0-rc.2 <0.4.0`).

<p align="center">
  <img src="docs/assets/features.png" alt="Scan QR, switch workspace, approve tool calls from WeChat" width="100%">
</p>

## How it works

<p align="center">
  <img src="docs/assets/workflow.png" alt="WeChat chat controls a dsh coding agent" width="100%">
</p>

A WeChat private chat message arrives through iLink long polling, is decoded by `WeixinBot`
into a Satori session, admitted by dsh's IM host, answered by the configured dsh agent, and
the final assistant turn is sent back through `/ilink/bot/sendmessage`.

## Requirements

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) `0.3.0-rc.2` (peer range `>=0.3.0-rc.2 <0.4.0`)
- Node.js 22 or newer
- [`@deepseek-ai/dsh-im-bundle`](https://www.npmjs.com/package/@deepseek-ai/dsh-im-bundle) `0.3.0-rc.2` installed in the same dsh profile
- See the [dsh documentation](https://deepseek-harness.github.io/deepseek-harness/) for installing and running DeepSeek Harness

## Layout

```
lib/ilink.js              iLink protocol client (registration, messages, send, attachment decrypt)
lib/state.js              cursor + cross-process polling lock under $DSH_HOME/im-weixin
lib/adapter.js            Satori Adapter (private chats, plain-text mode, long-poll runtime)
lib/platform.js           im-connector platform registration (`weixin`), QR provision, readiness check
lib/extensions.js         renderer + IM commands + approval / user-questions bridges + workspace / dispatch defaults
lib/im-connector-host.js  upstream IM bots host controller (remote.imConnector), copied unchanged
lib/client.js             patched upstream IM bots browser UI (built by scripts/build-client.mjs)
cordis.patch.yml          disables upstream im-connector-ui; inserts platform, extensions and patched UI
scripts/build-client.mjs  applies the pinned Weixin UI patches to vendor/im-connector-*.upstream.js
vendor/                   pinned dsh 0.3.0-rc.2 upstream IM UI bundles
test/                     node:test unit / integration tests
```

## Installation

### From a local checkout

```bash
git clone https://github.com/weisha1991/dsh-im-weixin.git
cd dsh-im-weixin

# Install with the published dsh CLI (pin dsh to 0.3.0-rc.2)
npx @deepseek-ai/dsh@0.3.0-rc.2 plugin --profile web add @deepseek-ai/dsh-im-bundle@0.3.0-rc.2
npx @deepseek-ai/dsh@0.3.0-rc.2 plugin --profile web add link:$(pwd)
npx @deepseek-ai/dsh@0.3.0-rc.2 --profile web --port 0 --no-open
```

If you run dsh from a source checkout, replace `npx @deepseek-ai/dsh@0.3.0-rc.2` with
`node /path/to/deepseek-harness/apps/cli/lib/bin.js`.

The profile manifest gets `dsh-im-weixin` in `dsh.profile.bundles` automatically because the package declares `dsh.bundle.patch`.

### Desktop dsh profile

Desktop dsh manages its profile from the Electron app. To install this plugin there, add
`@deepseek-ai/dsh-im-bundle` and `dsh-im-weixin` (a `link:` path is fine) to the profile's
dependencies and `dsh.profile.bundles` in `$DSH_HOME/profiles/desktop/package.json`, then run
`pnpm install` in that profile directory and restart dsh.

## UI integration

The plugin keeps dsh's single **机器人** sidebar entry (no separate WeChat entry):

- `cordis.patch.yml` disables the upstream `im-connector-ui` row.
- The package root provides the same host controller (`imConnectorController`) and a patched browser bundle.
- Patches applied to the pinned 0.3.0-rc.2 bundle:
  - platform `weixin` is displayed as **微信** with a green 微 mark;
  - selecting 微信 in 添加机器人 → 下一步 jumps straight to QR scan (`扫码创建机器人`);
  - Weixin provisioning uses fixed label `微信机器人`, `admitOwner: false`, and no generic Agent / dispatch form;
  - the host extension fills the default workspace and dispatch automatically (see Defaults).
- Other platforms (QQ, 飞书 / Lark) keep the upstream UI behavior.

Rebuild the client after refreshing upstream bundles in `vendor/`:

```bash
npm run build:client
```

## Defaults and configuration

The extension plugin auto-configures new Weixin bots but never hard-codes a machine-specific
workspace or model:

- **Default workspace**: if no existing workspace matches, it creates/registers
  `$DSH_HOME/workspaces/weixin-default` as **微信默认**. An existing workspace titled **微信默认**
  is reused.
- **Default dispatch** for a Weixin bot with no dispatcher:
  - provider / model: taken from `defaultProvider` / `defaultModel` when configured; otherwise
    the first provider and model reported by `ctx.llm` are used;
  - working directory: `defaultCwd`, otherwise the Weixin default workspace;
  - agent preset: `defaultAgentPreset` (default `standard`), `output: 'weixin'`, `delivery: 'steer'`.
  - If no provider/model can be resolved, the bot is left without a dispatcher and a warning is logged;
    edit the bot in the UI or set the plugin options below.
- **Project access scope** (`workspaceScope` in bot options, shown as 「项目访问范围」 in the edit dialog):
  `all` (default) allows `/workspace` to switch among registered workspaces; `single` locks it to the
  configured working directory.
- **Reply granularity** (`replyMode` in bot options, shown as 「机器人回复颗粒度」):
  - `assistant_changes` — 标准回复 / standard: final assistant text
  - `assistant_toolcalls_changes` — 完整回复 / full: assistant text plus tool calls (tool details truncated)
  - `summary_changes` — 摘要回复 / summary: last assistant text segment only
  - also controllable with `/reply <standard|full|summary>`.
- **Group chats**: unsupported by design.

Optional plugin settings can be supplied in the profile's `cordis.patch.yml` for the
`im-weixin-extensions` row:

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

All fields are optional; empty values enable the discovery behavior described above.

## Capabilities and differences from ZCode

| ZCode feature | dsh-im-weixin | Notes |
|---|---|---|
| QR login / bot token | Yes (`platform.provision`) | `qrcode_img_content` shown as QR |
| Long poll + cursor | Yes | cursor stored in `$DSH_HOME/im-weixin/<hash>.json`; lock prevents two processes polling; dsh IM intake deduplicates redelivered events by bot + event id |
| Text send + context_token | Yes | `client_id` derived from dsh idempotency key |
| Typing indicator | Yes | `/getconfig` ticket + `/sendtyping` |
| Inbound image / file decrypt | Yes | AES-128-ECB, served through `satori:` internal route |
| Outbound media | Images only | Images upload through `getuploadurl` + AES-128-ECB CDN upload; video / audio / file are not supported |
| `/new`, `/clear`, `/stop`, `/status`, `/help`, `/compact` | Built-in `dsh-im-session-commands` | |
| `/workspace`, `/project`, `/项目` | Yes | updates bot `access.dispatch.cwd`; blocked when `workspaceScope` is `single` |
| `/model`, `/模型` | Yes | numbered selection or `/model provider/model`; switches live agent model |
| `/thoughtlevel`, `/think`, `/思考` | Yes | uses `agent.model.select()` with provider-listed efforts |
| `/cancel`, `/取消` | Yes | cancels pending selection |
| Streaming / final reply | Output renderer `weixin` | publishes final assistant text per turn; skips if the agent already called `im_send` / `im_reply` / `im_send_file` |
| Permission approval | `approval/request` bridge | `/approve`, `/deny` in the bound chat |
| ask_user_question | `user-questions/request` bridge | numbered answer or `/answer ...` |
| Group chats | Not supported | dropped at decode; not admitted to sessions |

## Tests

```bash
npm install
npm test
```

Tests cover QR status normalization, registration request/response shape, inbound parsing,
attachment AES decryption, getupdates cursor, sendmessage body, typing, cursor/lock persistence,
text mode + split, adapter decode/send, platform provision/check, renderer, `/workspace` / `/model`,
approval and user-question bridges, cross-chat dispatcher isolation, and default dispatch discovery.

## Notes

- Protocol logic is adapted from ZCode's Apache-2.0 Weixin provider (`zai-org/ZCode`, commit `82a618d43999f50b22115cfba5d602ec2c6b9e8b`).
- The patched IM bots UI and host controller are derived from DeepSeek Harness (MIT); see `THIRD_PARTY_NOTICES.md`.
- `ctx.http` is used for all requests so dsh's proxy policy applies; the `im-http` row timeout is 120s, matching the 90s Weixin long poll.
- `im-connector-host.js` / `client.js` are pinned to dsh 0.3.0-rc.2 and verified by CI to match `scripts/build-client.mjs`.
- The extension plugin tries to register the default workspace through `ctx.workspaceRegistry.create()` when that service exists; it reuses an existing workspace with the configured title.

## License

MIT © 2026 weisha1991. See `LICENSE` and `THIRD_PARTY_NOTICES.md` for third-party attributions.
