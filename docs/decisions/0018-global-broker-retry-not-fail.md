# 0018. A failing Global Broker is retried, not fatal; an expired certificate drops it

- Status: accepted (implemented 2026-12-08)
- Date: 2026-12-08
- Related: ADR 0014, 0015; `src/mqtt/client.ts`, `src/main.ts`, `src/subscriber/run.ts`, `src/subscriber/subscription-gate.ts`, `docs/source-overview.md`

## Context
On 2026-12-08 the TLS certificate of `globalbroker.inmet.gov.br` expired (10:35 UTC). While testing `examples/systemd/02-single-node`, which subscribes to INMET and `globalbroker.meteo.fr`, the SUBSCRIBER role stopped at startup:

```
SUBSCRIBER role failed: certificate has expired
```

Nothing was subscribed or downloaded, although meteo.fr was healthy. The process kept running without its SUBSCRIBER, so neither systemd's `Restart=on-failure` nor Docker's `restart:` reacted.

Cause, in the code:
- **`connectMqtt`** (`src/mqtt/client.ts`) rejected on the first `error` event. Its comment said it "retries forever", and mqtt.js does keep reconnecting after a TLS error, but the promise had already rejected. The rejected client was never ended either, so it kept reconnecting in the background for nothing.
- **`main.ts`** connected GB1, then GB2, with `await` in a loop inside SUBSCRIBER's try/catch. One rejection failed the whole role.
- **`subscriber/run.ts`** awaited each connection's first SUBSCRIBE in turn. mqtt.js only calls back once the broker acks, so a broker that is down would also block the next one.

`docs/source-overview.md` describes this as intended: GB1/GB2 "must fail loudly if unreachable". No ADR or note explains why. The likely reason is to make a configuration error (wrong hostname or credentials) visible at once.

Any instance subscribed to a broker with a bad certificate, a DNS failure or an outage at the moment it starts comes up without a SUBSCRIBER. Connections already open are not affected until the next restart.

## Options considered
1. **Keep failing, let the supervisor restart the process.** Exit the process when SUBSCRIBER fails, so systemd or Docker restart it. Rejected: it would crash-loop for as long as the broker is broken, and the healthy broker would also drop out at every restart. Two Global Brokers exist precisely so that one can fail.
2. **Retry the failing broker, run with the others (chosen).** Every Global Broker connection behaves like the local-broker ones already do (`connectMqttBestEffort`): it never fails the role, it logs the outage once and keeps retrying, and it logs again when it connects. SUBSCRIBER subscribes each connection independently, so a broker that is down blocks no other.
3. **Retry only TLS errors, keep failing on the others.** Rejected: DNS failures and broker outages have the same effect on the healthy broker, and telling a transient error from a configuration error reliably is not possible from the client side (a "not authorized" can also be a broker-side incident).

## Decision
Option 2, decided by the Maintainer on 2026-12-08 ("Write ADR and fix the bug"), with three requirements added the same day:
- "When the cert is invalid, the connection should not be possible and an existing one must be dropped."
- "The software must work if only GB1 is defined. It shouldn't be a must to have both. It must raise a warning though."
- "Failure to connect to one GB should be logged."

- `connectMqtt` is removed. `main.ts` opens GB1/GB2 with `connectMqttBestEffort`, in parallel. Each connection call returns within its initial timeout (5 s), connected or not, and mqtt.js keeps reconnecting every 5 s.
- The log line names the broker's kind: `global-broker GB2 (mqtts://...) unreachable, continuing without it (will keep retrying in the background): certificate has expired`. One line per outage, not one per retry. When a broker reported as down connects, a line says so: `global-broker GB2 (mqtts://...) connected`.
- `subscriber/run.ts` no longer subscribes at startup. Every connection starts with nothing subscribed, and the subscription gate (ADR 0014, 0015) subscribes it on its first tick. The gate already keeps one change in flight per connection without blocking the others, and logs when the broker acks (`SUBSCRIBER: GB1 subscribed 1 [...]`). A connection that comes up later is subscribed then. A process-mode halt at startup still means nothing is subscribed.
- What "fail loudly" was for is kept as a log line instead of a stopped role: a wrong hostname or wrong credentials is reported at startup, and again at each new outage.
- **SUBSCRIBE/UNSUBSCRIBE wait until the client is connected** (`wrapMqttClient`). Found while testing: sent while offline, mqtt.js puts the topic on its resubscribe list, the queued packet fails with "Connection closed", and the gate's retry then hits mqtt.js's "already on the list" shortcut, acked at once with nothing sent. The gate logged `GB2 subscribed` for a broker that was down. Waiting keeps the change pending, with no retry loop, until the broker really acks.

