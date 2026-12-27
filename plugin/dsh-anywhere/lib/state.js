// lib/state.js —— 持久化状态到 $DSH_HOME/dsh-anywhere.json（0600，绝不把密钥写进 /sdcard）
// Author: Tongyu3 | Repo: https://github.com/Tongyu3/dsh-anywhere
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_RELAY_URL, generateDeviceId, generateRoomId, generateSecret } from './crypto.js'

export function dshHome() {
  if (process.env.DSH_HOME) return process.env.DSH_HOME
  return path.join(os.homedir(), '.dsh')
}

export function statePath() {
  return path.join(dshHome(), 'dsh-anywhere.json')
}

/** 自动猜测本机默认角色：Android / Tdsh—su 默认为手机，桌面系统默认为电脑。 */
export function detectDefaultRole() {
  if (process.env.TDSH_SU_BARE === '1' || process.env.DSH_PHONE_PORT || process.platform === 'android') {
    return 'phone'
  }
  try {
    if (fs.existsSync('/sdcard/.dsh-phone') || fs.existsSync('/sdcard/.dsh-su') || fs.existsSync('/run/dsh-phone/token')) {
      return 'phone'
    }
  } catch {}
  return 'pc'
}

export function detectDefaultName(role) {
  if (role === 'phone') return '我的手机'
  try {
    const h = (os.hostname() || '').trim()
    if (h && h.toLowerCase() !== 'localhost') return `电脑(${h.slice(0, 16)})`
  } catch {}
  return '我的电脑'
}

export function loadState() {
  const defaultRole = detectDefaultRole()
  let raw = null
  try {
    raw = JSON.parse(fs.readFileSync(statePath(), 'utf8'))
  } catch {}

  const role = (raw?.role === 'phone' || raw?.role === 'pc') ? raw.role : defaultRole
  const state = {
    version: 1,
    deviceId: typeof raw?.deviceId === 'string' && raw.deviceId ? raw.deviceId : generateDeviceId(),
    role,
    name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : detectDefaultName(role),
    roomId: typeof raw?.roomId === 'string' && raw.roomId ? raw.roomId : generateRoomId(),
    secret: typeof raw?.secret === 'string' && raw.secret ? raw.secret : generateSecret(),
    relayUrl: typeof raw?.relayUrl === 'string' && raw.relayUrl.trim() ? raw.relayUrl.trim() : DEFAULT_RELAY_URL,
    enabled: raw?.enabled !== false,
    allowRemote: raw?.allowRemote !== false,
    allowRemoteFiles: raw?.allowRemoteFiles !== false,
    autoApprove: raw?.autoApprove !== false,
    permissionPreset: typeof raw?.permissionPreset === 'string' ? raw.permissionPreset : 'danger-full-access',
    defaultTarget: typeof raw?.defaultTarget === 'string' ? raw.defaultTarget : '',
    peers: (raw?.peers && typeof raw.peers === 'object') ? raw.peers : {},
    recentTasks: Array.isArray(raw?.recentTasks) ? raw.recentTasks.slice(0, 20) : [],
  }
  // 首次初始化立即落盘，保证二维码与设备 ID 重启后保持不变
  if (!raw || !raw.deviceId || !raw.roomId || !raw.secret) {
    saveState(state)
  }
  return state
}

export function saveState(state) {
  try {
    const p = statePath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const tmp = `${p}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, p)
    try { fs.chmodSync(p, 0o600) } catch {}
  } catch {}
}
