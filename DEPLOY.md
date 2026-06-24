# Deploying the SFU box

The SFU is a single stateful Node process on a Linux VPS with a **public IP**.
Rooms live in memory (a restart drops active calls — fine for short voice
sessions). Below is a battle-tested setup; adapt freely.

## 1. Box + firewall

Any small VPS works (1 vCPU handles a fair few small rooms; mediasoup scales ~1
worker per core — this server uses one). Default-deny inbound except:

| Port | Proto | Why |
|---|---|---|
| 22 | tcp | SSH |
| 80 | tcp | Let's Encrypt HTTP-01 renewal |
| `PORT` (443) | tcp | HTTPS + control WS (`wss://…/ws`) |
| `RTC_PORT` (40000) | **udp + tcp** | media (UDP preferred, TCP-ICE fallback) |

## 2. TLS

The control WS must be `wss://`, so the box needs a cert for its hostname:

```bash
sudo certbot certonly --standalone -d voice.example.com
# → /etc/letsencrypt/live/voice.example.com/{fullchain,privkey}.pem
```

Point `TLS_CERT` / `TLS_KEY` at those. Give the service user read access to the
cert dir (e.g. `setfacl -R -m u:voice:rX /etc/letsencrypt/{live,archive}`).

DNS: `voice.example.com` → the box's IP, **unproxied** (no Cloudflare orange
cloud / CDN — proxying breaks WebRTC ICE).

## 3. Run it (systemd)

```ini
# /etc/systemd/system/voice-sfu.service
[Unit]
Description=voice SFU (mediasoup)
After=network.target

[Service]
WorkingDirectory=/opt/voice-sfu/sfu
EnvironmentFile=/opt/voice-sfu/sfu/.env
ExecStart=/usr/bin/node server.mjs
Restart=on-failure
User=voice

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now voice-sfu
journalctl -u voice-sfu -f          # logs
curl https://voice.example.com/health
```

Run as an unprivileged user. To bind port 443 as non-root, grant the capability:
`sudo setcap 'cap_net_bind_service=+ep' $(which node)` (or put it behind a
reverse proxy / use a high port).

## 4. Metrics

Set `STATS_TOKEN` to enable read-only metrics:

```bash
curl "https://voice.example.com/stats?token=$STATS_TOKEN"
# → { rooms, connections, perRoom, memoryMB, uptimeSec, load, cpus }
```

Watch the 5-minute `load` (middle value): comfortable < 0.7 per core, saturated
near 1.0 per core. If `load` is high while `connections` is low, it isn't voice —
check the logs. Scale by adding cores (and raising `MAX_TOTAL_CONNS`).

## 5. Rotating the shared secret

`VOICE_SHARED_SECRET` lives in two places that must match: the SFU's `.env` and
your app server. Update both, then restart each. (Tokens are short-lived, so a
brief mismatch only blocks new joins during the rollover.)
