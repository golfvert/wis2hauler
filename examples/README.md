# Examples

Runnable deployment examples for wis2hauler, grouped by how the processes are
run:

- **[`docker/`](docker/)**: each example is a self-contained Docker
  Compose stack (wis2hauler + aria2 + a Redis-compatible store, plus
  whatever else that example adds).
- **[`systemd/`](systemd/)**: the same programs run directly on a
  Debian/Ubuntu host as systemd user units, without Docker. Starts with a
  `00-host-preparation-*` for your distribution, then `01-user-setup`; the unit files are in [`packaging/systemd/`](../packaging/systemd/).

Inside each directory the examples are numbered from `01` (`systemd/` starts with `00` and `01`, the host and user setup), ordered from
the simplest possible setup to a fully redundant, horizontally-scaled
architecture. Each has its own `configuration.yml` and a README
explaining what it demonstrates, what's different from the previous
step, and how to run it.

These exist to be read *and* run: clone the repo, `cd` into an example,
bring it up, and watch it actually subscribe and download against the
real WIS2 Global Brokers — rather than inferring a working deployment
shape purely from [`docs/configuration-and-roles.md`](../docs/configuration-and-roles.md)
and [`docs/deployment.md`](../docs/deployment.md). Each example's own
README cross-references those docs for the config fields it exercises,
rather than re-explaining them.

Numbering reflects the order they're meant to be read/tried in, not
necessarily deployment maturity — later examples build on concepts
(splitting roles across processes, Redis Cluster, replica redundancy)
introduced by earlier ones.

## Docker examples (`docker/`)

1. **[`01-single-node`](docker/01-single-node/)** — one wis2hauler process
   running `SUBSCRIBER,DOWNLOADER,CLEANER,REPORTER`, one standalone
   Redis/Valkey, one aria2. No `global.local-broker` configured, so
   nothing is republished — files are downloaded, sit in `./downloads`,
   and are cleaned up after `cleaner.keep-in-cache` elapses. The
   minimum viable deployment described in the main README.
2. **[`02-split-roles`](docker/02-split-roles/)** — SUBSCRIBER/CLEANER/REPORTER
   and DOWNLOADER separated into two processes sharing one Redis, so
   MQTT ingest and download orchestration no longer compete for the
   same process. Also adds a second subscribed topic and a bigger
   aria2, with the two scaled together deliberately (see that
   example's own README).
3. **[`03-split-queues`](docker/03-split-queues/)** — two independent
   queue pipelines (own SUBSCRIBER + DOWNLOADER each) rather than one
   SUBSCRIBER covering several topics. Its own phases add redundancy
   with broker diversity for both queues, then publish over real TLS
   (Traefik + Let's Encrypt DNS-01 via Infomaniak).
4. **[`04-master-backup`](docker/04-master-backup/)** — example 01 on two
   hosts, each with its own Valkey (no cluster), paired by the `ARBITER`
   role as a static master/backup: host B stays halted while host A is
   healthy, takes over when it fails (and replays the gap through the
   Global Replay service), and gives back when it returns.
5. **Redis Cluster backing store** *(planned)* — the same kind of
   setup, backed by a Redis Cluster (minimum 6 nodes) instead of a
   single node.
6. **Full redundant architecture** *(planned)* — everything above
   combined: multiple queues, redundant SUBSCRIBER/DOWNLOADER replicas
   with broker diversity, a Redis Cluster backing store, and singleton
   roles (CLEANER/REPORTER/REPLAYER) participating in leader election
   across replicas.

## systemd examples (`systemd/`)

0. **Prepare the host**, once, as root, for your distribution:
   [`00-host-preparation-debian`](systemd/00-host-preparation-debian/)
   (Debian, Ubuntu) or
   [`00-host-preparation-rhel`](systemd/00-host-preparation-rhel/)
   (RHEL, Rocky, AlmaLinux, Fedora): aria2 and Valkey from the
   distribution, the packaged Valkey service off, and one ordinary user
   whose systemd user units start at boot (linger).
1. **[`01-user-setup`](systemd/01-user-setup/)**: as that user, the same
   on every distribution: the `$HOME` layout, the wis2hauler binary, the
   unit files, and Valkey running as a user unit.
2. **[`02-single-node`](systemd/02-single-node/)**: Docker example 01 as
   a systemd install, one worker (`wis2hauler@worker`, `aria2@worker`) on
   a host set up by 00 and 01. Download only, nothing republished.
3. **[`03-single-node-redundant`](systemd/03-single-node-redundant/)**:
   still one host, but two workers running SUBSCRIBER (each on its own
   pair of Global Brokers; they also carry CLEANER and REPORTER, one
   primary each by leader election) and two running DOWNLOADER, each
   with its own aria2 on its own RPC port. Any one worker can stop
   without interrupting the service.

These lists are updated as each example is built.
