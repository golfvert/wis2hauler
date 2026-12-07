# Runtime admin API

Every wis2hauler process (replica) runs one HTTP server on `global.http-port` (default `8080`), whatever its roles. It serves:

| Endpoint | Available on | Purpose |
|---|---|---|
| `GET /get[?key=<name>]` | every replica | Read runtime settings |
| `POST /set` | every replica | Change runtime settings |
| `POST /replayer` | the elected REPLAYER primary | Set the replay identifier, trigger a replay |
| `GET /replayer/primary` | replicas carrying REPLAYER | Is this replica the REPLAYER primary? |
| `GET /reporter/primary` | replicas carrying REPORTER | Is this replica the REPORTER primary? |
| `GET /metrics` | replicas carrying REPORTER | Prometheus metrics |
| `POST /caddy` | replicas carrying REPORTER | Caddy access-log webhook (machine-to-machine) |

All examples below use `http://localhost:8080` and `curl`. Set `H=http://localhost:8080` to paste them as they are.

> **No authentication.** Anyone who can reach the port can halt the instance, change subscriptions, and read the download credentials in clear text (`GET /get?key=credentials`). Bind or firewall the port to the operators' network only.

---

## 1. Scope: what a change reaches, and for how long

| Setting | Takes effect | Reaches | Survives a restart |
|---|---|---|---|
| `process-mode` | within ~1 s | **every replica on the same Redis** (the instance) | **yes** (stored in Redis) |
| `credentials` | within 10 s | every DOWNLOADER on the same Redis | **yes** (stored in Redis) |
| `subscribe`, `exclude`, `override` | within ~1 s (`subscribe`), next message (`exclude`, `override`) | **only the replica you called** | no, the YAML applies again |
| `log-level`, `log-level-role` | next log line | **only the replica you called** | no |
| `global-replay` (`POST /replayer`) | within ~1 s | **every replica on the same Redis** | **yes** (stored in Redis; the YAML only seeds it when Redis has none) |

So, to change a subscription for the whole deployment, call `POST /set` on **every SUBSCRIBER replica**, and update the YAML so the change survives the next restart. For example:

```bash
for host in hauler-sub-1:8080 hauler-sub-2:8080; do
  curl -s -X POST "http://$host/set" -H 'content-type: application/json' \
    -d @subscribe.json
  echo
done
```

---

## 2. `GET /get`

Without `key`: every setting the replica's roles may see. With `key`: just that one.

```bash
curl -s $H/get
```
```json
{
  "process-mode": "run",
  "log-level": "info",
  "log-level-role": {},
  "worker": "hauler-1",
  "queue": "q1",
  "subscribe": ["origin/a/wis2/+/data/core/#", "cache/a/wis2/+/data/core/#"],
  "exclude": ["+/a/wis2/+/data/core/+/experimental/#"],
  "override": [],
  "global-replay": null,
  "credentials": {}
}
```

```bash
curl -s "$H/get?key=subscribe"
```
```json
{"subscribe":["origin/a/wis2/+/data/core/#","cache/a/wis2/+/data/core/#"]}
```

