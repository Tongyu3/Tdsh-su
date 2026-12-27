// lib/sessions.js —— DSH 历史对话跨设备互传引擎（工作区同名还原 + 实时挂载进侧边栏）
// Author: Tongyu3 | Repo: https://github.com/Tongyu3/dsh-anywhere
//
// 核心机制：
//   1. 100% 对齐 DSH 官方工作区目录编码算法 encodeWorkspaceSlug(cwd)
//   2. 接收端自动在专属同步目录下按源工作区名称建立同名子文件夹：
//        · 手机 Tdsh—su：/sdcard/.dsh-su/synced-chats/<工作区名>
//        · 电脑端 DSH  ：<DSH_HOME>/synced-chats/<工作区名>
//      （也支持可选切换「若目标已有同名工作区则直接归入」）
//   3. 仅无损重写 session.v4.jsonl.zstd 的 Frame 0（header.cwd / header.id），后续所有 zstd 帧原样保留，毫秒级完成
//   4. 落盘后直接调用进程内 workspaceRegistry.create(dir) + workspace.attachSession(sessionId)，
//      并清除过期 projcache，保证对话立刻出现在侧边栏且工作区名称完全一致（离线/无服务时兜底更新 storages/workspace.json）
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { dshHome as dshHomeDir } from './state.js'

const ZSTD_MAGIC_LE = 0xfd2fb528
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const CHUNK_RAW_BYTES = 15 * 1024
const MAX_IN_FLIGHT = 4
const STEP_TIMEOUT_MS = 35_000
const MAX_HISTORY = 30

/** 获取 DSH 实际使用的 sessions 根目录（优先读取进程内 sessionPersistence.root）。 */
function resolveSessionsRoot(ctx) {
  try {
    const p = ctx?.get?.('sessionPersistence')?.root
    if (typeof p === 'string' && p.trim()) return path.resolve(p)
  } catch {}
  return path.join(dshHomeDir(), 'sessions')
}

/** 精确解析 Zstd 帧边界（与 DSH 官方 scanZstdFrames 算法完全一致，零误判）。 */
function findFirstZstdFrameEnd(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5) return -1
  if (buf.readUInt32LE(0) !== ZSTD_MAGIC_LE) return -1
  let offset = 4
  const descriptor = buf.readUInt8(offset++)
  if ((descriptor & 24) !== 0) return -1
  const contentSizeFlag = descriptor >>> 6
  const singleSegment = (descriptor & 32) !== 0
  const checksum = (descriptor & 4) !== 0
  const dictFlag = descriptor & 3
  const dictBytes = dictFlag === 3 ? 4 : dictFlag
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag)
  offset += (singleSegment ? 0 : 1) + dictBytes + contentSizeBytes
  if (offset > buf.length) return -1
  for (;;) {
    if (offset + 3 > buf.length) return -1
    const blockHeader = buf.readUIntLE(offset, 3)
    offset += 3
    const lastBlock = (blockHeader & 1) !== 0
    const blockType = (blockHeader >>> 1) & 3
    const blockSize = blockHeader >>> 3
    if (blockType === 3) return -1
    const payloadBytes = blockType === 1 ? 1 : blockSize
    offset += payloadBytes
    if (offset > buf.length) return -1
    if (lastBlock) break
  }
  if (checksum) {
    offset += 4
    if (offset > buf.length) return -1
  }
  return offset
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

/**
 * 与 DSH 官方完全一致的工作区路径 slug 编码算法（--<readable>--）。
 * 路径分隔符 / \ : 折叠为单个 '-'，安全字符 [A-Za-z0-9._-]（不含 '~'）原样保留，
 * 其余 UTF-16 码元转 '~XXXX'（4 位大写十六进制），去前导 '-' 后截断 251 字符。
 */
export function encodeWorkspaceSlug(cwd) {
  const raw = String(cwd || '')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/** 计算本机接收互传对话的工作区根目录（手机落在 Tdsh—su 的 .dsh-su 下，电脑落在 .dsh 下）。 */
export function getSyncBaseDir(roleHint) {
  if (isAndroidEnv(roleHint)) {
    // 优先放在 Tdsh—su 专属目录 /sdcard/.dsh-su/synced-chats（若存在 /sdcard/dsh-su 亦可兼容，统一放 .dsh-su 下）
    if (fs.existsSync('/sdcard')) {
      return '/sdcard/.dsh-su/synced-chats'
    }
    if (process.env.DSH_WORKSPACE) {
      return path.join(process.env.DSH_WORKSPACE, 'synced-chats')
    }
  }
  return path.join(dshHomeDir(), 'synced-chats')
}

/** 清理工作区名中的非法路径字符，用于生成目标子目录名，同时尽量保持与源工作区完全同名。 */
export function sanitizeWorkspaceFolderName(title) {
  let s = String(title || '').trim()
  s = s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\.+$/, '').trim()
  if (!s || s === '.' || s === '..') s = 'synced-workspace'
  return s.slice(0, 80)
}

