# Running sandboxes as Kata microVMs

With `"driver":"kata"`, each Cloud thread's sandbox is its own small VM with its own kernel, instead of a container that shares the VM's kernel.
Docker still manages it, through the Kata runtime, so everything else in sandbox-host stays the same.
This needs KVM inside the VM that runs sandbox-host, so the Proxmox host must pass virtualization through.

Placeholders: `<vmid>` is the sandbox-host VM's Proxmox ID, `<version>` the Kata release.

## 1. Proxmox host

Nested virtualization must be on.

```sh
cat /sys/module/kvm_intel/parameters/nested   # on AMD: /sys/module/kvm_amd/parameters/nested
```

It prints `Y` or `1`.
If not, turn it on with every VM stopped:

```sh
echo "options kvm-intel nested=Y" > /etc/modprobe.d/kvm-intel.conf   # on AMD: options kvm-amd nested=1
modprobe -r kvm_intel && modprobe kvm_intel                         # on AMD: kvm_amd
```

## 2. The VM

Give the VM the host's CPU type, then stop and start it from Proxmox.
A reboot from inside the VM keeps the old CPU type.

```sh
qm set <vmid> --cpu host
```

Inside the VM, both of these must succeed:

```sh
ls -l /dev/kvm
grep -cE 'vmx|svm' /proc/cpuinfo   # more than 0
```

## 3. Kata

Download the latest release's `kata-static-<version>-amd64.tar.zst` from `github.com/kata-containers/kata-containers/releases`.
This guide was tested with 4.4.0, whose default runtime is the Rust shim ("runtime-rs") with QEMU.
The archive installs everything under `/opt/kata`.

```sh
sudo tar --zstd -xf kata-static-<version>-amd64.tar.zst -C /
sudo ln -sf /opt/kata/runtime-rs/bin/containerd-shim-kata-v2 /usr/local/bin/containerd-shim-kata-v2
```

## 4. Docker

Add the runtime to `/etc/docker/daemon.json`.
If the file already exists, merge the `runtimes` key into it instead of replacing it.

```json
{ "runtimes": { "kata": { "runtimeType": "io.containerd.kata.v2" } } }
```

Restarting Docker stops every running sandbox, so stop sandbox-host first: at its next start it finds the stopped sandboxes and marks them asleep.

```sh
sudo systemctl stop sandbox-host
sudo systemctl restart docker
docker run --rm --runtime kata alpine uname -r   # differs from:
uname -r
```

## 5. sandbox-host

Set `"driver": "kata"` in `/var/lib/sandbox-host/config.json` with `sudoedit`, then start it.
The runtime name is `kataRuntime`, `"kata"` by default; it must match the key in `daemon.json`.

```sh
sudo systemctl start sandbox-host
curl -s http://127.0.0.1:8790/health   # "runtime":"kata" and "kvm":true
```

If Docker has no such runtime or the VM has no `/dev/kvm`, sandbox-host exits at start and its journal names what is missing.

Only sandboxes created after the switch are VMs.
A sandbox keeps the runtime it was created with, so existing threads stay containers until they are deleted.
Check one with `docker inspect room-<id> --format '{{.HostConfig.Runtime}}'`.

## 6. Known limits

- Each sandbox's memory limit (`memoryBytes`) is added to the VM's base memory (`default_memory` in Kata's `configuration.toml`), and the result is the VM's memory.
  The host only spends what the guest touches.
- `/dev/shm` inside follows Docker's `ShmSize`, as under runc.
- Each sandbox VM gets `default_vcpus` CPUs, 1 by default, while a runc sandbox can use all of the VM's CPUs.
  Use 2: wakes got much shorter (below), and an agent's builds get a second CPU.
  Copy `/opt/kata/share/defaults/kata-containers/runtime-rs/configuration.toml` to `/etc/kata-containers/runtime-rs/configuration.toml` and set `default_vcpus = 2` there; it applies to sandboxes started after the change.
- Waking a sandbox takes longer than under runc, since a kernel boots and Core starts on fewer CPUs.
  Measured on a 4-core VM with 2 vCPUs per sandbox: a resume takes about 7 s and a first wake about 10 s, against about 1 s and 2.5 s under runc.
  With 1 vCPU, wakes through the app took 13-16 s.

## Memory budget

`memoryBudgetBytes` in `config.json` is the memory all awake sandboxes may use together.
The host holds `memoryBudgetBytes / memoryBytes` awake sandboxes, and each user has their own cap besides (see the admin page).
The default is 12 GiB, which is 3 sandboxes of 4 GiB.

Measured on the 4-core, 15.6 GiB VM (`free -m`), with 3 awake Kata sandboxes at `memoryBytes` 4 GiB, each just woken and idle:

|           | MiB   |
| --------- | ----- |
| total     | 15615 |
| used      | 1583  |
| available | 14031 |

Idle sandboxes touch about 0.5 GiB each, so the host has room.
The 12 GiB default stays: it leaves 3.6 GiB of the VM for the host, and a sandbox under real load touches far more than an idle one.
Measure again with 3 sandboxes each running a build, and raise `memoryBudgetBytes` only if `available` stays above 2 GiB.

## Undo

Set `"driver": "runc"` in `config.json` and restart sandbox-host.
Remove the `kata` runtime from `daemon.json` only after every Kata sandbox is deleted, since Docker cannot start them without it.
