# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/). Versions are `YYYY.M.X` (see `docs/decisions/0011-versioning-yyyy-m-x.md`). Tracer (log-tracing CLI) was removed from the repo on 2026-12-07.

Entries up to 2026.10.1 were reconstructed on 2026-10-25 from commit messages, so they are terse. Decisions behind them are in `docs/decisions/`. From now on, add an entry with each change.

## [Unreleased]

### Docs
- `AGENTS.md`: Maintainer decisions for the examples and the systemd install (userspace only, Valkey without password, no test reports in example READMEs, no duplicated text, SUBSCRIBER has no leader).
- Example compose files and `docs/deployment.md` use `ghcr.io/golfvert/wis2hauler:2026.12.4`; `examples/systemd/01-user-setup` installs release 2026.12.4.

## [2026.12.4] - 2026-12-08

### Added
- **`examples/systemd/03-single-node-redundant`:** one host, two workers running SUBSCRIBER (`sub-a`, `sub-b`, different Global Broker pairs; both also carry CLEANER and REPORTER, one primary each by leader election) and two running DOWNLOADER (`down-a`, `down-b`), each with its own aria2 (`aria2@down-a` on RPC port 6800, `aria2@down-b` on 6801). Tested in a Debian 13 systemd container with release 2026.12.3: both downloaders shared the downloads; with `down-a` stopped, `down-b` downloaded alone; with `sub-b` (holding the REPORTER primary) stopped, `sub-a` took over the REPORTER primary within 15 s and downloads continued.

### Changed
- **systemd install: Valkey without a password.** `packaging/systemd/valkey.conf` no longer sets `requirepass`; Valkey listens on 127.0.0.1 only. The systemd example configurations drop `global.redis.password` and the READMEs drop the password steps. Existing installs from 2026.12.3 keep working as they are; to switch, remove `requirepass` from `~/config/valkey/valkey.conf` and `password:` from each worker's configuration, then restart.

### Docs
- `docs/deployment.md` "Running without Docker" points to the systemd examples (`examples/systemd/`, `packaging/systemd/`) instead of a sample system unit in `/opt` and `/etc`; the binary, `geoip-data`, absolute `aria-download` and `TZ=UTC` notes stay for other supervisors.
- Example compose files and `docs/deployment.md` use `ghcr.io/golfvert/wis2hauler:2026.12.3`; `examples/systemd/01-user-setup` installs release 2026.12.3.

## [2026.12.3] - 2026-12-08

### Fixed
- **A failing Global Broker no longer stops SUBSCRIBER** (ADR 0018). One broker that couldn't be reached at startup (here: `globalbroker.inmet.gov.br`'s TLS certificate expired on 2026-12-08) stopped the whole role, the healthy broker included, while the process kept running. Each Global Broker is now connected independently: a failure is logged once (`global-broker GB2 (...) unreachable, continuing without it (will keep retrying in the background): <reason>`), retried every 5 s, and subscribed as soon as it connects (`... connected`). The subscription gate no longer reports a subscription the broker hasn't acked.

### Changed
- **Expired Global Broker certificate drops the connection** (ADR 0018): an invalid certificate still allows no connection, and an open `mqtts://` connection is now dropped within a minute of its certificate (or one in its chain) expiring, then retried like any outage. Not with `verifycert: false`, not for `wss://` brokers.
- **One Global Broker is enough**, with a config warning (`subscriber.global-broker: only one Global Broker (GB1) defined — no redundancy ...`).

### Added
- **systemd install, part 1:** `packaging/systemd/` (user units `valkey.service`, `aria2@.service`, `wis2hauler@.service`, templates `valkey.conf`, `aria2.conf`) and the first systemd examples: host preparation as root, one per distribution family (`examples/systemd/00-host-preparation-debian` for Debian/Ubuntu with apt, `00-host-preparation-rhel` for RHEL/Rocky/AlmaLinux/Fedora with dnf and EPEL), then `01-user-setup`, the same everywhere (`$HOME` layout, binary, unit files, Valkey as a user unit), and `02-single-node` (Docker example 01 as one systemd worker; tested end to end with real WIS2 traffic in a Debian 13 container). aria2 and Valkey from the distribution only, user units with linger, everything in `$HOME`. Tested in Debian 13 and AlmaLinux 10 systemd containers, not yet on a real host.

### Removed
- **Tracer** (`Tracer/`, the `wis2hauler-tracer` log-tracing CLI): not usable, removed from the repository and from the release workflow (no more `tracer-*` releases). `docs/logging.md` no longer refers to it. Existing `tracer-*` releases on GitHub are left as they are.

