# earshot — drop-in WebRTC voice rooms

A small, self-hostable **voice-chat stack**: a token-gated **mediasoup SFU**
(per-room audio relay) plus a React client hook. Drop low-latency group voice
into any web app — your server only mints a token; **media never touches it**.

> Extracted from a production multiplayer game (4-person rooms). It's a
> **clone-and-self-host** stack, not an `npm install`-and-go SaaS: set a shared
> secret, deploy the SFU box, and wire two small things into your app.

## What you get

| Piece | Path | Role |
|---|---|---|
| **SFU server** | `sfu/server.mjs` | mediasoup audio relay — token-gated, per-room. The only stateful box. |
| **Token lib** | `token.mjs` | HMAC mint + verify (`{roomId, playerId, exp}`). Zero deps. |
| **Client hook** | `client/useVoice.ts` | `mediasoup-client` — captures mic, publishes/consumes audio, mute + volume. |
| **Examples** | `examples/`, `client/VoiceControls.example.tsx` | Reference token endpoint + minimal UI. |

## Architecture

```
   CLIENT A (browser)                                   CLIENT B (browser)
   React + mediasoup-client                             React + mediasoup-client
        │            │                                       │           │
 (1) token req       │ (3) MEDIA  SRTP/Opus                  │ MEDIA      │ (1) token req
   (your app)        │     UDP ↔ TCP-ICE                     │            │  (your app)
        ▼            │                                       │            ▼
   ┌──────────────┐   │                                       │   ┌──────────────┐
   │  YOUR SERVER │   │                                       │   │  YOUR SERVER │
   │ mints HMAC ──┼───┼──── shared secret ────────────────────┼───│   token      │
   │  token       │   │     (VOICE_SHARED_SECRET)             │   └──────────────┘
   └──────────────┘   ▼  (2) control WS                       ▼
                     ┌──────────────────────────────────────────┐
                     │              SFU  BOX                      │
                     │  Node + mediasoup + ws · TLS · per-room    │
                     │  router forwards each peer's audio to the  │
                     │  others (never decodes it)                 │
                     └──────────────────────────────────────────┘

 (1) token req  — client ↔ your server: get a short-lived admission token
 (2) control WS — client ↔ SFU: JSON-RPC signaling (auth, transports, produce, consume)
 (3) media      — client ↔ SFU: encrypted Opus (DTLS-SRTP); SFU fans out to the room
```

**The separation:** signaling + auth go through *your* server; media goes
straight to the SFU; the two machines only share an HMAC secret.

### Why an SFU (not P2P mesh)

Each client sends **one** upstream copy of its mic; the SFU forwards it to the
others. A mesh needs N² connections and N uploads per person — an SFU keeps it at
one upload each and scales to small group rooms comfortably. The SFU never
decodes the audio; it just relays encrypted SRTP.

### The auth model

Your server and the SFU share `VOICE_SHARED_SECRET`. Your server mints a
short-lived HMAC token `{roomId, playerId, exp}` **only for a user it has already
authenticated and authorised** for that room. The first SFU message must be
`auth` with that token; the SFU verifies signature + expiry and keys the peer to
its `roomId` — so a peer only ever hears its own room. (Encryption protects the
*media*; the token decides *who* may join.)

## Quick start

### 1. A shared secret

```bash
openssl rand -hex 32   # use the same value on the SFU and your app server
```

### 2. Deploy the SFU box

Any small Linux VPS with a **public IP** and a **TLS cert** for its hostname
(e.g. `voice.example.com` via Let's Encrypt). The control WS must be `wss://`.

```bash
cd sfu && npm install
cp .env.example .env   # fill in VOICE_SHARED_SECRET, ANNOUNCED_IP, TLS_CERT, TLS_KEY
node server.mjs        # or run under systemd / Docker (see DEPLOY.md)
```

Open the firewall: inbound **`PORT`** (default 443, TCP) and the media port
**`RTC_PORT`** (default 40000) on **both UDP and TCP**. DNS the hostname to the
box, **unproxied** (a CDN/proxy breaks WebRTC ICE). Health check:
`https://voice.example.com/health`.

### 3. Your server: a token endpoint

Add one endpoint that authenticates the user and returns `{ url, token }` — see
[`examples/token-endpoint.mjs`](examples/token-endpoint.mjs):

```js
import { mintVoiceToken } from 'earshot/token.mjs'
// ...after you've confirmed the user belongs in `roomId`:
const token = mintVoiceToken({ roomId, playerId }, VOICE_SHARED_SECRET, 120_000)
res.json({ url: 'wss://voice.example.com/ws', token })
```

### 4. Your client: the hook

```tsx
import { useVoice } from 'earshot/client/useVoice'

const voice = useVoice({
  enabled,                                   // your app decides when voice is on
  requestVoiceToken: () => fetch('/voice/token?roomId=…').then((r) => r.json()),
  onMuteChange: (muted) => {/* optional: tell the room */},
})
// voice.join() / leave() / toggleMute() / setVolume() — see VoiceControls.example.tsx
```

`getUserMedia` (and so `join()`) must be called inside a user gesture (a tap/
click) — iOS Safari refuses it otherwise.

## Client niceties (built in)

- **VAD noise gate** — transmits only while you're speaking (250 ms hold so word-
  ends aren't clipped), gated locally via `track.enabled` (no signaling).
- **Opus DTX + FEC** — silence suppression + packet-loss resilience.
- **Per-peer output volume**; **mute** pauses the producer.
- **iOS backgrounding** — resumes the analyser + remote audio on `visibilitychange`.
- Built-in DSP: echo-cancel, noise-suppress, autogain, Apple `voiceIsolation`.

## Guardrails (SFU)

Env-tunable caps: `MAX_TOTAL_CONNS` (box protection), `MAX_PEERS_PER_ROOM`,
`MAX_CONNS_PER_PLAYER`; 10 s auth timeout; crash-and-exit so a supervisor
restarts it; a room's router closes when its last peer leaves. A token-gated
`GET /stats?token=…` exposes live connections/memory/load when `STATS_TOKEN` is set.

## Operating it

See [DEPLOY.md](DEPLOY.md) for a systemd unit, TLS/Let's Encrypt notes, firewall
rules, and metrics.

## Built with

[mediasoup](https://mediasoup.org) (SFU), [mediasoup-client](https://mediasoup.org)
(browser), [ws](https://github.com/websockets/ws). Standard WebRTC building blocks
(ICE, DTLS-SRTP, Opus) come from the browser + mediasoup.

## License

[Apache-2.0](LICENSE).
