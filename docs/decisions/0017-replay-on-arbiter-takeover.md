# 0017. Replay the failover gap when the backup takes over

- Status: accepted (implemented 2026-12-07)
- Date: 2026-12-07
- Related: ADR 0002, 0003, 0014, 0016; `src/arbiter/run.ts`, `src/arbiter/decide.ts`, `src/replayer/run.ts`, `src/config/validate.ts`

## Context
With ARBITER (ADR 0014), notifications published between the master's failure and the backup's subscription are lost:
- **Detection:** `failover-after` (default 30 s). Add up to `heartbeat-ttl` (10 s) when the master's Redis outlives the master's processes, since the heartbeat key only disappears when it expires.
- **Switch:** about 2 s for the process-mode poll and the GB1/GB2 resubscription.
- **Backlog:** notifications the master's SUBSCRIBER had already queued but its DOWNLOADERs had not processed. They stay in the master's Redis and are lost with it. Under load, with the weighting delays (ADR 0002, 0003), this can be minutes.

Global replay now works (ADR 0016), so the backup can ask the Global Replay service for that window.

## Decision
Accepted by the Maintainer, 2026-12-07. Agreed with the Maintainer, 2026-12-07: Redis hand-off, no default, a config check instead of a second parameter.

### Config
- New key `arbiter.takeover-replay`: the safety margin in seconds.
- **Absent means no replay at all.** There is no default.
- Config errors:
  - not a positive number;
  - **above 900 (15 minutes)**.
- Set with `status: master`: **ignored, with a warning**; the config stays valid (Maintainer, 2026-12-07). The master never takes over. This makes it possible to keep the same `arbiter` block on both sides and change only `status`. (`peer` with `status: master` is still an error, as in ADR 0014.)

### Window
On takeover (`process-mode -> run`), the backup ARBITER computes:

```
from = unhealthySince - heartbeat-ttl - takeover-replay
to   = '..'   (open-ended: up to now)
```

- `unhealthySince` is the first unhealthy observation, which the failover timer already tracks (`decide.ts`). Subtracting `heartbeat-ttl` covers the case where the heartbeat key outlived the master.
- The window is about `failover-after + heartbeat-ttl + takeover-replay` long: 30 + 10 + 120 = 160 s with defaults and a 120 s margin. It is bounded by the config, since `takeover-replay` is at most 900, so no runtime cap is needed.
- After a backup restart, `unhealthySince` is the first observation after the restart. A master that had been dead longer than that is not covered (see Consequences).

### Hand-off through the backup's own Redis
1. The ARBITER writes `wis2gc:replay-request`: JSON `{"from", "to", "not-before", "reason": "arbiter takeover"}`.
   - `not-before` = takeover + 5 s, so the SUBSCRIBERs are subscribed to the replay topics (they follow `process-mode` within ~2 s) before the service starts publishing.
   - `SET ... PX 900000` (15 min): a request no REPLAYER picks up disappears on its own.
   - A later takeover overwrites an unconsumed request, which is fine: the newer window starts later but the older one is no longer useful without the REPLAYER anyway.
2. The REPLAYER primary checks the key every 2 s. When `not-before` has passed, it takes the key atomically (`GETDEL`) and runs the same path as `POST /replayer {"replay": ...}`: the global-replay check, the replay-id from Redis, one request per topic advertised by the heartbeats, spaced 10 s apart. Non-primaries never read it. Single key, so ADR 0005 does not apply.
3. If `global-replay` is unset when the ARBITER takes over, the ARBITER writes nothing and logs a warning (the replay could not be received).

### Not done
- No replay on failback. The master runs as soon as it is back and overlaps with the backup for `failback-after`, so there is no gap.
- Reading the master's work-queue backlog over the peer connection to size the window automatically. That would be more precise, but it means more cross-instance reads. The margin covers it for now.

## Options considered (and rejected)
- **Adding up the configured timeouts.** Wrong when the failure mode differs (an unreachable host is detected at once, an expired key up to `heartbeat-ttl` later). `unhealthySince` already is the measured value.
- **ARBITER calls `POST /replayer` over HTTP.** It would have to find the REPLAYER primary's address. Redis is already the bus inside an instance.
- **A default margin** (e.g. 120 s). Rejected by the Maintainer: replay on takeover must be an explicit choice.
- **A separate `takeover-replay-max` parameter.** Rejected by the Maintainer: the 15-minute limit is a config check on `takeover-replay` itself.

## Consequences
- Fewer losses on takeover, at the cost of duplicate downloads for the window (separate dedup state per instance, already accepted in ADR 0014). Split brain triggers a replay too: more duplicates of the same kind.
- On the backup instance it needs: a REPLAYER replica, `replayer.global-replay-url`, `global-replay` set, and an ARBITER with `takeover-replay`. Validation can only check the ARBITER's own config: whether the instance has a REPLAYER is not known to one replica. A request nobody takes expires after 15 minutes.
- A master that died before the backup started is not covered beyond the window above.
- The reference Global Replay service caps a request at 100 000 notifications per topic, far above a window of at most about 16 minutes.
- New log lines: ARBITER (request written / skipped because `global-replay` is unset), REPLAYER (takeover request taken and sent). CHANGELOG, `docs/configuration-and-roles.md` (`arbiter`), `docs/deployment.md` (master/backup section).

## Open points
None.

## Verification
Implemented 2026-12-07 (`src/replayer/replay-request.ts`, `src/arbiter/run.ts`, `src/replayer/run.ts`, `src/config/schema.ts`, `src/config/validate.ts`). Implementation details:
- The request is written only once `process-mode run` has been stored; if that write fails, the next tick retries the takeover and then writes the request, with the window still from the first unhealthy observation.
- A request that cannot be written is logged as an error and not retried.
- The REPLAYER primary first `GET`s the key, and takes it with `GETDEL` only when `not-before` has passed; a malformed request is taken and discarded (error).
- The POST /replayer `replay` path and the takeover request share `requestReplay()` (global-replay check, replay-id, one request per advertised topic).

Checks:
- `bun run typecheck` clean; `bun test`: 691 pass, 0 fail (new: `src/replayer/__tests__/replay-request.test.ts`, takeover cases in `src/arbiter/__tests__/run.test.ts`, `takeover-replay` validation).
- Real Valkey 9.0.6, two throwaway containers (master and backup Redis), real `runArbiter` on both and the real REPLAYER poll against the backup's Redis (the replay POST itself replaced by a log line), timers 1/3/4/5 s, margin 60 s: master Redis stopped → backup took over 4 s later and wrote `wis2gc:replay-request` (PTTL ≈ 900 000 ms) with `from` = stop time − 62.8 s (60 s margin + 3 s TTL, detection immediate); the poll took it 6.8 s after the takeover (5 s delay + 2 s poll) and the key was gone.
- NOT run: an actual request to a Global Replay service; a full `runReplayer` (election + HTTP) process; two separate hosts; Redis Cluster (single key).
