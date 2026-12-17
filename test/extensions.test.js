import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply, createExtensions } from '../lib/extensions.js'

function createFakeContext(overrides = {}) {
  const services = new Map(Object.entries(overrides.services ?? {}))
  const im = {
    send: async () => ({ ok: true }),
    outputs: { register: () => () => {} },
    sessions: {
      get: () => undefined,
      list: () => [],
      of: () => undefined,
      agent: async () => { throw new Error('no agent') },
    },
    ...(overrides.im ?? {}),
  }
  const ctx = {
    im,
    get: name => services.get(name),
    logger: { warn() {}, debug() {}, info() {} },
    ...(overrides.ctx ?? {}),
  }
  return { ctx, im, services }
}

function messageEvent(text, replies, extra = {}) {
  return {
    message: {
      chat: { key: 'weixin:app-1|user:u1', ref: { id: 'user:u1', type: 'direct' } },
      text,
      ...(extra.message ?? {}),
    },
    source: { id: 'source-1', ...(extra.source ?? {}) },
    bot: { id: 'weixin:app-1' },
    reply: async (content) => { replies.push(String(content)); return { ok: true } },
    send: async (content) => { replies.push(String(content)); return { ok: true } },
    deliver: async () => {},
    ...(extra.event ?? {}),
  }
}

test('weixin renderer publishes final assistant text on turn end', async () => {
  const { ctx } = createFakeContext()
  const ext = createExtensions(ctx)
  const sent = []
  const io = { send: async (content) => { sent.push(content); return { ok: true } }, stream: async () => { throw new Error('unused') } }
  const activity = {
    session: { sessionId: 's-1', output: 'weixin' },
    turn: 1,
    status: 'done',
    segments: [
      { kind: 'reasoning', text: 'hidden' },
      { kind: 'text', text: 'hello ' },
      { kind: 'tool', callId: 'c1', name: 'bash', args: '{}', status: 'done' },
      { kind: 'text', text: 'world' },
    ],
    trigger: { chat: { key: 'weixin:app-1|user:u1' } },
    startedAt: 1,
    updatedAt: 2,
  }
  const handle = ext.renderer.begin(activity, io)
  handle.update(activity, 'delta')
  await handle.end(activity)
  assert.deepEqual(sent, ['hello\n\nworld'])
})

test('/workspace lists, selects by number, and updates the bot dispatch cwd', async () => {
  const workspaces = [
    { id: 'w1', title: '微信默认', path: '/tmp/weixin-default' },
    { id: 'w2', title: 'Other', path: '/tmp/other' },
  ]
  let updated
  const bot = {
    id: 'bot-local',
    satoriId: 'weixin:app-1',
    access: {
      users: [], chats: [], writable: true,
      dispatch: { agentPreset: 'standard', provider: 'h20', model: 'DeepSeek-V4.1-Flash-1214', cwd: workspaces[0].path },
    },
  }
  const connector = {
    list: () => [bot],
    update: async (id, patch) => { updated = { id, patch }; return { ...bot, ...patch } },
  }
  const { ctx } = createFakeContext({
    services: {
      workspaceRegistry: { list: () => workspaces },
      imConnector: connector,
    },
  })
  const ext = createExtensions(ctx)
  const replies = []
  const listed = await ext.handleMessage(messageEvent('/workspace', replies), async () => ({ kind: 'ignored' }))
  assert.equal(listed.kind, 'handled')
  assert.match(replies[0], /1\. 微信默认/)
  const picked = await ext.handleMessage(messageEvent('2', replies), async () => ({ kind: 'ignored' }))
  assert.equal(picked.kind, 'handled')
  assert.equal(updated.id, 'bot-local')
  assert.equal(updated.patch.access.dispatch.cwd, '/tmp/other')
  assert.match(replies[1], /Other/)
})

