// lib/files.js —— 跨设备文件浏览与流式端到端加密传输引擎（类 MT 管理器双栏后端）
// Author: Tongyu3 | Repo: https://github.com/Tongyu3/dsh-anywhere
//
// 同时提供：
//   1. 兼容 1.0.4 的本地/远端文件读写预览接口（getLocalDownloadDir / handleFsRequest / readLocalFile / writeLocalFile）
//   2. 根目录自动枚举（Windows 盘符+桌面/下载/文档 / Android 手机存储+相册+下载+DSH工作区 / Linux+macOS）
//   3. 目录列举（文件夹置顶+自然排序）、新建文件夹、重命名、删除（带系统根目录防误删保护）
//   4. 流式分片双向传输引擎 AnywhereFileManager（Push 本地→远端 / Pull 远端→本地）：
//      - 15KB 原始分片（base64 ~20KB，单 MQTT 包直出无二次分片）
//      - 滑动窗口流控（最多 4 并发在途分片）
//      - SHA-256 端到端完整性校验 + .dshpart 临时落盘原子重命名
//      - 支持整个文件夹递归传输、同名自动改名/覆盖、实时进度/速率统计与随时取消
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CHUNK_RAW_BYTES = 15 * 1024 // 15KB 原始分片 -> base64 ~20KB，适配 MQTT 单包上限
const MAX_IN_FLIGHT = 4           // 滑动窗口并发分片数
const XFER_STEP_TIMEOUT_MS = 35_000
const MAX_TRANSFER_HISTORY = 30
const PREVIEW_TEXT_MAX = 128 * 1024
const PREVIEW_IMAGE_MAX = 4 * 1024 * 1024
const INLINE_DOWNLOAD_MAX = 8 * 1024 * 1024

const EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.apk': 'application/vnd.android.package-archive',
  '.json': 'application/json',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml',
  '.xml': 'text/xml',
  '.html': 'text/html',
  '.css': 'text/css',
  '.py': 'text/x-python',
  '.java': 'text/x-java-source',
  '.sh': 'text/x-shellscript',
  '.bat': 'text/plain',
  '.ps1': 'text/plain',
  '.ini': 'text/plain',
  '.csv': 'text/csv',
}

export function mimeTypeOf(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase()
  return EXT_MIME[ext] || 'application/octet-stream'
}

function isTextMime(mime, filePath) {
  if (mime.startsWith('text/') || mime === 'application/json') return true
  const base = path.basename(String(filePath || '')).toLowerCase()
  return ['readme', 'license', 'makefile', 'dockerfile', '.gitignore', '.env'].includes(base)
}

function isAndroidEnv(roleHint) {
  if (roleHint === 'phone') return true
  if (process.platform === 'android') return true
  if (process.env.ANDROID_ROOT || process.env.DSH_PHONE_PORT) return true
  try {
    return fs.existsSync('/sdcard') && fs.existsSync('/system/bin')
  } catch {
    return false
  }
}

function safeStatSync(p) {
  try {
    return fs.statSync(p)
  } catch {
    return null
  }
}

/** 兼容 1.0.4：获取本机默认下载保存目录。 */
export function getLocalDownloadDir(role) {
  if (isAndroidEnv(role)) {
    for (const d of ['/sdcard/Download', '/sdcard/dsh', '/sdcard']) {
      if (safeStatSync(d)?.isDirectory()) return d
    }
  }
  const home = (() => { try { return os.homedir() } catch { return '' } })()
  if (home) {
    const dl = path.join(home, 'Downloads')
    if (safeStatSync(dl)?.isDirectory()) return dl
    return home
  }
  return process.cwd()
}

/** 枚举本机各类文件根目录（Windows 盘符+常用目录 / Android 手机目录 / POSIX 常用目录）。 */
export function getLocalRoots(roleHint) {
  const roots = []
  const seen = new Set()
  const add = (label, p, icon) => {
    if (!p) return
    const norm = path.resolve(p)
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm
    if (seen.has(key)) return
    const st = safeStatSync(norm)
    if (!st || !st.isDirectory()) return
    seen.add(key)
    roots.push({ label, path: norm, icon: icon || 'folder' })
  }

  const ws = process.env.DSH_WORKSPACE || ''
  const home = (() => { try { return os.homedir() } catch { return '' } })()

  if (process.platform === 'win32') {
    if (home) {
      add('桌面', path.join(home, 'Desktop'), 'desktop')
      add('下载', path.join(home, 'Downloads'), 'download')
      add('文档', path.join(home, 'Documents'), 'doc')
      add('用户目录', home, 'home')
    }
    if (ws) add('DSH 工作区', ws, 'workspace')
    for (let code = 67; code <= 90; code++) {
      const letter = String.fromCharCode(code)
      add(`本地磁盘 (${letter}:)`, `${letter}:\\`, 'drive')
    }
    add('磁盘 (A:)', 'A:\\', 'drive')
    add('磁盘 (B:)', 'B:\\', 'drive')
  } else if (isAndroidEnv(roleHint)) {
    add('内部存储', '/sdcard', 'phone')
    add('下载', '/sdcard/Download', 'download')
    add('相册 (DCIM)', '/sdcard/DCIM', 'photo')
    add('图片', '/sdcard/Pictures', 'photo')
    add('文档', '/sdcard/Documents', 'doc')
    add('DSH 工作区', ws || '/sdcard/dsh', 'workspace')
    add('容器主目录', home || '/root', 'home')
    add('系统根 /', '/', 'drive')
  } else {
    if (home) {
      add('用户目录', home, 'home')
      add('桌面', path.join(home, 'Desktop'), 'desktop')
      add('下载', path.join(home, 'Downloads'), 'download')
      add('文档', path.join(home, 'Documents'), 'doc')
    }
    if (ws) add('DSH 工作区', ws, 'workspace')
    add('根目录 /', '/', 'drive')
  }

  return {
    platform: isAndroidEnv(roleHint) ? 'android' : process.platform,
    sep: path.sep,
    defaultPath: roots[0]?.path || home || '/',
    roots,
  }
}