### Docs
- `examples/` split by how the processes are run: the four Docker Compose examples moved to `examples/docker/` (01-04, unchanged apart from paths); `examples/systemd/` is planned for the non-Docker install. Links in README, docs and the examples updated.
- README: Authors section (architecture, concept and Node-RED original by Remy Giraud / golfvert; code written by Claude); `package.json` `author`; `.mailmap`.
- Example compose files and `docs/deployment.md` use `ghcr.io/golfvert/wis2hauler:2026.12.2`.
- Example compose files, `docs/deployment.md` and README use `golfvert/aria2:1.0.8`. 1.0.8 actually applies the user/group (1.0.7 silently ignored `UID`/`GID`), so the examples now set `PUID`/`PGID`; `UID`/`GID` still work. aria2 now logs to stdout (`docker logs`) instead of a file in the served `downloads/` directory; `QUIET=false` was dropped because it would print every line twice.
- The master/backup (ARBITER) setup section moved from `docs/deployment.md` to `docs/configuration-and-roles.md` ("Master/backup on two hosts (ARBITER)"), unchanged; links updated.
- New example `examples/04-master-backup`: example 01 on two hosts, paired by ARBITER (master/backup, takeover replay, Valkey persistence, firewall note).

## [2026.12.2] - 2026-12-07

### Added
- **Takeover replay for ARBITER** (ADR 0017): new optional key `arbiter.takeover-replay` (seconds, **no default**: absent = no replay). When the backup takes over, it asks the Global Replay service for the gap, from the first unhealthy observation − `heartbeat-ttl` − this margin, up to now. The backup ARBITER writes the request to its own Redis (`wis2gc:replay-request`, expires after 15 min); the instance's REPLAYER primary takes it 5 s later (so SUBSCRIBERs are subscribed to the replay topics) and sends it like `POST /replayer`. Needs a REPLAYER and `global-replay` on the backup instance; skipped with a warning when `global-replay` is unset. No replay on failback.
  - Above 900 s (15 min) is a config error. Set on a master: ignored, with a warning.
  - Duplicates: the backup re-downloads what the master already had in that window.

### Fixed
- **Global replay now works** (ADR 0016). Before, replayed notifications were never received: nothing subscribed to `replay/a/wis2/...`, the replay request's `subscriber-id` was the REPLAYER process uuid (matching a SUBSCRIBER only in the same process, and changing at every restart), the replayed topics were the YAML `subscribe` lists, and `global-replay` set with `POST /replayer` stayed in one process.
  - One **replay-id** per instance: a UUID in Redis (`wis2gc:replay-id`, no expiry), created by the first replica that needs it, unchanged by restarts. Sent as `subscriber-id` (the Global Replay service requires a UUID). `GET /get?key=replay-id` shows it.
  - While `global-replay` is set, every SUBSCRIBER also subscribes to `replay/a/wis2/<global-replay>/<replay-id>/P` for each of its `subscribe` patterns `P` (not one `/#`, so queues sharing a Redis don't get each other's replays). These follow `subscribe` changes and `process-mode`.
  - The heartbeat advertises the live `subscribe` list and replay patterns, so a replay covers the topics in use, including runtime changes.

### Changed
- **`global-replay` is instance-wide and stored in Redis** (`wis2gc:global-replay`). `POST /replayer {"global-replay": ...}` reaches every replica within ~1 s and survives restarts; `null` turns it off. The YAML `subscriber.mqtt.global-replay` is only written to Redis when Redis has no value yet, so after the first start change it with the API.
- `global-replay` (YAML and `POST /replayer`) must be the Global Replay service's centre-id, one topic level, e.g. `ca-eccc-msc-global-replay`. **A URL or a value containing `/`, `+`, `#` is now a config error** (it was accepted before, with no effect).
- `POST /replayer {"replay": ...}` is refused while `global-replay` is unset, since no SUBSCRIBER would receive the replay. New errors when Redis cannot be written or read, or the stored replay-id is not a UUID.
- Every replica reads two more keys on its existing one-second process-mode poll.
- `deployment.md`: run Redis with persistence and without `allkeys-*` eviction (now also keeps the replay-id stable).

### Docs
- Example compose files and `docs/deployment.md` use `ghcr.io/golfvert/wis2hauler:2026.12.1`.

## [2026.12.1] - 2026-12-07