/** 规范化真实路径（Android 上 /sdcard -> /storage/emulated/0，确保与 DSH workspaceRegistry 一致）。 */
function realpathSafe(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

/** 定位多帧 zstd 缓冲中 Frame 0 的结束偏移（Frame 1 起点）。 */
function findNextZstdFrameOffset(buf) {
  const exact = findFirstZstdFrameEnd(buf)
  if (exact > 0) return exact
  if (!Buffer.isBuffer(buf) || buf.length < 4 || !buf.subarray(0, 4).equals(ZSTD_MAGIC)) return -1
  const idx = buf.indexOf(ZSTD_MAGIC, 4)
  return idx > 0 ? idx : buf.length
}

/** 读取会话文件（支持 session.v4.jsonl.zstd 与明文 jsonl）的 Frame 0 / 首行头对象。 */
export function readSessionFileHeader(filePath) {
  try {
    const buf = fs.readFileSync(filePath)
    if (filePath.endsWith('.zstd') && buf.length >= 4 && buf.subarray(0, 4).equals(ZSTD_MAGIC)) {
      const end = findNextZstdFrameOffset(buf)
      const f0 = zlib.zstdDecompressSync(buf.subarray(0, end > 0 ? end : buf.length)).toString('utf8')
      const firstLine = f0.split('\n')[0]?.trim() || ''
      return firstLine ? JSON.parse(firstLine) : null
    }
    const text = buf.toString('utf8')
    const nl = text.indexOf('\n')
    const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim()
    return firstLine ? JSON.parse(firstLine) : null
  } catch {
    return null
  }
}

/**
 * 无损重写会话文件首帧/首行的 cwd（及可选 id），并清除子代理标记，其余全部对话历史帧原样保留！
 */
export function rewriteSessionFileHeader(buf, { cwd, id }) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return buf
  if (buf.length >= 4 && buf.subarray(0, 4).equals(ZSTD_MAGIC)) {
    const frame1Offset = findNextZstdFrameOffset(buf)
    const frame0Raw = zlib.zstdDecompressSync(buf.subarray(0, frame1Offset)).toString('utf8')
    const lines = frame0Raw.split('\n')
    if (!lines.length || !lines[0].trim()) return buf
    const header = JSON.parse(lines[0])
    if (cwd) header.cwd = cwd
    if (id) header.id = id
    delete header.origin
    delete header.parentSession
    lines[0] = JSON.stringify(header)
    let nextFrame0Str = lines.join('\n')
    if (!nextFrame0Str.endsWith('\n')) nextFrame0Str += '\n'
    const nextFrame0 = zlib.zstdCompressSync(Buffer.from(nextFrame0Str, 'utf8'))
    const tail = frame1Offset < buf.length ? buf.subarray(frame1Offset) : Buffer.alloc(0)
    return Buffer.concat([nextFrame0, tail])
  }

  const text = buf.toString('utf8')
  const nl = text.indexOf('\n')
  const first = (nl >= 0 ? text.slice(0, nl) : text).trim()
  if (!first.startsWith('{')) return buf
  const header = JSON.parse(first)
  if (cwd) header.cwd = cwd
  if (id) header.id = id
  delete header.origin
  delete header.parentSession
  const rest = nl >= 0 ? text.slice(nl) : '\n'
  return Buffer.from(JSON.stringify(header) + rest, 'utf8')
}

function readProjCacheMeta(dshHome, sessionId) {
  try {
    const p = path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
    if (!fs.existsSync(p)) return null
    const obj = JSON.parse(fs.readFileSync(p, 'utf8'))
    const rows = obj?.record?.rows || {}
    const identity = obj?.record?.identity || {}
    const title = rows.title?.val || rows.titleInput?.val?.first?.text || ''
    const turns = rows.sessionStats?.val?.turns ?? rows.turnBoundary?.val?.lastTurn ?? 0
    const lastAt = rows.timeContext?.val?.lastMessageTime
      || rows.sessionListMetadata?.val?.lastPromptAt
      || identity.createdAt
      || 0
    const blank = rows.sessionListMetadata?.val?.blank === true
    const cwd = rows.workingDirectory?.val || identity.cwd || ''
    const isSubagent = Boolean(rows.subagent?.val?.identity || identity.origin === 'subagent' || identity.parentSession)
    return {
      title: String(title || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      turns: Number(turns) || 0,
      lastAt: Number(lastAt) || 0,
      createdAt: Number(identity.createdAt) || 0,
      blank,
      cwd,
      isSubagent,
    }
  } catch {
    return null
  }
}

/** 从会话目录挑出最高版本的规范日志文件（如同时存在 v3 与 v4，优先 v4）。 */
function pickHighestSessionFile(dirPath) {
  let best = null
  let bestVer = -1
  let mtime = 0
  try {
    for (const it of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!it.isFile()) continue
      const full = path.join(dirPath, it.name)
      const st = fs.statSync(full)
      if ((st.mtimeMs || 0) > mtime) mtime = Math.round(st.mtimeMs || 0)
      const m = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/.exec(it.name)
      if (!m) continue
      const ver = m[1] ? Number(m[1]) : 0
      const preferZstd = it.name.endsWith('.zstd') ? 0.5 : 0
      const score = ver + preferZstd
      if (score > bestVer) {
        bestVer = score
        best = { name: it.name, full, size: st.size || 0 }
      }
    }
  } catch {}
  return { bytes: best?.size || 0, mtime, mainFile: best?.full || '', mainName: best?.name || '' }
}