function parentPathOf(p) {
  const norm = path.resolve(p)
  const parent = path.dirname(norm)
  if (!parent || parent === norm) return ''
  return parent
}

/** 列出指定目录（同时返回 entries 与兼容字段 items，文件夹置顶 + 自然排序）。 */
export function listLocalDirSync(dirPath, roleHint) {
  let target = String(dirPath || '').trim()
  if (!target) {
    target = getLocalRoots(roleHint).defaultPath
  }
  const resolved = path.resolve(target)
  const dirents = fs.readdirSync(resolved, { withFileTypes: true })
  const entries = []
  for (const d of dirents) {
    const full = path.join(resolved, d.name)
    let isDir = d.isDirectory()
    let size = 0
    let mtime = 0
    try {
      const st = fs.statSync(full)
      isDir = st.isDirectory()
      size = isDir ? 0 : (st.size || 0)
      mtime = Math.round(st.mtimeMs || 0)
    } catch {
      try {
        const lst = fs.lstatSync(full)
        isDir = lst.isDirectory()
        size = isDir ? 0 : (lst.size || 0)
        mtime = Math.round(lst.mtimeMs || 0)
      } catch {}
    }
    entries.push({
      name: d.name,
      path: full,
      isDir,
      size,
      mtime,
      mime: isDir ? '' : mimeTypeOf(full),
    })
  }
  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return collator.compare(a.name, b.name)
  })
  return {
    path: resolved,
    parent: parentPathOf(resolved),
    sep: path.sep,
    total: entries.length,
    entries,
    items: entries,
  }
}

export async function listLocalDir(dirPath, roleHint) {
  return listLocalDirSync(dirPath, roleHint)
}

