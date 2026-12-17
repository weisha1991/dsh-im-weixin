/**
 * ZCode-parity extensions for the Weixin IM platform:
 * - a `weixin` output renderer that publishes each turn's final assistant text;
 * - IM slash commands: `/workspace`, `/model`, `/thoughtlevel`, `/cancel`;
 * - bridges for dsh `approval/request` and `user-questions/request` into the bound chat.
 */
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const name = 'im-weixin-extensions'
export const inject = ['im']

export const DEFAULT_WORKSPACE_TITLE = '微信默认'
export const MAX_TOOL_DETAIL_CHARS = 1200

export const Config = z.object({
  workspacePath: z.string().default('')
    .description('Workspace path registered as the Weixin default workspace; empty uses $DSH_HOME/workspaces/weixin-default unless a workspace with workspaceTitle already exists.'),
  workspaceTitle: z.string().default(DEFAULT_WORKSPACE_TITLE)
    .description('Title of the Weixin default workspace.'),
  defaultAgentPreset: z.string().default('standard')
    .description('Agent preset filled into a new Weixin bot dispatch.'),
  defaultProvider: z.string().default('')
    .description('Provider filled into a new Weixin bot dispatch; empty discovers the first available provider from ctx.llm.'),
  defaultModel: z.string().default('')
    .description('Model filled into a new Weixin bot dispatch; empty discovers the first available model from ctx.llm.'),
  defaultCwd: z.string().default('')
    .description('Working directory filled into a new Weixin bot dispatch; empty uses the Weixin default workspace.'),
}).description('Weixin IM extension defaults')

export function defaultWeixinWorkspacePath(override = '') {
  if (override) return override
  const base = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(base, 'workspaces', 'weixin-default')
}

function truncateToolDetail(value, max = MAX_TOOL_DETAIL_CHARS) {
  const text = String(value)
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function parseCommand(text) {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(String(text ?? '').trim())
  if (!match) return undefined
  return { name: match[1], args: (match[2] ?? '').trim() }
}

function commandReply(text) {
  return text
}

function findDispatcherRecord(im, event) {
  const chat = event.message.chat.key
  const byKey = im.sessions.get?.(`im:dispatcher:${event.source.id}`)
  if (byKey && byKey.bindings?.some(binding => binding.chat === chat)) return byKey
  return im.sessions.list().find(record =>
    record.owner === 'dispatcher' && record.bindings?.some(binding => binding.chat === chat))
}

function chatOfRecord(record) {
  const writable = record?.bindings?.filter(binding => binding.writable) ?? []
  return (writable.find(binding => binding.home) ?? writable[0])?.chat
}

function imBotFor(connector, event) {
  if (!connector?.list) return undefined
  return connector.list().find(bot => bot.satoriId === event.bot.id)
}

function formatWorkspaceList(workspaces) {
  if (!workspaces.length) return '当前没有已注册的 dsh 工作区。'
  return [
    '可用工作区（回复编号或 /workspace <编号>）：',
    ...workspaces.map((ws, index) => `${index + 1}. ${ws.title} — ${ws.path}`),
  ].join('\n')
}

function formatModelList(catalog, current) {
  const lines = ['可用模型（回复编号或 /model <provider>/<model>）：']
  let index = 0
  for (const { provider, models } of catalog) {
    for (const model of models) {
      index += 1
      const mark = current && current.provider === provider.id && current.model === model.id ? '（当前）' : ''
      lines.push(`${index}. ${provider.id}/${model.id}${mark}`)
    }
  }
  return lines.join('\n')
}

function currentSelectionFor(agent) {
  try {
    const model = agent?.model?.current?.()
    if (!model) return undefined
    return { provider: model.provider, model: model.model, reasoningEffort: model.reasoningEffort }
  } catch {
    return undefined
  }
}

async function readModelCatalog(llm) {
  if (!llm?.listProviders) return []
  const providers = llm.listProviders() ?? []
  const catalog = []
  for (const provider of providers) {
    try {
      const models = await llm.listModels(provider.id)
      if (Array.isArray(models) && models.length > 0) catalog.push({ provider, models })
    } catch {
      // Provider without usable credentials: skip rather than fail the whole listing.
    }
  }
  return catalog
}

function readReasoningEfforts(resolved) {
  const efforts = resolved?.reasoning?.efforts
  if (!Array.isArray(efforts) || efforts.length === 0) return []
  return efforts.map(effort => ({ id: effort.id, name: effort.name ?? effort.id }))
}

async function applyModelSelection(ctx, event, selection) {
  const im = ctx.im
  const record = findDispatcherRecord(im, event)
  if (record) {
    const agent = await im.sessions.agent(record.sessionId)
    const current = currentSelectionFor(agent)
    agent.model.select({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort !== undefined
        ? { reasoningEffort: selection.reasoningEffort }
        : current?.reasoningEffort !== undefined
          ? { reasoningEffort: current.reasoningEffort }
          : {}),
    })
    return { scope: 'session' }
  }
  const connector = ctx.get('imConnector')
  const bot = imBotFor(connector, event)
  if (!bot?.access?.dispatch) {
    return { error: '当前机器人还没有调度会话配置，无法切换模型。' }
  }
  await connector.update(bot.id, {
    access: {
      ...bot.access,
      dispatch: {
        ...bot.access.dispatch,
        provider: selection.provider,
        model: selection.model,
      },
    },
  })
  return { scope: 'dispatch' }
}

