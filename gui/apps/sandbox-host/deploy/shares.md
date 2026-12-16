# Read-only shared folders

Host folders appear read-only at `/shared/<name>` in new sandboxes.
Use this for things the family reads but sandboxes must never change, such as photos or documents.

A writable inbox share is never listed here.
Nothing in `config.shares` is writable: the driver refuses any bind that does not end in `:ro`.

## Steps on the Proxmox host

1. Datacenter, Directory Mappings: add a mapping per shared folder, for example `photos` to `/mnt/pool/photos`.
2. VM `cloudroom-pve`, Hardware, Add Virtiofs: pick the mapping.
   Set it read-only where your Proxmox version offers it.
   Otherwise rely on the read-only guest mount and the Docker `:ro` bind.
3. In the VM, add an `/etc/fstab` entry per folder:
   ```
   photos /srv/shared/photos virtiofs ro,nofail 0 0
   ```
   Then run `sudo mkdir -p /srv/shared/photos && sudo mount -a`.
4. Make the files readable by uid 1000, the agent: `ls -ln /srv/shared/photos`.
   If they are not world-readable, use an idmapped mount or give group read on the host.
   Never make them writable.
5. Add the share to `/var/lib/sandbox-host/config.json` with `sudoedit`, keeping the file mode 0600:
   ```json
   "shares": [{ "name": "photos", "hostPath": "/srv/shared/photos" }]
   ```
   Then restart: `sudo systemctl restart sandbox-host`.
   The service refuses to start with `config.shares[0].hostPath: not a folder` if the folder is missing, so check `journalctl -u sandbox-host -n 20`.
6. Existing threads see shares only after their sandbox is removed and made again.
   Archive the thread, then remove it from the app.
   New threads see them at once.

## Rules for `shares`

- `name`: 1 to 32 of `a-z`, `0-9` and `-`, unique.
- `hostPath`: absolute, no `..`, no `:` and no `,` (Docker's bind syntax).

The admin page lists each share as `name` at `/shared/<name>`, so people know where to look.

## Check

In a new thread, ask the agent to run:

```
ls /shared/photos
touch /shared/photos/x
```

`ls` lists the files.
`touch` fails with "Read-only file system".