### Invalid certificate
- **No new connection:** certificate verification stays on (`rejectUnauthorized`, unless `verifycert: false`). Retrying never accepts the certificate; every attempt fails at the TLS handshake.
- **Open connection dropped:** TLS checks the certificate only during the handshake, so a connection opened before the certificate expired would keep running. On every connect of a global broker over `mqtts://`, the earliest `valid_to` of the peer's chain (leaf and intermediates) is read; once it has passed, the connection is dropped (`global-broker GB2 (...) certificate expired at <time>, dropping the connection`). mqtt.js reconnects, the handshake fails, and it is retried like any outage. Checked every 60 s, so the drop happens at most a minute after the expiry.
- Not done when `verifycert: false` (the operator accepted invalid certificates), nor for local brokers (not asked), nor for `wss://` brokers: their transport is the global `WebSocket` (Bun compatibility, see `client.ts`), which doesn't expose the peer certificate.
- Revocation (OCSP, CRL) is not checked, as before.

### One Global Broker
- A single `subscriber.global-broker` entry was already accepted by the schema (`minItems: 1`). The config check now warns: `subscriber.global-broker: only one Global Broker (GB1) defined — no redundancy: while it is unreachable nothing is received. Add a second one (GB2) from another centre`.

## Consequences
- An instance always runs its SUBSCRIBER with whichever Global Brokers are reachable, and picks up the others when they come back, without a restart.
- With **every** Global Broker down, SUBSCRIBER runs and receives nothing until one comes back. Before, the role stopped for good. In both cases nothing is downloaded, but now it recovers by itself.
- A configuration error is no longer fatal: the instance runs and logs `unreachable` once per outage. Someone must read the logs, or watch the download metrics, to notice. Revisit if this turns out to hide mistakes in practice, for example with a periodic reminder while a broker stays down.
- Per-broker state is visible in the logs only. There is no metric for it yet.

## Verification
- `bun run typecheck` and `bun test` pass (701 tests).
- New unit tests: `chainExpiry` (earliest expiry in the chain, intermediates included); `startCertificateWatch` with a fake client (drop once at expiry, a renewed certificate watched from its own expiry, nothing when offline or without a certificate, `stop()`); `connectMqttBestEffort` against a closed port (returns within its timeout, logs once, `publish` fails fast, `subscribe` stays pending, `end()` stops it); the subscription gate at startup (connections start empty, one that never acks blocks no other); the single-broker warning.
- Real brokers, 2026-12-08, compiled `linux-arm64` binary in the Debian 13 systemd container of `examples/systemd/02-single-node`:
  - **meteo.fr + INMET** (INMET certificate expired): `global-broker GB2 (mqtts://globalbroker.inmet.gov.br) unreachable ... certificate has expired`, logged once; GB1 subscribed and 16 files were downloaded in 18 s; GB2 never reported as subscribed.
  - **GB1 only:** runs, downloads (8 files in 6 s), and logs the warning.
  - **Expiry of an open connection:** GB2 = a local mosquitto over TLS with a certificate valid for 150 s (test CA trusted with `NODE_EXTRA_CA_CERTS`). GB2 connected and subscribed; the certificate expired at 11:42:06 UTC and the connection was dropped at 11:42:47 (`certificate expired at ..., dropping the connection`). mosquitto then saw a new attempt every 5 s, each aborted by the client during the TLS handshake, never logged in. GB1 kept downloading (73 files in that minute).
- Not checked: a real broker recovering while running (INMET's certificate wasn't renewed during the test), wrong credentials against a real broker, the `wss://` transport, x64.