test('/workspace is locked when bot options.workspaceScope is single', async () => {
  let updated = false
  const workspaces = [
    { id: 'w1', title: '微信默认', path: '/tmp/weixin-default' },
    { id: 'w2', title: 'Other', path: '/tmp/other' },
  ]
  const bot = {
    id: 'bot-local',
    satoriId: 'weixin:app-1',
    options: { workspaceScope: 'single' },
    access: {
      users: [], chats: [], writable: true,
      dispatch: { agentPreset: 'standard', provider: 'h20', model: 'DeepSeek-V4.1-Flash-1214', cwd: workspaces[0].path },
    },
  }
  const connector = {
    list: () => [bot],
    update: async () => { updated = true; return bot },
  }
  const { ctx } = createFakeContext({
    services: {
      workspaceRegistry: { list: () => workspaces },
      imConnector: connector,
    },
  })
  const ext = createExtensions(ctx)
  const replies = []
  const result = await ext.handleMessage(messageEvent('/workspace', replies), async () => ({ kind: 'ignored' }))
  assert.equal(result.kind, 'handled')
  assert.match(replies[0], /单个工作区（锁定）/)
  assert.equal(updated, false)
})

test('weixin renderer supports summary and full reply granularity from bot options', async () => {
  const activity = {
    session: { sessionId: 's-1', output: 'weixin', key: 'im:dispatcher:im-connector:bot-1' },
    turn: 1,
    status: 'done',
    segments: [
      { kind: 'text', text: 'first text' },
      { kind: 'tool', callId: 'c1', name: 'bash', args: '{"cmd":"ls"}', status: 'done', result: 'a.txt' },
      { kind: 'text', text: 'last text' },
    ],
    trigger: { chat: { key: 'weixin:app-1|user:u1' } },
    startedAt: 1,
    updatedAt: 2,
  }
  for (const [mode, expected] of [
    ['summary_changes', 'last text'],
    ['assistant_toolcalls_changes', 'first text\n\n🔧 工具 bash ✓'],
  ]) {
    const bot = { id: 'bot-1', options: { replyMode: mode } }
    const { ctx } = createFakeContext({
      services: { imConnector: { get: () => bot, list: () => [bot], update: async () => bot } },
    })
    const ext = createExtensions(ctx)
    const sent = []
    const io = { send: async (content) => { sent.push(content); return { ok: true } }, stream: async () => { throw new Error('unused') } }
    const handle = ext.renderer.begin(activity, io)
    await handle.end(activity)
    assert.ok(sent[0].includes(expected), `${mode}: ${sent[0]}`)
    if (mode === 'summary_changes') assert.ok(!sent[0].includes('first text'))
    if (mode === 'assistant_toolcalls_changes') assert.ok(sent[0].includes('参数: {"cmd":"ls"}'))
  }
})

test('/reply lists and changes reply granularity', async () => {
  let updated
  const bot = { id: 'bot-local', satoriId: 'weixin:app-1', options: {}, access: { dispatch: { cwd: '/tmp/x' } } }
  const connector = {
    list: () => [bot],
    get: () => bot,
    update: async (id, patch) => { updated = { id, patch }; Object.assign(bot, patch); return bot },
  }
  const { ctx } = createFakeContext({ services: { imConnector: connector } })
  const ext = createExtensions(ctx)
  const replies = []
  await ext.handleMessage(messageEvent('/reply', replies), async () => ({ kind: 'ignored' }))
  assert.match(replies[0], /标准回复/)
  await ext.handleMessage(messageEvent('/reply full', replies), async () => ({ kind: 'ignored' }))
  assert.equal(updated.patch.options.replyMode, 'assistant_toolcalls_changes')
  assert.match(replies[1], /完整回复/)
})

test('/model switches the live dispatcher agent model without resetting composition', async () => {
  const selected = []
  const agent = {
    model: {
      current: () => ({ provider: 'h20', model: 'DeepSeek-V4.1-Flash-1214' }),
      select: selection => selected.push(selection),
    },
  }
  const record = {
    sessionId: 'im-session-1',
    owner: 'dispatcher',
    bindings: [{ chat: 'weixin:app-1|user:u1', writable: true, home: true }],
  }
  const llm = {
    listProviders: () => [{ id: 'h20', name: 'h20' }],
    listModels: async (provider) => provider === 'h20' ? [{ id: 'DeepSeek-V4.1-Flash-1214' }, { id: 'Qwen4-35B-A3B' }] : [],
  }
  const { ctx, im } = createFakeContext({
    services: { llm },
    im: {
      sessions: {
        get: (key) => key === 'im:dispatcher:source-1' ? record : undefined,
        list: () => [record],
        of: () => record,
        agent: async () => agent,
      },
    },
  })
  const ext = createExtensions(ctx)
  const replies = []
  await ext.handleMessage(messageEvent('/model', replies), async () => ({ kind: 'ignored' }))
  assert.match(replies[0], /1\. h20\/DeepSeek-V4\.1-Flash-1214/)
  const result = await ext.handleMessage(messageEvent('2', replies), async () => ({ kind: 'ignored' }))
  assert.equal(result.kind, 'handled')
  assert.deepEqual(selected, [{ provider: 'h20', model: 'Qwen4-35B-A3B' }])
  assert.match(replies[1], /Qwen4-35B-A3B/)
})

