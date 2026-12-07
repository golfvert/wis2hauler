# 0014. ARBITER role: static master/backup across two disjoint instances

- Status: accepted
- Date: 2026-12-06
- Related: ADR 0005 (multi-key Redis), `src/config/runtime.ts` (`process-mode`), `src/admin/runtime-store.ts`, `src/admin/routes.ts`, `docs/configuration-and-roles.md` ("Runtime admin API"), `docs/deployment.md`

## Context
Today a deployment is one instance: one Redis (single node or cluster) shared by every replica. If its host or Redis is lost, the whole service stops. The Maintainer wants a simple redundant setup: two complete instances on two hosts, each with its own Redis and its own replicas and roles.

Constraints set by the Maintainer:
- **No third host.** Simplicity comes before split-brain safety. If the hosts lose contact, both may run. Duplicate downloads and publishes are accepted.
- **Static roles.** One instance is configured as master and the other as backup. There is no election between instances.
- **No URL continuity.** After a failover, `download-url`s already published by the failed master stay unreachable. Accepted.
- **Existing roles unchanged.** SUBSCRIBER, DOWNLOADER, CLEANER, REPORTER and REPLAYER, including their in-instance leader election, work as they do today inside each instance.
- **Disjoint Redis.** The two Redis share no data. The only cross-instance traffic is the ARBITER's peer check.
- **Clocks:** both hosts run NTP (and the design does not rely on it for staleness).

**Finding that affects scope:** `process-mode` is currently **storage-only**. `POST /set {"process-mode":"halt"}` is validated and stored (`runtime-store.ts`) and can be read back through `GET /get`, but nothing reads it. The headers of `subscriber/consumer.ts`, `downloader/consumer.ts`, `cleaner/run.ts` and `election/run.ts` say the "Ready ?" / process-mode gate was not ported. It is also per process, in memory, while one instance is several processes. `docs/configuration-and-roles.md` says halt "pauses subscribing/downloading", which the code does not do.

## Decision (Maintainer answers, 2026-12-06)

### Step 1 (own change, before ARBITER): make `process-mode` real and instance-wide
- Store the mode in the instance's own Redis (single key, e.g. `wis2gc:process-mode`). `POST /set process-mode` on **any** process of the instance writes it. Every process reads it at startup and follows changes (poll, or keyspace notification). A restarted process picks up the current mode. Default when the key is absent: `run`.
- `halt` stops intake and output: SUBSCRIBER **unsubscribes** from GB1/GB2 (the connections stay up, `run` subscribes again; incoming messages are not received and dropped — Maintainer, 2026-12-06), stops reading its raw stream, and DOWNLOADER stops taking new stream entries, so nothing new is published to the local broker. In-flight aria2 downloads finish. **CLEANER, REPORTER and the heartbeat keep running.**
- This makes the existing admin-API doc true. User-visible: `process-mode` becomes instance-wide instead of per-process.

### Step 2: ARBITER role
New role `ARBITER`, its own `arbiter:` section, one ARBITER replica per instance. The peer channel is the **peer's Redis** (Maintainer, 2026-12-06). No HTTP calls between instances.

- **Own heartbeat:** every `heartbeat-interval`, the ARBITER writes one key to its **own** Redis with an expiry: `SET wis2gc:arbiter:heartbeat '{"status","mode","worker"}' PX <heartbeat-ttl>`. The key expires on that Redis's own clock, so peers never compare timestamps across hosts.
- **Peer check:** the backup ARBITER does `GET wis2gc:arbiter:heartbeat` on the **master's** Redis every `heartbeat-interval`. The master needs no peer connection. Cross read only: neither instance ever writes to the other's Redis.
- **Control:** the ARBITER sets its own instance's mode by writing the step 1 `process-mode` key in its own Redis.
- **Policy:**
  - Master starts `run` and never halts itself because of the peer. Split brain therefore always ends with both instances running, never both halted.
  - Backup starts `halt`. If the master's key has been missing, the master's Redis unreachable, or the master reporting `mode: halt`, continuously for `failover-after`, the backup switches to `run`.
  - **Automatic failback:** once the master's key has been present with `mode: run` continuously for `failback-after`, the backup switches back to `halt`.
- **No config syncing.** Runtime `/set` changes are not copied between instances (Maintainer, 2026-12-06). Each instance keeps its own runtime state.
- **Redis Cluster:** every arbiter operation is on a single key, so ADR 0005 does not apply. `peer.redis` uses the same cluster-aware connection code as `global.redis` when `mode: cluster`.

Config sketch (`ARBITER` listed in `global.roles`):

```yaml
arbiter:
  status: master            # master | backup (static, required)
  heartbeat-interval: 2     # seconds: write own key / poll peer key
  heartbeat-ttl: 10         # seconds: expiry of own key, must be > interval
  failover-after: 30        # seconds: backup, master missing/halted this long -> run
  failback-after: 60        # seconds: backup, master healthy this long -> halt
  peer:                     # required when status: backup, rejected when master
    redis:                  # exactly the same shape as global.redis
      mode: single
      nodes: ["hauler-a.example.org:6379"]
```

**Access to the master's Redis: no authentication** (Maintainer, 2026-12-07). The backup connects like every other client today, without user or password. No ACL user, no Redis password. Protection is the network only: allow only the backup host to reach the master's Redis port.

