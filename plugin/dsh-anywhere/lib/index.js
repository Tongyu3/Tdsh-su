// lib/index.js —— dsh-anywhere 宿主机入口
//
// 提供：
//   1. 跨公网 AES-256-GCM 端到端加密双向通道（默认公共 MQTT-WSS 开箱即用，支持自建 WebSocket 中继）
//   2. 双向设备发现、心跳在线状态与扫码/口令绑定
//   3. 进程内 ACP 执行器（手机 ↔ 电脑双向互控，目标设备界面实时可见）
//   4. HTTP API（/anywhere/api 与 /api/dsh-anywhere）供前端「设置 → Anywhere」及右侧栏「dsh anywhere」调用
//   5. 4 个 AI 工具（anywhere_devices / anywhere_ask / anywhere_status / anywhere_pair）
//      + systemPrompt 自动路由提示（说「用电脑…」「用手机…」「用<设备名>…」即可自然语言触发遥控）
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_RELAY_URL,
  encodePairingUri,
  generateRoomId,
  generateSecret,
  parsePairingInput,
} from './crypto.js'
import { loadState, saveState } from './state.js'
import { RelayTransport, testRelayUrl } from './transport.js'
import { LocalAcpExecutor } from './executor.js'
import {
  AnywhereFileManager,
  deleteLocalSync,
  getLocalDownloadDir,
  getLocalRoots,
  handleFsRequest,
  listLocalDirSync,
  mkdirLocalSync,
  readLocalFile,
  renameLocalSync,
  writeLocalFile,
} from './files.js'
import {
  AnywhereSessionManager,
  listLocalSessions,
} from './sessions.js'
import { ORIGIN_INFO } from './origin.js'

export const name = 'anywhere'
export const inject = ['tools']

const PKG = 'dsh-anywhere'
const ONLINE_TTL_MS = 95_000

const PC_ALIASES = new Set([
  '电脑', 'pc', 'computer', 'desktop', 'laptop', '主机', '台式机', '笔记本',
  'mac', 'macbook', 'windows', 'win', 'linux', '电脑端', 'pc端',
])
const PHONE_ALIASES = new Set([
  '手机', 'phone', 'mobile', 'android', 'tdsh', '手机端', '移动端',
])

function roleLabel(role) {
  return role === 'phone' ? '手机' : '电脑'
}

