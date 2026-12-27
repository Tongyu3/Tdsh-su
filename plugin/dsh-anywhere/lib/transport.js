// lib/transport.js —— 零依赖跨公网 E2EE 中继传输层
// Author: Tongyu3 | Repo: https://github.com/Tongyu3/dsh-anywhere
//
// 同时支持两种协议（根据 relayUrl 自动识别）：
//   1. MQTT-over-WebSocket（默认，URL 含 /mqtt 或端口 8083/8084/8884，如 wss://broker.emqx.io:8084/mqtt）
//      → 零部署开箱即用，实测国内/海外直连低延迟，所有业务消息均经 AES-256-GCM 端到端加密。
//   2. 自建轻量 WebSocket 中继（任意 ws:// 或 wss://，使用随插件附赠的 node-relay.mjs / cloudflare-worker.js）
//      → 纯 JSON 帧：{ type:'join', topic } / { type:'pub', topic, data } / { type:'ping' }。
//
// 全程只使用 Node 22/24 内置 globalThis.WebSocket，零第三方 npm 依赖。
import crypto from 'node:crypto'
import { deriveTopic, encryptEnvelope, decryptEnvelope } from './crypto.js'

function isMqttUrl(url) {
  const s = String(url || '').toLowerCase()
  return s.includes('/mqtt') || /:8083\b|:8084\b|:8884\b|:8883\b/.test(s)
}

// ── 极简 MQTT 3.1.1 编解码（仅 CONNECT / CONNACK / SUBSCRIBE / SUBACK / PUBLISH / PING）──
function encUtf8(str) {
  const b = Buffer.from(str, 'utf8')
  const h = Buffer.allocUnsafe(2)
  h.writeUInt16BE(b.length, 0)
  return Buffer.concat([h, b])
}

function encRemLen(n) {
  const out = []
  do {
    let d = n % 128
    n = Math.floor(n / 128)
    if (n > 0) d |= 0x80
    out.push(d)
  } while (n > 0)
  return Buffer.from(out)
}

function mqttPacket(typeFlags, body) {
  return Buffer.concat([Buffer.from([typeFlags]), encRemLen(body.length), body])
}

function mqttConnect(clientId) {
  // Protocol Name "MQTT", Level 4 (3.1.1), CleanSession=1 (0x02), KeepAlive=45s
  const vh = Buffer.concat([encUtf8('MQTT'), Buffer.from([0x04, 0x02, 0x00, 45])])
  return mqttPacket(0x10, Buffer.concat([vh, encUtf8(clientId)]))
}

function mqttSubscribe(pktId, topic) {
  const idBuf = Buffer.allocUnsafe(2)
  idBuf.writeUInt16BE(pktId & 0xffff, 0)
  return mqttPacket(0x82, Buffer.concat([idBuf, encUtf8(topic), Buffer.from([0x00])]))
}

function mqttPublish(topic, text) {
  return mqttPacket(0x30, Buffer.concat([encUtf8(topic), Buffer.from(text, 'utf8')]))
}

const MQTT_PINGREQ = Buffer.from([0xc0, 0x00])

/** 从字节流切出完整 MQTT 帧（支持 WebSocket 单帧拆包或粘包）。 */
function drainMqttFrames(buf, onFrame) {
  let offset = 0
  while (offset + 2 <= buf.length) {
    const typeFlags = buf[offset]
    let pos = offset + 1
    let mult = 1
    let rem = 0
    let done = false
    while (pos < buf.length && mult <= 128 * 128 * 128) {
      const b = buf[pos++]
      rem += (b & 0x7f) * mult
      mult *= 128
      if ((b & 0x80) === 0) { done = true; break }
    }
    if (!done) break
    if (pos + rem > buf.length) break
    const payload = buf.subarray(pos, pos + rem)
    onFrame(typeFlags, payload)
    offset = pos + rem
  }
  return offset > 0 ? buf.subarray(offset) : buf
}

// 单条明文超过 18KB 时自动分片（兼容所有公共 MQTT 代理的消息大小限制）
const MAX_CHUNK_CHARS = 18000
const CHUNK_BURST = 4
const CHUNK_PACE_MS = 55

export class RelayTransport {
  constructor({ deviceId, roomId, secret, relayUrl, onMessage, onStateChange, logger }) {
    this.deviceId = deviceId
    this.roomId = roomId
    this.secret = secret
    this.relayUrl = relayUrl
    this.topic = deriveTopic(roomId)
    this.onMessage = onMessage || (() => {})
    this.onStateChange = onStateChange || (() => {})
    this.log = logger || (() => {})

    this.ws = null
    this.status = 'disconnected' // disconnected | connecting | connected
    this.lastError = ''
    this.connectedAt = 0
    this.lastRxAt = 0
    this.closed = false
    this.reconnectTimer = null
    this.pingTimer = null
    this.backoffMs = 1500
    this.mqttBuf = Buffer.alloc(0)
    this.mqttSubId = 1

    // 防重放 + 分片重组缓存
    this.seenIds = new Map() // msgId -> ts
    this.chunks = new Map()  // groupId -> { total, parts: Map, ts }
    this.connectWaiters = [] // 等待重连成功的回调
    this.chunkQueue = Promise.resolve() // 分片发送串行节流队列，防止公共 MQTT 限流丢片
  }

