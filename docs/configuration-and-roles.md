# Configuration file and roles

This document covers every key in the YAML configuration file, the roles and how they combine on an instance, the always-on heartbeat/leader-election mechanism underneath the singleton roles, and the runtime HTTP admin API.

This app reads its config from **one YAML file passed as a CLI argument**. Redis connection details live inline under `global.redis`. The only admin interface is the HTTP admin API described at the end of this document.

---

## How configuration works

```bash
bun src/main.ts <configuration.yml>
```

The config file path is a **required positional argument** — there is no default path and no fallback location. At startup, the file is read once, parsed as YAML, and validated (`src/config/validate.ts`, layered on top of a TypeBox structural schema in `src/config/schema.ts`). If validation fails, the process logs every error and warning and exits with status `1` — nothing subscribes, downloads, or serves HTTP until the file is fixed and the process is restarted.

A subset of YAML settings can also be changed at runtime through `POST /set` (and, for replay, `POST /replayer`) without restarting the process — these are marked **runtime-settable** below. A runtime change is **not** written back to the YAML file and is **per-process** (only the replica you call) — restarting reloads the file's original values. Exceptions: `process-mode` and `credentials` are stored in Redis, shared by every replica on it, and survive restarts. See [`admin-api.md`](admin-api.md).

---

## File structure

```yaml
global:          # identity, Redis connection, logging, local MQTT broker(s)
  ...
subscriber:      # global-broker connections and topic filters — required iff SUBSCRIBER is in global.roles
  ...
downloader:      # aria2, file naming/relocation, S3, credentials — required iff DOWNLOADER is in global.roles
  ...
cleaner:         # retention policy — required iff CLEANER is in global.roles
  ...
replayer:        # historical-replay service — required iff REPLAYER is in global.roles
  ...
reporter:        # metrics tuning — optional even when REPORTER is active
  ...
```

An unrecognized top-level key, or an unrecognized key within a recognized section, is a **warning**, not an error — the config still loads. See `fixtures/example.valid.yaml` for a complete worked example, `fixtures/example.cleaner-only.yaml` for a minimal single-role one, and `fixtures/example.invalid.yaml` for one that's deliberately broken.

---

## `global`

### `global.roles` — required

Comma-separated list of roles this instance performs: any combination of `SUBSCRIBER`, `DOWNLOADER`, `CLEANER`, `REPORTER`, `REPLAYER`, `ARBITER`. Each role listed requires its matching section to be present (`SUBSCRIBER` → `subscriber:`, `DOWNLOADER` → `downloader:`, `REPLAYER` → `replayer:`, `ARBITER` → `arbiter:`) — a missing section for an active role is a hard error at startup. `CLEANER` without a `cleaner:` section is only a warning (files simply never get cleaned).

### `global.worker` — required

A unique name for this instance within the shared Redis store. Used throughout Redis key names (e.g. `wis2gc:downloader:worker3:...`) and in the leader-election heartbeat hash. **Must be distinct across every live instance** — two instances sharing a worker name will corrupt each other's queue tracking and election state.

### `global.redis` — required

```yaml
global:
  redis:
    mode: "single" | "cluster"
    nodes: ["host:port", ...]   # exactly one entry in "single" mode; one or more seed nodes in "cluster" mode
    password: "..."             # optional
```

Every role talks to Redis — it's the shared coordination bus and state store — so this is unconditionally required. See [`deployment.md`](deployment.md#single-node-redis-vs-redis-cluster) for the operational trade-off between the two modes.

### `global.queue` — required when `SUBSCRIBER`, `DOWNLOADER`, or `CLEANER` is active

The name of the Redis stream this instance's SUBSCRIBER/DOWNLOADER work-queue reads from and writes to. All instances sharing a `queue` value participate in the same Redis Streams consumer group and process the same backlog; instances with different `queue` values are completely independent of each other.

### `global.log` — required

```yaml
global:
  log:
    level: "info" | "warn" | "debug"   # required. runtime-settable via POST /set {"log-level": "..."}
    to: "stdout" | "file"              # optional, default "stdout" — strictly either/or, never both at once
    size: 200                          # optional, MB per rotated log file, default 200 — plain number, no unit suffix
    number: 25                         # optional, max rotated files kept, default 25
    dir: "./logs"                      # optional, only used when to: "file", default "./logs"
```

`level` is a verbosity ladder, not a severity threshold: `debug` admits everything, `info` admits the least. A **per-role override** on top of the global default can be set at runtime (`POST /set {"log-level-role": {"role": "SUBSCRIBER", "value": "debug"}}`) — useful for turning up verbosity on just one role without drowning every other role's logs. This per-role override has no equivalent in the original Node-RED flow; it's a deliberate addition.

### `global.cache-deadline` — optional, default `600`

```yaml
global:
  cache-deadline: 600   # seconds, integer >= 1
```

