# 0016. Make global replay work: shared replay-id, replay subscription, live topics

- Status: accepted (implemented 2026-12-07)
- Date: 2026-12-07
- Related: ADR 0005, 0014, 0015; `src/main.ts` (`processUuid`), `src/election/run.ts` (`deriveHeartbeatTopics`), `src/election/elect.ts`, `src/replayer/discovery.ts`, `src/replayer/replay.ts`, `src/replayer/run.ts`, `src/subscriber/subscription-gate.ts`, `src/subscriber/ingest.ts` (`stripReplayPrefix`), `nodered/flows.json`

## Context

### How global replay works (WIS2)
REPLAYER asks the Global Replay service (`replayer.global-replay-url`) to replay a time window for one topic:

```
POST <global-replay-url>
{"inputs": {"datetime": "<from>/<to>", "subscriber-id": "<id>", "topic": "origin/a/wis2/..."}}
```

The service republishes the matching notifications on:

```
replay/a/wis2/<global-replay centre-id>/<id>/<original topic>
```

`<id>` keeps one requester's replay apart from everyone else's. To receive the replay, the requester has to subscribe to that prefix with the same `<id>`.

Confirmed in the WMO reference implementation ([wmo-im/wis2-grep](https://github.com/wmo-im/wis2-grep), `wis2-grep-api/wis2_grep.py`, process `WIS2GrepSubscriberProcessor`, read 2026-12-07):
- `subscriber-id` is required and **must be a UUID**: schema `format: uuid`, and `uuid.UUID(subscriber_id)` rejects anything else with `Invalid UUID`.
- Each replayed notification is published, QoS 1, on `replay/a/wis2/{CENTRE_ID}/{subscriber_id}/{notification's own topic}`, where `CENTRE_ID` is the replay service's centre-id (our `global-replay` value).
- `topic` must have at least 4 levels (up to the centre-id: `topic level minimum of centre-id required`). `/#` is stripped and `+` becomes `*` for the archive query, so our `subscribe` patterns can be sent as they are.
- One request returns at most 100 000 notifications (`limit: 100000`); the publishing runs in a background thread after the request has answered `successful`.

Other Global Replay deployments may differ; only the reference implementation was read.

### How the original Node-RED flow did it
One uuid per Node-RED process:
- **Created:** at startup, once the config is validated (Setup tab: inject "Check Config" → … → "Valid" → link → function "UUID": `crypto.randomUUID()`, `global.set("uuid")`). Held in memory only, so a new one at every restart.
- **Used for four things:**
  1. Heartbeat: `HSET wis2gc:configuration <worker>:uuid <uuid>`.
  2. Leader election: the "Elect" functions (Cleaner, Reporter, Replayer) pick the lowest alive uuid as primary.
  3. Subscription: change node "Configuration" builds `global.topic` = whitelist + `replay/a/wis2/<global-replay>/<uuid>/#`, each as `{topic, qos}`. "Subscribe" feeds that list to the GB1/GB2 `mqtt in` nodes, and the heartbeat advertises the same list. "Updates" swaps the whitelist on `/set` and keeps the replay entry (`keep_replay: true`).
  4. Replay request: change node "Extract" sends `"subscriber-id": $globalContext("uuid")`, the REPLAYER process's own uuid.

Limits of that design: a replay reaches SUBSCRIBERs only when they run **in the same process** as the REPLAYER primary (each process subscribes with its own uuid), and a restart changes the uuid, so a replay in progress is lost.

### What this port does today
- `main.ts` creates `processUuid = randomUUID()` once per process and uses it for the heartbeat, the election and `subscriber-id`, as the original did.
- **Nothing subscribes to `replay/...`.** The heartbeat advertises `replay/a/wis2/<global-replay>/<uuid>/#`, but SUBSCRIBER subscribes only to the `subscribe` list. This is the original's step 3, lost in the port. Replayed notifications are not received at all. The pipeline is otherwise ready: ingest and override already strip `replay/a/wis2/<centre>/<id>/`.
- **The heartbeat advertises the YAML `subscribe` list**, built once at startup. Since ADR 0015 made `subscribe` live, a runtime change is not seen by REPLAYER, which replays the old topics.
- **`global-replay` set through `POST /replayer`** is stored only in the REPLAYER primary's memory, so it can never reach a SUBSCRIBER process.
- The same-process limit of the original applies.

## Decision
Accepted by the Maintainer, 2026-12-07.

### 1. A shared replay-id, separate from the process uuid
- The per-process uuid stays as it is, for the heartbeat and the election. Sharing it would break the election, which picks the lowest uuid.
- A new **replay-id**, one per instance (one Redis), is used for both `subscriber-id` and the replay topic.
- **Created:** a random UUIDv4 (same format the original sent), stored in the instance's Redis as `wis2gc:replay-id` with **no expiry**. The first process that needs it runs `SET wis2gc:replay-id <uuid> NX` and then reads the key back (or `SET … NX GET` on Redis 7+), so concurrent first starts all end up with the winner's value. Single key: ADR 0005 does not apply.
- **Never cached:**
  - REPLAYER reads the key for **every** replay request.
  - SUBSCRIBERs re-read it on the existing one-second poll (the ADR 0014 sync loop). If it changes, the subscription gate swaps the replay patterns like any other list change.
- **Restarts don't change it.** A restarted process reads the existing key; `SET NX` writes only when the key is absent. The id changes only if the key is lost: Redis without persistence restarted, a flush, a failover to a replica that didn't have it yet, eviction under an `allkeys-*` policy, or a manual delete. The next process then creates a new one, the others follow within about a second, and replays requested in that second or still in progress are lost. That is no worse than the original, which lost in-progress replays on every restart.
- **No YAML override** (Maintainer, 2026-12-07): Redis-generated only.
- The value read from Redis is checked to be a UUID before use (the replay service rejects anything else). A non-UUID value (e.g. set by hand) is logged as an error and the replay request is not sent; SUBSCRIBERs then subscribe to no replay patterns.
- **Master/backup (ADR 0014):** each instance has its own Redis, so each gets its own replay-id. No cross-talk.

### 2. SUBSCRIBER subscribes to the replay topic, one pattern per subscribe entry
- When `global-replay` is set and the instance is not halted, the subscription gate's wanted list becomes, for each pattern `P` in the live `subscribe` list:
  `P` and `replay/a/wis2/<global-replay>/<replay-id>/P`, at `subscriber.mqtt.qos`.
- **Not one `/#` per id.** When several queues share one Redis (split-queue deployments), a single `replay/…/<replay-id>/#` would deliver queue A's replay to queue B's SUBSCRIBERs too, which would queue it on the wrong queue. One replay pattern per `subscribe` entry means each SUBSCRIBER receives only replays of its own topics.
- The replay patterns follow `subscribe` changes (ADR 0015), `process-mode` (ADR 0014) and replay-id changes automatically, because they are part of the gate's wanted list. This matches the original's `keep_replay`.
- `exclude`, `override` and the built-in safety rules apply to replayed notifications as to live ones, since ingest strips the prefix first. Duplicates of live notifications are removed by the existing `wnm.id` / `data_id` dedup.

### 3. The heartbeat advertises the live list
- The heartbeat's `topics` field is rebuilt on every beat from the live `subscribe` list (`RuntimeConfigStore.subscribeView()`) and the current replay patterns, at `subscriber.mqtt.qos`.
- REPLAYER's discovery is unchanged: the union of topics advertised by replicas alive within 60 s, `replay/...` entries excluded.

### 4. `global-replay` is instance-wide
- Stored in Redis (`wis2gc:global-replay`), seeded from `subscriber.mqtt.global-replay` at startup **only when the key is absent** (Maintainer, 2026-12-07: runtime wins; to change it permanently after the first start, use the API), and synced by the same one-second loop as `process-mode`.
- `POST /replayer {"global-replay": "..."}` writes the key, so it reaches every SUBSCRIBER of the instance. `GET /get?key=global-replay` returns the synced value.
- The value is validated as one MQTT topic level. A way to clear it (back to no replay subscription) is needed: `"global-replay": null`.

## Options considered (and rejected)
- **Per-process uuid as subscriber-id, one request per (topic, SUBSCRIBER).** Exact routing, but N SUBSCRIBERs on the same topics means N replays of the same data. Each restart still changes the id.
- **replay-id in the YAML, alone or as an optional override.** Easy to get out of sync between the configs of one instance, and a copied config would share the id with another deployment. Rejected by the Maintainer (2026-12-07).
- **YAML `global-replay` wins at startup.** A runtime change would last only until the next restart, and replicas with different YAML values would overwrite each other.
- **replay-id derived from `centre-id` (+ `queue`), e.g. UUIDv5.** Needs no Redis, but master and backup get the same id, and anyone can compute it.
- **One `replay/a/wis2/<centre>/<replay-id>/#` subscription.** Simpler, but wrong with several queues on one Redis (see 2).
- **`global-replay` stays per-process.** It could never reach SUBSCRIBER processes, so replay would only ever work in a single-process deployment.

## Consequences
- Global replay works end to end, including split-role and split-queue deployments.
- Each GB connection carries twice as many subscriptions while `global-replay` is set.
- REPLAYER replays the topics SUBSCRIBERs actually use, including runtime changes.
- Two more single keys per instance Redis (`wis2gc:replay-id`, `wis2gc:global-replay`), read by the existing one-second poll.
- Deployment note: Redis persistence (RDB/AOF), and no `allkeys-*` eviction. This already matters for queues and dedup keys and now also keeps the replay-id stable.
- User-visible: `global-replay` becomes instance-wide and survives restarts (CHANGELOG, `docs/admin-api.md`). No new config key.
- A replay of a wide topic over a long window is capped at 100 000 notifications per request by the reference service.

## Open points
None. Resolved 2026-12-07: `subscriber-id` format and republish topic confirmed in the reference implementation (Context); no YAML override; YAML seeds `global-replay` only when absent.

## Verification
Implemented 2026-12-07 (`src/admin/replay-state.ts`, `src/admin/process-mode.ts`, `src/replayer/run.ts`, `src/election/run.ts`, `src/subscriber/run.ts`, `src/main.ts`). Implementation choices beyond the decision above:
- `global-replay: null` through `POST /replayer` is stored as an empty string, not deleted, so the YAML seed (`SET NX`) does not bring it back at the next restart.
- A `replay` request is refused (error, nothing sent) when `global-replay` is unset: no SUBSCRIBER would be subscribed to the replay topic. In the same request, `global-replay` is applied first.
- `subscriber.mqtt.global-replay` in the YAML must be one topic level (a URL is now a config error); so must the `POST /replayer` value.
- `GET /get?key=replay-id` (read-only) shows the instance replay-id.
- The replay-id and global-replay are read on every replica (two `GET`s per second on the process-mode connection), created only by replicas carrying SUBSCRIBER or REPLAYER.
- A Redis failure at startup keeps the YAML `global-replay` locally and retries the seed on each poll, so it is never overwritten by an unread key.

Checks:
- `bun run typecheck` clean; `bun test`: 677 pass, 0 fail (new: `src/admin/__tests__/replay-state.test.ts`, `src/replayer/__tests__/response.test.ts`, request validation, heartbeat topics, the sync loop hook, `main()` wiring, YAML validation, `GET replay-id`).
- Real single-node Valkey 9.0.6 (throwaway container): 5 replicas starting at once on an empty Redis got one replay-id and seeded `global-replay` once; `POST /replayer` (`buildReplayerResponse`) on one replica reached another through the sync; a restarted replica kept the runtime value over its YAML seed, also after a clear (`null`); a replay request used the stored id; deleting the key gave a new id followed by the other replicas. Keys have no expiry.
- Reference Global Replay code read (wmo-im/wis2-grep, see Context).
- NOT run: against a real MQTT broker (replay SUBSCRIBE/UNSUBSCRIBE, receiving replayed notifications end to end); against a live Global Replay service; Redis Cluster (single keys, so ADR 0005 does not apply, but the cluster path is untested); a full `main()` process over HTTP.
