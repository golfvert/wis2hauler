# 03 — Single node, redundant subscribers and downloaders

Still one host and one Valkey, but no single wis2hauler process is
critical any more: two workers run the SUBSCRIBER role (`sub-a`, `sub-b`)
and two run the DOWNLOADER role (`down-a`, `down-b`), each its own
process, and each downloader with its own aria2 on its own RPC port.
Start from a host set up with step 00 and
[`01-user-setup`](../01-user-setup/), like
[`02-single-node`](../02-single-node/).

Same topic and the same download-only behaviour as 02: nothing is
republished.

## What it runs

Six user units plus Valkey, all sharing `queue: queue`:

| Worker | Roles | HTTP port | aria2 | Global Brokers |
|---|---|---|---|---|
| `sub-a` | SUBSCRIBER, CLEANER, REPORTER | 8080 | | `globalbroker.meteo.fr`, `globalbroker.inmet.gov.br` |
| `sub-b` | SUBSCRIBER, CLEANER, REPORTER | 8081 | | `wis2broker.globaldata.nws.noaa.gov`, `gb.wis.cma.cn` |
| `down-a` | DOWNLOADER | 8082 | `aria2@down-a`, RPC port 6800 | |
| `down-b` | DOWNLOADER | 8083 | `aria2@down-b`, RPC port 6801 | |

Each worker has its own `~/config/<worker>/` and `~/logs/<worker>/`, and
each downloader downloads into its own `~/downloads/<worker>/`. Every
HTTP port and every aria2 RPC port must be unique on the host: two aria2
on the same port means the second one doesn't start, and a downloader
pointed at the other's aria2 fails on the secret.

How the four share the work without doing it twice is the same as in
Docker example
[`03-split-queues/phase-2-redundancy`](../../docker/03-split-queues/phase-2-redundancy/):

- SUBSCRIBER runs on `sub-a` and `sub-b` at the same time, always: both
  receive every notification, each from its own pair of Global Brokers,
  so a broker or network path going down doesn't take out both. A
  download is queued once: the first of the two to claim it wins.
- DOWNLOADER runs on `down-a` and `down-b` at the same time: they read
  the queue as one consumer group, so each download goes to one of them.
- CLEANER and REPORTER are also configured on `sub-a` and `sub-b`, but
  each of these two roles has one primary at a time, by leader election;
  on the other worker it waits, and takes over if the primary goes
  away.

## What keeps running when something stops

| Stops | What happens |
|---|---|
| One downloader, or its aria2 | The other downloads everything new. Downloads the stopped one had already started are not taken over by the other. |
| `sub-a` or `sub-b` | The other keeps receiving and queuing. If the stopped worker held the CLEANER or REPORTER primary, the other worker takes it over within seconds. |
| One Global Broker | Logged, and retried in the background; the other three keep delivering. |
| Valkey, or the host | Everything stops: this is still a single node. |

## Before you start

If [`02-single-node`](../02-single-node/) runs on this host, stop it
first: it uses the same queue and the same ports (8080 and 6800).

```bash
systemctl --user disable --now wis2hauler@worker aria2@worker
```

## Set it up

As the user, from a clone of this repository (or with the files
downloaded):

```bash
for w in sub-a sub-b down-a down-b; do
  mkdir -p ~/config/$w
  cp examples/systemd/03-single-node-redundant/configuration-$w.yml ~/config/$w/configuration.yml
done
cp packaging/systemd/aria2.conf ~/config/down-a/aria2.conf
cp packaging/systemd/aria2.conf ~/config/down-b/aria2.conf
sed -i 's/^rpc-listen-port=6800/rpc-listen-port=6801/' ~/config/down-b/aria2.conf
chmod 600 ~/config/*/configuration.yml ~/config/*/aria2.conf
```

Fill in your home directory in the downloaders' configurations, and give
each downloader and its aria2 their own secret:

```bash
for w in down-a down-b; do
  ARIA_SECRET=$(openssl rand -hex 16)
  sed -i -e "s#/home/wis2#$HOME#" -e "s#CHANGE_ME_ARIA#$ARIA_SECRET#" ~/config/$w/configuration.yml
  sed -i "s#^rpc-secret=CHANGE_ME#rpc-secret=$ARIA_SECRET#" ~/config/$w/aria2.conf
done
grep -n CHANGE_ME ~/config/*/configuration.yml ~/config/*/aria2.conf   # no output
```

## Start it

The aria2 first, then the workers:

```bash
systemctl --user enable --now aria2@down-a aria2@down-b
systemctl --user enable --now wis2hauler@down-a wis2hauler@down-b wis2hauler@sub-a wis2hauler@sub-b
systemctl --user list-units 'wis2hauler@*' 'aria2@*' valkey.service
```

## Check it's alive

```bash
ls ~/downloads/down-a ~/downloads/down-b | head            # both downloaders get files
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:8080/reporter/primary
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:8081/reporter/primary
curl http://localhost:8080/metrics
```

- `/reporter/primary` answers `200` on the worker (`sub-a` or `sub-b`)
  that holds the REPORTER primary, and `404` on the other.
- `/metrics` answers on `sub-a` and `sub-b` (8080, 8081); `down-a` and `down-b`
  (8082, 8083) don't serve it.
- In the logs: `~/logs/sub-a/hauler-subscriberprocess-*` shows which
  brokers are subscribed, and `REPORTER: primary` in
  `~/logs/<worker>/hauler-reporterprocess-*` shows which worker holds the
  REPORTER primary.

To see the redundancy at work, stop one of each and watch the other carry
on, then start them again:

```bash
systemctl --user stop wis2hauler@down-a aria2@down-a
ls ~/downloads/down-b | wc -l      # keeps growing
systemctl --user start aria2@down-a wis2hauler@down-a
```

Traffic on the demo topic comes in bursts, so give it a minute or two
before concluding that nothing arrives.

## Day to day

```bash
systemctl --user restart 'wis2hauler@*'           # all four, e.g. after an upgrade
systemctl --user restart wis2hauler@sub-a         # one, after editing its configuration
```

Restarting one worker at a time keeps the service running throughout:
that is the point of this layout. For an upgrade, switch `~/bin/current`
as in [`02-single-node`](../02-single-node/), then restart the workers one
by one.

**Serving the files:** they are split across `~/downloads/down-a/` and
`~/downloads/down-b/`, each downloader's own. A web server publishing
them serves `~/downloads/`.