function validateSimpleName(name) {
  const s = String(name || '').trim()
  if (!s) throw new Error('名称不能为空')
  if (s === '.' || s === '..' || /[/\\<>:"|?*\x00-\x1f]/.test(s)) {
    throw new Error('名称包含非法字符')
  }
  return s
}

function assertNotProtectedRoot(targetPath) {
  const norm = path.resolve(targetPath)
  const parent = path.dirname(norm)
  if (parent === norm) throw new Error('禁止删除根目录或磁盘根')
  const lower = norm.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const protectedSet = new Set([
    '', '/', '/sdcard', '/storage', '/storage/emulated', '/storage/emulated/0',
    '/root', '/home', '/users', 'c:', 'c:/windows', 'c:/users',
  ])
  if (protectedSet.has(lower)) {
    throw new Error(`受保护的系统目录不可删除：${norm}`)
  }
}

export function mkdirLocalSync(parentDir, nameOrFullPath) {
  let target
  if (parentDir && nameOrFullPath) {
    const safe = validateSimpleName(nameOrFullPath)
    target = path.join(path.resolve(parentDir), safe)
  } else {
    target = path.resolve(String(nameOrFullPath || parentDir || ''))
  }
  if (!target) throw new Error('缺少文件夹路径')
  fs.mkdirSync(target, { recursive: true })
  return { path: target }
}

export function renameLocalSync(targetPath, newName) {
  assertNotProtectedRoot(targetPath)
  const safe = validateSimpleName(newName)
  const src = path.resolve(targetPath)
  const dst = path.join(path.dirname(src), safe)
  if (src === dst) return { path: dst }
  if (fs.existsSync(dst)) throw new Error(`目标名称已存在：${safe}`)
  fs.renameSync(src, dst)
  return { path: dst }
}

export function deleteLocalSync(targetPaths) {
  const arr = Array.isArray(targetPaths) ? targetPaths : [targetPaths]
  let count = 0
  for (const p of arr) {
    if (!p) continue
    assertNotProtectedRoot(p)
    fs.rmSync(path.resolve(p), { recursive: true, force: true })
    count++
  }
  return { deleted: count }
}

/** 兼容 1.0.4：读取单个本机文件用于预览或小文件直传。 */
export function readLocalFile(filePath, { download = false } = {}) {
  const resolved = path.resolve(String(filePath || ''))
  const st = fs.statSync(resolved)
  if (!st.isFile()) throw new Error('目标不是普通文件')
  const name = path.basename(resolved)
  const mime = mimeTypeOf(resolved)
  const isImage = mime.startsWith('image/')
  const isText = !isImage && isTextMime(mime, resolved)

  if (download) {
    if (st.size > INLINE_DOWNLOAD_MAX) {
      throw new Error(`单次直读上限 ${Math.round(INLINE_DOWNLOAD_MAX / 1048576)} MB，请使用双栏流式传输`)
    }
    const buf = fs.readFileSync(resolved)
    return {
      path: resolved,
      name,
      size: st.size,
      mime,
      isImage,
      isText,
      encoding: 'base64',
      content: buf.toString('base64'),
      truncated: false,
    }
  }

  if (isImage) {
    if (st.size > PREVIEW_IMAGE_MAX) {
      return { path: resolved, name, size: st.size, mime, isImage: true, isText: false, encoding: 'none', content: '', truncated: true }
    }
    return {
      path: resolved,
      name,
      size: st.size,
      mime,
      isImage: true,
      isText: false,
      encoding: 'base64',
      content: fs.readFileSync(resolved).toString('base64'),
      truncated: false,
    }
  }

  if (isText) {
    const truncated = st.size > PREVIEW_TEXT_MAX
    const len = Math.min(st.size, PREVIEW_TEXT_MAX)
    const fd = fs.openSync(resolved, 'r')
    const buf = Buffer.alloc(len)
    try {
      fs.readSync(fd, buf, 0, len, 0)
    } finally {
      fs.closeSync(fd)
    }
    return {
      path: resolved,
      name,
      size: st.size,
      mime,
      isImage: false,
      isText: true,
      encoding: 'utf8',
      content: buf.toString('utf8'),
      truncated,
    }
  }

  return {
    path: resolved,
    name,
    size: st.size,
    mime,
    isImage: false,
    isText: false,
    encoding: 'none',
    content: '',
    truncated: false,
  }
}

/** 兼容 1.0.4：写入单个小文件到本机目录。 */
export function writeLocalFile({ dir, path: explicitPath, name, encoding = 'base64', content = '' }) {
  let target
  if (explicitPath) {
    target = path.resolve(explicitPath)
  } else {
    const safe = validateSimpleName(name || 'remote_file')
    target = path.join(path.resolve(dir || process.cwd()), safe)
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const buf = encoding === 'utf8' ? Buffer.from(String(content), 'utf8') : Buffer.from(String(content), 'base64')
  fs.writeFileSync(target, buf)
  return { path: target, name: path.basename(target), size: buf.length }
}

/** 兼容 1.0.4 + 扩展 rename/delete：处理远端发来的单次 fs_req 请求。 */
export function handleFsRequest(msg, role) {
  const op = String(msg.op || '')
  if (op === 'roots') return getLocalRoots(role)
  if (op === 'list') return listLocalDirSync(msg.path || '', role)
  if (op === 'read') return readLocalFile(msg.path || '', { download: Boolean(msg.download) })
  if (op === 'write') {
    return writeLocalFile({
      dir: msg.dir,
      path: msg.path,
      name: msg.name,
      encoding: msg.encoding || 'base64',
      content: msg.content || '',
    })
  }
  if (op === 'mkdir') {
    if (msg.parentDir && msg.name) return mkdirLocalSync(msg.parentDir, msg.name)
    return mkdirLocalSync('', msg.path || '')
  }
  if (op === 'rename') return renameLocalSync(msg.path || '', msg.newName || '')
  if (op === 'delete') return deleteLocalSync(msg.paths || msg.path)
  throw new Error(`不支持的文件操作: ${op}`)
}

/** 解析同名冲突：conflict === 'rename' 时自动生成 "name (1).ext"。 */
async function resolveConflictPath(destDir, relPath, conflict) {
  const parts = String(relPath || '').split('/').filter((s) => s && s !== '.' && s !== '..')
  if (!parts.length) throw new Error('无效的目标相对路径')
  const baseDir = path.resolve(destDir)
  const full = path.join(baseDir, ...parts)
  const relCheck = path.relative(baseDir, full)
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error('目标路径越界')
  }
  await fs.promises.mkdir(path.dirname(full), { recursive: true })
  if (conflict === 'overwrite') return full
  if (!fs.existsSync(full)) return full

  const dir = path.dirname(full)
  const ext = path.extname(full)
  const stem = path.basename(full, ext)
  for (let i = 1; i <= 9999; i++) {
    const candidate = path.join(dir, `${stem} (${i})${ext}`)
    if (!fs.existsSync(candidate)) return candidate
  }
  return path.join(dir, `${stem}_${Date.now()}${ext}`)
}

/** 将所选文件/文件夹递归展开为可传输清单（支持整个目录树）。 */
async function buildTransferManifest(localPaths) {
  const files = []
  const dirs = []
  let totalBytes = 0

  async function walk(absPath, relPrefix) {
    const st = await fs.promises.stat(absPath)
    if (st.isDirectory()) {
      dirs.push(relPrefix)
      const items = await fs.promises.readdir(absPath, { withFileTypes: true })
      for (const item of items) {
        await walk(path.join(absPath, item.name), `${relPrefix}/${item.name}`)
      }
    } else if (st.isFile()) {
      files.push({ absPath, relPath: relPrefix, size: st.size || 0 })
      totalBytes += st.size || 0
    }
  }

  for (const raw of localPaths) {
    if (!raw) continue
    const abs = path.resolve(raw)
    const base = path.basename(abs)
    if (!base) continue
    await walk(abs, base)
  }
  return { files, dirs, totalBytes }
}

/**
 * 跨设备流式分片文件传输调度器（双栏互传核心引擎）。
 * 所有协议消息均以 `fs_xfer_` 或 `fs_pull_` 开头，与 1.0.4 的 `fs_req`/`fs_res` 完全兼容不冲突。
 */
export class AnywhereFileManager {
  constructor({ getState, getTransport, getPeerName, logger }) {
    this.getState = getState
    this.getTransport = getTransport
    this.getPeerName = getPeerName
    this.log = logger || (() => {})

    this.pendingPullInit = new Map() // xferId -> { resolve, reject, timer }
    this.transfers = new Map()       // xferId -> UI job view
    this.outboundCtl = new Map()     // xferId -> sender flow-control waiters
    this.inboundFiles = new Map()    // `${xferId}:${fileIdx}` -> receiver stream ctx
    this.cancelledInbound = new Set()
  }

  _send(msg) {
    const tr = this.getTransport()
    if (!tr || tr.status !== 'connected') {
      throw new Error('中继未连接，无法与远端设备通信')
    }
    const ok = tr.send(msg)
    if (!ok) throw new Error('发送加密消息失败')
  }

  _upsertTransfer(xferId, patch) {
    const prev = this.transfers.get(xferId) || {
      id: xferId,
      direction: 'push',
      peerId: '',
      peerName: '',
      status: 'running',
      totalFiles: 0,
      doneFiles: 0,
      totalBytes: 0,
      doneBytes: 0,
      currentFile: '',
      speedBps: 0,
      startedAt: Date.now(),
      finishedAt: 0,
      error: '',
      destDir: '',
    }
    const next = { ...prev, ...patch }
    const elapsedSec = Math.max(0.25, ((next.finishedAt || Date.now()) - next.startedAt) / 1000)
    next.speedBps = next.status === 'running' || next.status === 'done'
      ? Math.round(next.doneBytes / elapsedSec)
      : prev.speedBps
    this.transfers.set(xferId, next)
    if (this.transfers.size > MAX_TRANSFER_HISTORY) {
      const oldest = Array.from(this.transfers.values())
        .filter((t) => t.status !== 'running')
        .sort((a, b) => a.startedAt - b.startedAt)
      while (this.transfers.size > MAX_TRANSFER_HISTORY && oldest.length) {
        this.transfers.delete(oldest.shift().id)
      }
    }
    return next
  }

  getTransfers() {
    return Array.from(this.transfers.values())
      .sort((a, b) => (a.status === 'running' ? -1 : 0) - (b.status === 'running' ? -1 : 0) || b.startedAt - a.startedAt)
  }

  clearFinishedTransfers() {
    for (const [id, job] of this.transfers) {
      if (job.status !== 'running') this.transfers.delete(id)
    }
    return this.getTransfers()
  }

  cancelTransfer(xferId) {
    const job = this.transfers.get(xferId)
    if (!job) return { ok: false, error: '未找到该传输任务' }
    if (job.status !== 'running') return { ok: true, transfers: this.getTransfers() }

    const ctl = this.outboundCtl.get(xferId)
    if (ctl) {
      ctl.cancelled = true
      ctl.abort?.(new Error('用户已取消传输'))
    }
    this.cancelledInbound.add(xferId)
    this._cleanupInboundForXfer(xferId)
    this._upsertTransfer(xferId, { status: 'cancelled', finishedAt: Date.now(), error: '已取消' })
    try {
      if (job.peerId) this._send({ type: 'fs_xfer_cancel', to: job.peerId, xferId })
    } catch {}
    return { ok: true, transfers: this.getTransfers() }
  }

  /** 发起本地 -> 远端流式传输（立即返回 xferId，后台流式推送）。 */
  async startPush({ peerId, localPaths, remoteDestDir, conflict = 'rename', existingXferId = '' }) {
    if (!peerId) throw new Error('未选择目标设备')
    if (!Array.isArray(localPaths) || !localPaths.length) throw new Error('未选择任何文件或文件夹')
    if (!remoteDestDir) throw new Error('未指定远端目标目录')

    const manifest = await buildTransferManifest(localPaths)
    if (!manifest.files.length && !manifest.dirs.length) {
      throw new Error('所选内容为空，没有可传输的文件')
    }

    const xferId = existingXferId || ('xf_' + crypto.randomBytes(6).toString('hex'))
    const peerName = this.getPeerName(peerId)
    if (!existingXferId) {
      this._upsertTransfer(xferId, {
        direction: 'push',
        peerId,
        peerName,
        status: 'running',
        totalFiles: manifest.files.length,
        doneFiles: 0,
        totalBytes: manifest.totalBytes,
        doneBytes: 0,
        currentFile: manifest.files[0]?.relPath || manifest.dirs[0] || '',
        startedAt: Date.now(),
        finishedAt: 0,
        error: '',
        destDir: remoteDestDir,
      })
    }

    this._runOutboundPush({ xferId, peerId, remoteDestDir, conflict, manifest, isPullReply: Boolean(existingXferId) })
      .catch((e) => {
        const msg = e?.message || String(e)
        if (!existingXferId) {
          const cur = this.transfers.get(xferId)
          if (cur && cur.status === 'running') {
            this._upsertTransfer(xferId, { status: 'error', finishedAt: Date.now(), error: msg })
          }
        }
        try {
          this._send({ type: 'fs_xfer_error', to: peerId, xferId, error: msg })
        } catch {}
      })

    return { ok: true, xferId, totalFiles: manifest.files.length, totalBytes: manifest.totalBytes }
  }

  /** 发起远端 -> 本地流式拉取（通知对端通过同一流式引擎推送回本机）。 */
  async startPull({ peerId, remotePaths, localDestDir, conflict = 'rename' }) {
    if (!peerId) throw new Error('未选择远端设备')
    if (!Array.isArray(remotePaths) || !remotePaths.length) throw new Error('未选择远端文件或文件夹')
    if (!localDestDir) throw new Error('未指定本机目标目录')

    const xferId = 'xf_' + crypto.randomBytes(6).toString('hex')
    const peerName = this.getPeerName(peerId)
    const destResolved = path.resolve(localDestDir)
    this._upsertTransfer(xferId, {
      direction: 'pull',
      peerId,
      peerName,
      status: 'running',
      totalFiles: remotePaths.length,
      doneFiles: 0,
      totalBytes: 0,
      doneBytes: 0,
      currentFile: '正在扫描远端文件…',
      startedAt: Date.now(),
      finishedAt: 0,
      error: '',
      destDir: destResolved,
    })

    try {
      const ack = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingPullInit.delete(xferId)
          reject(new Error('远端设备未响应拉取请求（请确认对方在线且已升级至 dsh-anywhere 1.1.0+）'))
        }, 20_000)
        this.pendingPullInit.set(xferId, { resolve, reject, timer })
        try {
          this._send({
            type: 'fs_pull_req',
            to: peerId,
            xferId,
            paths: remotePaths,
            destDir: destResolved,
            conflict,
          })
        } catch (e) {
          clearTimeout(timer)
          this.pendingPullInit.delete(xferId)
          reject(e)
        }
      })

      this._upsertTransfer(xferId, {
        totalFiles: ack.totalFiles ?? remotePaths.length,
        totalBytes: ack.totalBytes ?? 0,
        currentFile: ack.totalFiles === 0 ? '空目录已同步' : '准备接收…',
      })
      if ((ack.totalFiles || 0) === 0 && (ack.totalDirs || 0) === 0) {
        this._upsertTransfer(xferId, { status: 'done', finishedAt: Date.now() })
      }
      return { ok: true, xferId }
    } catch (e) {
      this._upsertTransfer(xferId, { status: 'error', finishedAt: Date.now(), error: e?.message || String(e) })
      throw e
    }
  }

  async _runOutboundPush({ xferId, peerId, remoteDestDir, conflict, manifest, isPullReply }) {
    const ctl = {
      cancelled: false,
      waiters: new Map(),
      abort(err) {
        for (const [, w] of this.waiters) {
          clearTimeout(w.timer)
          w.reject(err)
        }
        this.waiters.clear()
      },
      waitFor(key, timeoutMs = XFER_STEP_TIMEOUT_MS) {
        if (this.cancelled) return Promise.reject(new Error('传输已取消'))
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.waiters.delete(key)
            reject(new Error(`传输超时（等待对端确认 ${key}）`))
          }, timeoutMs)
          this.waiters.set(key, { resolve, reject, timer })
        })
      },
      resolveWaiter(key, val) {
        const w = this.waiters.get(key)
        if (!w) return
        this.waiters.delete(key)
        clearTimeout(w.timer)
        w.resolve(val)
      },
      rejectWaiter(key, err) {
        const w = this.waiters.get(key)
        if (!w) return
        this.waiters.delete(key)
        clearTimeout(w.timer)
        w.reject(err)
      },
    }
    this.outboundCtl.set(xferId, ctl)

    try {
      if (manifest.dirs.length) {
        const pDirs = ctl.waitFor('dirs_ok')
        this._send({
          type: 'fs_xfer_dirs',
          to: peerId,
          xferId,
          destDir: remoteDestDir,
          dirs: manifest.dirs,
          totalFiles: manifest.files.length,
          totalBytes: manifest.totalBytes,
        })
        await pDirs
      }

      let doneBytes = 0
      let doneFiles = 0

      for (let fileIdx = 0; fileIdx < manifest.files.length; fileIdx++) {
        if (ctl.cancelled) throw new Error('传输已取消')
        const f = manifest.files[fileIdx]
        if (!isPullReply) {
          this._upsertTransfer(xferId, { currentFile: f.relPath, doneFiles, doneBytes })
        }

        const pReady = ctl.waitFor(`ready:${fileIdx}`)
        this._send({
          type: 'fs_xfer_start',
          to: peerId,
          xferId,
          fileIdx,
          destDir: remoteDestDir,
          relPath: f.relPath,
          size: f.size,
          conflict,
          totalFiles: manifest.files.length,
          totalBytes: manifest.totalBytes,
        })
        await pReady

        const hash = crypto.createHash('sha256')
        const fh = await fs.promises.open(f.absPath, 'r')
        const buf = Buffer.allocUnsafe(CHUNK_RAW_BYTES)
        const inFlight = []
        let seq = 0
        try {
          let offset = 0
          while (offset < f.size) {
            if (ctl.cancelled) throw new Error('传输已取消')
            const toRead = Math.min(CHUNK_RAW_BYTES, f.size - offset)
            const { bytesRead } = await fh.read(buf, 0, toRead, offset)
            if (bytesRead <= 0) break
            const slice = buf.subarray(0, bytesRead)
            hash.update(slice)
            const curSeq = seq++
            const ackPromise = ctl.waitFor(`ack:${fileIdx}:${curSeq}`).then(() => {
              doneBytes += bytesRead
              if (!isPullReply) {
                this._upsertTransfer(xferId, { doneBytes, currentFile: f.relPath })
              }
            })
            inFlight.push(ackPromise)
            this._send({
              type: 'fs_xfer_chunk',
              to: peerId,
              xferId,
              fileIdx,
              seq: curSeq,
              data: slice.toString('base64'),
            })
            offset += bytesRead
            if (inFlight.length >= MAX_IN_FLIGHT) {
              await inFlight.shift()
            }
          }
          while (inFlight.length) {
            await inFlight.shift()
          }
        } finally {
          await fh.close().catch(() => {})
        }

        const sha256 = hash.digest('hex')
        const pDone = ctl.waitFor(`done:${fileIdx}`)
        this._send({
          type: 'fs_xfer_end',
          to: peerId,
          xferId,
          fileIdx,
          sha256,
        })
        await pDone

        doneFiles++
        if (!isPullReply) {
          this._upsertTransfer(xferId, { doneFiles, doneBytes })
        }
      }

      this._send({ type: 'fs_xfer_finish', to: peerId, xferId })
      if (!isPullReply) {
        this._upsertTransfer(xferId, {
          status: 'done',
          doneFiles: manifest.files.length,
          doneBytes: manifest.totalBytes,
          finishedAt: Date.now(),
        })
      }
    } finally {
      this.outboundCtl.delete(xferId)
    }
  }

  _cleanupInboundForXfer(xferId) {
    for (const [key, ctx] of this.inboundFiles) {
      if (key.startsWith(`${xferId}:`)) {
        this.inboundFiles.delete(key)
        try { ctx.ws.destroy() } catch {}
        try { fs.unlinkSync(ctx.partPath) } catch {}
      }
    }
  }

  /** 处理全部 `fs_xfer_*` 与 `fs_pull_*` 消息。返回 true 表示已消费。 */
  async handleMessage(msg) {
    if (!msg || typeof msg.type !== 'string') return false
    if (!msg.type.startsWith('fs_xfer_') && !msg.type.startsWith('fs_pull_')) return false
    const state = this.getState()
    if (msg.to && msg.to !== state.deviceId) return true

    if (msg.type === 'fs_pull_res') {
      const p = this.pendingPullInit.get(msg.xferId)
      if (!p) return true
      this.pendingPullInit.delete(msg.xferId)
      clearTimeout(p.timer)
      if (msg.ok) p.resolve(msg.data)
      else p.reject(new Error(msg.error || '远端拒绝拉取'))
      return true
    }

    if (msg.type === 'fs_pull_req') {
      const reply = (ok, dataOrErr) => {
        try {
          this._send({
            type: 'fs_pull_res',
            to: msg.from,
            xferId: msg.xferId,
            ok,
            ...(ok ? { data: dataOrErr } : { error: dataOrErr }),
          })
        } catch {}
      }
      if (state.allowRemoteFiles === false) {
        reply(false, `设备「${state.name}」关闭了「允许远程互访文件」`)
        return true
      }
      try {
        const manifest = await buildTransferManifest(msg.paths || [])
        reply(true, {
          totalFiles: manifest.files.length,
          totalDirs: manifest.dirs.length,
          totalBytes: manifest.totalBytes,
        })
        if (manifest.files.length || manifest.dirs.length) {
          this.startPush({
            peerId: msg.from,
            localPaths: msg.paths || [],
            remoteDestDir: msg.destDir,
            conflict: msg.conflict || 'rename',
            existingXferId: msg.xferId,
          }).catch((e) => {
            try { this._send({ type: 'fs_xfer_error', to: msg.from, xferId: msg.xferId, error: e?.message || String(e) }) } catch {}
          })
        }
      } catch (e) {
        reply(false, e?.message || String(e))
      }
      return true
    }

    // 发送端收到的确认
    if (msg.type === 'fs_xfer_dirs_ok') {
      this.outboundCtl.get(msg.xferId)?.resolveWaiter('dirs_ok', true)
      return true
    }
    if (msg.type === 'fs_xfer_ready') {
      this.outboundCtl.get(msg.xferId)?.resolveWaiter(`ready:${msg.fileIdx}`, msg)
      return true
    }
    if (msg.type === 'fs_xfer_ack') {
      this.outboundCtl.get(msg.xferId)?.resolveWaiter(`ack:${msg.fileIdx}:${msg.seq}`, msg)
      return true
    }
    if (msg.type === 'fs_xfer_done') {
      const ctl = this.outboundCtl.get(msg.xferId)
      if (msg.ok) ctl?.resolveWaiter(`done:${msg.fileIdx}`, msg)
      else ctl?.rejectWaiter(`done:${msg.fileIdx}`, new Error(msg.error || '远端校验失败'))
      return true
    }
    if (msg.type === 'fs_xfer_cancel') {
      const ctl = this.outboundCtl.get(msg.xferId)
      if (ctl) {
        ctl.cancelled = true
        ctl.abort(new Error('对方已取消传输'))
      }
      this.cancelledInbound.add(msg.xferId)
      this._cleanupInboundForXfer(msg.xferId)
      const job = this.transfers.get(msg.xferId)
      if (job && job.status === 'running') {
        this._upsertTransfer(msg.xferId, { status: 'cancelled', finishedAt: Date.now(), error: '对方已取消' })
      }
      return true
    }
    if (msg.type === 'fs_xfer_error') {
      const ctl = this.outboundCtl.get(msg.xferId)
      if (ctl) {
        ctl.cancelled = true
        ctl.abort(new Error(msg.error || '远端传输异常'))
      }
      this._cleanupInboundForXfer(msg.xferId)
      const job = this.transfers.get(msg.xferId)
      if (job && job.status === 'running') {
        this._upsertTransfer(msg.xferId, { status: 'error', finishedAt: Date.now(), error: msg.error || '远端传输异常' })
      }
      return true
    }
    if (msg.type === 'fs_xfer_finish') {
      const job = this.transfers.get(msg.xferId)
      if (job && job.status === 'running') {
        this._upsertTransfer(msg.xferId, {
          status: 'done',
          doneFiles: job.totalFiles,
          doneBytes: job.totalBytes || job.doneBytes,
          finishedAt: Date.now(),
        })
      }
      this.cancelledInbound.delete(msg.xferId)
      return true
    }

    // 接收端：建目录 / 打开 .dshpart / 写分片 / 校验原子重命名
    if (msg.type === 'fs_xfer_dirs') {
      if (state.allowRemoteFiles === false && !this.transfers.has(msg.xferId)) {
        this._send({ type: 'fs_xfer_error', to: msg.from, xferId: msg.xferId, error: `设备「${state.name}」关闭了「允许远程互访文件」` })
        return true
      }
      try {
        const base = path.resolve(msg.destDir)
        for (const rel of (msg.dirs || [])) {
          const parts = String(rel).split('/').filter((s) => s && s !== '.' && s !== '..')
          if (!parts.length) continue
          const full = path.join(base, ...parts)
          const check = path.relative(base, full)
          if (!check.startsWith('..') && !path.isAbsolute(check)) {
            await fs.promises.mkdir(full, { recursive: true })
          }
        }
        this._send({ type: 'fs_xfer_dirs_ok', to: msg.from, xferId: msg.xferId })
      } catch (e) {
        this._send({ type: 'fs_xfer_error', to: msg.from, xferId: msg.xferId, error: e?.message || String(e) })
      }
      return true
    }

    if (msg.type === 'fs_xfer_start') {
      if (this.cancelledInbound.has(msg.xferId)) return true
      if (state.allowRemoteFiles === false && !this.transfers.has(msg.xferId)) {
        this._send({ type: 'fs_xfer_error', to: msg.from, xferId: msg.xferId, error: `设备「${state.name}」关闭了「允许远程互访文件」` })
        return true
      }
      try {
        const finalPath = await resolveConflictPath(msg.destDir, msg.relPath, msg.conflict || 'rename')
        const partPath = `${finalPath}.dshpart.${crypto.randomBytes(4).toString('hex')}`
        const ws = fs.createWriteStream(partPath)
        await new Promise((resolve, reject) => {
          ws.once('open', resolve)
          ws.once('error', reject)
        })
        const key = `${msg.xferId}:${msg.fileIdx}`
        this.inboundFiles.set(key, {
          xferId: msg.xferId,
          fileIdx: msg.fileIdx,
          relPath: msg.relPath,
          partPath,
          finalPath,
          ws,
          hash: crypto.createHash('sha256'),
          expectedSize: Number(msg.size) || 0,
          receivedBytes: 0,
        })
        const job = this.transfers.get(msg.xferId)
        if (job && job.direction === 'pull') {
          this._upsertTransfer(msg.xferId, {
            currentFile: msg.relPath,
            totalFiles: msg.totalFiles ?? job.totalFiles,
            totalBytes: msg.totalBytes ?? job.totalBytes,
          })
        }
        this._send({ type: 'fs_xfer_ready', to: msg.from, xferId: msg.xferId, fileIdx: msg.fileIdx, finalPath })
      } catch (e) {
        this._send({ type: 'fs_xfer_error', to: msg.from, xferId: msg.xferId, error: e?.message || String(e) })
      }
      return true
    }

    if (msg.type === 'fs_xfer_chunk') {
      const key = `${msg.xferId}:${msg.fileIdx}`
      const ctx = this.inboundFiles.get(key)
      if (!ctx || this.cancelledInbound.has(msg.xferId)) return true
      try {
        const buf = Buffer.from(msg.data || '', 'base64')
        ctx.hash.update(buf)
        ctx.receivedBytes += buf.length
        await new Promise((resolve, reject) => {
          ctx.ws.write(buf, (err) => (err ? reject(err) : resolve()))
        })
        const job = this.transfers.get(msg.xferId)
        if (job && job.direction === 'pull') {
          this._upsertTransfer(msg.xferId, {
            doneBytes: (job.doneBytes || 0) + buf.length,
            currentFile: ctx.relPath,
          })
        }
        this._send({ type: 'fs_xfer_ack', to: msg.from, xferId: msg.xferId, fileIdx: msg.fileIdx, seq: msg.seq })
      } catch (e) {
        this._cleanupInboundForXfer(msg.xferId)
        this._send({ type: 'fs_xfer_error', to: msg.from, xferId: msg.xferId, error: e?.message || String(e) })
      }
      return true
    }

    if (msg.type === 'fs_xfer_end') {
      const key = `${msg.xferId}:${msg.fileIdx}`
      const ctx = this.inboundFiles.get(key)
      if (!ctx) return true
      this.inboundFiles.delete(key)
      try {
        await new Promise((resolve, reject) => {
          ctx.ws.end((err) => (err ? reject(err) : resolve()))
        })
        const actualSha = ctx.hash.digest('hex')
        if (msg.sha256 && actualSha !== msg.sha256) {
          try { fs.unlinkSync(ctx.partPath) } catch {}
          this._send({
            type: 'fs_xfer_done',
            to: msg.from,
            xferId: msg.xferId,
            fileIdx: msg.fileIdx,
            ok: false,
            error: `SHA-256 校验失败（${ctx.relPath}）`,
          })
          return true
        }
        await fs.promises.rename(ctx.partPath, ctx.finalPath)
        const job = this.transfers.get(msg.xferId)
        if (job && job.direction === 'pull') {
          this._upsertTransfer(msg.xferId, { doneFiles: (job.doneFiles || 0) + 1 })
        }
        this._send({
          type: 'fs_xfer_done',
          to: msg.from,
          xferId: msg.xferId,
          fileIdx: msg.fileIdx,
          ok: true,
          finalPath: ctx.finalPath,
        })
      } catch (e) {
        try { fs.unlinkSync(ctx.partPath) } catch {}
        this._send({
          type: 'fs_xfer_done',
          to: msg.from,
          xferId: msg.xferId,
          fileIdx: msg.fileIdx,
          ok: false,
          error: e?.message || String(e),
        })
      }
      return true
    }

    return true
  }

  dispose() {
    for (const [, p] of this.pendingPullInit) {
      clearTimeout(p.timer)
      p.reject(new Error('插件已停止'))
    }
    this.pendingPullInit.clear()
    for (const [, ctl] of this.outboundCtl) {
      ctl.cancelled = true
      ctl.abort(new Error('插件已停止'))
    }
    this.outboundCtl.clear()
    for (const [, ctx] of this.inboundFiles) {
      try { ctx.ws.destroy() } catch {}
      try { fs.unlinkSync(ctx.partPath) } catch {}
    }
    this.inboundFiles.clear()
  }
}
