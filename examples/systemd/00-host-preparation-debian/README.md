# 00 — Prepare a Debian or Ubuntu host

> **Debian family only.** This preparation uses `apt` and the Debian and
> Ubuntu packages of aria2 and Valkey (supported versions in section 1).
> For RHEL, Rocky, AlmaLinux and Fedora, see
> [`00-host-preparation-rhel`](../00-host-preparation-rhel/); other
> distributions (Alpine, Arch, SUSE, ...) are not covered. The
> next step, [`01-user-setup`](../01-user-setup/), is the same on every
> distribution.

Done once per host, as root (`sudo`), before any other example in
`systemd/`. At the end the host has aria2 and Valkey installed from apt, the
packaged Valkey service off, and one ordinary user whose systemd services
start at boot. Everything else, done as that user, is in
[`01-user-setup`](../01-user-setup/).

The rule throughout: **everything lives in the user's `$HOME`**. Only the
aria2 and Valkey programs come from apt. Nothing is written to `/var`,
`/opt` or `/etc`, apart from the few root steps in section 3, which are the
only ones in the whole install that need `sudo`.

## 1. Check the host

**Distribution.** wis2hauler needs Valkey (or Redis) 6.2 or later. From apt:

| Distribution | valkey-server | aria2 | Usable |
|---|---|---|---|
| Debian 13 (trixie) | 8.1 | 1.37 | yes |
| Debian 12 (bookworm) | 8.0 from `bookworm-backports` | 1.36 | yes, with backports |
| Ubuntu 26.04 | 9.0 | 1.37 | yes |
| Ubuntu 24.04 | 7.2 | 1.37 | yes |
| Ubuntu 22.04 | none (redis-server 6.0 is too old) | 1.36 | no |

Versions checked on packages.debian.org and Launchpad on 2026-12-08.

```bash
cat /etc/os-release          # distribution and version
uname -m                     # x86_64 -> binary linux-x64, aarch64 -> linux-arm64
grep -c avx2 /proc/cpuinfo   # x86_64 only: must be greater than 0
systemctl --version          # systemd, any current version
```

The x64 binary needs a CPU with AVX2. Some old or virtual CPUs don't have
it; on a VM, make sure the hypervisor passes the host CPU's features
through.

## 2. Choose the user

Any ordinary user. Its name doesn't matter: every path in the install is written
from `$HOME`, and the unit files use `%h`, which systemd replaces with the
user's home directory. The user needs no `sudo` rights once the host is
prepared. To create a dedicated one:

```bash
sudo adduser wis2
```

`wis2` is used below; replace it with your user.

## 3. Root steps (once)

These are the only steps that need `sudo`.

### Install aria2 and Valkey

```bash
sudo apt update
sudo apt install aria2 valkey-server
# Debian 12: Valkey comes from backports (enable bookworm-backports first)
# sudo apt install aria2 && sudo apt install -t bookworm-backports valkey-server
```

### Disable the packaged Valkey service

The `valkey-server` package starts its own system service, which keeps its
data in `/var/lib/valkey`. We run Valkey as the user instead, with its data
in `$HOME` (`01-user-setup`), so the packaged service is stopped and disabled:

```bash
sudo systemctl disable --now valkey-server
```

aria2 from apt ships no service; nothing to do.

### Let the user's services run without a login (linger)

wis2hauler, aria2 and Valkey run as systemd **user units**. Their files are
in the user's `~/.config/systemd/user/`, and the user manages them with
`systemctl --user`, without `sudo`. This keeps everything in `$HOME`.

By default, systemd starts a user's units when that user logs in and stops
them at logout. **Linger** changes that: the user's units start at boot and
keep running with nobody logged in.

```bash
sudo loginctl enable-linger wis2
loginctl show-user wis2 --property=Linger   # Linger=yes
```

The alternative would be system units: files in `/etc/systemd/system/`
with a `User=wis2` line, managed with `sudo systemctl`. They work too, but
put files in `/etc` and need `sudo` for every start, stop or change. With
user units and linger, root is never needed again after this section.

### Kernel settings for Valkey (recommended)

Valkey warns at startup when memory overcommit is off, and when transparent
huge pages are set to `always`. Both settings are optional but recommended,
and these two files are the only system files touched:

```bash
echo 'vm.overcommit_memory = 1' | sudo tee /etc/sysctl.d/90-valkey.conf
sudo sysctl --system

cat /sys/kernel/mm/transparent_hugepage/enabled
# if [always] is selected:
echo 'w /sys/kernel/mm/transparent_hugepage/enabled - - - - madvise' | sudo tee /etc/tmpfiles.d/90-valkey-thp.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/90-valkey-thp.conf
```

### Firewall

From outside, only wis2hauler's HTTP port (`global.http-port`, `8080` in
the examples) needs to be reachable. aria2's RPC and Valkey listen on
`127.0.0.1` only. With `ufw`, for example:

```bash
sudo ufw allow 8080/tcp
```

The exception is a master/backup pair (`ARBITER`, see Docker example
[`04-master-backup`](../../docker/04-master-backup/)): there the backup host
reads the master's Valkey, so Valkey also listens on the host's address,
and its port is open to the other host only.

## 4. Check and continue

```bash
loginctl show-user wis2 --property=Linger   # Linger=yes
valkey-server --version                      # 6.2 or later, see section 1
aria2c --version | head -1
systemctl is-enabled valkey-server                     # disabled
```

The host is ready. Continue **as the user** with
[`01-user-setup`](../01-user-setup/): directory layout, wis2hauler binary,
unit files and Valkey, the same on every distribution.

## What was tested

On 2026-12-08, in a Debian 13 container running systemd as PID 1 (arm64,
not a real host): `apt install` (Valkey 8.1.1, aria2 1.37.0), disabling
the packaged Valkey, creating the user, linger, and the user's units
starting after a restart with nobody logged in (with `01-user-setup` done).

Not tested: a real Debian or Ubuntu host or VM, Ubuntu at all, Debian 12
backports, x64, the kernel settings and the firewall (the container shares
its kernel with the Docker host).
