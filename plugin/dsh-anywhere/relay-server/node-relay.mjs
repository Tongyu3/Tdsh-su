#!/usr/bin/env node
/**
 * dsh-anywhere 自建 WebSocket 中继服务端（零依赖纯 Node 20/22/24，单文件即跑）
 *
 * 用法：
 *   PORT=8787 node node-relay.mjs
 * 生产环境配合 Caddy / Nginx 反代成 wss://your-domain.com/relay，
 * 然后在手机和电脑的 DSH「设置 → Anywhere → 中继通道（高级）」里填入该 wss:// 地址即可。
 *
 * 隐私说明：本中继只转发不透明密文字符串（客户端已用 AES-256-GCM 端到端加密），不落盘、不解密。
 */
import http from 'node:http'
import crypto from 'node:crypto'

const PORT = parseInt(process.env.PORT || '8787', 10)
const HOST = process.env.HOST || '0.0.0.0'
const MAX_FRAME_BYTES = 512 * 1024

// topic -> Set<Client>
const rooms = new Map()

function wsAcceptKey(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
}

function sendWsText(sock, text) {
  if (sock.destroyed) return
  const payload = Buffer.from(text, 'utf8')
  let head
  if (payload.length < 126) {
    head = Buffer.from([0x81, payload.length])
  } else if (payload.length < 65536) {
    head = Buffer.allocUnsafe(4)
    head[0] = 0x81; head[1] = 126; head.writeUInt16BE(payload.length, 2)
  } else {
    head = Buffer.allocUnsafe(10)
    head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  try { sock.write(Buffer.concat([head, payload])) } catch {}
}

function sendPong(sock, body) {
  if (sock.destroyed) return
  const b = body.subarray(0, 125)
  try { sock.write(Buffer.concat([Buffer.from([0x8a, b.length]), b])) } catch {}
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ ok: true, service: 'dsh-anywhere-relay', rooms: rooms.size }))
})

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key']
  if (!key) { sock.destroy(); return }
  sock.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`
  )
  sock.setNoDelay(true)

  const client = { sock, topic: '' }
  let buf = Buffer.alloc(0)

  const leave = () => {
    if (!client.topic) return
    const set = rooms.get(client.topic)
    if (set) {
      set.delete(client)
      if (set.size === 0) rooms.delete(client.topic)
    }
    client.topic = ''
  }

  const handleJson = (text) => {
    let msg
    try { msg = JSON.parse(text) } catch { return }
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'join' && typeof msg.topic === 'string' && msg.topic.length <= 128) {
      leave()
      client.topic = msg.topic
      let set = rooms.get(client.topic)
      if (!set) { set = new Set(); rooms.set(client.topic, set) }
      set.add(client)
      sendWsText(sock, JSON.stringify({ type: 'joined', topic: client.topic }))
    } else if (msg.type === 'pub' && typeof msg.data === 'string' && client.topic) {
      const set = rooms.get(client.topic)
      if (!set) return
      const out = JSON.stringify({ type: 'msg', topic: client.topic, data: msg.data })
      for (const peer of set) {
        if (peer !== client) sendWsText(peer.sock, out)
      }
    } else if (msg.type === 'ping') {
      sendWsText(sock, JSON.stringify({ type: 'pong', ts: msg.ts || Date.now() }))
    }
  }

  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const b0 = buf[0]
      const b1 = buf[1]
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let off = 2
      if (len === 126) {
        if (buf.length < 4) break
        len = buf.readUInt16BE(2); off = 4
      } else if (len === 127) {
        if (buf.length < 10) break
        len = Number(buf.readBigUInt64BE(2)); off = 10
      }
      if (len > MAX_FRAME_BYTES) { sock.destroy(); return }
      const total = off + (masked ? 4 : 0) + len
      if (buf.length < total) break
      let payload = buf.subarray(off + (masked ? 4 : 0), total)
      if (masked) {
        const mask = buf.subarray(off, off + 4)
        const unmasked = Buffer.allocUnsafe(len)
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3]
        payload = unmasked
      }
      buf = buf.subarray(total)

      if (opcode === 0x08) { sock.end(); return }
      if (opcode === 0x09) { sendPong(sock, payload); continue }
      if (opcode === 0x01) handleJson(payload.toString('utf8'))
    }
  })

  sock.on('close', leave)
  sock.on('error', () => { leave(); try { sock.destroy() } catch {} })
})

server.listen(PORT, HOST, () => {
  console.log(`[dsh-anywhere-relay] listening on ws://${HOST}:${PORT}`)
})
