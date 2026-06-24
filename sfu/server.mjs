// Token-gated mediasoup voice SFU — a per-room audio relay.
//
// Topology: each client opens a control WS here (signaling only); media is
// WebRTC SRTP/Opus over a single multiplexed port (UDP + TCP-ICE fallback).
// Admission: the FIRST message must be {action:'auth', payload:{token}} with a
// valid short-lived HMAC token your app server minted (same VOICE_SHARED_SECRET).
// Rooms are keyed by the token's roomId — a peer only ever hears its own room.
//
// The SFU never decodes the audio; it just forwards each peer's encrypted stream
// to the others in the room. One upstream per client, fanned out to the rest.
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import { WebSocketServer } from 'ws'
import mediasoup from 'mediasoup'
import { verifyVoiceToken } from '../token.mjs'

const SECRET = process.env.VOICE_SHARED_SECRET
const STATS_TOKEN = process.env.STATS_TOKEN // gates GET /stats?token=… (read-only metrics)
const ANNOUNCED_IP = process.env.ANNOUNCED_IP // the box's PUBLIC IP (required)
const RTC_PORT = Number(process.env.RTC_PORT || 40000)
const PORT = Number(process.env.PORT || 443)
// Tunable abuse caps (env-overridable) — protect the box and stop a leaked/
// replayed token (valid for its short TTL) from opening many streams.
const MAX_TOTAL_CONNS = Number(process.env.MAX_TOTAL_CONNS || 50) // across all rooms
const MAX_PEERS_PER_ROOM = Number(process.env.MAX_PEERS_PER_ROOM || 8)
const MAX_CONNS_PER_PLAYER = Number(process.env.MAX_CONNS_PER_PLAYER || 2) // tolerate a reconnect race

if (!SECRET) {
  console.error('VOICE_SHARED_SECRET not set — refusing to start')
  process.exit(1)
}
if (!ANNOUNCED_IP) {
  console.error('ANNOUNCED_IP not set — set it to the box\'s public IP so clients can reach the media port')
  process.exit(1)
}
if (!process.env.TLS_CERT || !process.env.TLS_KEY) {
  console.error('TLS_CERT / TLS_KEY not set — the control WS must be served over TLS (wss://)')
  process.exit(1)
}

const worker = await mediasoup.createWorker({ rtcMinPort: RTC_PORT, rtcMaxPort: RTC_PORT })
worker.on('died', () => {
  console.error('mediasoup worker died — exiting (a process supervisor should restart us)')
  process.exit(1)
})
// One port for ALL transports: UDP media/ICE + TCP ICE fallback, announced as
// the box's public IP so clients send media straight here.
const webRtcServer = await worker.createWebRtcServer({
  listenInfos: [
    { protocol: 'udp', ip: '0.0.0.0', announcedIp: ANNOUNCED_IP, port: RTC_PORT },
    { protocol: 'tcp', ip: '0.0.0.0', announcedIp: ANNOUNCED_IP, port: RTC_PORT },
  ],
})
const AUDIO_CODECS = [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 }]

// Crash safety: log + exit so a supervisor (systemd Restart=on-failure, Docker
// restart policy, etc.) brings us back rather than limping in a broken state.
process.on('uncaughtException', (err) => {
  console.error('uncaughtException', err)
  process.exit(1)
})
process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection', err)
  process.exit(1)
})

// roomId -> { router, peers: Map<ws, peer> }
const rooms = new Map()
async function getRoom(roomId) {
  let room = rooms.get(roomId)
  if (!room) {
    room = { router: await worker.createRouter({ mediaCodecs: AUDIO_CODECS }), peers: new Map() }
    rooms.set(roomId, room)
  }
  return room
}

const sendJson = (ws, m) => {
  try {
    ws.send(JSON.stringify(m))
  } catch {
    /* socket gone */
  }
}

const server = https.createServer(
  { cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) },
  (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`ok rooms=${rooms.size}`)
    } else if (req.url && req.url.startsWith('/stats')) {
      // Live metrics for monitoring (connections, memory, load) — token-gated so
      // it isn't public. Disabled entirely if STATS_TOKEN is unset.
      const token = new URL(req.url, 'https://x').searchParams.get('token')
      if (!STATS_TOKEN || token !== STATS_TOKEN) {
        res.writeHead(403)
        res.end('forbidden')
        return
      }
      let peers = 0
      const perRoom = []
      for (const room of rooms.values()) {
        peers += room.peers.size
        perRoom.push(room.peers.size)
      }
      const mem = process.memoryUsage()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          {
            rooms: rooms.size,
            connections: peers,
            perRoom,
            memoryMB: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) },
            uptimeSec: Math.round(process.uptime()),
            load: os.loadavg().map((n) => Math.round(n * 100) / 100),
            cpus: os.cpus().length,
          },
          null,
          2,
        ),
      )
    } else {
      res.writeHead(404)
      res.end('not found')
    }
  },
)
const wss = new WebSocketServer({ server, path: '/ws' })

