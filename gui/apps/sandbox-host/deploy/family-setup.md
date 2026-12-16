# Family setup guide

Hand this to each person you invite.
`sandbox.example.com` stands for your own host name, and `<PIHOLE_IP>` for your DNS server's address.
Replace them in your copy before you send it.

## 1. What you get

- Your own Cloudroom sign-in.
- Your own cloud threads, each in its own sandbox.
- Your own Claude login, on your own subscription.
- Web access limited to an allowlist that you can extend.

## 2. Before you start (the host owner)

1. In the Tailscale admin console, DNS, add a split DNS nameserver `<PIHOLE_IP>` restricted to the domain `sandbox.example.com`.
2. Check that the DNS server has local records for `sandbox.example.com` and `*.sandbox.example.com` pointing to the Caddy host.
3. Each person must be in your tailnet.
   The Caddy `remote_ip` list must include `100.64.0.0/10` (see `Caddyfile.snippet`).
4. Create their account on `https://sandbox.example.com/admin`, "Add user", and send them the invite link.
   Each link works once.

## 3. Accept your invite

Open the link on a device that is on Tailscale.
Set a password.

## 4. Mac

1. Install Cloudroom.
2. In Terminal, run:
   ```sh
   launchctl setenv CLOUDROOM_WEBSITE_URL https://sandbox.example.com
   ```
3. Quit Cloudroom fully with Cmd-Q, then open it again.
4. In Settings, Account, sign out if you are signed in.
   Then choose "Sign in to Cloudroom" and use your email and password.

The setting lasts until you log out of the Mac.
To keep it across restarts, add a LaunchAgent that runs the same `launchctl setenv` at login.

## 5. Windows

1. Install Cloudroom.
2. In PowerShell, run:
   ```powershell
   setx CLOUDROOM_WEBSITE_URL https://sandbox.example.com
   ```
3. Quit Cloudroom from the tray, then open it again.
4. In Settings, Account, sign out if you were signed in.
   Then choose "Sign in to Cloudroom" and use your email and password.

`setx` keeps the setting for your Windows user.

## 6. Check it worked

- The account panel shows your email.
- A new Cloud thread answers you.

## 7. Connect your own Claude

In Settings, Agents, connect Claude with your own subscription.
Never use someone else's.

## 8. When a website is blocked

Agents can reach only sites on your allowlist.
When one is not on it, the agent says the connection was refused.

1. Open `https://sandbox.example.com/admin` and sign in.
2. Find the site under "Recently refused".
3. Press "Allow".

It works at once, with no restart.
You can also type sites into "Allowed sites" yourself, one per line.
Only add sites you trust.

A site whose name points at a machine on the owner's tailnet, such as a model server, is refused even when it is on your list.
Ask the owner to add it under "Tailnet sites" for your account.
Only the owner and admins can do that, because it opens a path to machines on the tailnet.

## 9. Limits

You can have a fixed number of threads awake at once.
The default is 2, and the owner can change yours.
When you start another, the oldest idle one goes to sleep to make room.
It wakes again the next time you open it.

## 10. Shared folders

Folders the owner shares appear read-only at `/shared/<name>` in new threads.
The admin page lists them under "Shared folders".
Threads made before a folder was shared do not see it.
See [shares.md](shares.md).

## 11. Troubleshooting

- "Signed out" means sign in again.
- "Every sandbox slot is in use" means wait a minute and try again.
- If `sandbox.example.com` does not resolve, check that Tailscale is connected and "Use Tailscale DNS" is on.
- If the app still talks to another host after you change the setting, sign out and sign in again.
  The app remembers the host it signed in through.