/** 列出本机全部工作区与顶层用户历史对话（自动过滤已归档与子代理会话）。 */
export function listLocalSessions(ctx, roleHint) {
  const dshHome = dshHomeDir()
  const sessionsRoot = resolveSessionsRoot(ctx)
  const wsStoragePath = path.join(dshHome, 'storages', 'workspace.json')

  // 1) 收集工作区元信息：slug -> { workspaceId, title, path, sessionOrder }
  const wsBySlug = new Map()
  const wsById = new Map()
  const sessionToWs = new Map()
  const archivedSet = new Set()

  // 优先读取实时 workspaceRegistry
  try {
    const reg = ctx?.get?.('workspaceRegistry')
    if (reg && typeof reg.list === 'function') {
      for (const w of reg.list()) {
        if (!w || !w.path) continue
        const slug = encodeWorkspaceSlug(w.path)
        const info = {
          workspaceId: String(w.id || slug),
          title: String(w.title || path.basename(w.path) || '未命名工作区'),
          path: String(w.path),
          slug,
          sessionIds: Array.isArray(w.sessionIds) ? [...w.sessionIds] : [],
        }
        wsBySlug.set(slug, info)
        wsById.set(info.workspaceId, info)
        for (const sid of info.sessionIds) sessionToWs.set(sid, info)
      }
    }
  } catch {}

  // 补充读取 storages/workspace.json（拿 archivedSessionIds 及离线兜底）
  try {
    if (fs.existsSync(wsStoragePath)) {
      const raw = JSON.parse(fs.readFileSync(wsStoragePath, 'utf8'))
      for (const sid of (raw?.global?.archivedSessionIds || [])) archivedSet.add(sid)
      const table = raw?.tables?.workspaces || {}
      for (const [id, w] of Object.entries(table)) {
        if (!w || !w.path) continue
        const slug = encodeWorkspaceSlug(w.path)
        if (!wsBySlug.has(slug)) {
          const info = {
            workspaceId: id,
            title: String(w.title || path.basename(w.path) || '未命名工作区'),
            path: String(w.path),
            slug,
            sessionIds: Array.isArray(w.sessionIds) ? [...w.sessionIds] : [],
          }
          wsBySlug.set(slug, info)
          wsById.set(id, info)
          for (const sid of info.sessionIds) {
            if (!sessionToWs.has(sid)) sessionToWs.set(sid, info)
          }
        }
      }
    }
  } catch {}

  // 2) 扫描磁盘 sessions/<slug>/<sessionId>
  const groups = new Map() // slug -> { workspaceId, title, path, slug, sessions: [] }
  const ensureGroup = (slug, fallbackTitle, fallbackPath) => {
    if (groups.has(slug)) return groups.get(slug)
    const known = wsBySlug.get(slug)
    const g = {
      workspaceId: known?.workspaceId || slug,
      title: known?.title || fallbackTitle || slug.replace(/^--|--$/g, ''),
      path: known?.path || fallbackPath || '',
      slug,
      sessions: [],
    }
    groups.set(slug, g)
    return g
  }

  if (fs.existsSync(sessionsRoot)) {
    let slugDirs = []
    try { slugDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true }) } catch {}
    for (const sd of slugDirs) {
      if (!sd.isDirectory()) continue
      const slug = sd.name
      const slugFull = path.join(sessionsRoot, slug)
      let sessDirs = []
      try { sessDirs = fs.readdirSync(slugFull, { withFileTypes: true }) } catch {}
      for (const s of sessDirs) {
        if (!s.isDirectory()) continue
        const sessionId = s.name
        if (archivedSet.has(sessionId)) continue
        const sFull = path.join(slugFull, sessionId)
        const { bytes, mtime, mainFile } = pickHighestSessionFile(sFull)
        if (!mainFile || bytes <= 0) continue

        const meta = readProjCacheMeta(dshHome, sessionId)
        if (meta?.isSubagent) continue
        // 读取头信息兜底过滤子代理会话（origin === 'subagent' 或含 parentSession 的会话不会被 DSH 侧边栏展示）
        const hdr = readSessionFileHeader(mainFile)
        if (hdr && (hdr.origin === 'subagent' || hdr.parentSession)) continue
        const cwd = meta?.cwd || hdr?.cwd || wsBySlug.get(slug)?.path || ''
        const fallbackTitle = cwd ? path.basename(cwd.replace(/[\\/]+$/, '')) : ''
        const wsInfo = sessionToWs.get(sessionId) || wsBySlug.get(slug)
        const grp = ensureGroup(slug, wsInfo?.title || fallbackTitle, wsInfo?.path || cwd)

        const title = meta?.title || `对话 ${sessionId.replace(/^session-/, '').slice(0, 8)}`
        const updatedAt = Math.max(meta?.lastAt || 0, mtime || 0, meta?.createdAt || hdr?.createdAt || 0)
        grp.sessions.push({
          sessionId,
          slug,
          workspaceTitle: grp.title,
          workspacePath: grp.path || cwd,
          title,
          turns: meta?.turns || 0,
          blank: Boolean(meta?.blank),
          archived: false,
          size: bytes,
          updatedAt,
          createdAt: meta?.createdAt || hdr?.createdAt || mtime,
        })
      }
    }
  }

  const workspaces = Array.from(groups.values())
    .map((g) => {
      g.sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      return g
    })
    .filter((g) => g.sessions.length > 0)
    .sort((a, b) => (b.sessions[0]?.updatedAt || 0) - (a.sessions[0]?.updatedAt || 0))

  const totalSessions = workspaces.reduce((sum, g) => sum + g.sessions.length, 0)
  return {
    syncBaseDir: getSyncBaseDir(roleHint),
    totalSessions,
    workspaces,
  }
}

/** 定位本机某个会话在磁盘上的目录路径。 */
export function locateLocalSessionDir(slug, sessionId, ctx) {
  const sessionsRoot = resolveSessionsRoot(ctx)
  if (slug) {
    const direct = path.join(sessionsRoot, slug, sessionId)
    if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) return direct
  }
  if (fs.existsSync(sessionsRoot)) {
    for (const sd of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!sd.isDirectory()) continue
      const cand = path.join(sessionsRoot, sd.name, sessionId)
      if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) return cand
    }
  }
  return null
}

/** 查找本机是否已有该 sessionId 位于不同工作区 slug（避免冲突）。 */
function findExistingSessionSlug(sessionsRoot, sessionId) {
  if (!fs.existsSync(sessionsRoot)) return ''
  for (const sd of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!sd.isDirectory()) continue
    if (fs.existsSync(path.join(sessionsRoot, sd.name, sessionId))) return sd.name
  }
  return ''
}

/**
 * 在接收端准备目标工作区目录，并在 DSH 的 workspaceRegistry 中实时注册：
 * - 默认在同步根目录（手机：/sdcard/.dsh-su/synced-chats/<工作区名>；电脑：<DSH_HOME>/synced-chats/<工作区名>）建同名文件夹；
 * - 若 mergeExistingByTitle=true 且本机已存在同名工作区，则直接归入该已有工作区。
 */
async function ensureTargetWorkspace(ctx, roleHint, rawTitle, { mergeExistingByTitle = false } = {}) {
  const displayTitle = String(rawTitle || '').trim() || '同步对话'
  const folderName = sanitizeWorkspaceFolderName(displayTitle)
  const syncBase = getSyncBaseDir(roleHint)
  let registry = null
  try { registry = ctx?.get?.('workspaceRegistry') } catch {}

  let workspace = null
  if (mergeExistingByTitle && registry && typeof registry.list === 'function') {
    const existing = registry.list().find((w) => w && w.title === displayTitle && w.path && fs.existsSync(w.path))
    if (existing) workspace = existing
  }

  if (!workspace) {
    const targetDir = path.join(syncBase, folderName)
    fs.mkdirSync(targetDir, { recursive: true })
    if (registry) {
      try {
        workspace = await registry.resolveByPath?.(targetDir)
        if (!workspace) workspace = await registry.create(targetDir)
        if (workspace && workspace.title !== displayTitle && typeof workspace.setTitle === 'function') {
          try { await workspace.setTitle(displayTitle) } catch {}
        }
      } catch {}
    }
    const canonicalCwd = workspace?.path || realpathSafe(targetDir)
    return {
      workspace,
      canonicalCwd,
      displayTitle: workspace?.title || displayTitle,
      slug: encodeWorkspaceSlug(canonicalCwd),
    }
  }

  const canonicalCwd = workspace.path
  return {
    workspace,
    canonicalCwd,
    displayTitle: workspace.title || displayTitle,
    slug: encodeWorkspaceSlug(canonicalCwd),
  }
}

