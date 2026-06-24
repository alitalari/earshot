// Reference: the ONE thing your app server must add — an endpoint that mints a
// short-lived admission token for an already-authenticated user and returns it
// with the SFU's control-WS URL. The client's `requestVoiceToken()` calls this.
//
// Framework-agnostic core shown with a tiny Node http server; adapt to Express/
// Fastify/etc. The only rule: authenticate + authorise the user FIRST (decide
// they belong in `roomId`), THEN mint. The token IS the access decision.
//
//   node examples/token-endpoint.mjs
//
// Env: VOICE_SHARED_SECRET (same as the SFU), VOICE_SFU_URL (wss://…/ws)

import http from 'node:http'
import { mintVoiceToken } from '../token.mjs'

const SECRET = process.env.VOICE_SHARED_SECRET
const SFU_URL = process.env.VOICE_SFU_URL || 'wss://voice.example.com/ws'
const TTL_MS = 2 * 60_000 // short — only needs to live until the client connects

if (!SECRET) throw new Error('set VOICE_SHARED_SECRET (must match the SFU)')

http
  .createServer((req, res) => {
    if (!req.url?.startsWith('/voice/token')) {
      res.writeHead(404).end()
      return
    }

    // ⬇️ REPLACE THIS with your real auth: identify the user from their session,
    // confirm they're allowed in this room, and read the real ids. Never trust
    // ids from the query string in production.
    const url = new URL(req.url, 'http://x')
    const roomId = url.searchParams.get('roomId')
    const playerId = url.searchParams.get('playerId')
    const authedAndAllowed = Boolean(roomId && playerId) // <-- your check here
    if (!authedAndAllowed) {
      res.writeHead(403).end('forbidden')
      return
    }

    const token = mintVoiceToken({ roomId, playerId }, SECRET, TTL_MS)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ url: SFU_URL, token }))
  })
  .listen(8090, () => console.log('token endpoint on http://localhost:8090/voice/token'))