  getInfo() {
    return {
      status: this.status,
      relayUrl: this.relayUrl,
      mode: isMqttUrl(this.relayUrl) ? 'mqtt-wss' : 'custom-ws',
      connectedAt: this.connectedAt,
      lastError: this.lastError,
    }
  }

  _setStatus(next, errMsg = '') {
    this.status = next
    if (errMsg) this.lastError = errMsg
    if (next === 'connected') {
      this.connectedAt = Date.now()
      this.lastError = ''
      this.backoffMs = 1500
      const waiters = this.connectWaiters.splice(0)
      for (const fn of waiters) {
        try { fn(true) } catch {}
      }
    }
    try { this.onStateChange(this.getInfo()) } catch {}
  }

  /** 等待中继进入 connected 状态（用于长任务结束时断线重连兜底）。 */
  waitConnected(timeoutMs = 20000) {
    if (this.status === 'connected' && this.ws && this.ws.readyState === 1) {
      return Promise.resolve(true)
    }
    if (this.closed) return Promise.resolve(false)
    return new Promise((resolve) => {
      let done = false
      const finish = (ok) => {
        if (done) return
        done = true
        clearTimeout(timer)
        const idx = this.connectWaiters.indexOf(onReady)
        if (idx >= 0) this.connectWaiters.splice(idx, 1)
        resolve(ok)
      }
      const onReady = () => finish(true)
      const timer = setTimeout(() => finish(false), timeoutMs)
      this.connectWaiters.push(onReady)
      if (this.status === 'disconnected' && !this.reconnectTimer) {
        this._connect()
      }
    })
  }

  start() {
    this.closed = false
    this._connect()
  }

