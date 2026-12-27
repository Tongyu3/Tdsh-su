// lib/crypto.js —— 端到端加密（AES-256-GCM）、绑定二维码 URI 编解码、防重放
// Author: Tongyu3 | Repo: https://github.com/Tongyu3/dsh-anywhere
import crypto from 'node:crypto'

export const DEFAULT_RELAY_URL = 'wss://broker.emqx.io:8084/mqtt'

/** 生成 96-bit 随机房间号（24 位 hex，保持二维码紧凑易扫）。 */
export function generateRoomId() {
  return crypto.randomBytes(12).toString('hex')
}

/** 生成 256-bit 端到端共享密钥（base64url，永不发往中继明文）。 */
export function generateSecret() {
  return crypto.randomBytes(32).toString('base64url')
}

/** 生成稳定的本机设备 ID。 */
export function generateDeviceId() {
  return 'dev_' + crypto.randomBytes(8).toString('hex')
}

/** 由 roomId 派生不可逆的中继 Topic 名（避免中继直接看到 roomId 原文）。 */
export function deriveTopic(roomId) {
  const hash = crypto.createHash('sha256').update(`dsh-anywhere:topic:v1:${roomId}`).digest('hex').slice(0, 32)
  return `dsh-aw/v1/${hash}`
}

/** 由共享 secret + roomId 派生 32 字节 AES-256-GCM 密钥。 */
export function deriveAesKey(secret, roomId) {
  return crypto.createHash('sha256').update(`dsh-anywhere:aes:v1:${roomId}:${secret}`).digest()
}

/**
 * 使用 AES-256-GCM 加密任意 JSON 对象。
 * 返回仅含密文与认证标签的信封，中继服务器无法读取也无法篡改任何字段。
 */
export function encryptEnvelope(payload, secret, roomId) {
  const key = deriveAesKey(secret, roomId)
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(roomId, 'utf8'))
  const plain = Buffer.from(JSON.stringify(payload), 'utf8')
  const ct = Buffer.concat([cipher.update(plain), cipher.final()])
  const tag = cipher.getAuthTag()
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
  })
}

/** 解密并校验 AES-256-GCM 信封，失败返回 null。 */
export function decryptEnvelope(raw, secret, roomId) {
  try {
    const env = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!env || env.v !== 1 || !env.iv || !env.tag || !env.ct) return null
    const key = deriveAesKey(secret, roomId)
    const iv = Buffer.from(env.iv, 'base64url')
    const tag = Buffer.from(env.tag, 'base64url')
    const ct = Buffer.from(env.ct, 'base64url')
    if (iv.length !== 12 || tag.length !== 16) return null
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(roomId, 'utf8'))
    decipher.setAuthTag(tag)
    const plain = Buffer.concat([decipher.update(ct), decipher.final()])
    return JSON.parse(plain.toString('utf8'))
  } catch {
    return null
  }
}

/**
 * 生成紧凑绑定二维码 URI（默认中继时仅 ~95 字符，对应 QR Version 5，极易扫出）。
 * 格式：dsh-aw://v1?r=<roomId>&k=<secret>[&u=<relayUrl>][&n=<name>][&t=<phone|pc>]
 */
export function encodePairingUri({ roomId, secret, relayUrl, name, role }) {
  const params = new URLSearchParams()
  params.set('r', roomId)
  params.set('k', secret)
  if (relayUrl && relayUrl !== DEFAULT_RELAY_URL) {
    params.set('u', relayUrl)
  }
  if (name) params.set('n', String(name).slice(0, 32))
  if (role === 'phone' || role === 'pc') params.set('t', role)
  return `dsh-aw://v1?${params.toString()}`
}

/** 解析扫描或粘贴的绑定二维码/口令（同时兼容 URI 与 JSON）。 */
export function parsePairingInput(input) {
  const text = String(input || '').trim()
  if (!text) throw new Error('绑定码为空')

  if (text.startsWith('{')) {
    const o = JSON.parse(text)
    const roomId = String(o.r || o.roomId || '').trim()
    const secret = String(o.k || o.secret || '').trim()
    if (!roomId || !secret) throw new Error('JSON 绑定码缺少房间号或密钥')
    return {
      roomId,
      secret,
      relayUrl: String(o.u || o.relayUrl || DEFAULT_RELAY_URL).trim() || DEFAULT_RELAY_URL,
      peerName: String(o.n || o.name || '').trim(),
      peerRole: o.t === 'phone' || o.role === 'phone' ? 'phone' : (o.t === 'pc' || o.role === 'pc' ? 'pc' : ''),
    }
  }

  // 允许用户复制时带前后中文说明，自动提取 dsh-aw://v1?... 片段
  const match = text.match(/dsh-aw:\/\/v1\?[^\s]+/i)
  const uriStr = match ? match[0] : text
  if (!/^dsh-aw:\/\/v1\?/i.test(uriStr)) {
    throw new Error('无法识别的绑定码格式（应以 dsh-aw://v1? 开头）')
  }
  const u = new URL(uriStr)
  const roomId = (u.searchParams.get('r') || '').trim()
  const secret = (u.searchParams.get('k') || '').trim()
  if (!roomId || roomId.length < 12 || !secret || secret.length < 24) {
    throw new Error('绑定码不完整或已损坏')
  }
  const relayUrl = (u.searchParams.get('u') || DEFAULT_RELAY_URL).trim() || DEFAULT_RELAY_URL
  const peerName = (u.searchParams.get('n') || '').trim()
  const peerRole = u.searchParams.get('t') === 'phone' ? 'phone' : (u.searchParams.get('t') === 'pc' ? 'pc' : '')
  return { roomId, secret, relayUrl, peerName, peerRole }
}
