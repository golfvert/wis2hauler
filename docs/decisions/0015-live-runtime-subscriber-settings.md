# 0015. Apply runtime `subscribe` / `exclude` / `override` changes live

- Status: accepted
- Date: 2026-12-06
- Related: ADR 0012, 0013, 0014; `src/admin/runtime-store.ts`, `src/subscriber/run.ts`, `src/subscriber/subscription-gate.ts`, `src/subscriber/ingest.ts`, `src/subscriber/consumer.ts`, `docs/configuration-and-roles.md` ("Runtime admin API")

## Context
`POST /set` accepts `subscribe`, `exclude` and `override` and `GET /get` returns them, but nothing applies them. SUBSCRIBER subscribes and filters with the YAML values it got at startup (`runSubscriber` reads `config.subscriber.mqtt.*`; `RuntimeConfigStore.getSubscribe()/getExclude()/getOverride()` are only called by `GET /get`). The docs said "brokers re-subscribe in the background". So `GET /get` could report a list that is not the one in use. Found while rewriting the API docs.

## Options considered
1. **Make them live.** The values in `RuntimeConfigStore` become the ones SUBSCRIBER uses.
2. **Document as stored-only.** Honest but keeps a misleading API.
3. **Remove them from `/set`.** Breaking for scripts, and loses a useful operation.

## Decision
Option 1 (Maintainer, 2026-12-06).
- **`subscribe`:** the GB1/GB2 subscription gate (ADR 0014) tracks, per connection, the topic list actually subscribed. Every second it compares that with the wanted list (`[]` when halted, the runtime `subscribe` otherwise) and sends `UNSUBSCRIBE` for removed patterns and `SUBSCRIBE` for added ones. Unchanged patterns are not touched, so there is no gap in delivery for them.
- **`exclude`:** ingest reads the current list for each message (plus the built-in global-cache / origin safety rules, as before).
- **`override`:** the consumer reads the current rules for each entry.
- Still **per process**, as before: a `/set` changes only the replica that receives it, and a restart goes back to the YAML. (Only `process-mode` and `credentials` are instance-wide.)
- **Out of scope:** `global-replay`. It stays stored-only. The heartbeat advertises the YAML `subscribe` list and the replay topic, and SUBSCRIBER does not subscribe to the replay topic itself. Both are noted for a later decision.

## Consequences
- What `GET /get` shows is what the replica uses.
- A wrong `subscribe` list (e.g. a typo) takes effect at once on that replica; the validation rules are unchanged.
- The heartbeat (and so REPLAYER's replay requests) still uses the YAML `subscribe` list until that is revisited.

## Verification
- `bun run typecheck` clean; `bun test`: all pass (new: subscription-gate diff/halt/failure cases, live `exclude` in ingest, live `override` in the consumer, `GET /get?key=override`).
- `/get` and `/set` responses quoted in `docs/admin-api.md` were produced by running `buildGetResponse`/`buildSetResponse` directly (not over HTTP).
- NOT run: against a real MQTT broker (SUBSCRIBE/UNSUBSCRIBE diffs, reconnect while a pattern is removed); a full `main()` process over HTTP.
