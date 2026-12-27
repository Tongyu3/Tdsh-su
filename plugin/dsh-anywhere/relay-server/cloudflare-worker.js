/**
 * dsh-anywhere 自建 Cloudflare Worker + Durable Object 免费全球中继
 *
 * 部署（wrangler.toml 需绑定 Durable Object 类 RelayRoom，名 RELAY_ROOMS）：
 *   [[durable_objects.bindings]]
 *   name = "RELAY_ROOMS"
 *   class_name = "RelayRoom"
 *
 *   [[migrations]]
 *   tag = "v1"
 *   new_sqlite_classes = ["RelayRoom"]
 *
 * 部署后在手机与电脑的 DSH「设置 → Anywhere → 中继通道（高级）」填入：
 *   wss://<你的worker>.workers.dev/ws
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response(JSON.stringify({ ok: true, service: 'dsh-anywhere-cf-relay' }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    const id = env.RELAY_ROOMS.idFromName('global-hub')
    return env.RELAY_ROOMS.get(id).fetch(request)
  },
}

export class RelayRoom {
  constructor(state) {
    this.state = state
    this.topics = new Map() // ws -> topic
  }

  async fetch(request) {
    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    server.accept()

    server.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ''))
        if (msg.type === 'join' && typeof msg.topic === 'string') {
          this.topics.set(server, msg.topic)
          server.send(JSON.stringify({ type: 'joined', topic: msg.topic }))
        } else if (msg.type === 'pub' && typeof msg.data === 'string') {
          const topic = this.topics.get(server)
          if (!topic) return
          const out = JSON.stringify({ type: 'msg', topic, data: msg.data })
          for (const [ws, t] of this.topics) {
            if (ws !== server && t === topic) {
              try { ws.send(out) } catch {}
            }
          }
        } else if (msg.type === 'ping') {
          server.send(JSON.stringify({ type: 'pong', ts: msg.ts || Date.now() }))
        }
      } catch {}
    })

    const cleanup = () => { this.topics.delete(server) }
    server.addEventListener('close', cleanup)
    server.addEventListener('error', cleanup)

    return new Response(null, { status: 101, webSocket: client })
  }
}
