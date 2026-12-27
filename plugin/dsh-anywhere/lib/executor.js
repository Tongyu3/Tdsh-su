// lib/executor.js —— 进程内挂载 @deepseek-ai/dsh-acp 执行远端发来的指令
// Author: Tongyu3 | Repo: https://github.com/Tongyu3/dsh-anywhere
//
// 复用了 dsh-link 已验证的进程内 ACP 挂载 + adoptSession 机制，但把 TCP Socket 换成了
// 纯内存 Web Streams 管道（零端口占用、零子进程 spawn，Windows / macOS / Linux / Android Tdsh—su 通用）。
import fs from 'node:fs'

function createObjectPipe() {
  let ctrl
  const readable = new ReadableStream({
    start(c) { ctrl = c },
  })
  const writable = new WritableStream({
    write(chunk) {
      try { ctrl.enqueue(chunk) } catch {}
    },
    close() {
      try { ctrl.close() } catch {}
    },
    abort(err) {
      try { ctrl.error(err) } catch {}
    },
  })
  return { readable, writable }
}

/** 解析本机当前可用的默认模型（优先复用已有活跃会话的模型，其次查 llm provider 列表）。 */
async function resolveDefaultModelSelection(ctx, log) {
  const llm = ctx.get?.('llm')
  const validate = async (sel) => {
    if (!sel?.provider || !sel?.model) return null
    if (!llm?.resolveCallConfig) {
      return {
        provider: sel.provider,
        model: sel.model,
        ...(sel.reasoningEffort !== undefined ? { reasoningEffort: sel.reasoningEffort } : {}),
      }
    }
    try {
      const r = await llm.resolveCallConfig({
        provider: sel.provider,
        model: sel.model,
        ...(sel.reasoningEffort !== undefined ? { reasoningEffort: sel.reasoningEffort } : {}),
      })
      if (r?.provider && r?.model) {
        return {
          provider: r.provider,
          model: r.model,
          ...(r.reasoningEffort !== undefined ? { reasoningEffort: r.reasoningEffort } : {}),
        }
      }
    } catch {}
    return null
  }

  // 1) 优先继承本机现有活跃会话正在使用的模型（与用户在界面右下角选的模型一致）
  try {
    const agents = ctx.get?.('agents')
    const live = agents?.list?.() || []
    for (let i = live.length - 1; i >= 0; i--) {
      const cur = live[i]?.model?.current?.()
      if (cur?.provider && cur?.model) {
        const ok = await validate(cur)
        if (ok) return ok
      }
    }
  } catch {}

  // 2) 退路：从 llm 注册的 provider/model 目录中自动挑选第一个可用模型（优先 deepseek）
  try {
    const providers = [...(llm?.listProviders?.() || [])]
    providers.sort((a, b) => {
      const ad = /deepseek/i.test(String(a?.id || '')) ? 0 : 1
      const bd = /deepseek/i.test(String(b?.id || '')) ? 0 : 1
      return ad - bd
    })
    for (const p of providers) {
      if (!p?.id) continue
      let models = []
      try {
        models = (await llm.listModels?.(p.id)) || []
      } catch {
        continue
      }
      if (!Array.isArray(models) || !models.length) continue
      const ordered = [
        ...models.filter((m) => m?.default || m?.isDefault),
        ...models.filter((m) => !(m?.default || m?.isDefault)),
      ]
      for (const m of ordered) {
        if (!m?.id) continue
        const ok = await validate({ provider: p.id, model: m.id })
        if (ok) return ok
      }
    }
  } catch (e) {
    log?.(`自动解析默认模型失败（已忽略）: ${e?.message || e}`)
  }
  return null
}

/** 确保目标会话已绑定 provider/model，避免新会话或恢复会话报错 "has no provider/model"。 */
async function ensureSessionModel(ctx, sessionId, log) {
  try {
    const agents = ctx.get?.('agents')
    const agent = agents?.get?.(sessionId)
    if (!agent?.model) return
    const cur = agent.model.current?.()
    if (cur?.provider && cur?.model) return
    const sel = await resolveDefaultModelSelection(ctx, log)
    if (sel) {
      agent.model.select(sel)
      log?.(`已为远程会话 ${sessionId} 自动绑定模型: ${sel.provider}/${sel.model}`)
    }
  } catch (e) {
    log?.(`自动绑定远程会话模型失败（已忽略）: ${e?.message || e}`)
  }
}

/** 收养 ACP 创建的会话：补上权限预设与工作区归属，让目标设备的 DSH 界面能直接看到这次遥控会话。 */
async function adoptSession(ctx, sessionId, cwd, permissionPreset, log) {
  if (permissionPreset) {
    try {
      const presets = ctx.get?.('permissionPresets')
      const sessions = ctx.get?.('sessions')
      const session = sessions?.get?.(sessionId)
      if (presets && session) {
        presets.set(session, permissionPreset)
      }
    } catch (e) {
      log(`设置权限预设失败（已忽略）: ${e?.message || e}`)
    }
  }
  try {
    const registry = ctx.get?.('workspaceRegistry')
    if (!registry || !cwd) return
    let workspace = await registry.resolveByPath?.(cwd)
    if (!workspace) workspace = await registry.create?.(cwd)
    if (!workspace?.attachSession) return
    for (let i = 0; i < 8; i++) {
      try {
        await workspace.attachSession(sessionId)
        return
      } catch {
        await new Promise((r) => setTimeout(r, 350))
      }
    }
  } catch (e) {
    log(`归属工作区失败（已忽略）: ${e?.message || e}`)
  }
}

