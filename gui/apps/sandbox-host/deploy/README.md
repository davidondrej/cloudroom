# Deploying sandbox-host

sandbox-host runs on one Linux VM next to Docker.
Caddy on another host terminates TLS for `sandbox.example.com` and `*.sandbox.example.com` and forwards to the VM on port 8790.
Both names resolve only on the LAN and the VPN.
The Mac app signs in to `https://sandbox.example.com`, and each Cloud thread's Core answers at `https://<id>.sandbox.example.com`.

Placeholders: `<VM_IP>` is the VM's LAN address, `<CADDY_IP>` the Caddy host's, `<LAN_CIDR>` and `<VPN_CIDR>` the networks allowed in.
`sandbox.example.com` stands for your own domain, and `<provider>` for your DNS provider's name in the [caddy-dns](https://github.com/caddy-dns) modules, such as `cloudflare`.

## 1. VM

Ubuntu 24.04 with Docker Engine from docker.com (`docs.docker.com/engine/install/ubuntu`) and Node 24 (`command -v node` must find it for systemd).
The `docker` group can control the whole machine, so only the service user is added to it.

```sh
sudo useradd -r -s /usr/sbin/nologin sandbox-host
sudo usermod -aG docker sandbox-host
sudo install -d -o sandbox-host -g sandbox-host -m 0700 /var/lib/sandbox-host
```

Build on any machine with the repo, then copy the one file to the VM:

```sh
cd gui && pnpm --filter @cloudroom/sandbox-host build
scp apps/sandbox-host/dist/main.js apps/sandbox-host/deploy/sandbox-host.service <VM>:
```

On the VM:

```sh
sudo install -D -m 0644 ~/main.js /opt/sandbox-host/main.js
sudo install -m 0644 ~/sandbox-host.service /etc/systemd/system/sandbox-host.service
```

Write `/var/lib/sandbox-host/config.json`.
`vm` is the single-VM Core the app used before: copy `url` and `token` (and `gateToken` if present) from the Mac's `~/cloudroom-recordings/cloudroom.json.before-p1`, or reuse the `vm` block of a Mac dev host's `config.json`.
Do not paste the token into a shell history: edit the file with `sudoedit`.

```sh
sudoedit /var/lib/sandbox-host/config.json
```

```json
{
  "listen": "0.0.0.0:8790",
  "publicOrigin": "https://sandbox.example.com",
  "sandboxDomain": "sandbox.example.com",
  "email": "<your email>",
  "mode": "sandboxes",
  "driver": "runc",
  "network": {
    "name": "sandbox-net",
    "subnet": "172.30.0.0/24",
    "egressPort": 3128
  },
  "vm": { "url": "<from the backup>", "token": "<from the backup>" }
}
```

`network` isolates the sandboxes.
sandbox-host makes an internal Docker network of that name, with traffic between sandboxes off, and puts every sandbox on it.
A sandbox has no route to the internet, the LAN or another sandbox.
Its agents reach the internet only through an egress proxy that sandbox-host runs on the network's gateway address, on `egressPort`.
The proxy allows a site only if it is on the baseline list or on that user's own list (both on the admin page), and refuses any site that resolves to a private, loopback, link-local or tailnet address.
A site is allowed to resolve into the tailnet only when it is on that user's own list.
With no `network` block, sandboxes use Docker's default bridge and can reach anything.

The proxy listens on the gateway address of the new network, so the VM needs no firewall change: the sandboxes reach the gateway, and nothing outside the VM does.
Port `egressPort` is at least 1024, so `sandbox-host.service` needs no extra capability to bind it.
`docs/network-spike.md` records the check that a sandbox reaches the gateway under runc and Kata.

Sandboxes made before `network` was set move onto the network when they next wake.
One that cannot move stays on the default bridge and is listed as "unrestricted" on the admin page, where the owner can remove it.

```sh
sudo chown sandbox-host:sandbox-host /var/lib/sandbox-host/config.json
sudo chmod 0600 /var/lib/sandbox-host/config.json
```

Set the sign-in password: type it and press Enter (it is read from stdin, at least 8 characters).

```sh
sudo -u sandbox-host DATA_DIR=/var/lib/sandbox-host node /opt/sandbox-host/main.js set-password
```

If the app was signed in to another sandbox-host before (such as a dev host on the Mac), keep its account.
The Mac's sync folder is bound to the account id, and a new id makes sync refuse the folder.
Copy `account.json` from that host's data folder before the first start:

```sh
scp ~/sandbox-host-dev/account.json <VM>:
```

```sh
sudo install -o sandbox-host -g sandbox-host -m 0600 ~/account.json /var/lib/sandbox-host/account.json
rm ~/account.json
```