  stop() {
    this.closed = true
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null }
    if (this.ws) {
      try { this.ws.close() } catch {}
      this.ws = null
    }
    this._setStatus('disconnected')
  }

  /** 重新配置房间/密钥/中继地址并立即重连。 */
  reconfigure({ roomId, secret, relayUrl }) {
    const changed = roomId !== this.roomId || secret !== this.secret || relayUrl !== this.relayUrl
    this.roomId = roomId
    this.secret = secret
    this.relayUrl = relayUrl
    this.topic = deriveTopic(roomId)
    if (changed && !this.closed) {
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null }
      if (this.ws) { try { this.ws.close() } catch {} this.ws = null }
      this.seenIds.clear()
      this.chunks.clear()
      this._connect()
    }
  }

  /** 发送任意业务对象（自动附带防重放 ID、时间戳、分片节流与 AES-256-GCM 端到端加密）。 */
  send(msg) {
    if (this.status !== 'connected' || !this.ws) return false
    const full = {
      ...msg,
      id: msg.id || crypto.randomBytes(8).toString('hex'),
      from: this.deviceId,
      ts: Date.now(),
    }
    const serialized = JSON.stringify(full)
    if (serialized.length <= MAX_CHUNK_CHARS) {
      const env = encryptEnvelope(full, this.secret, this.roomId)
      return this._sendRaw(env)
    }
    // 大载荷自动分片加密传输 + 温和节流，避免公共 MQTT 代理突发限流丢片
    this._enqueueChunked(serialized).catch(() => {})
    return true
  }

  /** 可靠异步发送：若此时碰巧正在重连则先等待连上，并对大分片消息完整排队发送完毕后返回。 */
  async sendReliable(msg, { waitConnectMs = 20000 } = {}) {
    const ready = await this.waitConnected(waitConnectMs)
    if (!ready) return false
    const full = {
      ...msg,
      id: msg.id || crypto.randomBytes(8).toString('hex'),
      from: this.deviceId,
      ts: Date.now(),
    }
    const serialized = JSON.stringify(full)
    if (serialized.length <= MAX_CHUNK_CHARS) {
      const env = encryptEnvelope(full, this.secret, this.roomId)
      return this._sendRaw(env)
    }
    return this._enqueueChunked(serialized)
  }

  _enqueueChunked(serialized) {
    const run = async () => {
      const gid = crypto.randomBytes(8).toString('hex')
      const total = Math.ceil(serialized.length / MAX_CHUNK_CHARS)
      for (let i = 0; i < total; i++) {
        if (this.status !== 'connected' || !this.ws || this.ws.readyState !== 1) {
          const ok = await this.waitConnected(15000)
          if (!ok) return false
        }
        const slice = serialized.slice(i * MAX_CHUNK_CHARS, (i + 1) * MAX_CHUNK_CHARS)
        const partEnv = encryptEnvelope({
          _chunk: true,
          gid,
          idx: i,
          total,
          data: slice,
          id: `${gid}_${i}`,
          from: this.deviceId,
          ts: Date.now(),
        }, this.secret, this.roomId)
        if (!this._sendRaw(partEnv)) return false
        if (total > CHUNK_BURST && ((i + 1) % CHUNK_BURST === 0) && (i + 1) < total) {
          await new Promise((r) => setTimeout(r, CHUNK_PACE_MS))
        }
      }
      return true
    }
    const p = this.chunkQueue.then(run, run)
    this.chunkQueue = p.then(() => {}, () => {})
    return p
  }

  _sendRaw(text) {
    if (!this.ws || this.ws.readyState !== 1) return false
    try {
      if (isMqttUrl(this.relayUrl)) {
        this.ws.send(mqttPublish(this.topic, text))
      } else {
        this.ws.send(JSON.stringify({ type: 'pub', topic: this.topic, data: text }))
      }
      return true
    } catch (e) {
      this.log(`发送失败: ${e?.message || e}`)
      return false
    }
  }

  _connect() {
    if (this.closed) return
    if (typeof globalThis.WebSocket !== 'function') {
      this._setStatus('disconnected', '当前 Node 环境缺少全局 WebSocket（需 Node 22+）')
      return
    }
    const mqtt = isMqttUrl(this.relayUrl)
    this._setStatus('connecting')
    this.mqttBuf = Buffer.alloc(0)

    let ws
    try {
      ws = mqtt ? new globalThis.WebSocket(this.relayUrl, 'mqtt') : new globalThis.WebSocket(this.relayUrl)
      if (mqtt) ws.binaryType = 'arraybuffer'
    } catch (e) {
      this._setStatus('disconnected', `建立连接失败: ${e?.message || e}`)
      this._scheduleReconnect()
      return
    }
    this.ws = ws

    const handshakeTimer = setTimeout(() => {
      if (this.ws === ws && this.status === 'connecting') {
        this._setStatus('disconnected', '连接中继超时')
        try { ws.close() } catch {}
      }
    }, 12000)

    ws.onopen = () => {
      if (this.ws !== ws) return
      this.lastRxAt = Date.now()
      if (mqtt) {
        const cid = `dsh_${this.deviceId.slice(-8)}_${crypto.randomBytes(3).toString('hex')}`
        try { ws.send(mqttConnect(cid)) } catch {}
      } else {
        clearTimeout(handshakeTimer)
        try { ws.send(JSON.stringify({ type: 'join', topic: this.topic, deviceId: this.deviceId })) } catch {}
        this._setStatus('connected')
        this._startHeartbeat(false)
      }
    }

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return
      this.lastRxAt = Date.now()
      try {
        if (mqtt) {
          const chunk = Buffer.from(ev.data)
          this.mqttBuf = Buffer.concat([this.mqttBuf, chunk])
          this.mqttBuf = drainMqttFrames(this.mqttBuf, (typeFlags, payload) => {
            const type = typeFlags >> 4
            if (type === 2) { // CONNACK
              const rc = payload.length >= 2 ? payload[1] : 255
              if (rc === 0) {
                const sid = (this.mqttSubId++ % 60000) + 1
                try { ws.send(mqttSubscribe(sid, this.topic)) } catch {}
              } else {
                this._setStatus('disconnected', `MQTT 拒绝连接 (rc=${rc})`)
                try { ws.close() } catch {}
              }
            } else if (type === 9) { // SUBACK
              clearTimeout(handshakeTimer)
              this._setStatus('connected')
              this._startHeartbeat(true)
            } else if (type === 3) { // PUBLISH
              if (payload.length < 2) return
              const tlen = payload.readUInt16BE(0)
              let idx = 2 + tlen
              const qos = (typeFlags >> 1) & 0x03
              if (qos > 0) idx += 2 // skip packet id
              if (idx > payload.length) return
              const rawText = payload.subarray(idx).toString('utf8')
              this._handleIncomingRaw(rawText)
            }
          })
        } else {
          const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')
          const frame = JSON.parse(raw)
          if (frame && frame.type === 'msg' && typeof frame.data === 'string') {
            this._handleIncomingRaw(frame.data)
          }
        }
      } catch (e) {
        this.log(`解析中继消息失败: ${e?.message || e}`)
      }
    }

    ws.onerror = (ev) => {
      if (this.ws !== ws) return
      const msg = ev?.message || ev?.error?.message || '网络错误'
      this.lastError = `中继连接异常: ${msg}`
    }

    ws.onclose = () => {
      clearTimeout(handshakeTimer)
      if (this.ws !== ws) return
      this.ws = null
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null }
      if (!this.closed) {
        this._setStatus('disconnected', this.lastError || '连接已断开，准备重连')
        this._scheduleReconnect()
      }
    }
  }

  _startHeartbeat(mqtt) {
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.lastRxAt = Date.now()
    this.pingTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== 1) return
      // 超过 2.5 个心跳周期未收到任何响应（如移动网络切网导致的半开连接），主动断线重连
      if (this.lastRxAt > 0 && (Date.now() - this.lastRxAt) > 65000) {
        this.log('心跳超时，主动重建中继连接')
        this.lastError = '心跳超时，正在重连'
        try { this.ws.close() } catch {}
        return
      }
      try {
        if (mqtt) this.ws.send(MQTT_PINGREQ)
        else this.ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }))
      } catch {}
    }, 25000)
    if (typeof this.pingTimer.unref === 'function') this.pingTimer.unref()
  }

  _scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return
    const wait = this.backoffMs
    this.backoffMs = Math.min(Math.round(this.backoffMs * 1.7), 20000)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this._connect()
    }, wait)
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref()
  }

  _handleIncomingRaw(rawText) {
    const obj = decryptEnvelope(rawText, this.secret, this.roomId)
    if (!obj || typeof obj !== 'object') return
    if (obj.from === this.deviceId) return // 忽略自己发出的回显

    // 防重放（5 分钟窗口 + 去重 ID）
    const now = Date.now()
    if (typeof obj.ts === 'number' && Math.abs(now - obj.ts) > 5 * 60 * 1000) return
    if (obj.id) {
      if (this.seenIds.has(obj.id)) return
      this.seenIds.set(obj.id, now)
      if (this.seenIds.size > 2400) {
        for (const [k, t] of this.seenIds) {
          if (now - t > 180000) this.seenIds.delete(k)
        }
      }
    }

    // 分片重组
    if (obj._chunk && obj.gid && typeof obj.idx === 'number' && typeof obj.total === 'number') {
      let bucket = this.chunks.get(obj.gid)
      if (!bucket) {
        bucket = { total: obj.total, parts: new Map(), ts: now }
        this.chunks.set(obj.gid, bucket)
      }
      bucket.ts = now
      bucket.parts.set(obj.idx, String(obj.data || ''))
      if (bucket.parts.size === bucket.total) {
        this.chunks.delete(obj.gid)
        let joined = ''
        for (let i = 0; i < bucket.total; i++) joined += bucket.parts.get(i) || ''
        try {
          const full = JSON.parse(joined)
          if (full && full.from !== this.deviceId) this.onMessage(full)
        } catch {}
      }
      // 顺手清理超时的不完整分片
      if (this.chunks.size > 24) {
        for (const [k, b] of this.chunks) {
          if (now - b.ts > 180000) this.chunks.delete(k)
        }
      }
      return
    }

    this.onMessage(obj)
  }
}

