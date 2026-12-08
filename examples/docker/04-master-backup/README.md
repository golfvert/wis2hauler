# 04 — Master/backup on two hosts (ARBITER)

Example [01](../01-single-node/) twice, on two hosts: each host is a
complete single-node deployment (one wis2hauler, one aria2, one Valkey,
no Redis Cluster), and the new `ARBITER` role pairs them as a static
master/backup. Host A downloads; host B stays halted and takes over
when host A fails, then gives back when it returns. See
[`docs/configuration-and-roles.md`](../../../docs/configuration-and-roles.md#masterbackup-on-two-hosts-arbiter)
and ADRs 0014 and 0017.

```
host A (master)                                 host B (backup)
  valkey  <──── GET wis2gc:arbiter:heartbeat ──── ARBITER (peer = host A's valkey)
  wis2hauler: ... + ARBITER (master)               valkey
  process-mode run                                 wis2hauler: ... + ARBITER (backup)
                                                   process-mode halt until takeover
```

## What's different from 01

| | 01 | 04 (each host) |
|---|---|---|
| Roles | `SUBSCRIBER,DOWNLOADER,CLEANER,REPORTER` | the same `+ REPLAYER,ARBITER` |
| Valkey | no persistence | `--appendonly yes`, data in `./valkey-data` |
| Valkey port | internal only | host A publishes `6379` for host B's ARBITER |
| Global replay | not configured | `replayer.global-replay-url` + `subscriber.mqtt.global-replay`, used to replay the failover gap |

The two `configuration.yml` files differ only in `global.worker`,
`global.centre-id` and the `arbiter` block (`status`, and `peer` on the
backup).

## What happens

- **Both up:** host A runs. Host B is halted: no GB1/GB2 subscription, no downloads. CLEANER and REPORTER run on both.
- **Host A fails** (host, Valkey or ARBITER down, or put in `halt`) **for 30 s** (`failover-after`): host B switches to `run`. With `takeover-replay: 120`, host B's REPLAYER then asks the Global Replay service for the gap: from the first unhealthy observation − 10 s (`heartbeat-ttl`) − 120 s, up to now. That re-downloads some of what host A already had; duplicates are accepted.
- **Host A back and healthy for 60 s** (`failback-after`): host B halts again. No replay on failback.
- **Link between the hosts down, both alive:** both run (split brain), both download. Ends when the link returns.

## Before running it

1. **Replay service centre-id.** Replace `CHANGE-ME-replay-centre-id` in both files with the Global Replay service's centre-id (one topic level, e.g. the `<centre-id>` in `replay/a/wis2/<centre-id>/...`). Ask the service operator. `global-replay-url` is set to Environment and Climate Change Canada's service; use the one you have access to. Without a correct centre-id, replays (including the takeover replay) are sent but never received.
2. **Host A's address.** Replace `hauler-a.example.org` in `host-b/configuration.yml` with host A's name or IP, as reachable from host B.
3. **Firewall.** Host A's Valkey has **no password**. Anything that reaches port 6379 on host A has full access to it. Allow only host B.
4. NTP on both hosts (replay windows are times).

## Running it

On **each** host, from its directory (`host-a/` on host A, `host-b/` on host B):

```bash
docker network create wis2hauler        # once
mkdir downloads logs valkey-data
docker compose -f wis2hauler.yml up -d
```

Start host A first; host B starts halted either way.

## Checking it

```bash
# Which side is active (run on either host)
curl -s 'http://localhost:8080/get?key=process-mode'    # host A: "run", host B: "halt"
curl -s 'http://localhost:8080/get?key=replay-id'       # this instance's replay-id

# ARBITER decisions
docker compose -f wis2hauler.yml logs wis2hauler | grep ARBITER
```

To try a failover, stop host A (`docker compose -f wis2hauler.yml down` on host A): after about 30 s host B logs `ARBITER: process-mode -> run (taking over: ...)` and `ARBITER: takeover replay requested: ...`, then its REPLAYER logs `REPLAYER: replay request taken (arbiter takeover)`. Start host A again: about 60 s later host B logs `ARBITER: process-mode -> halt (giving back: master healthy for 60s)`.

## Notes

- Each host has its own dedup state and its own `./downloads`. `download-url`s published by host A point at host A and are unreachable while it is down (no local broker here, so nothing is published anyway).
- A manual `POST /set {"process-mode": ...}` on host B is overridden at the ARBITER's next takeover or give-back.
- Same notes as 01 on `RPC_SECRET`/`aria-secret` and the public Global Broker credentials.