test('approval request waits for an /approve reply from the bound chat', async () => {
  const sends = []
  let record = {
    sessionId: 'im-session-1',
    owner: 'dispatcher',
    bindings: [{ chat: 'weixin:app-1|user:u1', writable: true, home: true }],
  }
  const im = {
    send: async (chat, text) => { sends.push({ chat, text }); return { ok: true } },
    sessions: {
      of: (sessionId) => sessionId === 'im-session-1' ? record : undefined,
      get: () => record,
      list: () => [record],
      agent: async () => ({ model: { current: () => undefined, select() {} } }),
    },
    outputs: { register: () => () => {} },
  }
  const { ctx } = createFakeContext({
    im,
    services: { imConnector: { list: () => [], update: async () => ({}) } },
  })
  const ext = createExtensions(ctx)
  const controller = new AbortController()
  const request = {
    agent: { session: { id: 'im-session-1' } },
    toolName: 'bash',
    reason: 'run a command',
    signal: controller.signal,
  }
  let calledNext = false
  const pending = ext.handleApprovalRequest(request, async () => { calledNext = true; return 'unavailable' })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(sends.length, 1)
  assert.match(sends[0].text, /需要权限确认：bash/)
  const replies = []
  const handled = await ext.handleMessage(messageEvent('/approve', replies), async () => ({ kind: 'ignored' }))
  assert.equal(handled.kind, 'handled')
  assert.equal(await pending, 'allowed-once')
  assert.equal(calledNext, false)
  assert.match(replies[0], /已允许/)
})

test('commands do not borrow a dispatcher bound to another chat', async () => {
  let agentCalled = false
  let updated
  const otherRecord = {
    sessionId: 'im-session-other',
    owner: 'dispatcher',
    bindings: [{ chat: 'weixin:app-1|user:other', writable: true, home: true }],
  }
  const bot = {
    id: 'bot-local',
    satoriId: 'weixin:app-1',
    access: {
      users: [],
      chats: [],
      writable: true,
      dispatch: { agentPreset: 'standard', provider: 'p1', model: 'm1', cwd: '/tmp/weixin-default' },
    },
  }
  const connector = {
    list: () => [bot],
    get: () => bot,
    update: async (id, patch) => { updated = { id, patch }; return { ...bot, ...patch } },
  }
  const llm = {
    listProviders: () => [{ id: 'p1', name: 'p1' }],
    listModels: async () => [{ id: 'm1' }, { id: 'm2' }],
  }
  const im = {
    send: async () => ({ ok: true }),
    outputs: { register: () => () => {} },
    sessions: {
      get: () => otherRecord,
      list: () => [otherRecord],
      of: () => otherRecord,
      agent: async () => { agentCalled = true; throw new Error('must not touch another chat record') },
    },
  }
  const { ctx } = createFakeContext({ im, services: { imConnector: connector, llm } })
  const ext = createExtensions(ctx)
  const replies = []
  await ext.handleMessage(messageEvent('/model', replies), async () => ({ kind: 'ignored' }))
  const result = await ext.handleMessage(messageEvent('2', replies), async () => ({ kind: 'ignored' }))
  assert.equal(result.kind, 'handled')
  assert.equal(agentCalled, false)
  assert.equal(updated.id, 'bot-local')
  assert.equal(updated.patch.access.dispatch.model, 'm2')
})