/** 一次性测试某个中继 URL 是否可达（供设置页「测试中继」按钮使用）。 */
export function testRelayUrl(relayUrl, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    if (typeof globalThis.WebSocket !== 'function') {
      return resolve({ ok: false, ms: 0, error: 'Node 缺少 WebSocket 支持' })
    }
    const mqtt = isMqttUrl(relayUrl)
    let settled = false
    const done = (res) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws?.close() } catch {}
      resolve(res)
    }
    let ws
    const timer = setTimeout(() => done({ ok: false, ms: Date.now() - t0, error: '连接超时' }), timeoutMs)
    try {
      ws = mqtt ? new globalThis.WebSocket(relayUrl, 'mqtt') : new globalThis.WebSocket(relayUrl)
      if (mqtt) ws.binaryType = 'arraybuffer'
    } catch (e) {
      return done({ ok: false, ms: 0, error: e?.message || String(e) })
    }
    ws.onopen = () => {
      if (!mqtt) return done({ ok: true, ms: Date.now() - t0, mode: 'custom-ws' })
      try { ws.send(mqttConnect(`dsh_probe_${crypto.randomBytes(3).toString('hex')}`)) } catch (e) {
        done({ ok: false, ms: Date.now() - t0, error: e?.message || String(e) })
      }
    }
    ws.onmessage = (ev) => {
      if (!mqtt) return
      const b = Buffer.from(ev.data)
      if (b.length >= 4 && (b[0] >> 4) === 2) {
        done(b[3] === 0
          ? { ok: true, ms: Date.now() - t0, mode: 'mqtt-wss' }
          : { ok: false, ms: Date.now() - t0, error: `MQTT CONNACK rc=${b[3]}` })
      }
    }
    ws.onerror = (e) => done({ ok: false, ms: Date.now() - t0, error: e?.message || '连接失败' })
  })
}