## Options considered (and rejected)
- **Peer check over the HTTP admin API.** Rejected: staleness checks would compare timestamps across hosts, and it adds an HTTP dependency between instances. With Redis, the key's expiry runs on the master's own clock, and the peer connection reuses `global.redis`'s connection code.
- **Dedicated read-only ACL user for the backup** (`arbiter-ro`, one key, `+get`). Rejected by the Maintainer: as long as the `default` user is passwordless, it is no real security, and it adds a user, a secret and a `username` config key.
- **Authentication on every Redis: one read/write user for internal use, one read-only user for the backup, `default` locked.** Rejected by the Maintainer (2026-12-07) as too much for the gain. Code is small (a `username` key passed to ioredis), but the Redis side is not: the internal user needs `+@all` and `&*` (REPORTER uses `CONFIG SET`, `PSUBSCRIBE`, Lua, `SCAN`; Redis 7 gives new users no channel access by default); the read-only user needs `+info` (ioredis ready check) and `CLUSTER` subcommands; ACLs are per node in a cluster (same `aclfile` on all 6 production nodes); replicas need `masteruser`/`masterauth`; and the rollout must add users before locking `default`. Can be revisited in its own ADR if the link between hosts ever crosses a network that is not controlled.
- **Cross write** (each ARBITER writes into the peer's Redis). Rejected: write access to the peer is unnecessary, and each instance's state should live only in its own Redis.
- **Mirroring runtime `/set` changes master → backup.** Dropped by the Maintainer.
- **ARBITER calls every local replica's `/set` individually.** Rejected: the ARBITER would need every replica's URL, and a restarted replica would come back in `run`. Step 1's instance-wide key replaces this.
- **Warm standby** (backup subscribes and dedups while halted, only suppresses publishing). Fewer duplicates on takeover, but more code. Not now.
- **Third-host witness.** Rejected by the Maintainer: no third host.

## Consequences
- The instance survives host loss with no third host. Takeover time is about `failover-after` plus the SUBSCRIBER reconnect time.
- Split brain (link between hosts down, or the master's Redis unreachable from the backup while the master is fine) → both run. Duplicate downloads and publishes. Accepted.
- On takeover the backup has empty dedup state and re-downloads what the global brokers deliver. Accepted.
- On failback, files the backup served become unreachable. Accepted, same as on failover.
- A manual `POST /set process-mode` on the backup is overridden at the ARBITER's next transition.
- The master's Redis port must be reachable from the backup host. With Redis unauthenticated (today's setup), anything that can reach that port has full access to the master's Redis: a firewall rule limiting it to the backup host is required.
- The heartbeat proves the master ARBITER and its Redis are alive, not that its SUBSCRIBER/DOWNLOADER are healthy.
- CHANGELOG: `process-mode` becomes effective and instance-wide (step 1), plus the new role and section (step 2).

## Verification
Accepted 2026-12-06.

Step 1 (process-mode), implemented 2026-12-06:
- `bun run typecheck` clean; `bun test`: 617 pass, 0 fail (19 new: `src/admin/__tests__/process-mode.test.ts`, `/set` Redis write and write failure, ingest drop while halted, both consumer loops not reading while halted, the GB1/GB2 subscription gate, `main()` passing a stored `halt` to SUBSCRIBER/DOWNLOADER before they start).
- Real single-node Valkey 9.0.6 (throwaway container): `/set process-mode halt` through `buildSetResponse` on one replica's store was picked up by a second replica's sync, then `run` likewise; with Valkey stopped, the startup read gave up after 5 s and kept `run`.
- NOT run: against a real Redis Cluster (`wis2gc:process-mode` is a single key, so ADR 0005's multi-key rule does not apply, but the cluster connection path is untested here); a full `main()` process against real Redis; a real deployment halting and resuming with live GB1/GB2 traffic; behaviour of entries already in the raw stream or work queue when resuming after a long halt.

- SUBSCRIBER unsubscribe on halt: unit-tested (`subscription-gate.test.ts`). mqtt.js 5.15.2 removes unsubscribed topics from `_resubscribeTopics` (`node_modules/mqtt/build/lib/client.js`), so a reconnect while halted should not resubscribe — read in code only. NOT run: against a real broker (no Mosquitto image available offline); `runSubscriber` starting halted (needs real Redis/MQTT).

Step 2 (ARBITER), implemented 2026-12-07 (`src/arbiter/`), as decided above, plus these implementation choices:
- Durations are plain numbers in seconds (like every other duration in the config), not `2s` strings.
- Healthy = key present, `status: master`, `mode: run`. A heartbeat with `status: backup` (peer.redis pointing at the wrong instance) never counts as healthy.
- A fresh backup (no `process-mode` key yet) seeds `halt` at start; an existing key is kept, so a backup restarted while it had taken over keeps running.
- The peer connection disables ioredis's offline queue, so a down master's Redis fails at once instead of queueing GETs.
- No election between ARBITERs of one instance: two would write the same key and take the same decisions, so it is harmless.
- `bun run typecheck` clean; `bun test`: 652 pass, 0 fail (22 new: `src/arbiter/__tests__/decide.test.ts`, `run.test.ts`, arbiter config validation).
- Real Valkey 9.0.6, two throwaway containers as Redis A (master) and Redis B (backup), real `runArbiter` + process-mode sync, timers 1/3/4/5 s: backup seeded `halt` at start; master ARBITER stopped → key expired, backup `run` 4 s later; master ARBITER restarted → backup `halt` after 5 s of health; Redis A container stopped → backup saw "unreachable" at once and took over 4 s later.
- NOT run: on two separate hosts (both containers were local); with Redis Cluster as master or peer; with live SUBSCRIBER/DOWNLOADER traffic during a takeover; a real network partition (split brain).
