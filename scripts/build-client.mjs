#!/usr/bin/env node
/**
 * Build the patched IM bots UI from the dsh 0.3.0-rc.2 upstream client bundle.
 *
 * The dsh IM bots page is delivered as a prebuilt browser bundle. To simplify the
 * Weixin platform without modifying the dsh source tree, we keep a pinned copy of
 * the upstream host/client bundle in vendor/ and apply a small, asserted set of
 * string patches:
 *  - platform name: weixin -> 微信 (with a green 微 mark)
 *  - Weixin scan instruction in Chinese
 *  - Add-bot dialog: selecting Weixin jumps straight to the QR scan with the
 *    automatic default dispatch (no Agent preset/provider/model/cwd fields,
 *    no admitOwner checkbox, fixed label 微信机器人)
 *
 * Run after copying new upstream bundles into vendor/.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const hostUpstream = await readFile(join(root, 'vendor/im-connector-host.upstream.js'), 'utf8')
const clientUpstream = await readFile(join(root, 'vendor/im-connector-client.upstream.js'), 'utf8')

// Host half: copy the controller unchanged (provides `imConnectorController` Remote).
await writeFile(join(root, 'lib/im-connector-host.js'), hostUpstream)

let out = clientUpstream
function replaceOne(name, from, to) {
  const count = out.split(from).length - 1
  if (count !== 1) throw new Error(`patch ${name}: expected 1 occurrence, found ${count}`)
  out = out.replace(from, to)
}

replaceOne(
  'module-id',
  'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-im-connector`,factory:',
  'window.__ModuleLoader__.load({id:`dsh-im-weixin`,factory:',
)

replaceOne(
  'platformName',
  'function platformName(platform,t){switch(platform){case`lark`:return t(`platformLark`);case`qq`:return t(`platformQq`);default:return platform}}',
  'function platformName(platform,t){switch(platform){case`lark`:return t(`platformLark`);case`qq`:return t(`platformQq`);case`weixin`:return `微信`;default:return platform}}',
)

replaceOne(
  'scanInstruction',
  'function scanInstruction(platform,t){switch(platform){case`lark`:return t(`scanLark`);case`qq`:return t(`scanQq`);default:return t(`scanOther`)}}',
  'function scanInstruction(platform,t){switch(platform){case`lark`:return t(`scanLark`);case`qq`:return t(`scanQq`);case`weixin`:return `用微信扫描二维码并确认登录`;default:return t(`scanOther`)}}',
)

replaceOne(
  'PlatformMark',
  'function PlatformMark({platform,size}){switch(platform){case`lark`:return(0,react_jsx_runtime.jsx)(LarkMark,{size});case`qq`:return(0,react_jsx_runtime.jsx)(QqMark,{size});default:return(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconPaperPlaneOutlineRegular,{size})}}',
  'function PlatformMark({platform,size}){switch(platform){case`lark`:return(0,react_jsx_runtime.jsx)(LarkMark,{size});case`qq`:return(0,react_jsx_runtime.jsx)(QqMark,{size});case`weixin`:return(0,react_jsx_runtime.jsx)(`span`,{style:{width:size,height:size,display:`inline-flex`,alignItems:`center`,justifyContent:`center`,borderRadius:Math.max(4,Math.round(size/5)),background:`#07c160`,color:`#fff`,fontSize:Math.round(size*0.62),fontWeight:600,lineHeight:1},children:`微`});default:return(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconPaperPlaneOutlineRegular,{size})}}',
)

// Weixin provisioning: default label, never admitOwner (iLink may not report a creator id).
replaceOne(
  'provision-request',
  'actions.provision({platform,label:name.trim(),options:botOptions(platform,product),admitOwner,access:{users:[],chats:[],writable:true,dispatch:dispatchOf(dispatch)}},',
  'actions.provision({platform,label:name.trim()||(platform===`weixin`?`微信机器人`:``),options:botOptions(platform,product),admitOwner:platform===`weixin`?false:admitOwner,access:{users:[],chats:[],writable:true,dispatch:dispatchOf(dispatch)}},',
)

// Platform step "Next": Weixin goes straight to the simplified QR scan (no basics form).
replaceOne(
  'next-button',
  'disabled:platform===``,onClick:showBasics,children:t(`next`)',
  'disabled:platform===``,onClick:()=>{platform===`weixin`?startScan():showBasics()},children:t(`next`)',
)

// Basics form: hide the Agent fields and the connection-method/owner section for Weixin.
replaceOne(
  'hide-dispatch-fields',
  '(0,react_jsx_runtime.jsx)(DispatchFields,{t,draft:dispatch,onChange:setDispatch,loadChoices:actions.dispatchChoices,workspaces,showProblem:attempted}),',
  'platform===`weixin`?null:(0,react_jsx_runtime.jsx)(DispatchFields,{t,draft:dispatch,onChange:setDispatch,loadChoices:actions.dispatchChoices,workspaces,showProblem:attempted}),',
)
replaceOne(
  'hide-method-section',
  '(0,react_jsx_runtime.jsxs)(`section`,{className:Dialog_module_css_default.section,"aria-label":t(`method`),children:[',
  'platform===`weixin`?null:(0,react_jsx_runtime.jsxs)(`section`,{className:Dialog_module_css_default.section,"aria-label":t(`method`),children:[',
)
replaceOne(
  'hide-admit-owner',
  'method===`scan`?(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Checkbox,{label:t(`admitOwner`),checked:admitOwner,onChange:setAdmitOwner}):null',
  'method===`scan`&&platform!==`weixin`?(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Checkbox,{label:t(`admitOwner`),checked:admitOwner,onChange:setAdmitOwner}):null',
)

// Edit bot dialog: add Weixin-only reply granularity and project access scope choices.
// Stored in bot.options.replyMode / bot.options.workspaceScope.
replaceOne(
  'edit-weixin-options-state',
  'const[dispatch,setDispatch]=(0,react.useState)(()=>dispatchDraft(bot.access.dispatch));const[attempted',
  'const[dispatch,setDispatch]=(0,react.useState)(()=>dispatchDraft(bot.access.dispatch));const[workspaceScope,setWorkspaceScope]=(0,react.useState)(()=>bot.platform===`weixin`?(bot.options&&bot.options.workspaceScope===`single`?`single`:`all`):`all`);const[replyMode,setReplyMode]=(0,react.useState)(()=>bot.platform===`weixin`?(bot.options&&[`assistant_changes`,`assistant_toolcalls_changes`,`summary_changes`].includes(bot.options.replyMode)?bot.options.replyMode:`assistant_changes`):`assistant_changes`);const[attempted',
)
replaceOne(
  'edit-weixin-options-save',
  'const saved=await save(bot.id,{label:name.trim(),access:{...accessOf(bot,access),dispatch:dispatchOf(dispatch)}});',
  'const saved=await save(bot.id,{label:name.trim(),...(bot.platform===`weixin`?{options:{...bot.options,workspaceScope,replyMode}}:{}),access:{...accessOf(bot,access),dispatch:dispatchOf(dispatch)}});',
)
replaceOne(
  'edit-weixin-options-deps',
  '},[access,bot,dispatch,name,onClose,save]);const saveEdit=',
  '},[access,bot,dispatch,name,onClose,save,workspaceScope,replyMode]);const saveEdit=',
)
replaceOne(
  'edit-weixin-options-field',
  '(0,react_jsx_runtime.jsx)(DispatchFields,{t,draft:dispatch,onChange:setDispatch,loadChoices,workspaces,showProblem:attempted})]})}function CheckBotDialog',
  'bot.platform===`weixin`?(0,react_jsx_runtime.jsxs)(`section`,{className:Dialog_module_css_default.section,"aria-label":`机器人回复颗粒度`,children:[(0,react_jsx_runtime.jsx)(`h3`,{className:Dialog_module_css_default.sectionTitle,children:`机器人回复颗粒度`}),(0,react_jsx_runtime.jsx)(ChoiceCards,{label:`机器人回复颗粒度`,value:replyMode,onChange:setReplyMode,cards:[{value:`assistant_changes`,title:`标准回复`,description:`回复助手正文和文件变更，隐藏工具调用过程`},{value:`assistant_toolcalls_changes`,title:`完整回复`,description:`回复助手正文、工具调用过程和文件变更`},{value:`summary_changes`,title:`摘要回复`,description:`只回复最后一段助手正文和文件变更`}]})]}):null,bot.platform===`weixin`?(0,react_jsx_runtime.jsxs)(`section`,{className:Dialog_module_css_default.section,"aria-label":`项目访问范围`,children:[(0,react_jsx_runtime.jsx)(`h3`,{className:Dialog_module_css_default.sectionTitle,children:`项目访问范围`}),(0,react_jsx_runtime.jsx)(ChoiceCards,{label:`项目访问范围`,value:workspaceScope,onChange:setWorkspaceScope,cards:[{value:`all`,title:`所有项目`,description:`允许通过 /workspace 切换到所有已配置的工作区`},{value:`single`,title:`单个工作区`,description:`只使用当前工作目录，禁用 /workspace 切换`}]})]}):null,(0,react_jsx_runtime.jsx)(DispatchFields,{t,draft:dispatch,onChange:setDispatch,loadChoices,workspaces,showProblem:attempted})]})}function CheckBotDialog',
)

await writeFile(join(root, 'lib/client.js'), out)
console.log(`patched lib/client.js (${out.length} bytes), copied lib/im-connector-host.js (${hostUpstream.length} bytes)`)