/** 无 workspaceRegistry 时的磁盘兜底：把工作区与 sessionId 直接写入 storages/workspace.json。 */
function persistWorkspaceJsonFallback(dshHome, { canonicalCwd, displayTitle, sessionId }) {
  const wsPath = path.join(dshHome, 'storages', 'workspace.json')
  fs.mkdirSync(path.dirname(wsPath), { recursive: true })
  let doc = {
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: {} },
  }
  try {
    if (fs.existsSync(wsPath)) doc = JSON.parse(fs.readFileSync(wsPath, 'utf8'))
  } catch {}
  doc.global = doc.global || { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] }
  doc.tables = doc.tables || {}
  doc.tables.workspaces = doc.tables.workspaces || {}

  let wsId = ''
  for (const [id, rec] of Object.entries(doc.tables.workspaces)) {
    if (rec && rec.path === canonicalCwd) { wsId = id; break }
  }
  const nowIso = new Date().toISOString()
  if (!wsId) {
    wsId = crypto.randomUUID()
    doc.tables.workspaces[wsId] = {
      path: canonicalCwd,
      title: displayTitle,
      sessionIds: [sessionId],
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    doc.global.workspaceIds = [wsId, ...(doc.global.workspaceIds || []).filter((x) => x !== wsId)]
  } else {
    const rec = doc.tables.workspaces[wsId]
    rec.sessionIds = [sessionId, ...(rec.sessionIds || []).filter((x) => x !== sessionId)]
    rec.updatedAt = nowIso
  }
  const tmp = `${wsPath}.tmp.${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8')
  fs.renameSync(tmp, wsPath)
}

/** 将已接收落盘到临时目录的会话文件导入本机 DSH 并实时挂载到同名工作区。 */
export async function importSessionFromStaging(ctx, roleHint, {
  stagingDir,
  origSessionId,
  workspaceTitle,
  mergeExistingByTitle = false,
}) {
  const dshHome = dshHomeDir()
  const sessionsRoot = resolveSessionsRoot(ctx)
  const wsInfo = await ensureTargetWorkspace(ctx, roleHint, workspaceTitle, { mergeExistingByTitle })

  // 确保使用规范的 session- 前缀（若源为无前缀 UUID 或与另一工作区冲突则生成新的 session-<uuid>）
  const existingSlug = findExistingSessionSlug(sessionsRoot, origSessionId)
  const needNewId = !origSessionId || (existingSlug && existingSlug !== wsInfo.slug)
  const finalSessionId = needNewId ? `session-${crypto.randomUUID()}` : origSessionId

  const destSessionDir = path.join(sessionsRoot, wsInfo.slug, finalSessionId)
  fs.mkdirSync(destSessionDir, { recursive: true })

  // 复制并重写会话主文件 Frame 0（cwd -> canonicalCwd, id -> finalSessionId）
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true })
  for (const it of entries) {
    if (!it.isFile()) continue
    const srcFile = path.join(stagingDir, it.name)
    const dstFile = path.join(destSessionDir, it.name)
    const isMainLog = it.name === 'session.v4.jsonl.zstd' || it.name.endsWith('.jsonl.zstd') || it.name.endsWith('.jsonl')
    const partPath = `${dstFile}.dshpart.${crypto.randomBytes(4).toString('hex')}`
    if (isMainLog) {
      const raw = fs.readFileSync(srcFile)
      const rewritten = rewriteSessionFileHeader(raw, { cwd: wsInfo.canonicalCwd, id: finalSessionId })
      fs.writeFileSync(partPath, rewritten)
    } else {
      fs.copyFileSync(srcFile, partPath)
    }
    fs.renameSync(partPath, dstFile)
  }

  // 清除旧 projcache，让 DSH 按新的 cwd 与最新内容刷新投影
  try {
    const pc = path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${finalSessionId}.json`)
    if (fs.existsSync(pc)) fs.unlinkSync(pc)
  } catch {}

  // 清除 workspaceRegistry 缓存中对该 sessionId 的旧记录（若有），再实时挂入工作区
  let attached = false
  let attachError = ''
  if (wsInfo.workspace && typeof wsInfo.workspace.attachSession === 'function') {
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        await wsInfo.workspace.attachSession(finalSessionId)
        attached = true
        attachError = ''
        break
      } catch (e) {
        attachError = e?.message || String(e)
        await new Promise((r) => setTimeout(r, 250))
      }
    }
  }
  if (!attached) {
    persistWorkspaceJsonFallback(dshHome, {
      canonicalCwd: wsInfo.canonicalCwd,
      displayTitle: wsInfo.displayTitle,
      sessionId: finalSessionId,
    })
  }

  return {
    sessionId: finalSessionId,
    workspaceTitle: wsInfo.displayTitle,
    workspacePath: wsInfo.canonicalCwd,
    slug: wsInfo.slug,
    attachedLive: attached,
    attachError,
  }
}

/**
 * 跨设备历史对话流式互传调度器（全部协议消息前缀 `sess_`）。
 */
export class AnywhereSessionManager {
  constructor({ ctx, getState, getTransport, getPeerName, logger }) {
    this.ctx = ctx
    this.getState = getState
    this.getTransport = getTransport
    this.getPeerName = getPeerName
    this.log = logger || (() => {})

    this.pendingRpc = new Map()    // reqId -> { resolve, reject, timer }
    this.transfers = new Map()     // xferId -> job view
    this.outboundCtl = new Map()   // xferId -> sender waiters
    this.inboundCtx = new Map()    // `${xferId}:${sessIdx}` -> { stagingDir, curFile, ... }
    this.cancelled = new Set()
  }