async function applyWorkspace(ctx, event, workspace) {
  const connector = ctx.get('imConnector')
  const bot = imBotFor(connector, event)
  if (!bot?.access?.dispatch) {
    return { error: '当前机器人还没有调度会话配置，无法切换工作区。' }
  }
  if (bot.options?.workspaceScope === 'single' && workspace.path !== bot.access.dispatch.cwd) {
    return { error: '当前项目访问范围为「单个工作区（锁定）」，只能在编辑机器人里修改工作目录，或先切换为「所有项目」。' }
  }
  await connector.update(bot.id, {
    access: {
      ...bot.access,
      dispatch: {
        ...bot.access.dispatch,
        cwd: workspace.path,
      },
    },
  })
  return { ok: true }
}

export function createExtensions(ctx) {
  const im = ctx.im
  const pendingSelections = new Map()
  const pendingApprovals = new Map()
  const pendingQuestions = new Map()

  const REPLY_MODES = new Set(['assistant_changes', 'assistant_toolcalls_changes', 'summary_changes'])
  const REPLY_MODE_LABELS = {
    assistant_changes: '标准回复',
    assistant_toolcalls_changes: '完整回复',
    summary_changes: '摘要回复',
  }
  const REPLY_MODE_ALIASES = {
    standard: 'assistant_changes',
    normal: 'assistant_changes',
    assistant: 'assistant_changes',
    assistant_changes: 'assistant_changes',
    '标准': 'assistant_changes',
    '标准回复': 'assistant_changes',
    '正文': 'assistant_changes',
    '正文回复': 'assistant_changes',
    full: 'assistant_toolcalls_changes',
    tool: 'assistant_toolcalls_changes',
    toolcalls: 'assistant_toolcalls_changes',
    assistant_toolcalls_changes: 'assistant_toolcalls_changes',
    '完整': 'assistant_toolcalls_changes',
    '完整回复': 'assistant_toolcalls_changes',
    summary: 'summary_changes',
    summary_changes: 'summary_changes',
    '摘要': 'summary_changes',
    '摘要回复': 'summary_changes',
  }

  function replyModeOf(bot) {
    const mode = bot?.options?.replyMode
    return REPLY_MODES.has(mode) ? mode : 'assistant_changes'
  }

  function replyModeForSession(session) {
    const key = typeof session?.key === 'string' ? session.key : ''
    const prefix = 'im:dispatcher:im-connector:'
    if (!key.startsWith(prefix)) return 'assistant_changes'
    const botId = key.slice(prefix.length)
    const connector = ctx.get('imConnector')
    let bot
    try {
      bot = connector?.get ? connector.get(botId) : connector?.list?.().find(candidate => candidate.id === botId)
    } catch {
      bot = connector?.list?.().find(candidate => candidate.id === botId)
    }
    return replyModeOf(bot)
  }

  function formatAssistantReply(mode, segments) {
    const texts = segments
      .filter(segment => segment.kind === 'text' && typeof segment.text === 'string' && segment.text.trim())
      .map(segment => segment.text.trim())
    if (mode === 'summary_changes') {
      return texts.length > 0 ? texts[texts.length - 1] : ''
    }
    if (mode === 'assistant_toolcalls_changes') {
      const blocks = []
      for (const segment of segments) {
        if (segment.kind === 'text' && typeof segment.text === 'string' && segment.text.trim()) {
          blocks.push(segment.text.trim())
        } else if (segment.kind === 'tool') {
          const icon = segment.status === 'done' ? '✓' : segment.status === 'error' ? '✗' : '…'
          let block = `🔧 工具 ${segment.name} ${icon}`
          if (segment.args) block += `\n参数: ${truncateToolDetail(segment.args)}`
          if (segment.result) block += `\n结果: ${truncateToolDetail(segment.result)}`
          blocks.push(block)
        }
      }
      return blocks.join('\n\n')
    }
    return texts.join('\n\n')
  }

  async function reply(event, text) {
    return await event.reply(commandReply(text))
  }

  // -------------------------------------------------------------------------------------------------------------
  // Output renderer

  const renderer = {
    id: 'weixin',
    begin(activity, io) {
      let finished = false
      const publish = async (finalActivity) => {
        if (finished) return
        finished = true
        // If the agent already used an IM sending tool this turn, do not duplicate its reply.
        if (finalActivity.segments.some(segment => segment.kind === 'tool'
          && ['im_send', 'im_reply', 'im_send_file'].includes(segment.name))) return
        const mode = replyModeForSession(finalActivity.session)
        const text = formatAssistantReply(mode, finalActivity.segments)
        const fallback = finalActivity.status === 'error'
          ? `运行出错：${finalActivity.error ?? '未知错误'}`
          : ''
        const body = text || fallback
        if (!body) return
        try {
          await io.send(body)
        } catch (error) {
          ctx.logger?.warn?.(`weixin renderer failed to publish turn ${finalActivity.turn}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return {
        update(_activity, _change) {},
        async end(finalActivity) {
          await publish(finalActivity)
        },
      }
    },
  }

  // -------------------------------------------------------------------------------------------------------------
  // Pending prompt helpers

  function pushPending(map, chat, entry) {
    const list = map.get(chat) ?? []
    list.push(entry)
    map.set(chat, list)
  }

  function peekPending(map, chat) {
    return map.get(chat)?.[0]
  }

  function removePending(map, chat, entry) {
    const list = map.get(chat)
    if (!list) return
    const next = list.filter(item => item !== entry)
    if (next.length) map.set(chat, next)
    else map.delete(chat)
  }

  function matchApprove(text) {
    return /^\/(approve|允许|同意)$|^(允许|同意|yes|y)$/i.test(text.trim())
  }

  function matchDeny(text) {
    return /^\/(deny|拒绝|不允许)$|^(拒绝|不允许|no|n)$/i.test(text.trim())
  }

  async function handleApprovalRequest(request, next) {
    if (request.signal?.aborted) return next()
    const agent = request.agent
    const sessionId = agent?.session?.id
    if (!sessionId) return next()
    const record = im.sessions.of?.(sessionId)
    if (!record) return next()
    const chat = chatOfRecord(record)
    if (!chat) return next()

    const reason = request.displayReason?.zh || request.displayReason?.en || request.reason || ''
    const lines = [
      `需要权限确认：${request.toolName || '工具调用'}`,
      ...(reason ? [reason] : []),
      '回复 `/approve` 允许一次，回复 `/deny` 拒绝。',
    ]
    let resolveOutcome
    const answer = new Promise((resolve) => { resolveOutcome = resolve })
    const entry = { kind: 'approval', resolve: resolveOutcome, record, chat }
    pushPending(pendingApprovals, chat, entry)
    const onAbort = () => {
      removePending(pendingApprovals, chat, entry)
      resolveOutcome('cancelled')
    }
    request.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await im.send(chat, lines.join('\n'), { session: record.sessionId })
    } catch (error) {
      request.signal?.removeEventListener('abort', onAbort)
      removePending(pendingApprovals, chat, entry)
      resolveOutcome('unavailable')
      return await next()
    }
    try {
      return await answer
    } finally {
      request.signal?.removeEventListener('abort', onAbort)
    }
  }

  function parseQuestionAnswer(questions, text) {
    const raw = text.trim()
    if (questions.length === 1) {
      const question = questions[0]
      const options = question.options ?? []
      const numeric = /^\d+$/.test(raw) ? Number(raw) : undefined
      if (numeric !== undefined && numeric >= 1 && numeric <= options.length) {
        return { answers: [{ id: question.id, selected: [options[numeric - 1].label] }] }
      }
      const matched = options.find(option => option.label === raw)
      if (matched) return { answers: [{ id: question.id, selected: [matched.label] }] }
      return { answers: [{ id: question.id, selected: [], custom: raw }] }
    }
    const answers = []
    for (const question of questions) {
      answers.push({ id: question.id, selected: [], custom: undefined })
    }
    // Simple `id=value` lines for multiple questions.
    for (const line of raw.split(/\r?\n/)) {
      const match = /^([^=:]+)[:=]([\s\S]*)$/.exec(line.trim())
      if (!match) continue
      const answer = answers.find(item => item.id === match[1].trim())
      if (answer) answer.custom = match[2].trim()
    }
    return { answers }
  }

  function formatQuestions(questions) {
    const lines = ['需要你的回答：']
    questions.forEach((question, qIndex) => {
      lines.push(`${qIndex + 1}. ${question.question}${question.header ? `（${question.header}）` : ''}`)
      if (question.detail) lines.push(question.detail)
      ;(question.options ?? []).forEach((option, index) => {
        lines.push(`   ${index + 1}) ${option.label}${option.description ? ` — ${option.description}` : ''}`)
      })
      lines.push(`   id: ${question.id}`)
    })
    if (questions.length === 1) lines.push('回复选项编号、选项文本，或直接输入回答。')
    else lines.push('按 `id=回答` 每行一条回复。')
    return lines.join('\n')
  }

  async function handleUserQuestionRequest(request, next) {
    if (request.signal?.aborted) return next()
    const agent = request.agent
    const sessionId = agent?.session?.id
    if (!sessionId) return next()
    const record = im.sessions.of?.(sessionId)
    if (!record) return next()
    const chat = chatOfRecord(record)
    if (!chat) return next()
    const questions = Array.isArray(request.questions) ? request.questions : []
    if (!questions.length) return next()

    let resolveAnswer
    let rejectAnswer
    const answer = new Promise((resolve, reject) => {
      resolveAnswer = resolve
      rejectAnswer = reject
    })
    const entry = { kind: 'question', questions, resolve: resolveAnswer, reject: rejectAnswer, record, chat }
    pushPending(pendingQuestions, chat, entry)
    const onAbort = () => {
      removePending(pendingQuestions, chat, entry)
      rejectAnswer(request.signal?.reason ?? new Error('aborted'))
    }
    request.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await im.send(chat, formatQuestions(questions), { session: record.sessionId })
    } catch (error) {
      request.signal?.removeEventListener('abort', onAbort)
      removePending(pendingQuestions, chat, entry)
      rejectAnswer(error)
      return await next()
    }
    try {
      return await answer
    } finally {
      request.signal?.removeEventListener('abort', onAbort)
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // im/message handler

  async function handleMessage(event, next) {
    const chat = event.message.chat.key
    const rawText = event.message.text.trim()

    // Approval bridge: claim explicit approve/deny replies while such a request is pending.
    const approval = peekPending(pendingApprovals, chat)
    if (approval) {
      if (matchApprove(rawText) || matchDeny(rawText)) {
        removePending(pendingApprovals, chat, approval)
        const allowed = matchApprove(rawText)
        approval.resolve(allowed ? 'allowed-once' : 'rejected')
        await reply(event, allowed ? '已允许。' : '已拒绝。')
        return { kind: 'handled', by: name, sessions: [approval.record.sessionId] }
      }
    }

    // User-question bridge: a pending question claims a plain reply (or /answer).
    const question = peekPending(pendingQuestions, chat)
    if (question) {
      let answerText
      if (rawText.startsWith('/answer ') || rawText.startsWith('/回答 ')) {
        answerText = rawText.replace(/^\/(?:answer|回答)\s+/u, '')
      } else if (!rawText.startsWith('/')) {
        answerText = rawText
      }
      if (answerText !== undefined) {
        removePending(pendingQuestions, chat, question)
        question.resolve(parseQuestionAnswer(question.questions, answerText))
        await reply(event, '已收到回答。')
        return { kind: 'handled', by: name, sessions: [question.record.sessionId] }
      }
    }

    const command = parseCommand(rawText)

    // Numbered pending selections (model/workspace).
    if (!command) {
      const pending = pendingSelections.get(chat)
      if (pending && pending.expiresAt > Date.now() && /^\d+$/.test(rawText)) {
        const index = Number(rawText) - 1
        if (index < 0 || index >= pending.options.length) {
          await reply(event, '编号无效，请重新选择，或发送 /取消。')
          return { kind: 'handled', by: name }
        }
        pendingSelections.delete(chat)
        return await completeSelection(event, pending, pending.options[index])
      }
      return next()
    }

    if (['取消', 'cancel'].includes(command.name)) {
      if (pendingSelections.has(chat)) {
        pendingSelections.delete(chat)
        await reply(event, '已取消当前选择。')
        return { kind: 'handled', by: name }
      }
      return next()
    }

    if (['workspace', 'project', '项目'].includes(command.name)) {
      const connector = ctx.get('imConnector')
      const currentBot = imBotFor(connector, event)
      if (currentBot?.options?.workspaceScope === 'single') {
        const cwd = currentBot.access?.dispatch?.cwd ?? '(未设置)'
        await reply(event, `当前项目访问范围为「单个工作区（锁定）」，已绑定工作目录：${cwd}。\n可在「编辑机器人 → 项目访问范围」改为「所有项目」。`)
        return { kind: 'handled', by: name }
      }
      const registry = ctx.get('workspaceRegistry')
      if (!registry?.list) {
        await reply(event, '当前 profile 没有工作区注册表，无法切换工作区。')
        return { kind: 'handled', by: name }
      }
      const workspaces = registry.list()
      if (!command.args) {
        pendingSelections.set(chat, {
          kind: 'workspace',
          options: workspaces,
          expiresAt: Date.now() + 5 * 60_000,
        })
        await reply(event, formatWorkspaceList(workspaces))
        return { kind: 'handled', by: name }
      }
      let selected
      if (/^\d+$/.test(command.args)) {
        const index = Number(command.args) - 1
        selected = workspaces[index]
      } else {
        selected = workspaces.find(ws => ws.title === command.args || ws.path === command.args)
          ?? workspaces.find(ws => ws.title.toLowerCase() === command.args.toLowerCase())
      }
      if (!selected) {
        await reply(event, `找不到工作区：${command.args}\n${formatWorkspaceList(workspaces)}`)
        return { kind: 'handled', by: name }
      }
      const result = await applyWorkspace(ctx, event, selected)
      await reply(event, result.error ?? `默认工作区已切换为「${selected.title}」（${selected.path}），下一条消息将使用新工作区的会话。`)
      return { kind: 'handled', by: name }
    }

    if (['reply', '回复'].includes(command.name)) {
      const connector = ctx.get('imConnector')
      const bot = imBotFor(connector, event)
      if (!bot) {
        await reply(event, '找不到当前机器人记录。')
        return { kind: 'handled', by: name }
      }
      const current = replyModeOf(bot)
      if (!command.args) {
        await reply(event, [
          `当前回复颗粒度：${REPLY_MODE_LABELS[current]}`,
          '可用：标准回复（standard）/ 完整回复（full）/ 摘要回复（summary）',
          '用法：/reply <standard|full|summary>',
        ].join('\n'))
        return { kind: 'handled', by: name }
      }
      const key = command.args.trim()
      const next = REPLY_MODE_ALIASES[key] ?? REPLY_MODE_ALIASES[key.toLowerCase()]
      if (!next) {
        await reply(event, `未知回复颗粒度：${key}。可用：standard / full / summary`)
        return { kind: 'handled', by: name }
      }
      try {
        await connector.update(bot.id, {
          options: { ...(bot.options ?? {}), replyMode: next },
        })
      } catch (error) {
        await reply(event, `切换回复颗粒度失败：${error instanceof Error ? error.message : String(error)}`)
        return { kind: 'handled', by: name }
      }
      await reply(event, `回复颗粒度已切换为「${REPLY_MODE_LABELS[next]}」。`)
      return { kind: 'handled', by: name }
    }

    if (['model', '模型'].includes(command.name)) {
      const llm = ctx.get('llm')
      const catalog = await readModelCatalog(llm)
      if (!catalog.length) {
        await reply(event, '当前没有可用的模型目录。')
        return { kind: 'handled', by: name }
      }
      if (!command.args) {
        const record = findDispatcherRecord(im, event)
        let current
        if (record) {
          try {
            const agent = await im.sessions.agent(record.sessionId)
            current = currentSelectionFor(agent)
          } catch {}
        }
        if (!current) {
          const connector = ctx.get('imConnector')
          const bot = imBotFor(connector, event)
          current = bot?.access?.dispatch
            ? { provider: bot.access.dispatch.provider, model: bot.access.dispatch.model }
            : undefined
        }
        const options = catalog.flatMap(({ provider, models }) =>
          models.map(model => ({ provider: provider.id, model: model.id })))
        pendingSelections.set(chat, {
          kind: 'model',
          options,
          expiresAt: Date.now() + 5 * 60_000,
        })
        await reply(event, formatModelList(catalog, current))
        return { kind: 'handled', by: name }
      }
      let providerId
      let modelId
      const parts = command.args.split(/\s+/u)
      if (parts.length === 1 && parts[0].includes('/')) {
        const at = parts[0].indexOf('/')
        providerId = parts[0].slice(0, at)
        modelId = parts[0].slice(at + 1)
      } else if (parts.length >= 2) {
        providerId = parts[0]
        modelId = parts.slice(1).join(' ')
      }
      const option = providerId && modelId
        ? { provider: providerId, model: modelId }
        : undefined
      if (!option) {
        await reply(event, '用法：/model，或 /model <provider>/<model>')
        return { kind: 'handled', by: name }
      }
      return await completeSelection(event, { kind: 'model' }, option)
    }

    if (['thoughtlevel', 'thought_level', 'thought-level', 'think', '思考'].includes(command.name)) {
      const record = findDispatcherRecord(im, event)
      if (!record) {
        await reply(event, '还没有活动会话；当前使用 provider 默认推理强度（h20 默认 max）。')
        return { kind: 'handled', by: name }
      }
      let agent
      try {
        agent = await im.sessions.agent(record.sessionId)
      } catch (error) {
        await reply(event, `无法读取当前会话模型：${error instanceof Error ? error.message : String(error)}`)
        return { kind: 'handled', by: name }
      }
      const current = currentSelectionFor(agent)
      if (!current) {
        await reply(event, '当前会话还没有模型路由。')
        return { kind: 'handled', by: name }
      }
      const llm = ctx.get('llm')
      let efforts = []
      try {
        const resolved = await llm?.resolveModelInfo?.(current.provider, current.model)
        efforts = readReasoningEfforts(resolved)
      } catch {}
      if (!command.args) {
        const lines = [
          `当前推理强度：${current.reasoningEffort ?? 'provider 默认'}`,
          ...(efforts.length
            ? [`可用：${efforts.map(effort => effort.id).join(' / ')}`, '用法：/thoughtlevel <级别>']
            : ['当前模型没有可配置的推理强度。']),
        ]
        await reply(event, lines.join('\n'))
        return { kind: 'handled', by: name }
      }
      const wanted = command.args.trim()
      if (efforts.length && !efforts.some(effort => effort.id === wanted)) {
        await reply(event, `无效的推理强度：${wanted}。可用：${efforts.map(effort => effort.id).join(' / ')}`)
        return { kind: 'handled', by: name }
      }
      try {
        agent.model.select({ ...current, reasoningEffort: wanted })
      } catch (error) {
        await reply(event, `设置推理强度失败：${error instanceof Error ? error.message : String(error)}`)
        return { kind: 'handled', by: name }
      }
      await reply(event, `推理强度已切换为 ${wanted}。`)
      return { kind: 'handled', by: name }
    }

    return next()
  }

  async function completeSelection(event, pending, option) {
    const chat = event.message.chat.key
    if (pending.kind === 'workspace') {
      const result = await applyWorkspace(ctx, event, option)
      await reply(event, result.error ?? `默认工作区已切换为「${option.title}」（${option.path}），下一条消息将使用新工作区的会话。`)
      return { kind: 'handled', by: name }
    }
    if (pending.kind === 'model') {
      try {
        const result = await applyModelSelection(ctx, event, option)
        if (result.error) await reply(event, result.error)
        else await reply(event, `模型已切换为 ${option.provider}/${option.model}。`)
      } catch (error) {
        await reply(event, `切换模型失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return { kind: 'handled', by: name }
    }
    return { kind: 'handled', by: name }
  }

  return {
    handleMessage,
    handleApprovalRequest,
    handleUserQuestionRequest,
    renderer,
    dispose() {
      for (const list of pendingApprovals.values()) {
        for (const entry of list) entry.resolve('unavailable')
      }
      for (const list of pendingQuestions.values()) {
        for (const entry of list) entry.reject(new Error('disposed'))
      }
      pendingApprovals.clear()
      pendingQuestions.clear()
      pendingSelections.clear()
    },
  }
}

function resolveWorkspacePath(registry, settings) {
  let workspaces = []
  try {
    workspaces = registry?.list?.() ?? []
  } catch {
    // A registry that cannot list workspaces falls back to the configured default path.
  }
  const existing = workspaces.find(ws =>
    (settings.workspacePath && ws.path === settings.workspacePath)
    || ws.title === settings.workspaceTitle)
  return existing?.path ?? defaultWeixinWorkspacePath(settings.workspacePath)
}

async function resolveDefaultModel(ctx, settings) {
  const configuredProvider = settings.defaultProvider.trim()
  const configuredModel = settings.defaultModel.trim()
  if (configuredProvider && configuredModel) {
    return { provider: configuredProvider, model: configuredModel }
  }
  const llm = ctx.get('llm')
  if (!llm?.listProviders) return undefined
  let providers = []
  try {
    providers = llm.listProviders() ?? []
  } catch {
    return undefined
  }
  for (const provider of providers) {
    if (configuredProvider && provider.id !== configuredProvider) continue
    let models
    try {
      models = await llm.listModels(provider.id)
    } catch {
      continue
    }
    if (!Array.isArray(models) || models.length === 0) continue
    if (configuredModel) {
      if (!models.some(model => model.id === configuredModel)) continue
      return { provider: provider.id, model: configuredModel }
    }
    return { provider: provider.id, model: models[0].id }
  }
  return undefined
}

export function apply(ctx, config = {}) {
  const settings = {
    workspacePath: '',
    workspaceTitle: DEFAULT_WORKSPACE_TITLE,
    defaultAgentPreset: 'standard',
    defaultProvider: '',
    defaultModel: '',
    defaultCwd: '',
    ...config,
  }
  const im = ctx.im
  const ext = createExtensions(ctx)
  ctx.effect(() => () => ext.dispose())
  if (!im?.outputs?.register) {
    ctx.logger?.warn?.('im-weixin-extensions: ctx.im.outputs is unavailable; renderer not registered')
  } else {
    ctx.effect(() => im.outputs.register(ext.renderer), 'im-weixin.renderer')
  }
  ctx.on('im/message', (event, next) => ext.handleMessage(event, next), { prepend: true })
  ctx.on('approval/request', (request, next) => ext.handleApprovalRequest(request, next))
  ctx.on('user-questions/request', (request, next) => ext.handleUserQuestionRequest(request, next))

  // Register the dedicated default workspace when the profile has the workspace registry
  // (desktop/web profiles do). An existing workspace with the configured title is reused.
  ctx.inject(['workspaceRegistry'], (scope) => {
    const registry = scope.workspaceRegistry
    let existing
    try {
      existing = registry.list().find(ws =>
        (settings.workspacePath && ws.path === settings.workspacePath)
        || ws.title === settings.workspaceTitle)
    } catch {
      // Fall through to creating the default workspace.
    }
    if (existing) return
    const path = defaultWeixinWorkspacePath(settings.workspacePath)
    mkdir(path, { recursive: true })
      .then(() => registry.create(path, settings.workspaceTitle))
      .catch((error) => {
        scope.logger?.warn?.(`im-weixin-extensions: default workspace could not be registered: ${error instanceof Error ? error.message : String(error)}`)
      })
  })

  // Give every Weixin bot the `weixin` output renderer and, when no dispatcher exists,
  // discover defaults from ctx.llm plus the Weixin workspace. Explicit plugin Config values
  // take precedence over discovery.
  ctx.inject(['imConnector'], (scope) => {
    const syncing = new Set()
    const warned = new Set()
    const sync = () => {
      let bots
      try {
        bots = scope.imConnector.list()
      } catch {
        return
      }
      for (const bot of bots) {
        if (bot.platform !== 'weixin' || syncing.has(bot.id)) continue
        const dispatch = bot.access?.dispatch
        if (dispatch && dispatch.output === 'weixin') continue
        syncing.add(bot.id)
        void (async () => {
          try {
            let nextDispatch
            if (dispatch) {
              nextDispatch = { ...dispatch, output: 'weixin' }
            } else {
              const selection = await resolveDefaultModel(ctx, settings)
              const cwd = settings.defaultCwd || resolveWorkspacePath(ctx.get('workspaceRegistry'), settings)
              if (!selection || !cwd) {
                if (!warned.has(bot.id)) {
                  warned.add(bot.id)
                  scope.logger?.warn?.(`im-weixin-extensions: bot ${bot.id} has no dispatcher and no default model could be resolved; set defaultProvider/defaultModel or edit the bot`)
                }
                return
              }
              nextDispatch = {
                agentPreset: settings.defaultAgentPreset || 'standard',
                provider: selection.provider,
                model: selection.model,
                cwd,
                output: 'weixin',
                delivery: 'steer',
              }
            }
            await scope.imConnector.update(bot.id, {
              access: {
                ...bot.access,
                dispatch: nextDispatch,
              },
            })
            warned.delete(bot.id)
          } catch (error) {
            scope.logger?.warn?.(`im-weixin-extensions: could not set default dispatch for bot ${bot.id}: ${error instanceof Error ? error.message : String(error)}`)
          } finally {
            syncing.delete(bot.id)
          }
        })()
      }
    }
    scope.effect(() => scope.imConnector.observe(sync))
    sync()
  })
}