The time allowed between SUBSCRIBER accepting a notification for download and that download completing (WIS2 requires new or updated data to be cached within 10 minutes). It decides whether the REPORTER writes `cached` or `late` for a completed download, and when it writes `missed` for one that never completed or failed. SUBSCRIBER sets a Redis marker `wis2gc:marker:<downloader_id>` with this TTL; DOWNLOADER deletes it on completion or retry exhaustion; its expiry produces `missed`. See [`logging.md`](logging.md#55-reporter-replayer-heartbeat).

The expiry is detected through Redis keyspace notifications, so Redis `notify-keyspace-events` must include `Ex`. The REPORTER merges `E` and `x` into the setting with `CONFIG SET` at start and again whenever a Redis connection is re-established, and logs a warning in `Reporter Process` if the server refuses (managed Redis often does: set it in the server configuration instead). In a Cluster, set it on every node.

### `global.global-cache` — optional, default `false`

Set `true` when this deployment is operating as a WIS2 Global Cache rather than a local downloader. When `true`, the subscriber applies an extra rule: a message whose `properties.cache` is `false` is still forwarded to the local broker (so other local consumers still see it) but is **not** queued for download — this is what respects a data provider's explicit "don't cache this globally" flag.

### `global.centre-id` — optional

This instance's own WIS2 centre identifier, used as part of the MQTT client id built for every broker connection this process opens (`<centre-id>-<worker>-<label>`, e.g. `<centre-id>-<worker>-GB1`).

### `global.local-broker` — optional

Up to two local MQTT brokers, wired to `PUB1`/`PUB2`, that `SUBSCRIBER`'s publish-only outcomes and `DOWNLOADER`'s completion notifications get republished to. See [`deployment.md`](deployment.md#local-mqtt-brokers-and-publish-only-outcomes). Same broker object shape as `subscriber.global-broker` below (`broker`, `username`, `password`, `version`, `verifycert`). If absent, downloaded files are stored after download and rename (see below) and sits there for further processing (eg. using an external notify)

Omitting it entirely is a perfectly normal deployment shape, not a degraded one — it's flagged exactly once, as a startup warning (`global.local-broker: missing or empty — no local MQTT broker configured (PUB1/PUB2 will not connect)`), not re-logged on every message. With no `PUB1`/`PUB2` connected, `SUBSCRIBER`'s own republish step still has nothing to iterate over (unchanged); `DOWNLOADER`'s completion side goes further and skips preparing the cache-topic WNM at all, not just publishing it — see `finishing.ts`. Either way, every notification and every completed download still processes exactly as it otherwise would, just silently skipping the republish, with no per-message log line marking the skip. With no local-broker configured, `downloader.download-url` becomes optional too — see that field below.

### `global.http-port` — optional, default `8080`

The port this hauler's one shared HTTP admin server binds to. Always bound, on every instance, regardless of active roles — the admin API (`/get`, `/set`) is never role-gated. 

---

## `subscriber`

Required iff `SUBSCRIBER` is in `global.roles`.

### `subscriber.global-broker` — required

Up to two WIS2 Global Brokers, wired to `GB1`/`GB2`. Messages from GB1 are processed immediately; GB2 messages are deliberately delayed 2 seconds before deduplication, so that when the same notification arrives on both, the GB1 copy wins and the GB2 copy is dropped as a duplicate. Same broker object shape as `global.local-broker`.

One broker is enough to run, but the config check then warns that there is no redundancy: while that broker is unreachable, nothing is received. Each broker is connected independently (ADR 0018):

- A broker that can't be reached (DNS, outage, wrong credentials, invalid TLS certificate) doesn't stop SUBSCRIBER or the other broker. It is logged once, `global-broker GB2 (...) unreachable, continuing without it (will keep retrying in the background): <reason>`, retried every 5 s, and subscribed as soon as it connects (`global-broker GB2 (...) connected`, then `SUBSCRIBER: GB2 subscribed ...`).
- An invalid certificate never allows a connection (unless `verifycert: false`). An open `mqtts://` connection is dropped once the broker's certificate, or one in its chain, expires (checked every minute): `global-broker GB2 (...) certificate expired at <time>, dropping the connection`. Not for `wss://` brokers, whose WebSocket transport doesn't expose the certificate.

### `subscriber.weight-sources` / `subscriber.weight-delay-seconds` / `subscriber.weight-delay-max-seconds` — optional

Controls which sources (the true origin, and/or specific Global Cache repeaters) this Subscriber is willing to claim content from, and how the claim race between them is decided when the same content arrives via more than one source.

`weight-sources` is a map from a source key to a non-negative weight:

- The key `origin` refers to `origin/a/wis2/...` traffic (the true origin's own message).
- Any other key is the FULL raw `properties['global-cache']` value a `cache/a/wis2/...` notification carries (e.g. `de-dwd-global-cache`, not a shortened `de-dwd`) — this is a Global Cache repeater relaying that content.

Two default rules govern weight resolution:

1. **`weight-sources` entirely unset** — every source (origin and any recognized cache repeater) gets weight 1. This is the zero-config behavior: everything races on equal footing, matching the old unset-`priority-global-cache` behavior.
2. **`weight-sources` is set (even with just one entry)** — any source not explicitly listed as a key gets weight 0, meaning it is never used at all (treated the same as an unrecognized `global-cache` label always was). **This includes `origin` if it's omitted** — configuring `weight-sources` without an explicit `origin:` entry silently disables all direct-from-origin downloads for every centre. Always list `origin` explicitly once `weight-sources` is used for anything, unless you deliberately mean to exclude it (e.g. a Subscriber whose `mqtt.subscribe` only subscribes to `cache/...` topics for one centre in the first place — see the worked example below).

A source with weight 0 (whether by rule 2's default or an explicit `0`) is discarded outright, before any claim attempt or download.

**The delay formula.** For any source with weight > 0, the delay before it enters the claim race is drawn randomly:

```
delaySeconds = min( -ln(random()) * (weight-delay-seconds / weight),  weight-delay-max-seconds )
```

The `-ln(random()) * (weight-delay-seconds / weight)` part draws from an **exponential distribution** with mean `mu = weight-delay-seconds / weight`. This has a useful property: when several sources are racing for the same content, each independently drawing a delay this way, the probability that a given source's delay elapses *first* (i.e. it wins the claim) is exactly its share of the total weight across all racing sources — with no coordination between sources needed. A weight of 2 wins roughly twice as often as a weight of 1; a weight of 0.2 loses to a weight of 1 about 5 times out of 6. This is an approximation, not an exact guarantee, since real messages from different sources don't all start their delay clock at the same instant — origin structurally arrives first, since a Global Cache can only republish after receiving from origin — so `weight-delay-seconds` should be set comfortably larger than the typical real arrival-time gap between origin and its mirrors for the approximation to hold well.

An exponential distribution has **no natural upper bound** — the `min(..., weight-delay-max-seconds)` is a hard cap, truncating the rare long draw rather than letting it run arbitrarily high. It's a plain clip, not a re-normalization: for the (by design, rare) fraction of draws that actually hit the cap, the weight-proportional win-share property above stops applying to that fraction specifically (every candidate clipped to the same cap value effectively ties). `weight-delay-max-seconds` defaults to 120 if unset.

**Choosing values — the recipe.** Rather than guessing, work from an operational requirement. Useful facts about an exponential distribution with mean `mu`:

- `P(delay > x) = e^(-x / mu)` — the probability a draw exceeds `x`
- median `= mu * ln(2) ≈ 0.693 * mu`
- the p-th percentile `= -mu * ln(1 - p)` (so the 90th percentile is `mu * ln(10) ≈ 2.3026 * mu`, the 99th is `mu * ln(100) ≈ 4.605 * mu`)

Say your requirement is "a download must complete, including retries and transfer time, within 10 minutes" — which means the initial wait itself needs a tight, known bound. Decide a target percentile and value for your **worst** (lowest-weight) source — e.g. "the 90th percentile of `de-dwd-global-cache`'s wait should be ≤ 60s" — and solve for `mu`:

```
mu = target / ln(1 / (1 - p))        # p=0.9 -> mu = 60 / ln(10) ≈ 26.06s
weight-delay-seconds = mu * weight_min      # weight_min = 0.2 -> ≈ 5.21s
```

Every other, higher-weighted source then automatically gets a *smaller* `mu` (faster), since `mu` is inversely proportional to weight — you only ever need to solve this for the lowest weight in your map. Pick `weight-delay-max-seconds` comfortably above that same target percentile (never below it, or the cap distorts the percentile you just solved for), and sanity-check how often it actually triggers with `e^(-weight-delay-max-seconds / mu)`.

Worked example, matching a real `de-dwd`-focused deployment (a Subscriber whose `mqtt.subscribe` only carries `cache/a/wis2/de-dwd-gts-to-wis2/#` — origin is excluded by the subscribe list itself, so it's deliberately left out of `weight-sources` rather than given an `origin: 1` entry):

```yaml
subscriber:
  weight-delay-seconds: 5.2       # solved above: mu(0.2) = 5.2/0.2 = 26s -> P90 ≈ 60s for the worst source
  weight-delay-max-seconds: 120   # hard cap; e^(-120/26) ≈ 1% of de-dwd-global-cache's draws ever reach it
  weight-sources:
    de-dwd-global-cache: 0.2      # DWD's own relay -- likely the same infrastructure as wis2.dwd.de, downweighted
    cn-cma-global-cache: 1
    data-metoffice-noaa-global-cache: 1.5
    jp-jma-global-cache: 1
    kr-kma-global-cache: 1
    sa-ncm-global-cache: 1
```

With these numbers: `de-dwd-global-cache` (weight 0.2, `mu ≈ 26s`) has a median wait around 18s, a 90th percentile around 60s, and virtually never (≈1%) hits the 120s cap. Every other listed source (weight ≥ 1, `mu ≤ 5.2s`) is far faster still (median under 4s, 90th percentile under 12s) and effectively never approaches the cap at all. Any `cache/...` notification whose `global-cache` label isn't one of the six keys above (or is missing the property altogether) is dropped — and since `origin` isn't listed here, so is any `origin/...` notification, which is intentional given this Subscriber's subscribe list never subscribes to `origin/...` topics for this centre in the first place.

**Choosing values.** A large `weight-delay-seconds` combined with a low weight gives a long delay tail (for example `weight-delay-seconds: 10` with weight `0.2` is a mean of 50 s). The consumer loop never blocks reading the next batch on a batch's delays (a `maxInFlight` cap bounds the number of concurrent in-flight entries), and `weight-delay-max-seconds` bounds every delay outright. The recipe above picks values that keep delays short for every source.

### Tracing a `data_id`

Every log line about a message carries that message's `data_id` (and usually its `wnm.id`), from arrival on the wire to the final download, wait, drop or publish. Switching it on needs one setting: `global.log.level: debug`, globally or for one role with `POST /set {"log-level-role": {"role": "SUBSCRIBER", "value": "debug"}}`. `global.log.to` chooses stdout or `hauler-<logger>-<date-hour>.<level>.log` files; the content is the same. Details for every logger, field and file: `docs/logging.md`.

**SUBSCRIBER**

| Stage | Logger | File | Fires |
| --- | --- | --- | --- |
| Arrival | `Received` | `hauler-received-*.debug.log` | Every message that arrives on the wire, before any filter. Carries `wnm_id`/`data_id` when the payload parses. Ground truth for "did anything arrive on this topic at all". |
| Ingest outcome | `Filter` | `hauler-filter-*.debug.log` | One line per message and outcome: `unchanged` (rbe), `excluded`, `malformed`, `duplicate` (repeat `wnm.id`), `ingested`. Carries `wnm_id`, `data_id` and the full parsed `wnm` when parseable. |
| Decision | `Decision` | `hauler-decision-*.debug.log` | Once per parsed stream entry: `ignore`, `duplicate` (lineage duplicate), `already-complete`, `download`, `wait`, `drop`, `publish-only`. Carries `data_id`, `wnm_id`, `pubtime`, `action`, plus `href` and `downloader_id` (or `reason` for `ignore` and `duplicate`). |
| Lineage | `Duplicate` | `hauler-duplicate-*.info.log` | A `data_id` reused without `rel=update` or without a newer `pubtime`. Carries `data_id`, `wnm_id`, `pubtime`, `reason`. |
| Raw-stream health | `Redis` | `hauler-redis-*.debug.log` / `.info.log` / `.warn.log` | Not per message. Every 5 s the consumer trims the raw stream with `XTRIM … MINID ~ <read cursor − 15 min>`, which cannot remove anything unread. `RAW_STREAM_MAXLEN` (500000) is only a backstop for a dead consumer. Each tick logs the post-trim length at debug, and at info when it is at least 80% of the backstop. A once-per-episode warn/info pair reports a confirmed loss (the oldest surviving entry overtook the consumer's cursor) and its recovery. |

To follow one `data_id`, search all the files for it and order by `timestamp`. No `Received` line on either GB1 or GB2 means the message never reached this replica's broker connection; look upstream. Otherwise the `outcome`, `action` or `reason` of the last line is the answer.

Tracing costs nothing below `debug`. `Received`, `Decision` and `Duplicate` hand a small object to the logger, which does one boolean level check before writing. `Filter` outcomes `duplicate`, `ingested` and `malformed` reuse the already parsed message. For `unchanged`, `excluded` and `Received`, the extra best-effort `JSON.parse` that extracts the ids runs only when the logger reports that `debug` is admitted.

**DOWNLOADER**

`data_id` travels with the work: SUBSCRIBER writes it onto the work-queue entry and the `downloader_id` hash record, and every later stage reads it from there with no extra Redis round trip or JSON parse. `Aria`, `Ack`, `Correct ?`, `File Error`, `Re-queue`, `Update`, `Retry Failed`, `Poll Error`, `Output - Complete` and `Output - Error` carry `data_id` together with `downloader_id`.

- `Correct ?` carries `hashDetail: 'digest-mismatch' | 'unsupported-method'` for `HASH_NOK`, so a real integrity failure is distinguishable from a configuration problem.
- `Output - Error` carries aria2's own `errorCode` and `errorMessage`.
- `Poll Error` records a download that fails before aria2 accepts it (aria2 unreachable, `addUri` rejected).
- `Retry Failed` (`hauler-retryfailed-*.warn.log`) records exhausted retries, with `downloader_id`, `data_id` and `hashFound`, before the failure is written to the Redis error stream.

**Everything else**

Every JSON line carries `logger` (the slug used in the filename) and `worker` (`global.worker`). Operational messages (role start and stop, failures, aria2 or broker connectivity, per-message failures) are written by the process loggers `Main Process`, `Subscriber Process`, `Downloader Process`, `Cleaner Process`, `Reporter Process`, `Replayer Process`, `Heartbeat Process`, `Admin Process` and `Process Mode`, always at `info`, with `severity` (`info`, `warn`, `error`) and `message`; per-message failures also carry `data_id`, `downloader_id`, `topic` or `entryId` where known. Log verbosity is controlled only by `log.level` and `log-level-role`. Only the pre-config usage and `config invalid` output and the process entrypoint's fatal handler are printed outside the log sink.

### `subscriber.mqtt.subscribe` — required, runtime-settable

The MQTT topic patterns subscribed to on the global brokers — only messages matching one of these ever reach the download pipeline. A runtime change (`POST /set`) re-subscribes GB1/GB2 within about a second, on that replica only ([`admin-api.md`](admin-api.md#32-subscribe-subscriber-this-replica-only)). Validated against the strict 6-level WIS2 topic grammar (`origin|cache|monitor|+` / `a` / `wis2` / `<centre-id-with-hyphen>|+` / `data|metadata|+` / ...), with `#` only legal as the final level.

### `subscriber.mqtt.exclude` — optional, runtime-settable

Patterns applied **after** the subscribe list, to drop messages once received. Less strictly validated than the subscribe list (any mix of alphanumerics, `-`, `/`, `+`, `#`), which is what lets a pattern like `+/+/+/de-dwd-gts-to-wis2/#` block a centre across every topic prefix at once.

### `subscriber.mqtt.override` — optional, runtime-settable

A list of rules that force a matching message to **publish-only** (no download attempt at all — this Global Cache still republishes the notification on `cache/...`, it just never fetches and caches the file itself). Use it for content you're willing to relay but don't want to actually store: known-oversized files, a noisy/experimental data stream, anything you'd rather leave to another Global Cache.

Each rule is a YAML mapping, and every rule needs at least one of these two keys (a rule with neither is ignored):

| Key | Type | Meaning |
|---|---|---|
| `topic` | string | An MQTT-wildcard topic pattern (`+` = exactly one level, `#` = that level and everything after, only legal as the last level). Matched against the message's real topic — a `replay/a/wis2/<centre>/<uuid>/...` wrapper is stripped first, so one rule covers both live and replayed messages. Same alphanumeric/`-`/`+`/`#`/`/` character set as `exclude`. |
| `max-length` | number | A size ceiling in bytes. The rule matches when the WNM's own declared link length is **strictly greater** than this value. Compared against the size the notification *claims* (`links[].length` on the selected link — `rel: update`, falling back to `rel: canonical`), not the actual downloaded file size, since this decision happens before any download is attempted. A message with no declared length can never match a `max-length` rule. |

Rules are checked in order and the **first match wins**. If a rule sets **both** `topic` and `max-length`, they're ANDed — the topic must match *and* the file must exceed the size ceiling for that rule to fire; put them in separate rules if you want either condition to trigger on its own.

A matching rule always forces the publish-only outcome and republishes the WNM. It additionally emits a WIS2 "Data granule not cached" monitoring event *unless* the origin had already declared `properties.cache: false` on the message itself (in that case there's nothing new to report — the origin already said not to cache it). The event's `description` is filled in from whichever rule matched:

- topic match: `The topic matches a rejected value ( <rule.topic> ) for this Global Cache`
- size match: `The file size is larger than <rule['max-length']> bytes`

Examples:

```yaml
subscriber:
  mqtt:
    override:
      # Topic-only: never download anything under this path, regardless of size.
      - topic: "origin/a/wis2/ca-eccc-msc/data/recommended/atmospheric-composition/experimental/#"

      # Size-only: applies across every topic — any file over 50 MB is publish-only.
      - max-length: 52428800

      # Both keys on one rule = AND: only large files on this specific topic are skipped;
      # smaller files under the same topic still download normally.
      - topic: "origin/a/wis2/de-dwd-gts-to-wis2/data/core/+/+/+/+/#"
        max-length: 10485760
```

Also settable at runtime without a restart, via `POST /set` (`SUBSCRIBER` role required, that replica only) — see [`admin-api.md`](admin-api.md#34-override-subscriber-this-replica-only). This **replaces the whole list**, so include every rule you want active, not just the one you're adding:

```bash
curl -X POST http://localhost:8080/set -H 'content-type: application/json' \
  -d '{"override": [{"topic": "origin/a/wis2/ca-eccc-msc/data/recommended/atmospheric-composition/experimental/#"}]}'
```

### `subscriber.mqtt.qos` — optional, default `1`

The MQTT QoS (`0`, `1` or `2`) of every GB1/GB2 subscription, including those made after a runtime `subscribe` change, and of the topics the heartbeat advertises. Any other value is a config error. Default `1`, which is what earlier versions always used whatever this key said.

### `subscriber.mqtt.global-replay` — optional, runtime-settable via `POST /replayer`

The Global Replay service's centre-id (e.g. `ca-eccc-msc-global-replay`): one topic level, a URL or a value with `/`, `+`, `#` is a config error. When set, every SUBSCRIBER also subscribes, for each `subscribe` pattern `P`, to `replay/a/wis2/<value>/<replay-id>/P`, where the replay-id is a UUID shared by the instance (Redis `wis2gc:replay-id`). A `REPLAYER`-triggered replay then delivers missed notifications through the normal pipeline (see the Global Replay feature in the WIS2 Guide).

Instance-wide and stored in Redis (`wis2gc:global-replay`): this YAML value is written there **only when Redis has no value yet**. After that, change it with `POST /replayer` (see [`admin-api.md`](admin-api.md#5-replayer-endpoints)); a changed YAML value is ignored while the Redis key exists. ADR 0016.

---

## `downloader`

Required if `DOWNLOADER` is in `global.roles`.

### `downloader.aria-secret` / `downloader.aria-url` — required

The `--rpc-secret` aria2 was started with, and its JSON-RPC WebSocket endpoint (`ws://` or `wss://`). One real WebSocket connection is opened and reused for every download this hauler manages.

### `downloader.aria-inqueue` — required

The maximum number of downloads queued or in-flight at once — the main backpressure knob. Once reached, this instance stops pulling new work off the Redis stream until a slot frees up. Typical values for a busy global cache: 100–500; too high overwhelms aria2, too low leaves bandwidth idle.

### `downloader.aria-download` — required

The exact directory aria2 itself writes into (must match `aria2.conf`'s `dir=` — same host, same case). This app's own embedded-content fast path also writes here directly. `decode-write.ts`, `consumer.ts`'s real-aria2 completion gate, and `cleaner-ipc.ts`'s delete-path reconstruction all derive from this same value, so it must never be assumed or hardcoded elsewhere — always set it explicitly. This worker's own `hash.ts` also uses it (added 2026-09-13) to compute each completed download's path *relative* to this directory, published alongside the cache-reporter record as `local-path`; the elected CLEANER instance reads that field back verbatim to know what to schedule for eviction, rather than re-deriving it from a fleet-wide `"downloads/"` naming convention — which the original flows.json Schedule node assumes, safely, only because it only ever ran inside Docker containers that all mounted this directory under that exact name. A bare-metal deployment has no such guarantee, so this port can't make that assumption either.

### `downloader.cache-name` — optional (warning if missing)

This cache's own WIS2 identifier, stamped into `properties.global-cache` on every notification this instance publishes after a successful download. 

### `downloader.download-url` — required only when `global.local-broker` is configured

The public base URL downloaded files are served from — combined with the stored path (which depends on `rename-to`) to build the `links[0].href` of the cache-topic WNM `DOWNLOADER` republishes to `PUB1`/`PUB2` on a successful download.

Optional: with no `global.local-broker` configured at all, there's nothing to republish that WNM to, so `finishing.ts`'s whole "build the cache WNM" step is skipped outright (not just left with nothing to iterate over, the way an empty `local-broker` already behaved) — and `download-url` has no remaining use, so it can be omitted too. Validation reflects the pairing: omitting `download-url` while `local-broker` *is* configured is still an error (there'd be a broker to publish to but no way to build the link), while omitting both together is silent.

### `downloader.rename-to` — optional

| Value | Behavior |
|---|---|
| `"topic"` | Path derived from the WIS2 topic (centre id stripped, remaining levels become directories). |
| `"date"` | `YYYY/MM/DD/<filename>`. |
| `"s3"` | Uploaded to an S3-compatible bucket instead of local disk — requires `downloader.s3access`. |
| `false` / omitted | Kept in aria2's own download directory with its original name. |

### `downloader.s3access` — required if `rename-to: "s3"`

`url`, `accesskey`, `secretkey`, `bucket` (required), `region` (optional — warning if missing). The bucket must already exist; this app never creates one.

### `downloader.credentials` — optional, also CRUD-manageable via `POST /set`

Per-topic HTTP Basic credentials for authenticated data sources, keyed by a WIS2 topic that starts with `origin/` and carry `recommended` at level 6. Seeded into the shared Redis hash at startup (added-to, not replacing, whatever's already there from other instances or prior runtime changes) and re-synced from Redis every 10 seconds.

---

## `cleaner`

Only meaningful when `CLEANER` is in `global.roles`; a `CLEANER` role without this section is a warning, not an error (files simply accumulate forever).

### `cleaner.keep-in-cache` — required when the section is present

Seconds a downloaded file is kept before deletion. Deletion is triggered by the Redis key associated with the download expiring, so this is a soft target (typically fires within a few seconds of the nominal deadline), not a hard one. A value `<= 0` deletes files almost immediately.

### `cleaner.redis-gc-threshold-seconds` — optional, default `43200` (12h)

How stale a bookkeeping hash has to be before the periodic Redis-side garbage-collection sweep reclaims it. Ordinary config, like everything else.

---

## `replayer`

Required iff `REPLAYER` is in `global.roles`.

### `replayer.global-replay-url` — required

The WIS2-GREP OGC API Processes endpoint this instance POSTs to when a replay is triggered via `POST /replayer`.

---

## `reporter`

Optional even when `REPORTER` is active.

### `reporter.keep-ip-address` — optional

Seconds an IP address is kept in the sliding-window distinct-IP counter behind the Caddy-webhook-driven active-user metric.

---

## `arbiter`

Required when `ARBITER` is in `global.roles`; ignored (with a warning) otherwise. Turns two complete instances, each with its own Redis on its own host, into a static master/backup pair (ADR 0014). See [Master/backup on two hosts](#masterbackup-on-two-hosts-arbiter) below for the setup.

```yaml
arbiter:
  status: backup              # master | backup — required, static
  heartbeat-interval: 2       # seconds, default 2
  heartbeat-ttl: 10           # seconds, default 10, must be > heartbeat-interval
  failover-after: 30          # seconds, default 30 (backup only)
  failback-after: 60          # seconds, default 60 (backup only)
  takeover-replay: 120        # seconds, NO default: absent = no replay on takeover (backup only, max 900)
  peer:                       # backup: required. master: not allowed.
    redis:                    # the MASTER's Redis, same shape as global.redis
      mode: single
      nodes: ["hauler-a.example.org:6379"]
```

| Key | Meaning |
|---|---|
| `status` | `master` or `backup`. Fixed: there is no election between the two instances. |
| `heartbeat-interval` | How often the ARBITER writes its heartbeat to its own Redis, and (backup) reads the master's. |
| `heartbeat-ttl` | Expiry of the heartbeat key. When the master ARBITER stops, its key disappears this long after the last write. |
| `failover-after` | Backup: the master must look unhealthy (heartbeat missing, master's Redis unreachable, or master in `halt`) **continuously** this long before the backup switches its own instance to `run`. |
| `failback-after` | Backup: the master must look healthy (heartbeat present, mode `run`) **continuously** this long before the backup switches back to `halt`. |
| `takeover-replay` | Backup only, optional, **no default**. When set, a takeover also asks the Global Replay service for the gap: from the first unhealthy observation − `heartbeat-ttl` − this margin, up to now. The margin should cover the master's normal download backlog. Above 900 (15 min) is a config error; on a master it is ignored with a warning. Needs a REPLAYER and `global-replay` on the backup instance. ADR 0017. |
| `peer.redis` | Backup only: the master's Redis, read-only use (one `GET` per interval). `mode`, `nodes`, optional `password`, as `global.redis`. |

What the ARBITER does:
- **Both:** every `heartbeat-interval`, `SET wis2gc:arbiter:heartbeat {"status","mode","worker"} PX <heartbeat-ttl>` in **its own** Redis.
- **Master:** nothing else. It never reads the backup and never changes its own `process-mode`.
- **Backup with `takeover-replay`:** on takeover, writes `wis2gc:replay-request` (`from`, `to: ..`, `not-before` = takeover + 5 s; expires after 15 min) to its own Redis. The instance's REPLAYER primary checks it every 2 s, takes it and sends the replay like `POST /replayer`. Skipped, with a warning, when `global-replay` is unset.
- **Backup:** reads the master's key from the master's Redis and sets **its own instance's** `process-mode` (instance-wide, see [`admin-api.md`](admin-api.md#31-process-mode-any-role-instance-wide)): `run` to take over, `halt` to give back. On a fresh instance (no `process-mode` set yet) it starts with `halt`; after a restart it keeps whatever mode was stored.

Neither side ever writes to the other's Redis. One ARBITER per instance is enough (two on the same instance are harmless: they write the same key and take the same decisions).

---

## Roles in depth

### Scale-out roles: SUBSCRIBER and DOWNLOADER

Every instance carrying `SUBSCRIBER` or `DOWNLOADER` runs concurrently and independently — there's no election or "one active at a time" gating for these two. Coordination happens through Redis Streams consumer groups instead: multiple `DOWNLOADER` instances sharing the same `global.queue` value pull disjoint entries off the same stream and each does its own share of the work. Run as many of these as your throughput needs, limited only by Redis and your downstream bandwidth.

`SUBSCRIBER` and `DOWNLOADER`, when both active on the same instance, share the same `PUB1`/`PUB2` local-broker connections rather than each opening their own (the process's orchestrator, `src/main.ts`, owns opening these once per process). `SUBSCRIBER`'s own `GB1`/`GB2` upstream connections are opened inside a dedicated try/catch, so an unreachable global broker only fails the `SUBSCRIBER` role on that instance, not the whole process.

### Singleton roles: CLEANER, REPORTER, REPLAYER

These three are "active-standby": every instance carrying one of them runs the same election poll and only the currently-elected primary actually does the role's work (schedules file deletions, serves `/reporter/primary`'s 200, answers `POST /replayer`). A non-primary instance's copy of the role sits idle, ready to take over the moment the current primary's heartbeat goes stale. Run more than one instance carrying the same singleton role purely for failover — running many of them doesn't increase throughput the way it does for `SUBSCRIBER`/`DOWNLOADER`.

### Master/backup on two hosts (ARBITER)

For redundancy without a shared Redis: two complete instances, one per host, each with its own Redis and its own replicas, plus one replica carrying `ARBITER` on each side (ADR 0014). Config: [`arbiter`](#arbiter). Runnable example: [`examples/docker/04-master-backup`](../examples/docker/04-master-backup/).

```
host A (master)                               host B (backup)
  Redis A  <──── GET wis2gc:arbiter:heartbeat ──── ARBITER (status: backup, peer.redis: Redis A)
  ARBITER (status: master)                         Redis B
  SUBSCRIBER / DOWNLOADER / ... (process-mode run)  SUBSCRIBER / DOWNLOADER / ... (process-mode halt, until takeover)
```

What happens:

| Situation | Result |
|---|---|
| Both up | Master runs. Backup stays `halt`: no GB1/GB2 subscription, no downloads. CLEANER/REPORTER keep running on both. |
| Master host, master Redis or master ARBITER down for `failover-after` (default 30 s) | Backup switches its instance to `run`. Takeover time ≈ `heartbeat-ttl` (key expiry, when only the ARBITER died) + `failover-after` + SUBSCRIBER re-subscribe. |
| Master put in `halt` on purpose (maintenance) for `failover-after` | Backup takes over. |
| Takeover with `arbiter.takeover-replay` set on the backup | The backup also replays the gap through the Global Replay service: from the first unhealthy observation − `heartbeat-ttl` − the margin, up to now, sent ~5 s after the takeover by the backup's REPLAYER primary. Needs `global-replay` set and a REPLAYER on the backup instance. Re-downloads (duplicates) what the master already had in that window. |
| Master back and healthy for `failback-after` (default 60 s) | Backup switches back to `halt`. |
| Link between the hosts down, both alive | **Split brain:** the backup takes over while the master keeps running. Both download and publish; duplicates are accepted. Ends when the link returns. |

Requirements and limits:
- **Redis A must be reachable from host B** (the backup's `peer.redis`). Redis has **no authentication** here: anything that can reach Redis A's port has full access to it. **Firewall Redis A's port to host B only** (and to host A's own replicas).
- Nothing reaches host A from host B except that `GET`; host B is never reached from host A.
- Each instance has its own dedup state: after a takeover the backup re-downloads whatever the global brokers deliver.
- Without `takeover-replay`, notifications published during the detection delay (and the master's unprocessed backlog) are lost. With it, choose a margin that covers the master's normal backlog (e.g. 120 s); a master that died before the backup started is covered only for that window.
- `download-url`s published by the master point at host A: they become unreachable while host A is down. Accepted (ADR 0014).
- A manual `POST /set {"process-mode": ...}` on the backup is overridden at the ARBITER's next takeover or give-back.
- Check which side is active with `GET /get?key=process-mode` on any replica of each instance, and in the `Arbiter Process` log (`hauler-arbiterprocess-*.info.log`).

All other roles are unchanged on each instance and don't know about the other instance; the ARBITER only drives the instance's `process-mode`.

### The always-on heartbeat and leader election

**Every** instance, regardless of which roles it carries, writes its own heartbeat fields into one shared Redis hash (`wis2gc:configuration`) every **2 seconds** (after an initial 3-second delay): its own worker name, a process UUID, which of the five election-relevant roles it carries (not ARBITER), whether it's running in S3-relocate mode, and — if it carries `SUBSCRIBER` — the topics it's currently subscribed to. This heartbeat has no role gating at all; it's unconditional infrastructure every process participates in.

Each of `CLEANER`, `REPORTER`, and `REPLAYER` separately polls that same shared hash every **10 seconds** and decides its own primary/secondary status: among every instance whose heartbeat is fresher than **8 seconds** old and which flags that role as `true`, the one with the lexicographically lowest process UUID is primary; everyone else (for that role) is secondary. Every poll also reaps (HDELs) the fields of any worker whose heartbeat has gone stale for **60 seconds or more** — any instance finding stale fields deletes them, so this is safe to run concurrently across every instance without coordination.

`CLEANER` additionally derives a cluster-wide `cleaning-needed` flag from the same heartbeat data: cleaning proceeds unless *every* currently-alive `DOWNLOADER`-carrying instance is running in S3-relocate mode (a mixed or all-local-disk fleet always cleans; a fleet with no downloader instances at all also defaults to cleaning, fail-safe).

| Constant | Value |
|---|---|
| Heartbeat write interval | 2s (after an initial 3s delay) |
| Heartbeat "alive" threshold (used for election) | 8s |
| Heartbeat "stale" threshold (fields reaped) | 60s |
| Per-role election poll interval | 10s |

---

## Runtime admin API

Every replica serves `GET /get` and `POST /set` on `global.http-port`, plus `/replayer`, `/reporter/primary`, `/replayer/primary`, `/metrics` and `/caddy` depending on its roles. Full reference, with every key, its scope, the exact responses and errors, and recipes: [`admin-api.md`](admin-api.md).

In short:
- `process-mode` (`run`/`halt`) and `credentials` are stored in Redis, apply to every replica on it, and survive restarts.
- `subscribe`, `exclude`, `override`, `log-level` and `log-level-role` apply at once, but only to the replica you call, and the YAML applies again at restart.
- The API has no authentication. Restrict access to the port.