  _send(msg) {
    const tr = this.getTransport()
    if (!tr || tr.status !== 'connected') {
      throw new Error('中继未连接，无法同步对话')
    }
    if (!tr.send(msg)) throw new Error('发送加密消息失败')
  }

  _upsert(xferId, patch) {
    const prev = this.transfers.get(xferId) || {
      id: xferId,
      direction: 'push',
      peerId: '',
      peerName: '',
      status: 'running',
      totalSessions: 0,
      doneSessions: 0,
      totalBytes: 0,
      doneBytes: 0,
      currentLabel: '',
      speedBps: 0,
      startedAt: Date.now(),
      finishedAt: 0,
      error: '',
      imported: [],
    }
    const next = { ...prev, ...patch }
    const elapsedSec = Math.max(0.25, ((next.finishedAt || Date.now()) - next.startedAt) / 1000)
    next.speedBps = next.status === 'running' || next.status === 'done'
      ? Math.round(next.doneBytes / elapsedSec)
      : prev.speedBps
    this.transfers.set(xferId, next)
    if (this.transfers.size > MAX_HISTORY) {
      const done = Array.from(this.transfers.values())
        .filter((t) => t.status !== 'running')
        .sort((a, b) => a.startedAt - b.startedAt)
      while (this.transfers.size > MAX_HISTORY && done.length) {
        this.transfers.delete(done.shift().id)
      }
    }
    return next
  }

  getTransfers() {
    return Array.from(this.transfers.values())
      .sort((a, b) => (a.status === 'running' ? -1 : 0) - (b.status === 'running' ? -1 : 0) || b.startedAt - a.startedAt)
  }

  clearFinished() {
    for (const [id, j] of this.transfers) {
      if (j.status !== 'running') this.transfers.delete(id)
    }
    return this.getTransfers()
  }

  cancel(xferId) {
    const job = this.transfers.get(xferId)
    if (!job) return { ok: false, error: '未找到同步任务' }
    if (job.status !== 'running') return { ok: true, transfers: this.getTransfers() }
    const ctl = this.outboundCtl.get(xferId)
    if (ctl) {
      ctl.cancelled = true
      ctl.abort(new Error('用户已取消同步'))
    }
    this.cancelled.add(xferId)
    this._cleanupInbound(xferId)
    this._upsert(xferId, { status: 'cancelled', finishedAt: Date.now(), error: '已取消' })
    try { if (job.peerId) this._send({ type: 'sess_cancel', to: job.peerId, xferId }) } catch {}
    return { ok: true, transfers: this.getTransfers() }
  }