Start it, and allow port 8790 only from Caddy:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now sandbox-host
journalctl -u sandbox-host -f
sudo ufw allow from <CADDY_IP> to any port 8790 proto tcp
```

### Keep sandboxes off the host

With the `network` block set, the sandbox network's gateway address (for example `172.30.0.1`) is the VM itself.
Anything on the VM that listens on `0.0.0.0` can be reached from a sandbox through it: ssh, port 8790 and so on.
sandbox-host drops its own connections from `network.subnet`, but nothing else on the VM does.
Install a rule that lets sandboxes reach the egress proxy and nothing else on the VM.

`sandbox-guard.nft` is its own `nftables` table, so Docker's rules and the rest of the VM are not touched.
It does not need `ufw`, which may be installed but not enabled (`sudo ufw status` says `inactive`).
Edit the subnet, gateway and port in the file to match your `network` block, then:

```sh
sudo install -D -m 0644 sandbox-guard.nft /etc/sandbox-host/sandbox-guard.nft
sudo install -m 0644 sandbox-guard.service /etc/systemd/system/sandbox-guard.service
sudo systemctl daemon-reload
sudo systemctl enable --now sandbox-guard
sudo nft list table inet sandbox_guard
```

The rules only filter traffic that sandboxes start toward the VM.
The VM reaching Core inside a sandbox, and the shared folders (bind mounts, not network), are not affected.

Check from a thread, or with `docker exec <room-...> ...` on the VM:

```sh
curl -sS -m 5 -o /dev/null -w '%{http_code}\n' http://172.30.0.1:8790/health   # no answer, code 000
curl -sS -m 10 -o /dev/null -w '%{http_code}\n' -x http://172.30.0.1:3128 https://api.github.com/zen   # 200
```

To undo: `sudo systemctl disable --now sandbox-guard`.

If `sudo ufw status` says `inactive`, the VM has no host firewall, and `ufw allow from <CADDY_IP> ... 8790` above does nothing.
Port 8790 is then open to whatever can reach the VM.
Enabling `ufw` is a separate decision: allow ssh and the Tailscale interface first, or you can lock yourself out.

The log shows `{"listening":"0.0.0.0:8790","mode":"sandboxes"}` and, once the sandbox image is here, `{"image":"ready"}`.
The first start downloads the image (about 9.5 GB).

To update: rebuild, copy `main.js` again, and `sudo systemctl restart sandbox-host`.
Running sandboxes keep running; the host finds them again from `/var/lib/sandbox-host/sandboxes`.

## 2. Caddy

The wildcard certificate needs a DNS challenge, so Caddy needs the DNS provider's module.
On the Caddy host:

```sh
xcaddy build --with github.com/caddy-dns/<provider>
sudo systemctl stop caddy
sudo install -m 0755 caddy "$(command -v caddy)"
caddy list-modules | grep dns.providers.<provider>
```

Create an API key at the DNS provider.
Put it in Caddy's environment file, readable by root only (for the packaged service, `sudo systemctl edit caddy` and add `EnvironmentFile=/etc/caddy/dns.env`):

```sh
sudoedit /etc/caddy/dns.env   # DNS_API_TOKEN=<api key>
sudo chmod 0600 /etc/caddy/dns.env
```

Add `Caddyfile.snippet` to `/etc/caddy/Caddyfile` with the placeholders filled in, then:

```sh
caddy validate --config /etc/caddy/Caddyfile
sudo systemctl start caddy
journalctl -u caddy -f
```

The log shows `certificate obtained successfully` for `*.sandbox.example.com`.

If the module does not work, get the certificate with `lego` and point Caddy at the files:

```sh
<PROVIDER>_API_KEY=<api key> lego --email <your email> --dns <provider> -d sandbox.example.com -d '*.sandbox.example.com' run
```

Then replace the `tls { … }` block with `tls /path/to/sandbox.example.com.crt /path/to/sandbox.example.com.key`, and renew with `lego … renew` before 90 days.

## 3. DNS

In the LAN DNS (router or Pi-hole) and in the VPN's DNS, point `sandbox.example.com` and `*.sandbox.example.com` to the Caddy host's LAN address.
Do not create a public A record.

Check from the Mac:

```sh
dig +short sandbox.example.com
dig +short abc.sandbox.example.com
```

Both print the Caddy address.

## 4. Mac

Keep a copy of the app's settings for the undo step, if one is not kept already:

```sh
cp ~/.gui-cloudroom/cloudroom.json ~/cloudroom-recordings/cloudroom.json.before-p3
```

Point the app at the host, then quit and reopen it:

```sh
launchctl setenv CLOUDROOM_WEBSITE_URL https://sandbox.example.com
```

In the app, Disconnect from your own Core if it is connected, then Sign in with the password set above.
An app already signed in to another host keeps calling that host, because `~/.gui-cloudroom/cloudroom.json` saves the `websiteUrl` it signed in through.
Sign out first, then Sign in: `CLOUDROOM_WEBSITE_URL` applies only to a new sign-in.
Check that the app now calls this host:

```sh
python3 -c 'import json,os;print(json.load(open(os.path.expanduser("~/.gui-cloudroom/cloudroom.json")))["websiteUrl"])'
```

It must print `https://sandbox.example.com`.
Check the preview helper's configuration:

```sh
grep '"website"' ~/.gui-cloudroom/cloudroom-preview/config.json
```

It must show `"website": "https://sandbox.example.com"`.
If not, quit and reopen the app once more: the helper is set up when the app starts.

## 5. Family

For several people on one host:

- [family-setup.md](family-setup.md) is the guide to hand to each person.
- [shares.md](shares.md) shows how to share host folders read-only.

The owner adds people on `/admin` and sends each an invite link.
A link works once, then the person sets a password.
The admin page also sets awake limits, allowed sites and the baseline list.
Staff also set each user's "Tailnet sites": the only sites that may resolve to a tailnet address (`100.64.0.0/10`).
A user's own list and the Allow button never open the tailnet.
An existing user's `.ts.net` sites move to this list the first time the new version starts.
Only the owner changes the owner's awake limit and sites.

## 6. Undo

```sh
launchctl unsetenv CLOUDROOM_WEBSITE_URL
```

Quit the app, copy the `cloudroom.json` backup back to `~/.gui-cloudroom/cloudroom.json`, and reopen it.
On the VM, `sudo systemctl disable --now sandbox-host` stops new sandboxes; `docker ps -a --filter name=room-` lists the ones left.
