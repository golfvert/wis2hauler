# 02 — Single node, download only

Docker example [`01-single-node`](../../docker/01-single-node/) as a
systemd install: the same roles, brokers, topic and behaviour, with one
worker running as user units on a host set up by
[`00-host-preparation-debian`](../00-host-preparation-debian/) or
[`00-host-preparation-rhel`](../00-host-preparation-rhel/), then
[`01-user-setup`](../01-user-setup/).

What the roles do, why nothing is republished, and the notes on the demo
credentials are explained in the Docker example's README and apply here
unchanged. This README only covers what differs and how to run it.

## What it runs

One worker, named `worker` (`global.worker`). That name is also its
systemd instance name and its directory name everywhere:

| | |
|---|---|
| Units | `wis2hauler@worker`, `aria2@worker`, plus `valkey` from step 01 |
| Configuration | `~/config/worker/configuration.yml`, `~/config/worker/aria2.conf` |
| Downloads | `~/downloads/worker/` |
| Logs | `~/logs/worker/` (wis2hauler and aria2) |

`global.roles: SUBSCRIBER,DOWNLOADER,CLEANER,REPORTER`, metrics at
`http://<host>:8080/metrics`.

## What differs from the Docker example

| | Docker 01 | systemd 02 |
|---|---|---|
| Valkey | `valkey:6379`, no password | `127.0.0.1:6379`, password from step 01 |
| aria2 RPC | `ws://aria2:6800/jsonrpc`, secret `secret` | `ws://127.0.0.1:6800/jsonrpc`, random secret |
| `aria-download` | `/downloads` (inside the container) | `$HOME/downloads/worker`, written out in full |
| Logs | `log.to: stdout` (`docker logs`) | `log.to: file`, in `~/logs/worker/` |
| Started by | `docker compose up -d` | `systemctl --user enable --now` |

`aria-download` must be the absolute path aria2 downloads into: wis2hauler
compares it with the path aria2 reports for each finished file, and the
configuration file doesn't expand `$HOME` or `~`. `log.dir` can stay
relative (`logs/worker`), because the unit runs from `$HOME`.

## Set it up

As the user, from a clone of this repository (or with the two files
downloaded):

```bash
mkdir -p ~/config/worker
cp examples/systemd/02-single-node/configuration.yml ~/config/worker/configuration.yml
cp packaging/systemd/aria2.conf ~/config/worker/aria2.conf
chmod 600 ~/config/worker/configuration.yml ~/config/worker/aria2.conf
```

Fill in your home directory, the Valkey password set in step 01, and a new
aria2 secret, used on both sides:

```bash
VALKEY_PASSWORD=$(sed -n 's/^requirepass //p' ~/config/valkey/valkey.conf)
ARIA_SECRET=$(openssl rand -hex 16)
sed -i -e "s#/home/wis2#$HOME#" -e "s#CHANGE_ME_VALKEY#$VALKEY_PASSWORD#" -e "s#CHANGE_ME_ARIA#$ARIA_SECRET#" ~/config/worker/configuration.yml
sed -i "s#^rpc-secret=CHANGE_ME#rpc-secret=$ARIA_SECRET#" ~/config/worker/aria2.conf
grep -n CHANGE_ME ~/config/worker/configuration.yml ~/config/worker/aria2.conf   # no output
```

Change the subscribed topic in `configuration.yml` if you want other data
than the JMA demo topic (see the Docker example).

## Start it

```bash
systemctl --user enable --now aria2@worker wis2hauler@worker
systemctl --user status aria2@worker wis2hauler@worker
```

`enable` makes both start at boot (linger, step 00); `--now` starts them
immediately.

## Check it's alive

```bash
curl http://localhost:8080/metrics
ls ~/logs/worker/
ls -lR ~/downloads/worker/ | head
```

- Logs: one file per logger and hour, such as
  `hauler-subscriberprocess-<date>-<hour>.info.log`, plus `aria2.log`. The
  first lines to read are in `hauler-subscriberprocess-*` (brokers
  connected, topics subscribed) and `hauler-valid-*` (configuration
  warnings).
- Files appear under `~/downloads/worker/`, named by topic, as matching
  notifications arrive, and are deleted 10 minutes later
  (`cleaner.keep-in-cache`).
- If a unit doesn't start, or stops at once:
  `journalctl --user -u wis2hauler@worker` shows what happened before
  wis2hauler's own logging started, such as a configuration error.

## Day to day

```bash
systemctl --user restart wis2hauler@worker      # after editing configuration.yml
systemctl --user restart aria2@worker           # after editing aria2.conf
systemctl --user stop wis2hauler@worker aria2@worker
systemctl --user disable --now wis2hauler@worker aria2@worker   # stop, and no start at boot
```

**Upgrade wis2hauler:** install the new release in `~/bin/<version>/` as
in step 01, point the link at it, and restart. Rolling back is the same
with the old version:

```bash
ln -sfn ~/bin/<version> ~/bin/current
systemctl --user restart 'wis2hauler@*'
```

**A second worker** on the same host gets its own name, directory and
units: `~/config/<name>/` with a different `global.worker`, `http-port`
and aria2 `rpc-listen-port`, then `systemctl --user enable --now
aria2@<name> wis2hauler@<name>`. Later examples will cover this.

## What was tested

On 2026-12-08, in a Debian 13 container running systemd as PID 1 (arm64,
not a real host), starting from a fresh container: step 00, step 01, then
the commands of this README as written.

- The setup commands left no `CHANGE_ME` behind, and both units started.
- With the INMET broker removed (see below), SUBSCRIBER connected to
  `globalbroker.meteo.fr` and subscribed, and 21 files from the JMA topic
  landed in `~/downloads/worker/`, named by topic, within about 30 seconds.
- Logs were written to `~/logs/worker/`; `/metrics` answered.
- After a restart of the container with nobody logged in, Valkey, aria2
  and wis2hauler all came back, and `/metrics` answered.

**INMET broker:** `globalbroker.inmet.gov.br`'s TLS certificate expired on
2026-12-08 at 10:35 UTC, just before the test. With release 2026.12.2, the
SUBSCRIBER role then stopped at startup ("certificate has expired") and
nothing was downloaded, although the other broker was fine; the test was
finished without INMET. Fixed since (ADR 0018): the expired broker is
logged once and retried, and the other one keeps working.

Not tested: a real host, the RHEL family (the units and steps are the
same, but this example wasn't run there), x64, the download counters in
`/metrics` (the endpoint answered, but the two download counters hadn't
reported values when checked), CLEANER's deletion after 10 minutes, and an
upgrade.