test('already-aborted approval and question requests fall through to next', async () => {
  const controller = new AbortController()
  controller.abort()
  let sent = 0
  const record = {
    sessionId: 'im-session-1',
    owner: 'dispatcher',
    bindings: [{ chat: 'weixin:app-1|user:u1', writable: true, home: true }],
  }
  const im = {
    send: async () => { sent += 1; return { ok: true } },
    outputs: { register: () => () => {} },
    sessions: {
      of: () => record,
      get: () => record,
      list: () => [record],
      agent: async () => ({ model: { current: () => undefined, select() {} } }),
    },
  }
  const { ctx } = createFakeContext({ im, services: { imConnector: { list: () => [], update: async () => ({}) } } })
  const ext = createExtensions(ctx)
  const approvalResult = await ext.handleApprovalRequest({
    agent: { session: { id: 'im-session-1' } },
    toolName: 'bash',
    signal: controller.signal,
  }, async () => 'next-approval')
  assert.equal(approvalResult, 'next-approval')
  const questionResult = await ext.handleUserQuestionRequest({
    agent: { session: { id: 'im-session-1' } },
    questions: [{ id: 'q1', question: 'continue?' }],
    signal: controller.signal,
  }, async () => 'next-question')
  assert.equal(questionResult, 'next-question')
  assert.equal(sent, 0)
})

test('full reply granularity truncates oversized tool details', async () => {
  const bot = { id: 'bot-1', options: { replyMode: 'assistant_toolcalls_changes' } }
  const { ctx } = createFakeContext({
    services: { imConnector: { get: () => bot, list: () => [bot], update: async () => bot } },
  })
  const ext = createExtensions(ctx)
  const sent = []
  const io = { send: async (content) => { sent.push(content); return { ok: true } }, stream: async () => { throw new Error('unused') } }
  const activity = {
    session: { sessionId: 's-1', output: 'weixin', key: 'im:dispatcher:im-connector:bot-1' },
    turn: 1,
    status: 'done',
    segments: [
      { kind: 'tool', callId: 'c1', name: 'bash', args: 'x'.repeat(5000), status: 'done', result: 'y'.repeat(5000) },
    ],
    trigger: { chat: { key: 'weixin:app-1|user:u1' } },
    startedAt: 1,
    updatedAt: 2,
  }
  const handle = ext.renderer.begin(activity, io)
  await handle.end(activity)
  assert.equal(sent.length, 1)
  assert.ok(sent[0].length < 3000, `expected truncated reply, got ${sent[0].length} chars`)
  assert.match(sent[0], /…/)
})

test('apply registers the configured workspace and discovers default dispatch choices', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-im-weixin-ext-'))
  try {
    const updates = []
    const created = []
    let workspaces = []
    const bot = { id: 'bot-1', platform: 'weixin', access: { users: [], chats: [], writable: true } }
    const connector = {
      list: () => [bot],
      observe: () => () => {},
      update: async (id, patch) => { updates.push({ id, patch }); Object.assign(bot, patch); return bot },
    }
    const llm = {
      listProviders: () => [{ id: 'p1', name: 'p1' }],
      listModels: async () => [{ id: 'm1', name: 'm1' }],
    }
    const registry = {
      list: () => workspaces,
      create: async (path, title) => {
        created.push({ path, title })
        workspaces = [{ id: 'w1', path, title }]
        return workspaces[0]
      },
    }
    const ctx = {
      im: {
        outputs: { register: () => () => {} },
        sessions: { get() {}, list: () => [], of() {} },
        send: async () => ({}),
      },
      get: name => ({ imConnector: connector, llm, workspaceRegistry: registry })[name],
      logger: { warn() {}, debug() {}, info() {} },
      effect: (fn) => {
        const dispose = fn()
        return () => { if (typeof dispose === 'function') dispose() }
      },
      on: () => {},
      inject: (_deps, callback) => callback({
        imConnector: connector,
        workspaceRegistry: registry,
        get: ctx.get,
        logger: ctx.logger,
        effect: ctx.effect,
      }),
    }
    apply(ctx, { workspacePath: dir, workspaceTitle: '微信测试', defaultAgentPreset: 'standard' })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(created.length, 1)
    assert.deepEqual(created[0], { path: dir, title: '微信测试' })
    assert.equal(updates.length, 1)
    assert.deepEqual(updates[0].patch.access.dispatch, {
      agentPreset: 'standard',
      provider: 'p1',
      model: 'm1',
      cwd: dir,
      output: 'weixin',
      delivery: 'steer',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