export class LocalAcpExecutor {
  constructor(ctx, { logger, getPolicy }) {
    this.ctx = ctx
    this.log = logger || (() => {})
    this.getPolicy = getPolicy || (() => ({ autoApprove: true, permissionPreset: 'danger-full-access' }))

    this.fiber = null
    this.writer = null
    this.initialized = false
    this.initPromise = null
    this.nextId = 0
    this.pending = new Map()
    this.notifyHandlers = new Set()
    this.peerSessions = new Map() // peerDeviceId -> { sessionId, cwd }
    this.disposed = false
  }

  async _ensureReady() {
    if (this.disposed) throw new Error('插件已卸载')
    if (this.initialized && this.fiber && this.writer) return
    if (this.initPromise) return this.initPromise

    this.initPromise = (async () => {
      const acp = await import('@deepseek-ai/dsh-acp')
      const c2s = createObjectPipe()
      const s2c = createObjectPipe()

      const serverStream = { readable: c2s.readable, writable: s2c.writable }
      this.writer = c2s.writable.getWriter()

      // 读取 ACP 服务端回传的 JSON-RPC 帧
      const reader = s2c.readable.getReader()
      ;(async () => {
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            this._onServerMsg(value)
          }
        } catch (e) {
          this.log(`ACP 内存通道结束: ${e?.message || e}`)
        } finally {
          this._reset(new Error('本机 ACP 通道已关闭'))
        }
      })()

      // 进程内挂载 ACP 服务端（自动解析并传入本机默认 provider/model，避免新会话无模型报错）
      const defaultSel = await resolveDefaultModelSelection(this.ctx, this.log)
      const acpConfig = { stream: serverStream }
      if (defaultSel?.provider && defaultSel?.model) {
        acpConfig.provider = defaultSel.provider
        acpConfig.model = defaultSel.model
        this.log(`ACP 自动继承本机模型: ${defaultSel.provider}/${defaultSel.model}`)
      }
      this.fiber = this.ctx.plugin(
        { name: 'anywhere-acp-inproc', apply: acp.apply, inject: acp.inject, Config: acp.Config },
        acpConfig,
      )

      await this._call('initialize', { protocolVersion: 1, clientCapabilities: {} }, 30000)
      this.initialized = true
      this.log('进程内 ACP 执行器已就绪')
    })()

    try {
      await this.initPromise
    } catch (e) {
      this._reset(e)
      throw e
    } finally {
      this.initPromise = null
    }
  }

  _reset(err) {
    this.initialized = false
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
    try { this.writer?.releaseLock?.() } catch {}
    this.writer = null
    try { this.fiber?.dispose?.() } catch {}
    this.fiber = null
  }

  dispose() {
    this.disposed = true
    this._reset(new Error('executor disposed'))
  }

  async _send(msg) {
    if (!this.writer) throw new Error('ACP 写入端未就绪')
    await this.writer.write(msg)
  }

  _call(method, params, timeoutMs = 600000) {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`本机执行 ${method} 超时（${Math.round(timeoutMs / 1000)}s）`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this._send({ jsonrpc: '2.0', id, method, params }).catch((e) => {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(e)
      })
    })
  }

  _onServerMsg(msg) {
    if (!msg || typeof msg !== 'object') return
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else p.resolve(msg.result)
      return
    }
    if (msg.id !== undefined && msg.method === 'session/request_permission') {
      const policy = this.getPolicy()
      const options = msg.params?.options ?? []
      const allow = options.find((o) => /allow/i.test(o.kind ?? '') || /allow/i.test(o.optionId ?? '')) ?? options[0]
      const reply = (policy.autoApprove && allow)
        ? { jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId: allow.optionId } } }
        : { jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } }
      this._send(reply).catch(() => {})
      return
    }
    if (msg.method) {
      for (const fn of this.notifyHandlers) {
        try { fn(msg.method, msg.params) } catch {}
      }
    }
  }

  _resolveCwd(wantCwd) {
    const cands = [wantCwd, process.env.DSH_WORKSPACE, process.cwd(), process.env.HOME].filter(Boolean)
    for (const dir of cands) {
      try {
        if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir
      } catch {}
    }
    return process.cwd()
  }

  /** 执行一条来自远端设备的自然语言任务并返回结果。 */
  async runTask({ peerId, task, cwd, sessionId, newSession, timeoutMs = 300000, onProgress }) {
    await this._ensureReady()
    const policy = this.getPolicy()
    const effCwd = this._resolveCwd(cwd)
    const prev = this.peerSessions.get(peerId)
    let sid = (!newSession && (sessionId || prev?.sessionId)) || null

    if (sid) {
      try {
        await this._call('session/resume', { sessionId: sid, cwd: effCwd, mcpServers: [] }, 30000)
      } catch {
        sid = null
      }
    }
    if (!sid) {
      const r = await this._call('session/new', { cwd: effCwd, mcpServers: [] }, 30000)
      sid = r?.sessionId
      if (!sid) throw new Error('无法在本机创建新会话')
      await adoptSession(this.ctx, sid, effCwd, policy.permissionPreset, this.log)
    }
    this.peerSessions.set(peerId, { sessionId: sid, cwd: effCwd })
    await ensureSessionModel(this.ctx, sid, this.log)

    const texts = []
    const directTexts = []
    const seenMsgIds = new Set()
    const toolCalls = []
    let lastProgressAt = 0
    const emitProgress = (force = false) => {
      if (!onProgress) return
      const now = Date.now()
      if (!force && now - lastProgressAt < 1200) return
      lastProgressAt = now
      try {
        const preview = (texts.join('') || directTexts.join('\n')).slice(-300)
        onProgress({
          sessionId: sid,
          textPreview: preview,
          toolCount: toolCalls.length,
          lastTool: toolCalls.length ? toolCalls[toolCalls.length - 1] : null,
        })
      } catch {}
    }

    const pushContentText = (content, bucket) => {
      if (!content) return
      if (typeof content === 'string') { bucket.push(content); return }
      if (Array.isArray(content)) {
        for (const item of content) pushContentText(item, bucket)
        return
      }
      if (content.type === 'text' && typeof content.text === 'string' && content.text) {
        bucket.push(content.text)
      } else if (content.content) {
        pushContentText(content.content, bucket)
      }
    }

    // 直连宿主机 session/event 镜像捕获：即使 ACP 流式分片被缓冲或格式变化，也能 100% 拿到本轮完整正文与工具结果
    const onSessionEvent = (session, event) => {
      try {
        const eventSid = session?.id || session?.header?.id
        if (eventSid !== sid) return
        if (event?.type === 'assistant/message') {
          const msg = event.data?.message
          if (!msg || (msg.id && seenMsgIds.has(msg.id))) return
          if (msg.id) seenMsgIds.add(msg.id)
          const blocks = Array.isArray(msg.content) ? msg.content : []
          for (const b of blocks) {
            if (b?.type === 'text' && typeof b.text === 'string' && b.text) {
              directTexts.push(b.text)
              emitProgress(false)
            }
          }
        }
      } catch {}
    }
    const disposeSessionListener = typeof this.ctx?.on === 'function'
      ? this.ctx.on('session/event', onSessionEvent)
      : null

    const onNotify = (method, params) => {
      if (method !== 'session/update' || params?.sessionId !== sid) return
      const u = params.update
      if (!u || typeof u !== 'object') return
      if (u.sessionUpdate === 'agent_message_chunk') {
        const before = texts.length
        pushContentText(u.content, texts)
        if (texts.length > before) emitProgress(false)
      } else if (u.sessionUpdate === 'tool_call') {
        toolCalls.push({ id: u.toolCallId, title: u.title || u.kind || 'tool', status: u.status || 'running', summary: '' })
        emitProgress(true)
      } else if (u.sessionUpdate === 'tool_call_update') {
        const hit = toolCalls.find((c) => c.id === u.toolCallId)
        if (hit) {
          if (u.status) hit.status = u.status
          if (u.title) hit.title = u.title
          if (u.content) {
            const parts = []
            pushContentText(u.content, parts)
            if (parts.length) hit.summary = parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 180)
          }
          emitProgress(false)
        }
      }
    }

    this.notifyHandlers.add(onNotify)
    try {
      const res = await this._call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: task }],
      }, timeoutMs)
      // 给 Web Streams 内存管道 80ms 排空尾帧，确保最后一段 assistant 文本完整落袋
      await new Promise((r) => setTimeout(r, 80))
      const acpText = texts.join('').trim()
      const directText = directTexts.join('\n').trim()
      const fullText = acpText.length >= directText.length ? acpText : directText
      const parts = []
      if (fullText) parts.push(fullText)
      if (toolCalls.length) {
        const toolLines = toolCalls.map((c) =>
          `• ${c.title}${c.status ? ` [${c.status}]` : ''}${c.summary ? `：${c.summary}` : ''}`
        )
        parts.push((fullText ? '\n\n' : '') + '【对端执行步骤】\n' + toolLines.join('\n'))
      }
      const transcript = parts.join('').trim() || '（对端已完成执行，无文本输出）'
      return {
        sessionId: sid,
        cwd: effCwd,
        stopReason: res?.stopReason || 'end_turn',
        text: fullText || '（对端已完成执行，无文本输出）',
        toolCalls: toolCalls.map(({ title, status, summary }) => ({ title, status, summary })),
        transcript,
      }
    } finally {
      this.notifyHandlers.delete(onNotify)
      try { if (typeof disposeSessionListener === 'function') disposeSessionListener() } catch {}
    }
  }
}