### Added
- **New role `ARBITER`: static master/backup across two hosts** (ADR 0014). Two complete instances, each with its own Redis; one `ARBITER` replica on each side, configured in a new `arbiter:` section (`status: master|backup`, `heartbeat-interval`, `heartbeat-ttl`, `failover-after`, `failback-after`, and on the backup `peer.redis` = the master's Redis).
  - Each ARBITER writes `wis2gc:arbiter:heartbeat` (`status`, `mode`, `worker`, with an expiry) to its own Redis. The backup reads the master's copy from the master's Redis.
  - The backup switches its own instance's `process-mode` to `run` when the master has looked unhealthy (heartbeat missing, master's Redis unreachable, or master halted) for `failover-after` (default 30 s), and back to `halt` when the master has been healthy for `failback-after` (default 60 s). A fresh backup starts halted. The master never changes its own mode.
  - Neither side writes to the other's Redis. No Redis authentication: the master's Redis port must be firewalled to the backup host.
  - Accepted trade-offs: split brain (both run) if the hosts lose contact; duplicates after a takeover; `download-url`s of the failed host unreachable.
  - New process logger `Arbiter Process` (`hauler-arbiterprocess-*.info.log`). `ARBITER` is also a valid role for `log-level-role`.
  - Setup: `docs/deployment.md` ("Master/backup on two hosts"), config: `docs/configuration-and-roles.md` (`arbiter`).
- Process logger `Process Mode` (`hauler-processmode-*.info.log`): mode changes picked up from Redis, read failures (once per outage) and recovery.
- `docs/admin-api.md`: full admin API reference: scope of each key (replica vs instance, restart), exact responses and errors, `curl`/`jq` examples for changing subscriptions, recipes.
- ADRs 0014 (ARBITER, accepted, implemented), 0015 (live subscriber settings, accepted, implemented), 0016 (global replay, proposed, not implemented).

### Changed
- **`process-mode` now works, and is instance-wide.** Before, `POST /set {"process-mode":"halt"}` was stored but nothing acted on it. It is now written to the Redis key `wis2gc:process-mode`, and every replica on that Redis picks it up within about 1 s, including after a restart (absent key = `run`). `halt` makes SUBSCRIBER unsubscribe from GB1/GB2 (the connections stay up, and `run` subscribes again) and stop reading its raw stream, and DOWNLOADER stop taking new work-queue entries. In-flight downloads finish; CLEANER, REPORTER, REPLAYER and the heartbeat keep running. A `/set` that cannot be written to Redis is rejected with an `errors` entry. Step 1 of ADR 0014.
- **Runtime `subscribe`, `exclude` and `override` now take effect.** Before, `POST /set` stored them and `GET /get` showed them, but SUBSCRIBER kept using the YAML values. Now `subscribe` re-subscribes GB1/GB2 within about 1 s (only the added and removed patterns are sent), and `exclude`/`override` apply from the next message. Still per replica, and the YAML applies again at restart. ADR 0015.
- **`subscriber.mqtt.qos` is now used for the GB1/GB2 subscriptions.** It was ignored: subscriptions were always QoS 1. Must be `0`, `1` or `2` (other values are a config error). The default is now `1` (was documented as `0`) so deployments without the key keep the QoS they had; the heartbeat advertises the same value.
- `GET /get?key=override` now returns the rules in use (was `400 unknown key`).
- Every replica opens one more Redis connection (process-mode poll, one `GET` per second) and reads the mode once before any role starts (bounded to 5 s). A replica carrying `ARBITER` opens one more to its own Redis, and on the backup one to the master's Redis.
- Internal: `MqttLike` gains `unsubscribe()` and a `qos` argument on `subscribe()`; `createRedisConnection()` accepts `enableOfflineQueue`.

### Fixed (docs)
- `subscriber.mqtt.qos` and `subscriber.mqtt.global-replay` were described as doing things the code did not do. `global-replay` still does not add a subscription by itself (see ADR 0016).

### Known gaps
- Global replay does not deliver replayed notifications: nothing subscribes to `replay/a/wis2/...`, the heartbeat advertises the YAML `subscribe` list, and `subscriber-id` is per process. ADR 0016 (proposed) covers the fix.
- `GET /get?key=credentials` returns download passwords in clear text over the unauthenticated admin API (unchanged, now documented).

## [2026.10.3] - 2026-10-26

### Changed
- **`subscriber.mqtt.overridelist` renamed to `override`** in the config file and in the admin API (`POST /set`), for consistency with `subscribe` / `exclude`. The old name still works, with a deprecation warning, until the Maintainer removes it; setting both spellings is an error. A `/set` with `overridelist` reports the change under `override` plus a `warnings` entry. Code, tests, fixtures, examples and docs use the new name. See ADR 0013.

## [2026.10.2] - 2026-10-26

### Changed
- **`subscriber.mqtt.whitelist` / `blacklist` renamed to `subscribe` / `exclude`** in the config file and in the admin API (`/get`, `/set`). The old names still work, each with a deprecation warning, until the Maintainer removes them; setting both spellings of one key is an error. A `/set` with an old name reports the change under the new key plus a `warnings` entry. See ADR 0012.
- **Log format:** the `Filter` outcome `blacklisted` is now `excluded` (also the ingest stats field). Update any log queries, dashboards and scripts that match `blacklisted`.
- Fixtures, examples and docs use the new names. Tracer's stage descriptions and README follow (Tracer version not bumped).

