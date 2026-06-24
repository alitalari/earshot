// Short-lived signed admission token for the voice SFU — the ACCESS-CONTROL
// layer. Your app server MINTS a token for a user it has already authenticated;
// the SFU VERIFIES it with the SAME shared secret before admitting the client.
//
// The media itself is encrypted by WebRTC/DTLS-SRTP, but encryption doesn't
// decide *who* may join a room — that's what this token is for. The two machines
// only ever share the secret; no other coupling.
//
// Format: base64url(payloadJSON).base64url(hmacSHA256(payloadPart)).
// Payload: { roomId, playerId, exp, ...anyExtraClaims }
//
// Pure `node:crypto`, zero dependencies. Works in any Node 18+ runtime.

import { createHmac, timingSafeEqual } from 'node:crypto'

function sign(payloadPart, secret) {
  return createHmac('sha256', secret).update(payloadPart).digest().toString('base64url')
}

/**
 * Mint a token good for `ttlMs` from `now`. Keep the TTL short (~minutes) — it
 * only needs to live long enough for the client to open the SFU connection.
 *
 * @param {{ roomId: string, playerId: string } & Record<string, unknown>} claims
 * @param {string} secret  shared HMAC secret (also set on the SFU)
 * @param {number} ttlMs
 * @param {number} [now]
 * @returns {string} the token
 */
export function mintVoiceToken(claims, secret, ttlMs, now = Date.now()) {
  if (typeof claims?.roomId !== 'string' || typeof claims?.playerId !== 'string') {
    throw new Error('claims must include string roomId and playerId')
  }
  const payload = { ...claims, exp: now + ttlMs }
  const payloadPart = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${payloadPart}.${sign(payloadPart, secret)}`
}

/**
 * Verify signature + expiry and return the claims, or null if the token is
 * malformed, tampered, signed with the wrong secret, or expired. Constant-time
 * signature comparison.
 *
 * @param {unknown} token
 * @param {string} secret
 * @param {number} [now]
 * @returns {({ roomId: string, playerId: string, exp: number } & Record<string, unknown>) | null}
 */
export function verifyVoiceToken(token, secret, now = Date.now()) {
  if (typeof token !== 'string') return null
  const dot = token.indexOf('.')
  if (dot <= 0 || dot === token.length - 1) return null
  const payloadPart = token.slice(0, dot)
  const got = Buffer.from(token.slice(dot + 1))
  const want = Buffer.from(sign(payloadPart, secret))
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null
  let payload
  try {
    payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (typeof payload.exp !== 'number' || payload.exp <= now) return null
  if (typeof payload.roomId !== 'string' || typeof payload.playerId !== 'string') return null
  return payload
}