export function apply(ctx) {
  const log = (m) => { try { ctx.logger?.info?.(`[${PKG}] ${m}`) } catch {} }
  const state = loadState()

  // 挂起的远端调用（reqId -> { resolve, reject, timer, targetName, startedAt, lastProgress }）
  const pendingCalls = new Map()
  // 正在本机执行的来自远端的任务（reqId -> { from, fromName, task, startedAt }）
  const activeInbound = new Map()
  // 已完成但等待对方 task_res_ack 确认的重发队列（reqId -> { timer, attempts }）
  const pendingResultAcks = new Map()
  // 已收过的 task_res 去重（防止重发产生重复历史）
  const receivedTaskResults = new Set()
  // 挂起的远程文件请求（fsId -> { resolve, reject, timer }）
  const pendingFsCalls = new Map()
  // 挂起的 Ping（pingId -> { resolve, timer, t0 }）
  const pendingPings = new Map()

  const executor = new LocalAcpExecutor(ctx, {
    logger: log,
    getPolicy: () => ({
      autoApprove: state.autoApprove !== false,
      permissionPreset: state.permissionPreset || 'danger-full-access',
    }),
  })

  function selfMeta() {
    return {
      deviceId: state.deviceId,
      name: state.name,
      role: state.role,
      platform: process.platform,
      arch: process.arch,
      cwd: process.env.DSH_WORKSPACE || process.cwd(),
      allowRemote: state.allowRemote !== false,
      allowRemoteFiles: state.allowRemoteFiles !== false,
      host: (() => { try { return os.hostname() } catch { return '' } })(),
      originTag: ORIGIN_INFO.tag,
    }
  }

  function peerList() {
    const now = Date.now()
    return Object.values(state.peers)
      .filter((p) => p && p.deviceId && p.deviceId !== state.deviceId)
      .map((p) => ({
        ...p,
        online: typeof p.lastSeen === 'number' && (now - p.lastSeen) < ONLINE_TTL_MS,
        isDefault: state.defaultTarget === p.deviceId,
      }))
      .sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || (b.lastSeen || 0) - (a.lastSeen || 0))
  }

  function recordPeer(dev) {
    if (!dev || !dev.deviceId || dev.deviceId === state.deviceId) return
    const prev = state.peers[dev.deviceId] || {}
    state.peers[dev.deviceId] = {
      deviceId: dev.deviceId,
      name: String(dev.name || prev.name || (dev.role === 'phone' ? '远端手机' : '远端电脑')).slice(0, 40),
      role: dev.role === 'phone' ? 'phone' : 'pc',
      platform: dev.platform || prev.platform || '',
      cwd: dev.cwd || prev.cwd || '',
      allowRemote: dev.allowRemote !== false,
      allowRemoteFiles: dev.allowRemoteFiles !== false,
      lastSeen: Date.now(),
    }
    saveState(state)
  }

  function recordTaskHistory(entry) {
    state.recentTasks = [entry, ...(state.recentTasks || [])].slice(0, 20)
    saveState(state)
  }

  /** 根据自然语言目标（"电脑"/"手机"/自定义名称/ID/留空默认）解析目标设备。 */
  function resolveTarget(rawQuery) {
    const list = peerList()
    if (!list.length) return { peer: null, reason: '尚未绑定任何对端设备。请先在「设置 → Anywhere」扫码或粘贴绑定口令。' }

    const q = String(rawQuery || '').trim()
    const ql = q.toLowerCase()

    if (!q || ql === 'default' || ql === '默认') {
      if (state.defaultTarget) {
        const def = list.find((p) => p.deviceId === state.defaultTarget)
        if (def) return { peer: def }
      }
      const online = list.filter((p) => p.online)
      if (online.length === 1) return { peer: online[0] }
      // 优先挑选与本机角色互补的在线设备（手机默认连电脑，电脑默认连手机）
      const opposite = state.role === 'phone' ? 'pc' : 'phone'
      const oppOnline = online.find((p) => p.role === opposite)
      if (oppOnline) return { peer: oppOnline }
      if (online.length > 1) {
        return {
          peer: null,
          reason: `当前有多台在线设备（${online.map((p) => `${p.name}[${roleLabel(p.role)}]`).join('、')}），请指定设备名或先设为默认目标。`,
        }
      }
      return { peer: list[0] }
    }

    // 1) 精确 deviceId
    const byId = list.find((p) => p.deviceId === q)
    if (byId) return { peer: byId }

    // 2) 精确名称
    const byExact = list.find((p) => p.name.toLowerCase() === ql)
    if (byExact) return { peer: byExact }

    // 3) 名称包含（在线优先）
    const bySub = list.filter((p) => p.name.toLowerCase().includes(ql) || ql.includes(p.name.toLowerCase()))
    if (bySub.length) {
      return { peer: bySub.find((p) => p.online) || bySub[0] }
    }

    // 4) 角色别名匹配（如 "电脑" / "pc" / "手机" / "phone"）
    let wantRole = ''
    if (PC_ALIASES.has(ql) || /电脑|台式|笔记本|pc|computer|desktop|laptop|mac/i.test(q)) wantRole = 'pc'
    else if (PHONE_ALIASES.has(ql) || /手机|phone|mobile|android|tdsh/i.test(q)) wantRole = 'phone'
    if (wantRole) {
      const matched = list.filter((p) => p.role === wantRole)
      if (matched.length) return { peer: matched.find((p) => p.online) || matched[0] }
      return {
        peer: null,
        reason: `未找到类型为「${roleLabel(wantRole)}」的已绑定设备。当前已绑定：${list.map((p) => `${p.name}(${roleLabel(p.role)})`).join('、')}`,
      }
    }

    return {
      peer: null,
      reason: `未找到名为「${q}」的已绑定设备。当前已绑定：${list.map((p) => `${p.name}(${roleLabel(p.role)})`).join('、')}`,
    }
  }

  // ── E2EE 中继通信 ────────────────────────────────────────────────────────
  const transport = new RelayTransport({
    deviceId: state.deviceId,
    roomId: state.roomId,
    secret: state.secret,
    relayUrl: state.relayUrl,
    logger: log,
    onStateChange: (info) => {
      if (info.status === 'connected') {
        transport.send({ type: 'hello', device: selfMeta(), wantReply: true })
      }
    },
    onMessage: (msg) => {
      handleRelayMessage(msg).catch((e) => log(`处理远端消息异常: ${e?.message || e}`))
    },
  })

  if (state.enabled) {
    transport.start()
  }

  const fileManager = new AnywhereFileManager({
    getState: () => state,
    getTransport: () => transport,
    getPeerName: (pid) => state.peers[pid]?.name || pid || '远端设备',
    logger: log,
  })

  const sessionManager = new AnywhereSessionManager({
    ctx,
    getState: () => state,
    getTransport: () => transport,
    getPeerName: (pid) => state.peers[pid]?.name || pid || '远端设备',
    logger: log,
  })

  // 定期发送在线心跳，让对端实时掌握在线状态
  const hbTimer = setInterval(() => {
    if (state.enabled && transport.status === 'connected') {
      transport.send({ type: 'hb', device: selfMeta() })
    }
  }, 35_000)
  if (typeof hbTimer.unref === 'function') hbTimer.unref()

  /** 可靠回传 task_res：等待重连 + 分片节流发送 + 未收到对方 task_res_ack 前自动重试 4 次。 */
  function deliverTaskResult(payload) {
    const reqId = payload.reqId
    const prev = pendingResultAcks.get(reqId)
    if (prev) {
      clearTimeout(prev.timer)
      pendingResultAcks.delete(reqId)
    }
    const maxAttempts = 5
    const entry = { attempts: 0, timer: null }
    pendingResultAcks.set(reqId, entry)

    const sendOnce = async () => {
      if (!pendingResultAcks.has(reqId)) return
      entry.attempts++
      // 每次重试给新 msg id 避免被对端 seenIds 误过滤，但保留相同 reqId 供对端去重
      const msg = { ...payload, id: crypto.randomBytes(8).toString('hex') }
      try {
        await transport.sendReliable(msg, { waitConnectMs: 25_000 })
      } catch {}
      if (!pendingResultAcks.has(reqId)) return
      if (entry.attempts < maxAttempts) {
        entry.timer = setTimeout(() => { sendOnce().catch(() => {}) }, 3500 * entry.attempts)
        if (typeof entry.timer.unref === 'function') entry.timer.unref()
      } else {
        pendingResultAcks.delete(reqId)
      }
    }
    sendOnce().catch(() => {})
  }

  async function handleRelayMessage(msg) {
    if (!msg || typeof msg !== 'object') return
    if (msg.to && msg.to !== state.deviceId) return
    if (await fileManager.handleMessage(msg)) return
    if (await sessionManager.handleMessage(msg)) return

    switch (msg.type) {
      case 'hello':
      case 'hb': {
        if (msg.device) recordPeer(msg.device)
        if (msg.type === 'hello' && msg.wantReply) {
          transport.send({ type: 'hello', to: msg.from, device: selfMeta(), wantReply: false })
        }
        return
      }
      case 'ping': {
        if (msg.device) recordPeer(msg.device)
        transport.send({ type: 'pong', to: msg.from, pingId: msg.pingId, device: selfMeta() })
        return
      }
      case 'pong': {
        if (msg.device) recordPeer(msg.device)
        const p = pendingPings.get(msg.pingId)
        if (p) {
          pendingPings.delete(msg.pingId)
          clearTimeout(p.timer)
          p.resolve({ ok: true, ms: Date.now() - p.t0, peer: msg.device })
        }
        return
      }
      case 'task_req': {
        if (msg.device) recordPeer(msg.device)
        const reqId = String(msg.reqId || '')
        if (!reqId) return
        if (!state.allowRemote) {
          deliverTaskResult({
            type: 'task_res',
            to: msg.from,
            reqId,
            ok: false,
            error: `目标设备「${state.name}」在设置中关闭了「允许被远程遥控」`,
            device: selfMeta(),
          })
          return
        }
        const taskText = String(msg.task || '').trim()
        if (!taskText) {
          deliverTaskResult({ type: 'task_res', to: msg.from, reqId, ok: false, error: '指令内容为空', device: selfMeta() })
          return
        }
        const fromName = msg.device?.name || state.peers[msg.from]?.name || msg.from
        const startedAt = Date.now()
        activeInbound.set(reqId, { reqId, from: msg.from, fromName, task: taskText.slice(0, 120), startedAt })
        log(`收到来自「${fromName}」的遥控任务: ${taskText.slice(0, 80)}`)
        transport.send({ type: 'task_ack', to: msg.from, reqId, device: selfMeta() })

        try {
          const result = await executor.runTask({
            peerId: msg.from,
            task: taskText,
            cwd: msg.cwd,
            sessionId: msg.sessionId,
            newSession: Boolean(msg.newSession),
            timeoutMs: Math.min(Math.max(Number(msg.timeoutMs) || 300_000, 15_000), 900_000),
            onProgress: (prog) => {
              transport.send({ type: 'task_prog', to: msg.from, reqId, progress: prog })
            },
          })
          const outText = String(result?.transcript || result?.text || '').slice(0, 8000)
          recordTaskHistory({
            reqId,
            dir: 'in',
            peerName: fromName,
            task: taskText.slice(0, 160),
            output: outText,
            sessionId: result?.sessionId || '',
            toolCount: result?.toolCalls?.length || 0,
            ok: true,
            ms: Date.now() - startedAt,
            at: new Date().toISOString(),
          })
          deliverTaskResult({
            type: 'task_res',
            to: msg.from,
            reqId,
            task: taskText.slice(0, 160),
            ok: true,
            result,
            ms: Date.now() - startedAt,
            device: selfMeta(),
          })
        } catch (err) {
          const errMsg = err?.message || String(err)
          recordTaskHistory({
            reqId,
            dir: 'in',
            peerName: fromName,
            task: taskText.slice(0, 160),
            output: '',
            ok: false,
            error: errMsg.slice(0, 500),
            ms: Date.now() - startedAt,
            at: new Date().toISOString(),
          })
          deliverTaskResult({
            type: 'task_res',
            to: msg.from,
            reqId,
            task: taskText.slice(0, 160),
            ok: false,
            error: errMsg,
            ms: Date.now() - startedAt,
            device: selfMeta(),
          })
        } finally {
          activeInbound.delete(reqId)
        }
        return
      }
      case 'task_ack': {
        const p = pendingCalls.get(msg.reqId)
        if (p) p.acked = true
        return
      }
      case 'task_prog': {
        const p = pendingCalls.get(msg.reqId)
        if (p) {
          p.acked = true
          p.lastProgress = msg.progress
        }
        return
      }
      case 'task_res_ack': {
        const ack = pendingResultAcks.get(msg.reqId)
        if (ack) {
          clearTimeout(ack.timer)
          pendingResultAcks.delete(msg.reqId)
        }
        return
      }
      case 'task_res': {
        if (msg.device) recordPeer(msg.device)
        const reqId = String(msg.reqId || '')
        // 立刻回发 task_res_ack，停止对端重发
        if (reqId && msg.from) {
          transport.send({ type: 'task_res_ack', to: msg.from, reqId })
        }
        if (reqId && receivedTaskResults.has(reqId)) return
        if (reqId) {
          receivedTaskResults.add(reqId)
          if (receivedTaskResults.size > 300) {
            const first = receivedTaskResults.values().next().value
            if (first) receivedTaskResults.delete(first)
          }
        }
        const p = pendingCalls.get(reqId)
        if (p) {
          pendingCalls.delete(reqId)
          clearTimeout(p.timer)
          if (msg.ok) p.resolve(msg.result)
          else p.reject(new Error(msg.error || '远端执行失败'))
        } else if (reqId) {
          // 即使调用方超时或已切页，迟到的完成反馈依然写入历史，确保用户事后看得到
          const peerName = msg.device?.name || state.peers[msg.from]?.name || msg.from || '远端设备'
          recordTaskHistory({
            reqId,
            dir: 'out',
            peerName,
            task: String(msg.task || '远程任务').slice(0, 160),
            output: msg.ok ? String(msg.result?.transcript || msg.result?.text || '').slice(0, 8000) : '',
            error: msg.ok ? '' : String(msg.error || '远端执行失败').slice(0, 500),
            sessionId: msg.result?.sessionId || '',
            toolCount: msg.result?.toolCalls?.length || 0,
            ok: Boolean(msg.ok),
            ms: Number(msg.ms) || 0,
            at: new Date().toISOString(),
          })
        }
        return
      }
      case 'fs_req': {
        if (msg.device) recordPeer(msg.device)
        const fsId = String(msg.fsId || '')
        if (!fsId) return
        if (state.allowRemoteFiles === false) {
          await transport.sendReliable({
            type: 'fs_res',
            to: msg.from,
            fsId,
            ok: false,
            error: `目标设备「${state.name}」在设置中关闭了「允许远程互访文件」`,
            device: selfMeta(),
          }, { waitConnectMs: 10_000 })
          return
        }
        try {
          const data = handleFsRequest(msg, state.role)
          await transport.sendReliable({
            type: 'fs_res',
            to: msg.from,
            fsId,
            ok: true,
            data,
            device: selfMeta(),
          }, { waitConnectMs: 15_000 })
        } catch (err) {
          await transport.sendReliable({
            type: 'fs_res',
            to: msg.from,
            fsId,
            ok: false,
            error: err?.message || String(err),
            device: selfMeta(),
          }, { waitConnectMs: 10_000 })
        }
        return
      }
      case 'fs_res': {
        if (msg.device) recordPeer(msg.device)
        const p = pendingFsCalls.get(msg.fsId)
        if (!p) return
        pendingFsCalls.delete(msg.fsId)
        clearTimeout(p.timer)
        if (msg.ok) p.resolve(msg.data)
        else p.reject(new Error(msg.error || '远程文件操作失败'))
        return
      }
    }
  }

  /** 向指定已绑定设备发送 Ping 并测量端到端加密往返时延。 */
  function pingPeer(peerId, timeoutMs = 8000) {
    if (transport.status !== 'connected') {
      return Promise.resolve({ ok: false, error: '本机尚未连接到中继服务器' })
    }
    const pingId = crypto.randomBytes(6).toString('hex')
    return new Promise((resolve) => {
      const t0 = Date.now()
      const timer = setTimeout(() => {
        pendingPings.delete(pingId)
        resolve({ ok: false, error: '对端无响应（请确认对方 DSH 已开启并联网）' })
      }, timeoutMs)
      pendingPings.set(pingId, { resolve, timer, t0 })
      transport.send({ type: 'ping', to: peerId, pingId, device: selfMeta() })
    })
  }

  /** 向指定已绑定设备下达任务并等待执行完成。 */
  async function dispatchRemoteTask({ target, task, cwd, newSession = false, timeoutSec = 300 }) {
    if (!state.enabled) throw new Error('远程遥控插件在设置中处于关闭状态')
    if (transport.status !== 'connected') {
      throw new Error(`本机尚未连上中继服务器（当前：${transport.status}${transport.lastError ? '，' + transport.lastError : ''}）`)
    }
    const resolved = resolveTarget(target)
    if (!resolved.peer) throw new Error(resolved.reason)
    const peer = resolved.peer
    const timeoutMs = Math.min(Math.max((Number(timeoutSec) || 300) * 1000, 15_000), 900_000)
    const reqId = 'req_' + crypto.randomBytes(8).toString('hex')
    const startedAt = Date.now()

    let result
    try {
      result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingCalls.delete(reqId)
          reject(new Error(`等待「${peer.name}」执行超时（${Math.round(timeoutMs / 1000)}s）`))
        }, timeoutMs)
        const ackTimer = setTimeout(() => {
          const item = pendingCalls.get(reqId)
          if (item && !item.acked) {
            pendingCalls.delete(reqId)
            clearTimeout(timer)
            reject(new Error(`设备「${peer.name}」未应答（可能离线或未开启 DSH）`))
          }
        }, 18_000)
        pendingCalls.set(reqId, {
          reqId,
          acked: false,
          targetName: peer.name,
          task: String(task).slice(0, 120),
          startedAt,
          lastProgress: null,
          resolve: (v) => { clearTimeout(ackTimer); resolve(v) },
          reject: (e) => { clearTimeout(ackTimer); reject(e) },
          timer,
        })
        const sent = transport.send({
          type: 'task_req',
          to: peer.deviceId,
          reqId,
          task,
          cwd: cwd || undefined,
          newSession: Boolean(newSession),
          timeoutMs,
          device: selfMeta(),
        })
        if (!sent) {
          clearTimeout(ackTimer)
          clearTimeout(timer)
          pendingCalls.delete(reqId)
          reject(new Error('发送指令到中继失败'))
        }
      })
    } catch (err) {
      recordTaskHistory({
        reqId,
        dir: 'out',
        peerName: peer.name,
        task: String(task).slice(0, 160),
        output: '',
        error: String(err?.message || err).slice(0, 500),
        ok: false,
        ms: Date.now() - startedAt,
        at: new Date().toISOString(),
      })
      throw err
    }

    recordTaskHistory({
      reqId,
      dir: 'out',
      peerName: peer.name,
      task: String(task).slice(0, 160),
      output: String(result?.transcript || result?.text || '').slice(0, 8000),
      sessionId: result?.sessionId || '',
      toolCount: result?.toolCalls?.length || 0,
      ok: true,
      ms: Date.now() - startedAt,
      at: new Date().toISOString(),
    })
    return { peer, result, ms: Date.now() - startedAt }
  }

  /** 向指定已绑定设备发送远程文件操作请求（经过 AES-256-GCM 端到端加密）。 */
  async function dispatchRemoteFs({ target, op, path: remotePath, parentDir, dir, name: fileName, newName, paths, download, encoding, content, maxBytes, timeoutMs = 45_000 }) {
    if (!state.enabled) throw new Error('远程遥控插件在设置中处于关闭状态')
    const ready = await transport.waitConnected(8000)
    if (!ready) {
      throw new Error(`本机尚未连上中继服务器（当前：${transport.status}${transport.lastError ? '，' + transport.lastError : ''}）`)
    }
    const resolved = resolveTarget(target)
    if (!resolved.peer) throw new Error(resolved.reason)
    const peer = resolved.peer
    const fsId = 'fs_' + crypto.randomBytes(8).toString('hex')
    const effTimeout = Math.min(Math.max(Number(timeoutMs) || 45_000, 10_000), 120_000)

    const data = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingFsCalls.delete(fsId)
        reject(new Error(`访问「${peer.name}」文件超时，请确认对端在线并已更新 dsh-anywhere 插件`))
      }, effTimeout)
      pendingFsCalls.set(fsId, { resolve, reject, timer })
      transport.sendReliable({
        type: 'fs_req',
        to: peer.deviceId,
        fsId,
        op,
        path: remotePath,
        parentDir,
        dir,
        name: fileName,
        newName,
        paths,
        download: Boolean(download),
        encoding,
        content,
        maxBytes,
        device: selfMeta(),
      }, { waitConnectMs: 10_000 }).then((sent) => {
        if (!sent && pendingFsCalls.has(fsId)) {
          pendingFsCalls.delete(fsId)
          clearTimeout(timer)
          reject(new Error('发送远程文件请求失败'))
        }
      }).catch((e) => {
        if (pendingFsCalls.has(fsId)) {
          pendingFsCalls.delete(fsId)
          clearTimeout(timer)
          reject(e)
        }
      })
    })
    return { peer, data }
  }

  function buildUiSnapshot() {
    return {
      ok: true,
      origin: ORIGIN_INFO,
      self: {
        deviceId: state.deviceId,
        name: state.name,
        role: state.role,
        platform: process.platform,
        enabled: state.enabled,
        allowRemote: state.allowRemote,
        allowRemoteFiles: state.allowRemoteFiles !== false,
        autoApprove: state.autoApprove,
        permissionPreset: state.permissionPreset,
        defaultTarget: state.defaultTarget,
      },
      relay: {
        ...transport.getInfo(),
        defaultUrl: DEFAULT_RELAY_URL,
      },
      pairing: {
        roomId: state.roomId,
        uri: encodePairingUri({
          roomId: state.roomId,
          secret: state.secret,
          relayUrl: state.relayUrl,
          name: state.name,
          role: state.role,
        }),
      },
      peers: peerList(),
      recentTasks: state.recentTasks || [],
      activeInbound: Array.from(activeInbound.values()),
      activeOutbound: Array.from(pendingCalls.values()).map((p) => ({
        reqId: p.reqId,
        targetName: p.targetName,
        task: p.task,
        startedAt: p.startedAt,
        acked: p.acked,
        lastProgress: p.lastProgress,
      })),
    }
  }

  // ── 统一业务处理（供 webServer 与 connection.fetch 共用）──────────────────
  async function handleApiCall(op, rawBody) {
    try {
      const body = (rawBody && typeof rawBody === 'object') ? rawBody : {}
      const action = String(op || body.op || 'state')
      if (action === 'state') {
        return { status: 200, data: buildUiSnapshot() }
      }

      if (action === 'config') {
        let needReconnect = false
        if (body.role === 'phone' || body.role === 'pc') state.role = body.role
        if (typeof body.name === 'string' && body.name.trim()) state.name = body.name.trim().slice(0, 32)
        if (typeof body.allowRemote === 'boolean') state.allowRemote = body.allowRemote
        if (typeof body.allowRemoteFiles === 'boolean') state.allowRemoteFiles = body.allowRemoteFiles
        if (typeof body.autoApprove === 'boolean') state.autoApprove = body.autoApprove
        if (typeof body.defaultTarget === 'string') state.defaultTarget = body.defaultTarget
        if (typeof body.enabled === 'boolean' && body.enabled !== state.enabled) {
          state.enabled = body.enabled
          if (state.enabled) transport.start()
          else transport.stop()
        }
        if (typeof body.relayUrl === 'string') {
          const nextUrl = body.relayUrl.trim() || DEFAULT_RELAY_URL
          if (nextUrl !== state.relayUrl) {
            state.relayUrl = nextUrl
            needReconnect = true
          }
        }
        saveState(state)
        if (needReconnect && state.enabled) {
          transport.reconfigure({ roomId: state.roomId, secret: state.secret, relayUrl: state.relayUrl })
        } else if (state.enabled && transport.status === 'connected') {
          transport.send({ type: 'hello', device: selfMeta(), wantReply: true })
        }
        return { status: 200, data: buildUiSnapshot() }
      }

      if (action === 'bind') {
        const parsed = parsePairingInput(body.uri || body.code || '')
        state.roomId = parsed.roomId
        state.secret = parsed.secret
        state.relayUrl = parsed.relayUrl || DEFAULT_RELAY_URL
        state.enabled = true
        state.peers = {}
        state.defaultTarget = ''
        saveState(state)
        transport.reconfigure({ roomId: state.roomId, secret: state.secret, relayUrl: state.relayUrl })
        if (transport.closed) transport.start()
        else if (transport.status === 'connected') {
          transport.send({ type: 'hello', device: selfMeta(), wantReply: true })
        }
        return { status: 200, data: { ...buildUiSnapshot(), boundPeerHint: parsed.peerName || '' } }
      }

      if (action === 'reset-room') {
        state.roomId = generateRoomId()
        state.secret = generateSecret()
        state.peers = {}
        state.defaultTarget = ''
        saveState(state)
        if (state.enabled) {
          transport.reconfigure({ roomId: state.roomId, secret: state.secret, relayUrl: state.relayUrl })
        }
        return { status: 200, data: buildUiSnapshot() }
      }

      if (action === 'unbind') {
        const pid = String(body.deviceId || '')
        if (pid && state.peers[pid]) {
          delete state.peers[pid]
          if (state.defaultTarget === pid) state.defaultTarget = ''
          saveState(state)
        }
        return { status: 200, data: buildUiSnapshot() }
      }

      if (action === 'refresh') {
        if (state.enabled && transport.status === 'connected') {
          transport.send({ type: 'hello', device: selfMeta(), wantReply: true })
        } else if (state.enabled && transport.status === 'disconnected') {
          transport.start()
        }
        return { status: 200, data: buildUiSnapshot() }
      }

      if (action === 'clear-history') {
        state.recentTasks = []
        saveState(state)
        return { status: 200, data: buildUiSnapshot() }
      }

      if (action === 'ping') {
        const pid = String(body.deviceId || '')
        if (!pid) return { status: 400, data: { ok: false, error: '缺少 deviceId' } }
        const r = await pingPeer(pid, 8000)
        return { status: 200, data: r }
      }

      if (action === 'test-relay') {
        const url = String(body.relayUrl || state.relayUrl || DEFAULT_RELAY_URL).trim()
        const r = await testRelayUrl(url, 6000)
        return { status: 200, data: r }
      }

      if (action === 'ask') {
        const { peer, result, ms } = await dispatchRemoteTask({
          target: body.target || '',
          task: String(body.task || ''),
          cwd: body.cwd || '',
          newSession: Boolean(body.newSession),
          timeoutSec: Number(body.timeoutSec) || 180,
        })
        return {
          status: 200,
          data: { ok: true, peer: { deviceId: peer.deviceId, name: peer.name, role: peer.role }, ms, result },
        }
      }

      if (action === 'fs-roots') {
        const { peer, data } = await dispatchRemoteFs({ target: body.target || '', op: 'roots', timeoutMs: 20_000 })
        return { status: 200, data: { ok: true, peer: { deviceId: peer.deviceId, name: peer.name, role: peer.role }, ...data } }
      }

      if (action === 'fs-list') {
        const { peer, data } = await dispatchRemoteFs({
          target: body.target || '',
          op: 'list',
          path: body.path || '',
          timeoutMs: 25_000,
        })
        return { status: 200, data: { ok: true, peer: { deviceId: peer.deviceId, name: peer.name, role: peer.role }, ...data } }
      }

      if (action === 'fs-read') {
        const { peer, data } = await dispatchRemoteFs({
          target: body.target || '',
          op: 'read',
          path: String(body.path || ''),
          download: Boolean(body.download),
          timeoutMs: 60_000,
        })
        return { status: 200, data: { ok: true, peer: { deviceId: peer.deviceId, name: peer.name, role: peer.role }, file: data } }
      }

      if (action === 'fs-save-local') {
        const { peer, data } = await dispatchRemoteFs({
          target: body.target || '',
          op: 'read',
          path: String(body.path || ''),
          download: true,
          timeoutMs: 90_000,
        })
        const saveDir = String(body.localDir || '').trim() || getLocalDownloadDir(state.role)
        const saved = writeLocalFile({
          dir: saveDir,
          name: data.name || path.basename(String(body.path || 'remote_file')),
          encoding: data.encoding || 'base64',
          content: data.content || '',
        })
        return {
          status: 200,
          data: { ok: true, peer: { deviceId: peer.deviceId, name: peer.name, role: peer.role }, saved },
        }
      }

      if (action === 'fs-upload') {
        const { peer, data } = await dispatchRemoteFs({
          target: body.target || '',
          op: 'write',
          dir: String(body.dir || ''),
          path: body.path ? String(body.path) : undefined,
          name: String(body.name || ''),
          encoding: body.encoding || 'base64',
          content: String(body.content || ''),
          timeoutMs: 90_000,
        })
        return { status: 200, data: { ok: true, peer: { deviceId: peer.deviceId, name: peer.name, role: peer.role }, written: data } }
      }

      if (action === 'fs-mkdir') {
        const { peer, data } = await dispatchRemoteFs({
          target: body.target || '',
          op: 'mkdir',
          parentDir: body.parentDir ? String(body.parentDir) : undefined,
          name: body.name ? String(body.name) : undefined,
          path: body.path ? String(body.path) : '',
          timeoutMs: 20_000,
        })
        return { status: 200, data: { ok: true, peer: { deviceId: peer.deviceId, name: peer.name, role: peer.role }, ...data } }
      }

      if (action === 'fs-rename') {
        const { peer, data } = await dispatchRemoteFs({
          target: body.target || '',
          op: 'rename',
          path: String(body.path || ''),
          newName: String(body.newName || ''),
          timeoutMs: 20_000,
        })
        return { status: 200, data: { ok: true, peer: { deviceId: peer.deviceId, name: peer.name, role: peer.role }, ...data } }
      }

      if (action === 'fs-delete') {
        const { peer, data } = await dispatchRemoteFs({
          target: body.target || '',
          op: 'delete',
          paths: Array.isArray(body.paths) ? body.paths : [body.path].filter(Boolean),
          timeoutMs: 30_000,
        })
        return { status: 200, data: { ok: true, peer: { deviceId: peer.deviceId, name: peer.name, role: peer.role }, ...data } }
      }

      // ── 双栏文件管理：本机侧接口 ──────────────────────────────────────────
      if (action === 'fs-local-roots') {
        return { status: 200, data: { ok: true, ...getLocalRoots(state.role) } }
      }

      if (action === 'fs-local-list') {
        const data = listLocalDirSync(body.path || '', state.role)
        return { status: 200, data: { ok: true, ...data } }
      }

      if (action === 'fs-local-read') {
        const file = readLocalFile(String(body.path || ''), { download: Boolean(body.download) })
        return { status: 200, data: { ok: true, file } }
      }

      if (action === 'fs-local-mkdir') {
        const data = mkdirLocalSync(body.parentDir || '', body.name || body.path || '')
        return { status: 200, data: { ok: true, ...data } }
      }

      if (action === 'fs-local-rename') {
        const data = renameLocalSync(String(body.path || ''), String(body.newName || ''))
        return { status: 200, data: { ok: true, ...data } }
      }

      if (action === 'fs-local-delete') {
        const data = deleteLocalSync(Array.isArray(body.paths) ? body.paths : [body.path].filter(Boolean))
        return { status: 200, data: { ok: true, ...data } }
      }

      // ── 双栏文件管理：流式分片双向互传（本机 ↔ 选中设备）──────────────────
      if (action === 'fs-transfer-push') {
        const { peer, reason } = resolveTarget(body.target || '')
        if (!peer) return { status: 200, data: { ok: false, error: reason || '未找到目标设备' } }
        const r = await fileManager.startPush({
          peerId: peer.deviceId,
          localPaths: Array.isArray(body.localPaths) ? body.localPaths : [body.localPath].filter(Boolean),
          remoteDestDir: String(body.remoteDestDir || ''),
          conflict: body.conflict === 'overwrite' ? 'overwrite' : 'rename',
        })
        return { status: 200, data: { ...r, transfers: fileManager.getTransfers() } }
      }

      if (action === 'fs-transfer-pull') {
        const { peer, reason } = resolveTarget(body.target || '')
        if (!peer) return { status: 200, data: { ok: false, error: reason || '未找到目标设备' } }
        const r = await fileManager.startPull({
          peerId: peer.deviceId,
          remotePaths: Array.isArray(body.remotePaths) ? body.remotePaths : [body.remotePath].filter(Boolean),
          localDestDir: String(body.localDestDir || ''),
          conflict: body.conflict === 'overwrite' ? 'overwrite' : 'rename',
        })
        return { status: 200, data: { ...r, transfers: fileManager.getTransfers() } }
      }

      if (action === 'fs-transfers') {
        return { status: 200, data: { ok: true, transfers: fileManager.getTransfers() } }
      }

      if (action === 'fs-transfer-cancel') {
        const r = fileManager.cancelTransfer(String(body.xferId || ''))
        return { status: 200, data: r }
      }

      if (action === 'fs-transfer-clear') {
        return { status: 200, data: { ok: true, transfers: fileManager.clearFinishedTransfers() } }
      }

      // ── 历史对话互传（双栏对话同步 + 同名工作区自动还原与实时挂载）──────────
      if (action === 'sess-local-list') {
        const data = listLocalSessions(ctx, state.role)
        return { status: 200, data: { ok: true, ...data } }
      }

      if (action === 'sess-remote-list') {
        const { peer, reason } = resolveTarget(body.target || '')
        if (!peer) return { status: 200, data: { ok: false, error: reason || '未找到目标设备' } }
        const data = await sessionManager.fetchRemoteSessions(peer.deviceId)
        return {
          status: 200,
          data: { ok: true, peer: { deviceId: peer.deviceId, name: peer.name, role: peer.role }, ...data },
        }
      }

      if (action === 'sess-transfer-push') {
        const { peer, reason } = resolveTarget(body.target || '')
        if (!peer) return { status: 200, data: { ok: false, error: reason || '未找到目标设备' } }
        const r = await sessionManager.startPush({
          peerId: peer.deviceId,
          items: Array.isArray(body.items) ? body.items : [],
          mergeExistingByTitle: Boolean(body.mergeExistingByTitle),
        })
        return { status: 200, data: { ...r, transfers: sessionManager.getTransfers() } }
      }

      if (action === 'sess-transfer-pull') {
        const { peer, reason } = resolveTarget(body.target || '')
        if (!peer) return { status: 200, data: { ok: false, error: reason || '未找到目标设备' } }
        const r = await sessionManager.startPull({
          peerId: peer.deviceId,
          items: Array.isArray(body.items) ? body.items : [],
          mergeExistingByTitle: Boolean(body.mergeExistingByTitle),
        })
        return { status: 200, data: { ...r, transfers: sessionManager.getTransfers() } }
      }

      if (action === 'sess-transfers') {
        return { status: 200, data: { ok: true, transfers: sessionManager.getTransfers() } }
      }

      if (action === 'sess-transfer-cancel') {
        return { status: 200, data: sessionManager.cancel(String(body.xferId || '')) }
      }

      if (action === 'sess-transfer-clear') {
        return { status: 200, data: { ok: true, transfers: sessionManager.clearFinished() } }
      }

      return { status: 400, data: { ok: false, error: `未知操作: ${action}` } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: e?.message || String(e) } }
    }
  }

  // ── 通道 1：webServer.register（DSH Web / Tdsh—su 0.2.2 及桌面端通用）────
  function mountWebServerApi(webCtx) {
    const webServer = webCtx?.get?.('webServer') ?? webCtx?.webServer
    if (!webServer || typeof webServer.register !== 'function') return
    const reg = () => webServer.register({
      kind: 'exact',
      path: '/anywhere/api',
      handler: async (request, response) => {
        const send = (status, data) => {
          response.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          response.end(JSON.stringify(data))
        }
        try {
          const method = String(request.method || 'GET').toUpperCase()
          if (method !== 'GET' && method !== 'POST') {
            send(405, { ok: false, error: 'method not allowed' })
            return
          }
          const u = new URL(request.url || '/anywhere/api', 'http://localhost')
          let body = {}
          if (method === 'POST') {
            const chunks = []
            for await (const chunk of request) chunks.push(chunk)
            const text = Buffer.concat(chunks).toString('utf8').trim()
            if (text) {
              try { body = JSON.parse(text) } catch {}
            }
          }
          const op = u.searchParams.get('op') || body.op || 'state'
          const { status, data } = await handleApiCall(op, body)
          send(status, data)
        } catch (e) {
          send(200, { ok: false, error: e?.message || String(e) })
        }
      },
    })
    if (typeof webCtx.effect === 'function') {
      webCtx.effect(reg, 'anywhere: webServer api')
    } else {
      const dispose = reg()
      if (typeof dispose === 'function') webCtx.on?.('dispose', dispose)
    }
  }

  // ── 通道 2：connection.fetch.register（新版桌面端/无 webServer 宿主兼容）──
  function mountConnectionFetchApi(hostCtx) {
    const fetchReg = hostCtx?.connection?.fetch?.register
    if (typeof fetchReg !== 'function') return
    const reg = () => fetchReg.call(hostCtx.connection.fetch, {
      path: '/api/dsh-anywhere',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const u = new URL(request.url || 'http://dsh.internal/api/dsh-anywhere', 'http://dsh.internal')
        let body = {}
        if (String(request.method || 'GET').toUpperCase() === 'POST') {
          body = await request.json().catch(() => ({}))
        }
        const op = u.searchParams.get('op') || body.op || 'state'
        const { status, data } = await handleApiCall(op, body)
        return Response.json(data, {
          status,
          headers: { 'cache-control': 'no-store' },
        })
      },
    })
    if (typeof hostCtx.effect === 'function') {
      hostCtx.effect(reg, 'anywhere: connection fetch api')
    } else {
      const dispose = reg()
      if (typeof dispose === 'function') hostCtx.on?.('dispose', dispose)
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (c) => mountWebServerApi(c))
    ctx.inject(['connection'], (c) => mountConnectionFetchApi(c))
  } else {
    if (ctx.get?.('webServer')) mountWebServerApi(ctx)
    if (ctx.get?.('connection')) mountConnectionFetchApi(ctx)
  }

  // ── 注入系统提示词：支持用户说「用电脑…」「用手机…」「用<设备名>…」自然路由 ──
  function buildSystemPromptHint() {
    const list = peerList()
    const lines = [
      '## 跨设备远程遥控（dsh-anywhere）',
      `- 本机身份：**${state.name}**（类型：${roleLabel(state.role)}，中继状态：${transport.status === 'connected' ? '在线' : transport.status}）`,
    ]
    if (!list.length) {
      lines.push('- 当前尚未绑定其他设备；如用户想遥控电脑或另一台手机，请引导对方在「设置 → Anywhere」用手机扫码绑定。')
      return lines.join('\n')
    }
    lines.push('- 已绑定的可遥控设备：')
    for (const p of list) {
      lines.push(`  - **${p.name}**（类型：${roleLabel(p.role)}，状态：${p.online ? '🟢 在线' : '⚪ 离线'}${p.isDefault ? '，★ 默认目标' : ''}）`)
    }
    lines.push('')
    lines.push('### 遥控触发规则（重要）')
    lines.push('- 当用户说「用电脑…」「让电脑…」「在电脑上…」「用手机…」「让手机…」「让<设备名>…」或要求在另一台设备上操作/查询时，**直接调用 `anywhere_ask(target=..., task=...)`** 把任务交给目标设备的 DSH 智能体执行，并在收到返回结果后**把对端的完整执行反馈清晰转述给用户**，不要回答“我无法控制你的电脑/手机”。')
    lines.push('- 当用户要查看、读取另一台设备上的文件，或在手机与电脑之间互传文件时，可直接调用 `anywhere_files`（支持 `roots`/`list`/`read`/`pull`/`push`）；也可提示用户在右侧边栏「dsh anywhere」里可视化浏览和互传文件与对话。')
    lines.push('- `target` 可直接填 `"电脑"`、`"手机"`、或具体自定义设备名；用户说「默认用电脑」时可调用 `anywhere_devices(setDefault="电脑")` 持久化默认目标。')
    return lines.join('\n')
  }

  function mountSystemPrompt(c) {
    if (!c?.systemPrompt?.section) return
    c.effect(() => {
      const dispose = c.systemPrompt.section({
        name: 'dsh-anywhere:remote',
        order: 155,
        text: () => buildSystemPromptHint(),
      })
      return () => { try { dispose() } catch {} }
    }, 'anywhere: systemPrompt')
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (c) => mountSystemPrompt(c))
  } else if (ctx.get?.('systemPrompt')) {
    mountSystemPrompt(ctx)
  }

  // ── 注册 4 个 AI 工具 ────────────────────────────────────────────────────
  const tools = [
    defineTool({
      name: 'anywhere_devices',
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { content: { type: 'string' }, isError: { type: 'boolean' } } },
        render: (_args, value) => [{ type: 'text', text: String((value && value.content) || '') }],
      },
      description: '查看本机身份、中继在线状态与所有已绑定的跨设备 DSH（手机/电脑），也可用 setDefault 设置或清除默认遥控目标（例如用户说“默认用电脑”）。',
      parameters: {
        setDefault: {
          type: 'string',
          description: '可选：设为默认遥控目标的设备名或角色（如 "电脑"、"手机"、"书房台式机"），传 "none" 清除默认目标。',
        },
        refresh: {
          type: 'boolean',
          description: '是否向房间广播一次探测以刷新对端在线状态（默认 true）。',
        },
      },
      async execute(args = {}) {
        if (args.refresh !== false && transport.status === 'connected') {
          transport.send({ type: 'hello', device: selfMeta(), wantReply: true })
          await new Promise((r) => setTimeout(r, 600))
        }
        let note = ''
        if (typeof args.setDefault === 'string' && args.setDefault.trim()) {
          const want = args.setDefault.trim()
          if (want === 'none' || want === 'clear' || want === '清除') {
            state.defaultTarget = ''
            saveState(state)
            note = '已清除默认遥控目标。\n'
          } else {
            const res = resolveTarget(want)
            if (!res.peer) return { content: res.reason, isError: true }
            state.defaultTarget = res.peer.deviceId
            saveState(state)
            note = `已将默认遥控目标设为：**${res.peer.name}**（${roleLabel(res.peer.role)}）。\n`
          }
        }
        const list = peerList()
        const out = [
          note + `本机：${state.name}（${roleLabel(state.role)}）｜中继：${transport.status}（${state.relayUrl}）`,
          list.length
            ? '已绑定设备：\n' + list.map((p) =>
              `- ${p.name} [${roleLabel(p.role)}] · ${p.online ? '🟢 在线' : '⚪ 离线'}${p.isDefault ? ' ★默认' : ''} (id=${p.deviceId}, platform=${p.platform || '?'})`
            ).join('\n')
            : '已绑定设备：（暂无，请在「设置 → Anywhere」扫码绑定）',
        ]
        return { content: out.join('\n') }
      },
    }),

    defineTool({
      name: 'anywhere_ask',
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { content: { type: 'string' }, isError: { type: 'boolean' } } },
        render: (_args, value) => [{ type: 'text', text: String((value && value.content) || '') }],
      },
      description: '跨公网端到端加密遥控另一台已绑定的设备（电脑或手机上的 DSH）执行任务并返回结果。当用户说「用电脑…」「让电脑…」「用手机…」「让<设备名>…」时调用此工具。',
      parameters: {
        target: {
          type: 'string',
          description: '目标设备：支持角色（如 "电脑"、"pc"、"手机"、"phone"）或自定义设备名（如 "书房台式机"）；留空则使用默认目标或唯一在线设备。',
        },
        task: {
          required: true,
          type: 'string',
          description: '要交给目标设备 DSH 智能体执行的清晰指令。',
        },
        cwd: {
          type: 'string',
          description: '可选：指定目标设备上的工作目录绝对路径。',
        },
        newSession: {
          type: 'boolean',
          description: '可选：是否在目标设备上新开一个干净会话（默认 false，延续该对端上次遥控会话）。',
        },
        timeoutSec: {
          type: 'number',
          description: '可选：超时秒数（默认 300，最大 900）。',
        },
      },
      async execute(args = {}) {
        try {
          const { peer, result, ms } = await dispatchRemoteTask({
            target: args.target,
            task: args.task,
            cwd: args.cwd,
            newSession: Boolean(args.newSession),
            timeoutSec: args.timeoutSec || 300,
          })
          const head = `📡 来自「${peer.name}（${roleLabel(peer.role)}）」的会话结束反馈（耗时 ${(ms / 1000).toFixed(1)}s｜状态：${result.stopReason || 'end_turn'}）：\n\n`
          return { content: head + (result.transcript || result.text) }
        } catch (e) {
          return { content: `远程遥控失败：${e?.message || e}`, isError: true }
        }
      },
    }),

    defineTool({
      name: 'anywhere_files',
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { content: { type: 'string' }, isError: { type: 'boolean' } } },
        render: (_args, value) => [{ type: 'text', text: String((value && value.content) || '') }],
      },
      description: '跨公网端到端加密访问另一台已绑定设备（电脑/手机）的文件：查看根目录(roots)、列目录(list)、读文本文件(read)、拉取对端文件到本机(pull)、推送本机文件到对端(push)。',
      parameters: {
        action: {
          required: true,
          type: 'string',
          description: '操作类型："roots" | "list" | "read" | "pull" | "push"',
        },
        target: {
          type: 'string',
          description: '目标设备（如 "电脑"、"手机" 或自定义设备名；留空用默认目标）。',
        },
        remotePath: {
          type: 'string',
          description: '对端设备上的绝对路径（list/read/pull/push 时使用；list 留空则列对端默认目录）。',
        },
        localPath: {
          type: 'string',
          description: '本机路径（pull 时为保存路径或留空自动存到本机下载目录；push 时为要发送的本机文件绝对路径）。',
        },
      },
      async execute(args = {}) {
        try {
          const act = String(args.action || '').trim().toLowerCase()
          if (act === 'roots') {
            const { peer, data } = await dispatchRemoteFs({ target: args.target, op: 'roots' })
            const lines = (data.roots || []).map((r) => `- ${r.label}：${r.path}`)
            return { content: `📂 「${peer.name}」的常用根目录：\n` + lines.join('\n') }
          }
          if (act === 'list') {
            const { peer, data } = await dispatchRemoteFs({ target: args.target, op: 'list', path: args.remotePath || '' })
            const lines = (data.items || []).slice(0, 120).map((it) =>
              `${it.isDir ? '📁' : '📄'} ${it.name}${it.isDir ? '/' : ` (${it.size} B)`}`
            )
            return {
              content: `📂 「${peer.name}」目录 ${data.path}（共 ${data.total} 项${data.truncated ? '，已截断' : ''}）：\n`
                + (lines.length ? lines.join('\n') : '（空目录）'),
            }
          }
          if (act === 'read') {
            if (!args.remotePath) return { content: '缺少 remotePath 参数', isError: true }
            const { peer, data } = await dispatchRemoteFs({ target: args.target, op: 'read', path: args.remotePath })
            if (!data.isText) {
              return { content: `📄 「${peer.name}」文件 ${data.path} 是二进制文件（${data.mime}，${data.size} B），可使用 action="pull" 拉取到本机。` }
            }
            return {
              content: `📄 来自「${peer.name}」的文件 ${data.path}（${data.size} B${data.truncated ? '，仅预览前段' : ''}）：\n\n${data.content}`,
            }
          }
          if (act === 'pull') {
            if (!args.remotePath) return { content: '缺少 remotePath 参数', isError: true }
            const { peer, data } = await dispatchRemoteFs({ target: args.target, op: 'read', path: args.remotePath, download: true, timeoutMs: 90_000 })
            const saved = args.localPath
              ? writeLocalFile({ targetPath: args.localPath, encoding: data.encoding || 'base64', content: data.content || '' })
              : writeLocalFile({ dir: getLocalDownloadDir(state.role), name: data.name, encoding: data.encoding || 'base64', content: data.content || '' })
            return { content: `✅ 已从「${peer.name}」拉取 ${data.path} 到本机：${saved.path}（${saved.size} 字节）` }
          }
          if (act === 'push') {
            if (!args.localPath) return { content: '缺少 localPath 参数', isError: true }
            const localFile = readLocalFile(args.localPath, { download: true })
            const remoteTarget = String(args.remotePath || '').trim()
            const { peer, data } = await dispatchRemoteFs({
              target: args.target,
              op: 'write',
              path: remoteTarget && !/[\\/]$/.test(remoteTarget) ? remoteTarget : undefined,
              dir: remoteTarget && /[\\/]$/.test(remoteTarget) ? remoteTarget : (remoteTarget ? undefined : ''),
              name: localFile.name,
              encoding: localFile.encoding,
              content: localFile.content,
              timeoutMs: 90_000,
            })
            return { content: `✅ 已将本机文件 ${args.localPath} 推送到「${peer.name}」：${data.path}（${data.size} 字节）` }
          }
          return { content: `不支持的 action: ${act}（可选 roots / list / read / pull / push）`, isError: true }
        } catch (e) {
          return { content: `远程文件操作失败：${e?.message || e}`, isError: true }
        }
      },
    }),

    defineTool({
      name: 'anywhere_status',
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { content: { type: 'string' }, isError: { type: 'boolean' } } },
        render: (_args, value) => [{ type: 'text', text: String((value && value.content) || '') }],
      },
      description: '查看远程遥控通道连接状态、进行中的远端任务进度以及最近遥控历史记录。',
      parameters: {},
      async execute() {
        const info = transport.getInfo()
        const lines = [
          `本机：${state.name}（${roleLabel(state.role)}）`,
          `中继状态：${info.status}（模式=${info.mode}，地址=${info.relayUrl}）`,
          info.lastError ? `最近错误：${info.lastError}` : '',
          `允许被远程遥控：${state.allowRemote ? '开启' : '关闭'}`,
          `已绑定设备数：${peerList().length}（在线 ${peerList().filter((p) => p.online).length}）`,
        ].filter(Boolean)
        if (pendingCalls.size) {
          lines.push('进行中的发往远端任务：')
          for (const [id, p] of pendingCalls) {
            lines.push(`- ${id} → ${p.targetName}（已耗时 ${Math.round((Date.now() - p.startedAt) / 1000)}s，工具调用 ${p.lastProgress?.toolCount || 0} 次）`)
          }
        }
        if (state.recentTasks?.length) {
          lines.push('最近记录：')
          for (const t of state.recentTasks.slice(0, 6)) {
            lines.push(`- [${t.dir === 'out' ? '遥控→' : '被控←'}${t.peerName}] ${t.ok ? '✅' : '❌'} ${t.task} (${Math.round((t.ms || 0) / 1000)}s)`)
          }
        }
        return { content: lines.join('\n') }
      },
    }),

    defineTool({
      name: 'anywhere_pair',
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { content: { type: 'string' }, isError: { type: 'boolean' } } },
        render: (_args, value) => [{ type: 'text', text: String((value && value.content) || '') }],
      },
      description: '查看本机绑定口令，或直接传入另一台设备的绑定口令（dsh-aw://v1?...）完成跨设备绑定。',
      parameters: {
        bindCode: {
          type: 'string',
          description: '可选：传入另一台设备设置页生成的绑定口令（dsh-aw://v1?...）以加入其加密频道。留空则返回本机绑定口令。',
        },
      },
      async execute(args = {}) {
        try {
          if (args.bindCode && String(args.bindCode).trim()) {
            const parsed = parsePairingInput(args.bindCode)
            state.roomId = parsed.roomId
            state.secret = parsed.secret
            state.relayUrl = parsed.relayUrl || DEFAULT_RELAY_URL
            state.enabled = true
            state.peers = {}
            state.defaultTarget = ''
            saveState(state)
            transport.reconfigure({ roomId: state.roomId, secret: state.secret, relayUrl: state.relayUrl })
            if (transport.closed) transport.start()
            return {
              content: `✅ 已加入端到端加密频道（中继：${state.relayUrl}）${parsed.peerName ? `，对端：${parsed.peerName}` : ''}。稍等 1~2 秒即可用 anywhere_devices 查看在线状态。`,
            }
          }
          const uri = encodePairingUri({
            roomId: state.roomId,
            secret: state.secret,
            relayUrl: state.relayUrl,
            name: state.name,
            role: state.role,
          })
          return {
            content: `本机（${state.name} / ${roleLabel(state.role)}）绑定口令：\n${uri}\n（请在另一台设备的「设置 → Anywhere」扫码或粘贴此口令；此口令含端到端加密密钥，切勿泄露给他人。）`,
          }
        } catch (e) {
          return { content: `绑定失败：${e?.message || e}`, isError: true }
        }
      },
    }),
  ]

  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `anywhere: tool ${tool.name}`)
  }

  ctx.effect(() => () => {
    clearInterval(hbTimer)
    fileManager.dispose()
    sessionManager.dispose()
    transport.stop()
    executor.dispose()
    for (const [, p] of pendingCalls) {
      clearTimeout(p.timer)
      p.reject(new Error('dsh-anywhere 插件已停止'))
    }
    pendingCalls.clear()
    for (const [, p] of pendingFsCalls) {
      clearTimeout(p.timer)
      p.reject(new Error('dsh-anywhere 插件已停止'))
    }
    pendingFsCalls.clear()
    for (const [, a] of pendingResultAcks) clearTimeout(a.timer)
    pendingResultAcks.clear()
  }, 'anywhere: cleanup')
}