  /** 请求远端设备列出其全部工作区与历史对话。 */
  fetchRemoteSessions(peerId) {
    const reqId = 'sl_' + crypto.randomBytes(6).toString('hex')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(reqId)
        reject(new Error('获取对端历史对话超时（请确认对方在线且已升级至 dsh-anywhere 1.2.0+）'))
      }, 20_000)
      this.pendingRpc.set(reqId, { resolve, reject, timer })
      try {
        this._send({ type: 'sess_list_req', to: peerId, reqId })
      } catch (e) {
        clearTimeout(timer)
        this.pendingRpc.delete(reqId)
        reject(e)
      }
    })
  }

  /** 扫描待推送的本机对话文件清单（仅传最高规范版本主日志，避免附带冗余旧 v3 副本）。 */
  _buildSessionManifest(items) {
    const sessions = []
    let totalBytes = 0
    for (const it of items) {
      if (!it || !it.sessionId) continue
      const dir = locateLocalSessionDir(it.slug || '', it.sessionId, this.ctx)
      if (!dir) continue
      const picked = pickHighestSessionFile(dir)
      if (!picked.mainFile || picked.bytes <= 0) continue
      const files = [{ name: picked.mainName, absPath: picked.mainFile, size: picked.bytes }]
      totalBytes += picked.bytes
      sessions.push({
        sessionId: it.sessionId,
        workspaceTitle: String(it.workspaceTitle || '同步对话'),
        title: String(it.title || it.sessionId),
        files,
      })
    }
    return { sessions, totalBytes }
  }

  /** 推送本机选中的历史对话 -> 远端设备。 */
  async startPush({ peerId, items, mergeExistingByTitle = false, existingXferId = '' }) {
    if (!peerId) throw new Error('未选择目标设备')
    if (!Array.isArray(items) || !items.length) throw new Error('未选择任何历史对话')

    const manifest = this._buildSessionManifest(items)
    if (!manifest.sessions.length) throw new Error('未找到可传输的本机对话文件')

    const xferId = existingXferId || ('sx_' + crypto.randomBytes(6).toString('hex'))
    const peerName = this.getPeerName(peerId)
    if (!existingXferId) {
      this._upsert(xferId, {
        direction: 'push',
        peerId,
        peerName,
        status: 'running',
        totalSessions: manifest.sessions.length,
        doneSessions: 0,
        totalBytes: manifest.totalBytes,
        doneBytes: 0,
        currentLabel: `${manifest.sessions[0].workspaceTitle} / ${manifest.sessions[0].title}`,
        startedAt: Date.now(),
        finishedAt: 0,
        error: '',
        imported: [],
      })
    }

    this._runPush({ xferId, peerId, manifest, mergeExistingByTitle, isPullReply: Boolean(existingXferId) })
      .catch((e) => {
        const msg = e?.message || String(e)
        if (!existingXferId) {
          const cur = this.transfers.get(xferId)
          if (cur && cur.status === 'running') {
            this._upsert(xferId, { status: 'error', finishedAt: Date.now(), error: msg })
          }
        }
        try { this._send({ type: 'sess_error', to: peerId, xferId, error: msg }) } catch {}
      })

    return { ok: true, xferId, totalSessions: manifest.sessions.length, totalBytes: manifest.totalBytes }
  }

  /** 拉取远端选中的历史对话 -> 本机。 */
  async startPull({ peerId, items, mergeExistingByTitle = false }) {
    if (!peerId) throw new Error('未选择远端设备')
    if (!Array.isArray(items) || !items.length) throw new Error('未选择要拉取的远端对话')

    const xferId = 'sx_' + crypto.randomBytes(6).toString('hex')
    const peerName = this.getPeerName(peerId)
    this._upsert(xferId, {
      direction: 'pull',
      peerId,
      peerName,
      status: 'running',
      totalSessions: items.length,
      doneSessions: 0,
      totalBytes: 0,
      doneBytes: 0,
      currentLabel: '正在请求对端打包历史对话…',
      startedAt: Date.now(),
      finishedAt: 0,
      error: '',
      imported: [],
    })

    try {
      const ack = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingRpc.delete(xferId)
          reject(new Error('远端设备未响应对话拉取请求（请确认对方已升级至 1.2.0+）'))
        }, 20_000)
        this.pendingRpc.set(xferId, { resolve, reject, timer })
        try {
          this._send({
            type: 'sess_pull_req',
            to: peerId,
            xferId,
            items,
            mergeExistingByTitle: Boolean(mergeExistingByTitle),
          })
        } catch (e) {
          clearTimeout(timer)
          this.pendingRpc.delete(xferId)
          reject(e)
        }
      })

      this._upsert(xferId, {
        totalSessions: ack.totalSessions ?? items.length,
        totalBytes: ack.totalBytes ?? 0,
        currentLabel: '准备接收对话…',
      })
      return { ok: true, xferId }
    } catch (e) {
      this._upsert(xferId, { status: 'error', finishedAt: Date.now(), error: e?.message || String(e) })
      throw e
    }
  }

  async _runPush({ xferId, peerId, manifest, mergeExistingByTitle, isPullReply }) {
    const ctl = {
      cancelled: false,
      waiters: new Map(),
      abort(err) {
        for (const [, w] of this.waiters) { clearTimeout(w.timer); w.reject(err) }
        this.waiters.clear()
      },
      waitFor(key, timeoutMs = STEP_TIMEOUT_MS) {
        if (this.cancelled) return Promise.reject(new Error('同步已取消'))
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.waiters.delete(key)
            reject(new Error(`对话同步超时（等待 ${key}）`))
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
      let doneBytes = 0
      let doneSessions = 0
      const imported = []

      for (let sIdx = 0; sIdx < manifest.sessions.length; sIdx++) {
        if (ctl.cancelled) throw new Error('同步已取消')
        const s = manifest.sessions[sIdx]
        const label = `${s.workspaceTitle} / ${s.title}`
        if (!isPullReply) {
          this._upsert(xferId, { currentLabel: label, doneSessions, doneBytes })
        }

        const pStart = ctl.waitFor(`s_ready:${sIdx}`)
        this._send({
          type: 'sess_start',
          to: peerId,
          xferId,
          sIdx,
          sessionId: s.sessionId,
          workspaceTitle: s.workspaceTitle,
          title: s.title,
          mergeExistingByTitle: Boolean(mergeExistingByTitle),
          totalSessions: manifest.sessions.length,
          totalBytes: manifest.totalBytes,
        })
        await pStart

        for (let fIdx = 0; fIdx < s.files.length; fIdx++) {
          if (ctl.cancelled) throw new Error('同步已取消')
          const f = s.files[fIdx]
          const pFReady = ctl.waitFor(`f_ready:${sIdx}:${fIdx}`)
          this._send({
            type: 'sess_file_start',
            to: peerId,
            xferId,
            sIdx,
            fIdx,
            name: f.name,
            size: f.size,
          })
          await pFReady

          const hash = crypto.createHash('sha256')
          const fh = await fs.promises.open(f.absPath, 'r')
          const buf = Buffer.allocUnsafe(CHUNK_RAW_BYTES)
          const inFlight = []
          let seq = 0
          try {
            let offset = 0
            while (offset < f.size) {
              if (ctl.cancelled) throw new Error('同步已取消')
              const toRead = Math.min(CHUNK_RAW_BYTES, f.size - offset)
              const { bytesRead } = await fh.read(buf, 0, toRead, offset)
              if (bytesRead <= 0) break
              const slice = buf.subarray(0, bytesRead)
              hash.update(slice)
              const curSeq = seq++
              const ackP = ctl.waitFor(`ack:${sIdx}:${fIdx}:${curSeq}`).then(() => {
                doneBytes += bytesRead
                if (!isPullReply) this._upsert(xferId, { doneBytes, currentLabel: label })
              })
              inFlight.push(ackP)
              this._send({
                type: 'sess_file_chunk',
                to: peerId,
                xferId,
                sIdx,
                fIdx,
                seq: curSeq,
                data: slice.toString('base64'),
              })
              offset += bytesRead
              if (inFlight.length >= MAX_IN_FLIGHT) await inFlight.shift()
            }
            while (inFlight.length) await inFlight.shift()
          } finally {
            await fh.close().catch(() => {})
          }

          const pFDone = ctl.waitFor(`f_done:${sIdx}:${fIdx}`)
          this._send({
            type: 'sess_file_end',
            to: peerId,
            xferId,
            sIdx,
            fIdx,
            sha256: hash.digest('hex'),
          })
          await pFDone
        }

        const pSDone = ctl.waitFor(`s_done:${sIdx}`)
        this._send({ type: 'sess_end', to: peerId, xferId, sIdx })
        const res = await pSDone
        doneSessions++
        if (res?.imported) imported.push(res.imported)
        if (!isPullReply) {
          this._upsert(xferId, { doneSessions, doneBytes, imported: [...imported] })
        }
      }

      this._send({ type: 'sess_finish', to: peerId, xferId })
      if (!isPullReply) {
        this._upsert(xferId, {
          status: 'done',
          doneSessions: manifest.sessions.length,
          doneBytes: manifest.totalBytes,
          imported,
          finishedAt: Date.now(),
        })
      }
    } finally {
      this.outboundCtl.delete(xferId)
    }
  }

  _cleanupInbound(xferId) {
    for (const [key, ctx] of this.inboundCtx) {
      if (key.startsWith(`${xferId}:`)) {
        this.inboundCtx.delete(key)
        try { ctx.curWs?.destroy() } catch {}
        try { fs.rmSync(ctx.stagingDir, { recursive: true, force: true }) } catch {}
      }
    }
  }

  /** 处理全部 `sess_*` 加密消息，返回 true 表示已消费。 */
  async handleMessage(msg) {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('sess_')) return false
    const state = this.getState()
    if (msg.to && msg.to !== state.deviceId) return true

    // 列表查询
    if (msg.type === 'sess_list_res') {
      const p = this.pendingRpc.get(msg.reqId)
      if (!p) return true
      this.pendingRpc.delete(msg.reqId)
      clearTimeout(p.timer)
      if (msg.ok) p.resolve(msg.data)
      else p.reject(new Error(msg.error || '读取对端对话失败'))
      return true
    }
    if (msg.type === 'sess_list_req') {
      const reply = (ok, dataOrErr) => {
        try {
          this._send({
            type: 'sess_list_res',
            to: msg.from,
            reqId: msg.reqId,
            ok,
            ...(ok ? { data: dataOrErr } : { error: dataOrErr }),
          })
        } catch {}
      }
      if (state.allowRemoteFiles === false) {
        reply(false, `设备「${state.name}」关闭了「允许远程互访文件与对话」`)
        return true
      }
      try {
        reply(true, listLocalSessions(this.ctx, state.role))
      } catch (e) {
        reply(false, e?.message || String(e))
      }
      return true
    }

    // 拉取握手
    if (msg.type === 'sess_pull_res') {
      const p = this.pendingRpc.get(msg.xferId)
      if (!p) return true
      this.pendingRpc.delete(msg.xferId)
      clearTimeout(p.timer)
      if (msg.ok) p.resolve(msg.data)
      else p.reject(new Error(msg.error || '远端拒绝拉取对话'))
      return true
    }
    if (msg.type === 'sess_pull_req') {
      const reply = (ok, dataOrErr) => {
        try {
          this._send({
            type: 'sess_pull_res',
            to: msg.from,
            xferId: msg.xferId,
            ok,
            ...(ok ? { data: dataOrErr } : { error: dataOrErr }),
          })
        } catch {}
      }
      if (state.allowRemoteFiles === false) {
        reply(false, `设备「${state.name}」关闭了「允许远程互访文件与对话」`)
        return true
      }
      try {
        const manifest = this._buildSessionManifest(msg.items || [])
        if (!manifest.sessions.length) throw new Error('未找到请求的历史对话文件')
        reply(true, { totalSessions: manifest.sessions.length, totalBytes: manifest.totalBytes })
        this.startPush({
          peerId: msg.from,
          items: msg.items || [],
          mergeExistingByTitle: Boolean(msg.mergeExistingByTitle),
          existingXferId: msg.xferId,
        }).catch((e) => {
          try { this._send({ type: 'sess_error', to: msg.from, xferId: msg.xferId, error: e?.message || String(e) }) } catch {}
        })
      } catch (e) {
        reply(false, e?.message || String(e))
      }
      return true
    }

    // 发送端确认事件
    if (msg.type === 'sess_ready') { this.outboundCtl.get(msg.xferId)?.resolveWaiter(`s_ready:${msg.sIdx}`, msg); return true }
    if (msg.type === 'sess_file_ready') { this.outboundCtl.get(msg.xferId)?.resolveWaiter(`f_ready:${msg.sIdx}:${msg.fIdx}`, msg); return true }
    if (msg.type === 'sess_file_ack') { this.outboundCtl.get(msg.xferId)?.resolveWaiter(`ack:${msg.sIdx}:${msg.fIdx}:${msg.seq}`, msg); return true }
    if (msg.type === 'sess_file_done') {
      const ctl = this.outboundCtl.get(msg.xferId)
      if (msg.ok) ctl?.resolveWaiter(`f_done:${msg.sIdx}:${msg.fIdx}`, msg)
      else ctl?.rejectWaiter(`f_done:${msg.sIdx}:${msg.fIdx}`, new Error(msg.error || '文件校验失败'))
      return true
    }
    if (msg.type === 'sess_done') {
      const ctl = this.outboundCtl.get(msg.xferId)
      if (msg.ok) ctl?.resolveWaiter(`s_done:${msg.sIdx}`, msg)
      else ctl?.rejectWaiter(`s_done:${msg.sIdx}`, new Error(msg.error || '导入对话失败'))
      return true
    }
    if (msg.type === 'sess_cancel') {
      const ctl = this.outboundCtl.get(msg.xferId)
      if (ctl) { ctl.cancelled = true; ctl.abort(new Error('对方已取消同步')) }
      this.cancelled.add(msg.xferId)
      this._cleanupInbound(msg.xferId)
      const j = this.transfers.get(msg.xferId)
      if (j && j.status === 'running') this._upsert(msg.xferId, { status: 'cancelled', finishedAt: Date.now(), error: '对方已取消' })
      return true
    }
    if (msg.type === 'sess_error') {
      const ctl = this.outboundCtl.get(msg.xferId)
      if (ctl) { ctl.cancelled = true; ctl.abort(new Error(msg.error || '远端同步出错')) }
      this._cleanupInbound(msg.xferId)
      const j = this.transfers.get(msg.xferId)
      if (j && j.status === 'running') this._upsert(msg.xferId, { status: 'error', finishedAt: Date.now(), error: msg.error || '同步出错' })
      return true
    }
    if (msg.type === 'sess_finish') {
      const j = this.transfers.get(msg.xferId)
      if (j && j.status === 'running') {
        this._upsert(msg.xferId, {
          status: 'done',
          doneSessions: j.totalSessions,
          doneBytes: j.totalBytes || j.doneBytes,
          finishedAt: Date.now(),
        })
      }
      this.cancelled.delete(msg.xferId)
      return true
    }

    // 接收端：暂存对话文件 -> 校验 -> 重写 Frame 0 cwd -> 实时挂入同名工作区
    if (msg.type === 'sess_start') {
      if (this.cancelled.has(msg.xferId)) return true
      if (state.allowRemoteFiles === false && !this.transfers.has(msg.xferId)) {
        this._send({ type: 'sess_error', to: msg.from, xferId: msg.xferId, error: `设备「${state.name}」关闭了「允许远程互访文件与对话」` })
        return true
      }
      try {
        const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-aw-sess-'))
        const key = `${msg.xferId}:${msg.sIdx}`
        this.inboundCtx.set(key, {
          xferId: msg.xferId,
          sIdx: msg.sIdx,
          stagingDir,
          origSessionId: String(msg.sessionId || `session-${crypto.randomUUID()}`),
          workspaceTitle: String(msg.workspaceTitle || '同步对话'),
          title: String(msg.title || ''),
          mergeExistingByTitle: Boolean(msg.mergeExistingByTitle),
          curWs: null,
          curHash: null,
          curFilePath: '',
        })
        const j = this.transfers.get(msg.xferId)
        if (j && j.direction === 'pull') {
          this._upsert(msg.xferId, {
            currentLabel: `${msg.workspaceTitle} / ${msg.title || msg.sessionId}`,
            totalSessions: msg.totalSessions ?? j.totalSessions,
            totalBytes: msg.totalBytes ?? j.totalBytes,
          })
        }
        this._send({ type: 'sess_ready', to: msg.from, xferId: msg.xferId, sIdx: msg.sIdx })
      } catch (e) {
        this._send({ type: 'sess_error', to: msg.from, xferId: msg.xferId, error: e?.message || String(e) })
      }
      return true
    }

    if (msg.type === 'sess_file_start') {
      const key = `${msg.xferId}:${msg.sIdx}`
      const ic = this.inboundCtx.get(key)
      if (!ic || this.cancelled.has(msg.xferId)) return true
      try {
        const safeName = path.basename(String(msg.name || 'session.v4.jsonl.zstd'))
        const filePath = path.join(ic.stagingDir, safeName)
        const ws = fs.createWriteStream(filePath)
        await new Promise((resolve, reject) => {
          ws.once('open', resolve)
          ws.once('error', reject)
        })
        ic.curWs = ws
        ic.curHash = crypto.createHash('sha256')
        ic.curFilePath = filePath
        this._send({ type: 'sess_file_ready', to: msg.from, xferId: msg.xferId, sIdx: msg.sIdx, fIdx: msg.fIdx })
      } catch (e) {
        this._send({ type: 'sess_error', to: msg.from, xferId: msg.xferId, error: e?.message || String(e) })
      }
      return true
    }

    if (msg.type === 'sess_file_chunk') {
      const key = `${msg.xferId}:${msg.sIdx}`
      const ic = this.inboundCtx.get(key)
      if (!ic || !ic.curWs || this.cancelled.has(msg.xferId)) return true
      try {
        const buf = Buffer.from(msg.data || '', 'base64')
        ic.curHash.update(buf)
        await new Promise((resolve, reject) => {
          ic.curWs.write(buf, (err) => (err ? reject(err) : resolve()))
        })
        const j = this.transfers.get(msg.xferId)
        if (j && j.direction === 'pull') {
          this._upsert(msg.xferId, { doneBytes: (j.doneBytes || 0) + buf.length })
        }
        this._send({ type: 'sess_file_ack', to: msg.from, xferId: msg.xferId, sIdx: msg.sIdx, fIdx: msg.fIdx, seq: msg.seq })
      } catch (e) {
        this._cleanupInbound(msg.xferId)
        this._send({ type: 'sess_error', to: msg.from, xferId: msg.xferId, error: e?.message || String(e) })
      }
      return true
    }

    if (msg.type === 'sess_file_end') {
      const key = `${msg.xferId}:${msg.sIdx}`
      const ic = this.inboundCtx.get(key)
      if (!ic || !ic.curWs) return true
      const ws = ic.curWs
      const hash = ic.curHash
      ic.curWs = null
      ic.curHash = null
      try {
        await new Promise((resolve, reject) => { ws.end((err) => (err ? reject(err) : resolve())) })
        const actual = hash.digest('hex')
        if (msg.sha256 && actual !== msg.sha256) {
          this._send({ type: 'sess_file_done', to: msg.from, xferId: msg.xferId, sIdx: msg.sIdx, fIdx: msg.fIdx, ok: false, error: 'SHA-256 校验不一致' })
          return true
        }
        this._send({ type: 'sess_file_done', to: msg.from, xferId: msg.xferId, sIdx: msg.sIdx, fIdx: msg.fIdx, ok: true })
      } catch (e) {
        this._send({ type: 'sess_file_done', to: msg.from, xferId: msg.xferId, sIdx: msg.sIdx, fIdx: msg.fIdx, ok: false, error: e?.message || String(e) })
      }
      return true
    }

    if (msg.type === 'sess_end') {
      const key = `${msg.xferId}:${msg.sIdx}`
      const ic = this.inboundCtx.get(key)
      if (!ic) return true
      this.inboundCtx.delete(key)
      try {
        const imported = await importSessionFromStaging(this.ctx, state.role, {
          stagingDir: ic.stagingDir,
          origSessionId: ic.origSessionId,
          workspaceTitle: ic.workspaceTitle,
          mergeExistingByTitle: ic.mergeExistingByTitle,
        })
        const j = this.transfers.get(msg.xferId)
        if (j && j.direction === 'pull') {
          this._upsert(msg.xferId, {
            doneSessions: (j.doneSessions || 0) + 1,
            imported: [...(j.imported || []), imported],
          })
        }
        this._send({ type: 'sess_done', to: msg.from, xferId: msg.xferId, sIdx: msg.sIdx, ok: true, imported })
      } catch (e) {
        this._send({ type: 'sess_done', to: msg.from, xferId: msg.xferId, sIdx: msg.sIdx, ok: false, error: e?.message || String(e) })
      } finally {
        try { fs.rmSync(ic.stagingDir, { recursive: true, force: true }) } catch {}
      }
      return true
    }

    return true
  }

  dispose() {
    for (const [, p] of this.pendingRpc) { clearTimeout(p.timer); p.reject(new Error('插件已停止')) }
    this.pendingRpc.clear()
    for (const [, ctl] of this.outboundCtl) { ctl.cancelled = true; ctl.abort(new Error('插件已停止')) }
    this.outboundCtl.clear()
    for (const [, ic] of this.inboundCtx) {
      try { ic.curWs?.destroy() } catch {}
      try { fs.rmSync(ic.stagingDir, { recursive: true, force: true }) } catch {}
    }
    this.inboundCtx.clear()
  }
}