### Added
- REPORTER logs one outcome line per accepted notification (`cached`, `late`, `failed`, `missed`) to `hauler-reporter-*.info.log`, with `global.cache-deadline` (b088f7f, 98c56a7). See ADR 0006.
- The REPORTER re-applies `notify-keyspace-events` (`Ex`) each time a Redis connection is re-established.
- ADRs in `docs/decisions/`, `AGENTS.md`, this changelog.

### Docs
- Example and deployment images updated: `wis2hauler:2026.10.2`, Valkey 9.1.2, Caddy 2.11, Mosquitto 2.1.2-alpine, Traefik v3.7.
- Docker deployment option in README; fixes to example READMEs (2e46749, c0b1cb0, 2ec2eae, 91a13b0).

## [2026.10.1] - 2026-10-03
### Changed
- Version tags drop the leading zero of the month (`YYYY.M.X`); the bump script also updates `package.json` (7228901).
### Docs
- Example configs updated (06c660e).

## [2026.09.21] - 2026-09-23
### Fixed
- Critical Redis bug: the combined Lua claim script failed with `CROSSSLOT` in cluster mode and stalled downloads; reverted to two calls (d2d81b7). See ADR 0005.

## [2026.09.20] - 2026-09-23
### Changed
- SUBSCRIBER: reduced CPU load via a combined Lua check-and-claim and pipelined Redis writes (3ad32e0). The Lua part was reverted in 2026.09.21.

## [2026.09.19] - 2026-09-22
### Changed
- Raw stream trim now uses `XTRIM MINID` from the consumer cursor as primary; `MAXLEN` is a backstop (c9abbac, follow-up fix 1e8df6e). See ADR 0004.

## [2026.09.18] - 2026-09-21
### Changed
- Larger raw-stream cap, added alerts (07303ad). `maxInFlight` and `weight-delay-max-seconds` appear in the code from 2026.09.15 (see ADR 0003).

## [2026.09.17] - 2026-09-20
### Changed
- Improved logging in the SUBSCRIBER role (6b28fef).

## [2026.09.16] - 2026-09-20
### Changed
- Improved debugging for log level `debug`, including `debugEnabled()` (2b7b779).

## [2026.09.15] - 2026-09-20
### Changed
- Reviewed how the wait between Global Caches is computed; added `weight-delay-max-seconds` and non-blocking consumer batches (1e2b3b5). See ADR 0003.

## [2026.09.14] - 2026-09-20
### Changed
- **Breaking:** `subscriber.priority-global-cache` replaced by `subscriber.weight-sources` and `weight-delay-seconds` (b4b67a1). See ADR 0002.

## [2026.09.13] - 2026-09-19
### Changed
- Better file naming convention for logs (b5f787a).

## [2026.09.12] - 2026-09-18
### Fixed
- Better detection of duplicate `data_id` (5e6d524).

## [2026.09.11] - 2026-09-16
### Changed
- Unified and improved WNM logging (a1c91e8).

## [2026.09.10] - 2026-09-14
### Added
- Option to download only, without publishing a WNM (a75a762).

## [2026.09.9] - 2026-09-13
### Changed
- Delay when handling the aria2 ack (4fcf8df).

## [2026.09.8] - 2026-09-13
### Changed
- Improved debugging feature (45ab114).

## [2026.09.7] - 2026-09-13
### Fixed
- Bug in the use of mqtt.js (4683840).

## [2026.09.6] - 2026-09-13
### Fixed
- Cleaner logic (dce7a3f).

## [2026.09.5] - 2026-09-13
### Fixed
- Dependency fix (6266f7c).

## [2026.09.4] - 2026-09-13
### Fixed
- Dockerfile (727b887).

## [2026.09.3] - 2026-09-13
First full testable version (6772297).

## Before 2026.09.3 (2026-09-12)
Initial commit, README and docs (aa273f7, dd280c6), `-d` CLI flag removed so debug categories are admin-API-only (aebb993), `origin...core` prevented when not a Global Cache (90b3100). Later in September: examples directory (3be3017, 85659bd).

## Tracer (`Tracer/VERSION`, separate releases)
- Tracer added to track `wnm` and `data_id` (e1c25a6), released independently (5cebfaa, d0baf52, 77d1a9b).
- 2026.09.2 (db010e7; an earlier commit c526ee8 mis-typed it as 2029.09.2).
- 2026.09.5: fix in time selection (b6935dc).
