# 00 — Prepare a RHEL-family or Fedora host (dnf/yum)

> **RHEL family and Fedora only.** This preparation uses `dnf` (`yum` on
> these systems is the same command) and the packages of RHEL, Rocky Linux,
> AlmaLinux, CentOS Stream, Oracle Linux and Fedora, with EPEL where needed
> (supported versions in section 1). For Debian and Ubuntu, see
> [`00-host-preparation-debian`](../00-host-preparation-debian/). The
> next step, [`01-user-setup`](../01-user-setup/), is the same on every
> distribution.

Done once per host, as root (`sudo`), before any other example in
`systemd/`. At the end the host has aria2 and Valkey installed with dnf, the
packaged Valkey service off, and one ordinary user whose systemd services
start at boot. Everything else, done as that user, is in
[`01-user-setup`](../01-user-setup/).

The rule throughout: **everything lives in the user's `$HOME`**. Only the
aria2 and Valkey programs come from the distribution. Nothing is written to
`/var`, `/opt` or `/etc`, apart from the few root steps in section 3, which
are the only ones in the whole install that need `sudo`.

## 1. Check the host

**Distribution.** wis2hauler needs Valkey (or Redis) 6.2 or later:

| Distribution | valkey | aria2 | Usable |
|---|---|---|---|
| Fedora 45 | 9.1 | 1.37 | yes |
| EL 10 (RHEL, Rocky, Alma 10) | 8.1 | 1.37 from EPEL | yes, with EPEL |
| EL 9 (RHEL, Rocky, Alma 9) | 8.1 | 1.36 from EPEL | yes, with EPEL |
| EL 8 (RHEL, Rocky, Alma 8) | 8.0 from EPEL | 1.35 from EPEL | yes, with EPEL (not tested, see the end) |

Versions checked with `dnf repoquery` on Fedora 45, AlmaLinux 10.3,
Rocky Linux 9.9 and AlmaLinux 8.10 on 2026-12-08. On EL 9 and 10 Valkey is
in AppStream; EL 9 also has `redis` 6.2, but these instructions use Valkey
everywhere.

```bash
cat /etc/os-release          # distribution and version
uname -m                     # x86_64 -> binary linux-x64, aarch64 -> linux-arm64
grep -c avx2 /proc/cpuinfo   # x86_64 only: must be greater than 0
systemctl --version          # systemd
getenforce                   # SELinux mode, usually Enforcing (see section 3)
```

The x64 binary needs a CPU with AVX2. Some old or virtual CPUs don't have
it; on a VM, make sure the hypervisor passes the host CPU's features
through. The binary was checked to run on EL 8 (glibc 2.28) and later.

## 2. Choose the user

Any ordinary user. Its name doesn't matter: every path in the install is written
from `$HOME`, and the unit files use `%h`, which systemd replaces with the
user's home directory. The user needs no `sudo` rights once the host is
prepared. To create a dedicated one:

```bash
sudo useradd -m wis2
sudo passwd wis2        # or install an ssh key, to log in as it in 01-user-setup
```

`wis2` is used below; replace it with your user.

## 3. Root steps (once)

These are the only steps that need `sudo`.

### Enable EPEL (EL 8, 9 and 10 only)

Fedora has both packages in its own repositories; skip this there.

```bash
# Rocky, AlmaLinux, Oracle Linux, CentOS Stream:
sudo dnf install epel-release

# RHEL (replace 9 with your major version):
sudo dnf install https://dl.fedoraproject.org/pub/epel/epel-release-latest-9.noarch.rpm
```

EPEL's own instructions also enable the CRB (CodeReady Builder) repository.
aria2 and Valkey don't need it (tested on AlmaLinux 10 without it), but it
does no harm.

### Install aria2 and Valkey

```bash
sudo dnf install aria2 valkey
```

### Keep the packaged Valkey service off

The `valkey` package ships a system service, `valkey.service`, which keeps
its data in `/var/lib/valkey`. Unlike on Debian, it is installed
**disabled** and isn't started. We run Valkey as the user instead, with its
data in `$HOME` (`01-user-setup`). To make sure it stays off:

```bash
sudo systemctl disable --now valkey
```

aria2 ships no service; nothing to do.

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

### SELinux

Leave SELinux as it is (usually `Enforcing`). User units run with the
user's own SELinux context, like anything the user starts from a shell, so
running Valkey, aria2 and the wis2hauler binary from `$HOME` needs no
policy change. If a unit fails with "Permission denied" anyway, look for
denials before changing anything:

```bash
sudo ausearch -m avc -ts recent
```

(Not tested yet: the test container had no SELinux. See the end.)

### Kernel settings for Valkey (recommended)

Valkey warns at startup when memory overcommit is off, and when transparent
huge pages are set to `always`, which is the RHEL default. Both settings are
optional but recommended, and these two files are the only system files
touched:

```bash
echo 'vm.overcommit_memory = 1' | sudo tee /etc/sysctl.d/90-valkey.conf
sudo sysctl --system

cat /sys/kernel/mm/transparent_hugepage/enabled
# if [always] is selected:
echo 'w /sys/kernel/mm/transparent_hugepage/enabled - - - - madvise' | sudo tee /etc/tmpfiles.d/90-valkey-thp.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/90-valkey-thp.conf
```

A `tuned` profile can also set transparent huge pages. After a reboot,
check that the file above still shows `[madvise]`.

### Firewall

From outside, only wis2hauler's HTTP port (`global.http-port`, `8080` in
the examples) needs to be reachable. aria2's RPC and Valkey listen on
`127.0.0.1` only. With `firewalld`, the default on this family:

```bash
sudo firewall-cmd --permanent --add-port=8080/tcp
sudo firewall-cmd --reload
```

The exception is a master/backup pair (`ARBITER`, see Docker example
[`04-master-backup`](../../docker/04-master-backup/)): there the backup host
reads the master's Valkey, so Valkey also listens on the host's address,
and its port is open to the other host only (a firewalld rich rule with
that host's address as `source`).

## 4. Check and continue

```bash
loginctl show-user wis2 --property=Linger   # Linger=yes
valkey-server --version                      # 6.2 or later, see section 1
aria2c --version | head -1
systemctl is-enabled valkey                     # disabled
```

The host is ready. Continue **as the user** with
[`01-user-setup`](../01-user-setup/): directory layout, wis2hauler binary,
unit files and Valkey, the same on every distribution.

## What was tested

On 2026-12-08, in an AlmaLinux 10.3 container running systemd as PID 1
(arm64, not a real host): EPEL, `dnf install aria2 valkey` (Valkey 8.1.10
from AppStream, aria2 1.37.0 from EPEL), the packaged `valkey.service`
installed disabled, `useradd`, linger, and the user's units starting after
a restart with nobody logged in (with `01-user-setup` done).

Also checked: the package versions of section 1 on all four distributions,
and that the release binary runs on Rocky Linux 9.9 and AlmaLinux 8.10.

The Docker host's AppArmor blocked `unix_chkpwd` from reading
`/etc/shadow` in the container, which stopped the user's systemd from
starting until `/etc/shadow` was made readable by root. That comes from
the test setup, not from these steps: a real RHEL-family host has no
AppArmor.

Not tested: a real host or VM, Fedora and EL 8/9 end to end, RHEL itself
(its EPEL install), x64, SELinux in `Enforcing` mode, the kernel settings
and firewalld.