| Key | Needs role | Returns |
|---|---|---|
| `process-mode` | any | `"run"` or `"halt"` (this replica's copy of the instance mode) |
| `log-level` | any | global default level |
| `log-level-role` | any | per-role overrides, e.g. `{"SUBSCRIBER":"debug"}` |
| `worker` | any | `global.worker` |
| `queue` | any | `global.queue`, or `null` |
| `subscribe` | SUBSCRIBER | patterns in use (what the GB1/GB2 subscriptions converge to) |
| `exclude` | SUBSCRIBER | exclude patterns in use, **without** the built-in safety rules (see §3.3) |
| `override` | SUBSCRIBER | override rules in use |
| `global-replay` | any | the Global Replay service's centre-id (instance-wide), or `null` |
| `replay-id` | any | the instance replay-id (a UUID): `subscriber-id` of replay requests and level 5 of the replay topic. `null` until read from Redis. Read-only |
| `credentials` | DOWNLOADER | `{"<topic>": {"username": "...", "password": "..."}}`, **passwords in clear** |

Status codes:
- `200`: OK.
- `400` `{"error":"<key>: unknown key."}`.
- `403` `{"error":"subscribe: not available for current roles."}` (e.g. `subscribe` on a CLEANER-only replica).

The deprecated names `whitelist` and `blacklist` (ADR 0012) are still answered when asked for by name, with a deprecation warning in the `Admin Process` log. They are left out of the full listing.

---

## 3. `POST /set`

The body is a JSON object with **any subset** of the keys below. Each key is validated on its own: valid keys are applied even if others in the same body are rejected.

```json
{
  "changes": { "<key>": { "value": <applied value>, "changed": true | false } },
  "errors":   ["<key>: <reason>", ...],
  "warnings": ["<old-name>: deprecated, use '<new-name>'.", ...]
}
```

- `changes` lists every key that was **applied**. `changed: false` means it already had that value.
- `errors` and `warnings` appear only when there is something to report.
- HTTP status: **`200` if at least one key was applied**, `400` if none was (body not JSON, not an object, or every key rejected).
- Each key that actually changed is logged at `info` by the `Change ?` logger (`hauler-change-*.info.log`).

Errors that apply to any key:

| Error | Meaning |
|---|---|
| `Body must be valid JSON.` / `Body must be a JSON object.` | Malformed body |
| `<key>: unknown key.` | Not a `/set` key |
| `<key>: not available for current roles.` | E.g. `subscribe` on a replica without SUBSCRIBER |
| `<old>: deprecated name of '<new>', which is also present — send only '<new>'.` | Sent both `whitelist` and `subscribe` (old name ignored) |

### 3.1 `process-mode` (any role, instance-wide)

`"run"` or `"halt"` (case-insensitive). Stored in Redis (`wis2gc:process-mode`), so it applies to **every replica on that Redis** within about 1 s, and a restarted replica starts in the stored mode. ADR 0014.

`halt`:
- SUBSCRIBER unsubscribes from GB1/GB2 (the connections stay up) and stops reading its raw stream.
- DOWNLOADER takes no new work-queue entries. Downloads already started finish.
- CLEANER, REPORTER, REPLAYER and the heartbeat keep running.

`run` subscribes again with the current `subscribe` list and resumes reading. Entries left in the raw stream and work queue are processed late, or are gone if a long halt let the raw stream trim past them (ADR 0004).

```bash
# Pause the instance for maintenance
curl -s -X POST $H/set -H 'content-type: application/json' -d '{"process-mode":"halt"}'
# {"changes":{"process-mode":{"value":"halt","changed":true}}}

# Resume
curl -s -X POST $H/set -H 'content-type: application/json' -d '{"process-mode":"run"}'
```

On a **backup instance with an ARBITER** (master/backup, ADR 0014), the ARBITER sets `process-mode` itself on takeover and give-back, overriding any manual value at its next transition. On the master, the ARBITER never changes it. See [`deployment.md`](configuration-and-roles.md#masterbackup-on-two-hosts-arbiter).

If Redis cannot be written, the key is rejected and **not** applied locally either:
`{"changes":{},"errors":["process-mode: could not be written to Redis: <reason>"]}`.

### 3.2 `subscribe` (SUBSCRIBER, this replica only)

Replaces **the whole list** of MQTT patterns subscribed on GB1 and GB2. Within about a second, each connection is unsubscribed from the patterns that were removed and subscribed to the ones that were added. Patterns in both lists are not touched, so their delivery has no gap. ADR 0015.

Each entry must follow the WIS2 topic grammar: `origin|cache|monitor|+` / `a` / `wis2` / centre id (lower-case, at least one `-`) or `+` / `data|metadata|+` / … , with `#` only as the last level. The list must not be empty.

Add discovery metadata to the current list. Always send the full list, so read it first:

```bash
curl -s "$H/get?key=subscribe"
# {"subscribe":["origin/a/wis2/+/data/core/#","cache/a/wis2/+/data/core/#"]}

curl -s -X POST $H/set -H 'content-type: application/json' -d '{
  "subscribe": [
    "origin/a/wis2/+/data/core/#",
    "cache/a/wis2/+/data/core/#",
    "cache/a/wis2/+/metadata/#"
  ]
}'
# {"changes":{"subscribe":{"value":[...3 patterns...],"changed":true}}}
```

The `Subscriber Process` log then shows, per connection:
```
SUBSCRIBER: GB1 subscribed 1 [cache/a/wis2/+/metadata/#] (subscribe list / global replay)
SUBSCRIBER: GB2 subscribed 1 [cache/a/wis2/+/metadata/#] (subscribe list / global replay)
```

With `jq`, append one pattern without retyping the list:

```bash
curl -s "$H/get?key=subscribe" \
 | jq '{subscribe: (.subscribe + ["cache/a/wis2/+/metadata/#"] | unique)}' \
 | curl -s -X POST $H/set -H 'content-type: application/json' -d @-
```

Remove one:

```bash
curl -s "$H/get?key=subscribe" \
 | jq '{subscribe: (.subscribe - ["cache/a/wis2/+/data/core/#"])}' \
 | curl -s -X POST $H/set -H 'content-type: application/json' -d @-
```

Rejected examples:

```bash
curl -s -X POST $H/set -H 'content-type: application/json' \
  -d '{"subscribe":["origin/a/wis2/FR/data/#","origin/#/data"]}'
```
```json
{"changes":{},"errors":[
  "subscribe[0]: 'origin/a/wis2/FR/data/#' — level 4 must contain at least one '-' and be alphanumeric-hyphen (got 'FR')",
  "subscribe[1]: 'origin/#/data' — '#' at level 2 must be the last level"]}
```

`{"subscribe":[]}` returns `subscribe: array must not be empty.` To stop receiving everything, use `process-mode: halt`.

Notes:
- The built-in safety rules of §3.3 still drop matching messages at ingest, whatever the list says (e.g. all `recommended` data when `global.global-cache` is on).
- Subscriptions are made at `subscriber.mqtt.qos` (default `1`). The QoS cannot be changed at runtime.
- The heartbeat (and so REPLAYER's replay requests) still uses the YAML `subscribe` list, not the runtime one.
- If a SUBSCRIBE fails (e.g. broker disconnected), it is logged (`subscription change failed, retrying`) and retried every second.

### 3.3 `exclude` (SUBSCRIBER, this replica only)

Replaces **the whole list** of patterns that drop a message **after** it is received. Applied from the next message on. Patterns may use letters, digits, `-`, `/`, `+`, `#`, and need not follow the WIS2 grammar, so one pattern can match across prefixes:

```bash
# Drop everything from one centre, on origin, cache and monitor alike
curl -s -X POST $H/set -H 'content-type: application/json' \
  -d '{"exclude":["+/a/wis2/de-dwd-gts-to-wis2/#"]}'
# {"changes":{"exclude":{"value":["+/a/wis2/de-dwd-gts-to-wis2/#"],"changed":true}}}
```

The built-in safety rules are always added on top and are not shown in `GET /get`:
- **global-cache on:** `+/+/+/+/+/recommended/#` (recommended data on any prefix; a Global Cache gets it through `credentials` instead).
- **global-cache off:** `origin/+/+/+/data/core/#` and `origin/+/+/+/metadata/#`.

Excluded messages appear in the `Filter` debug log with `outcome: "excluded"`.

Rejected: `exclude[1]: 'bad topic' — only alphanumeric, -, +, # and / allowed`, or an empty list.

### 3.4 `override` (SUBSCRIBER, this replica only)

Replaces **the whole list** of rules that force a message to publish-only (republished, never downloaded). Read for each message as it is processed. Rule format and matching are described in [`configuration-and-roles.md`](configuration-and-roles.md#subscribermqttoverride--optional-runtime-settable): `topic` and/or `max-length`, first match wins, both keys in one rule = AND.

```bash
curl -s -X POST $H/set -H 'content-type: application/json' -d '{
  "override": [
    {"topic": "origin/a/wis2/ca-eccc-msc/data/recommended/#"},
    {"max-length": 52428800}
  ]
}'
# {"changes":{"override":{"value":[{"topic":"origin/a/wis2/ca-eccc-msc/data/recommended/#"},{"max-length":52428800}],"changed":true}}}

# Remove every rule
curl -s -X POST $H/set -H 'content-type: application/json' -d '{"override":[]}'
```

Rejected: `override[0]: must define 'topic' and/or 'max-length'`, `override[0].max-length: must be greater than 0`, `override[0].topic: '<t>' — only alphanumeric, -, +, # and / allowed`.

### 3.5 `log-level` and `log-level-role` (any role, this replica only)

```bash
# Global default for this replica
curl -s -X POST $H/set -H 'content-type: application/json' -d '{"log-level":"debug"}'

# Only SUBSCRIBER at debug (role is case-insensitive)
curl -s -X POST $H/set -H 'content-type: application/json' \
  -d '{"log-level-role":{"role":"SUBSCRIBER","value":"debug"}}'
# {"changes":{"log-level-role":{"value":{"role":"SUBSCRIBER","value":"debug"},"changed":true}}}

# Clear that override
curl -s -X POST $H/set -H 'content-type: application/json' \
  -d '{"log-level-role":{"role":"SUBSCRIBER","value":null}}'
```

Levels: `info`, `warn`, `debug`. Roles: `SUBSCRIBER`, `DOWNLOADER`, `CLEANER`, `REPORTER`, `REPLAYER`, `ARBITER`. What each level writes: [`logging.md`](logging.md). Keep `debug` short on a busy replica (ADR 0009).

### 3.6 `credentials` (DOWNLOADER, shared through Redis)

HTTP Basic credentials per topic for authenticated `recommended` data. Written to Redis directly, so every DOWNLOADER on that Redis uses them within 10 s, and they survive restarts. The topic must follow the WIS2 grammar, start with `origin`, and have `recommended` at level 6.

```bash
# Create or update
curl -s -X POST $H/set -H 'content-type: application/json' -d '{
  "credentials": {"op":"create","topic":"origin/a/wis2/xx-centre/data/recommended/#",
                  "username":"user","password":"secret"}
}'
# {"changes":{"credentials":{"value":{"op":"create","topic":"origin/a/wis2/xx-centre/data/recommended/#","username":"user"},"changed":true}}}

# Delete
curl -s -X POST $H/set -H 'content-type: application/json' \
  -d '{"credentials":{"op":"delete","topic":"origin/a/wis2/xx-centre/data/recommended/#"}}'
```

- `create` and `update` behave the same (set).
- The response never echoes the password. `GET /get?key=credentials` does.
- One operation per request.
- Rejected: `credentials.topic: must have 'recommended' at level 6 (got 'core')`, `credentials.username: missing or empty`, `credentials: op must be one of: create, update, delete.`

### 3.7 Several keys at once, and deprecated names

```bash
curl -s -X POST $H/set -H 'content-type: application/json' \
  -d '{"log-level":"debug","exclude":["+/a/wis2/de-dwd-gts-to-wis2/#"],"foo":1}'
# 200: log-level and exclude applied, errors: ["foo: unknown key."]
```

`whitelist`, `blacklist` and `overridelist` are still accepted (ADR 0012, 0013). The change is reported under the new name with a `warnings` entry:

```json
{"changes":{"subscribe":{"value":["origin/a/wis2/+/data/core/#"],"changed":true}},
 "warnings":["whitelist: deprecated, use 'subscribe'."]}
```

---

## 4. Recipes

**Take one SUBSCRIBER out of a centre's feed temporarily.** Add an `exclude` on that replica. Revert by sending the previous list.

**Change the subscription of the whole deployment without a restart.** Send `POST /set {"subscribe": [...]}` to every SUBSCRIBER replica (loop in §1), check each with `GET /get?key=subscribe`, then update the YAML.

**Maintenance on the instance.** `process-mode: halt` on any one replica. Check another replica with `GET /get?key=process-mode`. Do the work, then `process-mode: run`.

**Trace a notification on one replica.** Set `log-level-role` SUBSCRIBER (and/or DOWNLOADER) to `debug`, reproduce, then set it back to `null`. Follow the `data_id` as described in [`logging.md`](logging.md).

---

## 5. REPLAYER endpoints

### `GET /replayer/primary`, `GET /reporter/primary`

`200` if this replica currently holds that role's election, `404` otherwise. Empty body.

```bash
for host in hauler-1:8080 hauler-2:8080; do
  printf '%s ' $host; curl -s -o /dev/null -w '%{http_code}\n' "http://$host/replayer/primary"
done
```

### `POST /replayer` (REPLAYER primary only)

Any other replica answers `403` with an empty body; find the primary first.

| Key | Type | Effect |
|---|---|---|
| `global-replay` | centre-id string, or `null` | The Global Replay service's centre-id, e.g. `ca-eccc-msc-global-replay` (one topic level). Written to Redis, so it reaches **every SUBSCRIBER of the instance** within ~1 s and survives restarts. `null` turns global replay off (stays off at restart even if the YAML sets it). Applied before `replay` when both are in one request. |
| `replay` | `{"from": <minutes ago>, "to": <minutes ago>}` | Asks `replayer.global-replay-url` to replay that window for every topic the SUBSCRIBERs currently use (their live `subscribe` lists, from the heartbeats). `from > to ≥ 0`, `to: 0` = up to now. Requires `global-replay` to be set. Requests are spaced 10 s apart and run in the background; the response returns at once. |

```bash
# Turn global replay on for the instance, then replay the last 2 hours
curl -s -X POST $H/replayer -H 'content-type: application/json' -d '{"global-replay":"ca-eccc-msc-global-replay"}'
# {"changes":{"global-replay":{"value":"ca-eccc-msc-global-replay","changed":true}}}
sleep 2   # let the SUBSCRIBERs subscribe to the replay topics
curl -s -X POST $H/replayer -H 'content-type: application/json' -d '{"replay":{"from":120,"to":0}}'
# {"changes":{"replay":{"value":{"from":"2026-12-06T17:00:00.000Z","to":".."},"changed":true}}}

# Turn it off
curl -s -X POST $H/replayer -H 'content-type: application/json' -d '{"global-replay":null}'
```

How it works (ADR 0016):
- The instance has one **replay-id**, a UUID kept in Redis (`wis2gc:replay-id`, no expiry), created by the first replica that needs it and unchanged by restarts. `GET /get?key=replay-id` shows it.
- While `global-replay` is set, every SUBSCRIBER subscribes, for each of its `subscribe` patterns `P`, to `replay/a/wis2/<global-replay>/<replay-id>/P` as well. Replayed notifications then go through the normal pipeline (exclude, override, dedup on the real topic). The replay patterns follow `subscribe` changes and `process-mode`.
- A replay request sends that replay-id as `subscriber-id`. The reference Global Replay service returns at most 100 000 notifications per request (per topic).
- The id changes only if the key is lost (Redis without persistence restarted, flush, eviction): replicas then follow the new one within ~1 s, and a replay in progress at that moment is lost.

Errors: `replay.from: must be a positive number (minutes ago).`, `replay.to: must be a non-negative number (minutes ago).`, `replay.from must be greater than replay.to.`, `global-replay: must be the Global Replay service's centre-id (one topic level: no '/', '+', '#' or spaces), or null to clear it.`, `global-replay: could not be written to Redis: <reason>`, `replay: global-replay is not set, so no SUBSCRIBER is subscribed to the replay topic. Set it first (same request or before).`, `replay: could not read the replay-id from Redis: <reason>`, `replay: the replay-id in Redis ('<value>') is not a UUID, which the Global Replay service rejects. Delete the key wis2gc:replay-id to get a new one.`

---

## 6. REPORTER endpoints

- `GET /metrics`: Prometheus text format, on every replica carrying REPORTER. Only the primary updates the values.
- `POST /caddy`: webhook for Caddy's access log (JSON entry). The response is immediate and the entry is processed in the background. Not for operators. See [`deployment.md`](deployment.md).