wss.on('connection', (ws) => {
  const peer = {
    authed: false,
    roomId: null,
    playerId: null,
    room: null,
    transports: new Map(),
    producers: new Map(),
    consumers: new Map(),
  }
  // Drop a connection that never authenticates.
  const authTimer = setTimeout(() => {
    if (!peer.authed) ws.close(4401, 'auth timeout')
  }, 10_000)

  ws.on('message', async (data) => {
    let msg
    try {
      msg = JSON.parse(String(data))
    } catch {
      return
    }
    const { id, action, payload } = msg
    const reply = (result) => sendJson(ws, { id, result })

    // Gate: nothing but `auth` is accepted until a valid token arrives.
    if (!peer.authed) {
      if (action !== 'auth') {
        ws.close(4401, 'auth required')
        return
      }
      const claims = verifyVoiceToken(payload && payload.token, SECRET)
      if (!claims) {
        reply({ error: 'bad token' })
        ws.close(4401, 'bad token')
        return
      }
      // Caps (checked against the EXISTING room so a rejected join never spins up
      // a router). Total → box protection; per-room + per-player → abuse limits.
      const totalConns = [...rooms.values()].reduce((n, r) => n + r.peers.size, 0)
      if (totalConns >= MAX_TOTAL_CONNS) {
        reply({ error: 'server busy' })
        ws.close(4503, 'server busy')
        return
      }
      const existing = rooms.get(claims.roomId)
      if (existing) {
        if (existing.peers.size >= MAX_PEERS_PER_ROOM) {
          reply({ error: 'room full' })
          ws.close(4503, 'room full')
          return
        }
        let samePlayer = 0
        for (const p of existing.peers.values()) if (p.playerId === claims.playerId) samePlayer++
        if (samePlayer >= MAX_CONNS_PER_PLAYER) {
          reply({ error: 'too many connections' })
          ws.close(4429, 'duplicate')
          return
        }
      }
      clearTimeout(authTimer)
      peer.authed = true
      peer.roomId = claims.roomId
      peer.playerId = claims.playerId
      peer.room = await getRoom(claims.roomId)
      peer.room.peers.set(ws, peer)
      reply({ ok: true, routerRtpCapabilities: peer.room.router.rtpCapabilities })
      return
    }

    const { room } = peer
    const { router } = room
    try {
      switch (action) {
        case 'createTransport': {
          const t = await router.createWebRtcTransport({ webRtcServer, enableUdp: true, enableTcp: true, preferUdp: true })
          peer.transports.set(t.id, t)
          reply({ id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates, dtlsParameters: t.dtlsParameters })
          break
        }
        case 'connectTransport':
          await peer.transports.get(payload.transportId).connect({ dtlsParameters: payload.dtlsParameters })
          reply({ ok: true })
          break
        case 'produce': {
          const producer = await peer.transports
            .get(payload.transportId)
            .produce({ kind: payload.kind, rtpParameters: payload.rtpParameters, appData: { playerId: peer.playerId } })
          peer.producers.set(producer.id, producer)
          reply({ id: producer.id })
          // Tell the rest of THIS room to consume it.
          for (const [otherWs, otherPeer] of room.peers) {
            if (otherWs !== ws) sendJson(otherWs, { action: 'newProducer', payload: { producerId: producer.id, playerId: peer.playerId } })
          }
          break
        }
        case 'consume': {
          if (!router.canConsume({ producerId: payload.producerId, rtpCapabilities: payload.rtpCapabilities })) {
            reply({ error: 'cannot consume' })
            break
          }
          const consumer = await peer.transports
            .get(payload.transportId)
            .consume({ producerId: payload.producerId, rtpCapabilities: payload.rtpCapabilities, paused: false })
          peer.consumers.set(consumer.id, consumer)
          reply({ id: consumer.id, producerId: payload.producerId, kind: consumer.kind, rtpParameters: consumer.rtpParameters })
          break
        }
        case 'listProducers': {
          // Existing producers from OTHER peers in this room (so a late joiner hears them).
          const producers = []
          for (const [otherWs, otherPeer] of room.peers) {
            if (otherWs === ws) continue
            for (const p of otherPeer.producers.values()) producers.push({ producerId: p.id, playerId: otherPeer.playerId })
          }
          reply({ producers })
          break
        }
        default:
          reply({ error: 'unknown action' })
      }
    } catch (err) {
      reply({ error: String((err && err.message) || err) })
    }
  })

  ws.on('close', () => {
    clearTimeout(authTimer)
    for (const t of peer.transports.values()) t.close()
    if (peer.room) {
      peer.room.peers.delete(ws)
      for (const [otherWs] of peer.room.peers) sendJson(otherWs, { action: 'peerLeft', payload: { playerId: peer.playerId } })
      if (peer.room.peers.size === 0) {
        peer.room.router.close()
        rooms.delete(peer.roomId)
      }
    }
  })
})

server.listen(PORT, () => console.log(`voice SFU on :${PORT} (rtc ${RTC_PORT}, announced ${ANNOUNCED_IP})`))
