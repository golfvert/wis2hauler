# 01 — Set up the user: binary, unit files, Valkey

The second step on every host, whatever the distribution, done **as the
user** chosen in step 00. Start from a host prepared with
[`00-host-preparation-debian`](../00-host-preparation-debian/) or
[`00-host-preparation-rhel`](../00-host-preparation-rhel/): aria2 and
Valkey installed, the packaged Valkey service off, linger enabled for the
user.

At the end, the user's `$HOME` holds the directory layout, the wis2hauler
binary and the systemd unit files, and Valkey runs as a user unit. No step
here needs `sudo`, except the reboot check at the end, run from another
account. The next example, [`02-single-node`](../02-single-node/), adds a first
worker.

## 1. Log in as the user

Log in **as the user itself**, over ssh, or with
`sudo machinectl shell wis2@` (package `systemd-container`). Don't use
`sudo su - wis2`: that shell has no user session, and `systemctl --user`
then fails with "Failed to connect to bus".

## 2. Directory layout

```bash
mkdir -p ~/bin ~/config/valkey ~/downloads ~/logs ~/valkey/data ~/.config/systemd/user
```

What goes where, once a worker is added (`<worker>` is its
`global.worker`, and also the name of its systemd units):

```
~/bin/<version>/                 wis2hauler binary (+ geoip-data/)
~/bin/current -> <version>       upgrade or rollback = switch this link
~/config/<worker>/               configuration.yml, aria2.conf
~/config/valkey/valkey.conf
~/downloads/<worker>/            aria2's downloads (the served directory)
~/logs/<worker>/                 wis2hauler and aria2 logs
~/logs/valkey/valkey.log
~/valkey/data/                   Valkey persistence, when enabled
~/.config/systemd/user/          the unit files
```

## 3. Install the wis2hauler binary

From the [GitHub releases](https://github.com/golfvert/wis2hauler/releases).
Take the plain `linux-x64` or `linux-arm64` binary (`uname -m`: `x86_64` or
`aarch64`): the `-musl` ones are for
Alpine and the Docker image.

```bash
V=2026.12.3        # the release to install
ARCH=x64           # or arm64
mkdir -p ~/bin/$V
cd ~/bin/$V
curl -fLO https://github.com/golfvert/wis2hauler/releases/download/$V/wis2hauler-linux-$ARCH
mv wis2hauler-linux-$ARCH wis2hauler
chmod +x wis2hauler
# Only needed by the REPORTER role, harmless otherwise:
curl -fLO https://github.com/golfvert/wis2hauler/releases/download/$V/geoip-data.tar.gz
mkdir -p geoip-data && tar -xzf geoip-data.tar.gz -C geoip-data && rm geoip-data.tar.gz
ln -sfn ~/bin/$V ~/bin/current
```

The releases publish no checksums yet.

## 4. Install the unit files

They are in [`packaging/systemd/`](../../../packaging/systemd/) in this
repository: `valkey.service`, `aria2@.service` and `wis2hauler@.service`.
They contain no user-specific path, so they are copied as they are, on any
distribution:

```bash
cp packaging/systemd/*.service ~/.config/systemd/user/
systemctl --user daemon-reload
```

(Run from a clone of the repository, or download the three files.)

## 5. Start Valkey

One Valkey per host, shared by all workers on it.

```bash
cp packaging/systemd/valkey.conf ~/config/valkey/valkey.conf
chmod 600 ~/config/valkey/valkey.conf
```

Edit `~/config/valkey/valkey.conf`:

- `requirepass`: a real password. Every worker's `global.redis.password`
  must use the same one.
- `maxmemory`: sized for your queues. wis2hauler's data must not be
  evicted, hence `maxmemory-policy noeviction`.
- Persistence is off (`save ""`, `appendonly no`), as in Docker example 01.
  For a master/backup pair, set `appendonly yes`.

Then:

```bash
systemctl --user enable --now valkey
systemctl --user status valkey
valkey-cli -a '<password>' ping      # PONG
```

If it fails, `journalctl --user -u valkey` shows why; a missing or
misnamed `valkey.conf` is reported by name.

## 6. Check the result

```bash
loginctl show-user wis2 --property=Linger   # Linger=yes
systemctl --user is-enabled valkey           # enabled
~/bin/current/wis2hauler                     # prints "usage: ... <config.yaml>": the binary runs
```

Then reboot the host and, **without logging in as the user**, check from
another account that Valkey came back:

```bash
sudo systemctl --user -M wis2@ status valkey
```

(`-M wis2@` needs systemd 248 or later, so not on EL 8. There, log in as the
user and run `systemctl --user status valkey`; the uptime shows it started
at boot.)

If it's running, linger works and the host is ready for
[`02-single-node`](../02-single-node/), which adds a first worker.

Logs: Valkey writes `~/logs/valkey/valkey.log`. What a unit prints before
its own logging starts, such as a startup error, is in
`journalctl --user -u valkey`.

## What was tested

On 2026-12-08, in two containers running systemd as PID 1 (arm64, not real
hosts), each prepared with its step 00:

- **Debian 13:** layout, binary and `geoip-data` install from the 2026.12.2
  release (`linux-arm64`), the three unit files (`systemd-analyze --user
  verify` clean), Valkey as a user unit (`PONG`, data and log in `$HOME`),
  and Valkey back after a restart with nobody logged in.
- **AlmaLinux 10.3:** the same files, unchanged, with the same results. The
  user units were driven with `systemctl --user -M wis2@` because of a
  quirk of the test container (see that 00's "What was tested").
- On both, `aria2@.service` with `packaging/systemd/aria2.conf`: a download
  through RPC landed in `~/downloads/<worker>/`, the log in
  `~/logs/<worker>/`, and RPC answered on 127.0.0.1 only.

Not tested: a real host or VM, x64, and logging in over ssh or
`machinectl shell`. `wis2hauler@.service` was verified but not run: it
needs a worker configuration; it was run in
[`02-single-node`](../02-single-node/).
