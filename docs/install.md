# Install

**Six steps from a bare Linux machine to AAA on every device you own.** The quick start uses
Tailscale, the simplest private setup. Cloudflare Access and the app's own password sign-in
follow it.

**Linux today.** AAA is developed on Ubuntu 24.04. macOS and Windows are not yet tested.

## What you need

| | |
|---|---|
| A Linux machine that stays on | A small cloud VPS, a spare machine at home, or your workstation |
| A Claude plan or an API key | See [Choosing a model](../README.md#choosing-a-model) |
| A Tailscale account | Free for personal use. It links your devices to the machine privately |
| Your devices | Any modern browser. iPhone or iPad on iOS 16.4 or later for notifications |

## Choosing how you reach it

**Whoever gets past the sign-in has a shell as your user**, with your Claude sign-in and
every MCP connector you've allowed.

| Provider | Who proves identity | Where HTTPS comes from | Good for |
|---|---|---|---|
| `tailscale` | Tailscale, via `tailscale serve` | Tailscale | Private access from your own devices; nothing is public |
| `cloudflare-access` | Cloudflare Access, via a signed token the app verifies | Cloudflare | Reaching it from anywhere through a Cloudflare Tunnel |
| `password` | The app's own sign-in | Your certificate, or a reverse proxy | A LAN, or a port you open yourself |

**iOS needs a certificate it trusts.** Safari only runs the app's service worker and Web
Push over HTTPS with a certificate the device trusts. Without one, the Home Screen app has no
offline shell and no notifications. Tailscale and Cloudflare provide the certificate; with the
password provider, use a real certificate or install your own root on the device.

## Quick start: Tailscale

Run these in a terminal on the machine. An SSH session is fine.

**1. Install Node.js, git and Claude Code, then sign in.**

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs git
curl -fsSL https://claude.ai/install.sh | bash
claude
```

Sign in with your Claude plan, check it answers "hello", then type `/exit`. Using an API
key instead? Skip the sign-in and add the key in step 3.

**2. Install Tailscale.**

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

Open the link it prints and sign in. Then, in the Tailscale admin console, go to **DNS** and
switch on **HTTPS Certificates**.

**3. Install AAA and tell it who you are.**

```bash
sudo mkdir -p /opt/always-on-agent-app && sudo chown "$USER" /opt/always-on-agent-app
git clone https://github.com/s-i-ant/always-on-agent-app.git /opt/always-on-agent-app
cd /opt/always-on-agent-app
npm install --omit=optional     # skips the SDK's bundled CLI; the app uses yours
cp .env.example .env
mkdir -p ~/workspace
nano .env
```

Set these three lines, then save with **Ctrl+O**, **Enter**, **Ctrl+X**:

```ini
AAA_WORKSPACE_DIR=/home/<your-linux-user>/workspace
AAA_AUTH_PROVIDER=tailscale
AAA_ALLOWED_USER=<the email you sign in to Tailscale with>
```

`AAA_WORKSPACE_DIR` is the folder Claude works in; it can be an existing folder. Using an
API key? Add `ANTHROPIC_API_KEY=<your key>`.

**4. Run it as a service.**

```bash
sudo cp deploy/aaa.service /etc/systemd/system/aaa.service
sudo sed -i "s/<user>/$USER/" /etc/systemd/system/aaa.service
sudo systemctl daemon-reload
sudo systemctl enable --now aaa
systemctl is-active aaa
```

**You should see:** `active`. If not, `journalctl -u aaa -e` names every setting to fix.

**5. Publish it to your tailnet.**

```bash
sudo tailscale serve --bg --https=443 http://127.0.0.1:3120
tailscale serve status
```

**You should see:** an address like `https://<machine>.<tailnet>.ts.net`, marked
**(tailnet only)**. **Never use `tailscale funnel`**: it publishes to the public
internet.

**6. Open it on your devices.** Install Tailscale on each and sign in with the same account.

- **Desktop:** open the address. Chrome and Edge can install it as an app from the address bar.
- **iPhone or iPad:** open it in Safari, then **Share**, **Add to Home Screen**. Launch it from
  the Home Screen icon; notifications don't work in a Safari tab.
- **Notifications:** **Settings**, **Notifications**, **Enable**, then **Send test**. iOS asks
  only once. If you decline, remove the app from the Home Screen and add it again.

Next: read the [user guide](user-guide.md).

## Cloudflare Access

**Reach AAA from anywhere, with Cloudflare's login in front.** You need a Cloudflare account
and a domain on Cloudflare. Cloudflare's own docs cover the console:
[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
and [self-hosted Access applications](https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-public-app/).

1. Create a tunnel with `cloudflared`, routing a hostname such as `aaa.example.com` to
   `http://127.0.0.1:3120`.
2. Create a **self-hosted Access application** for that hostname, allowing only your email.
3. Copy its **Application Audience (AUD) tag** into `.env`:

```ini
AAA_WORKSPACE_DIR=/home/you/workspace
AAA_AUTH_PROVIDER=cloudflare-access
AAA_ALLOWED_USER=you@example.com      # the email your Access policy allows
AAA_CF_TEAM_DOMAIN=yourteam.cloudflareaccess.com
AAA_CF_AUD=<AUD tag>
```

AAA verifies the signed token Cloudflare adds to every request. It never trusts the email
header on its own.

## Password

**The app's own sign-in, for a LAN or a port you open yourself.** Set the password with
`npm run set-password`, then choose how HTTPS is provided.

**A reverse proxy (recommended).** A proxy such as [Caddy](https://caddyserver.com) gets a
certificate for a real domain, and AAA stays on loopback:

```ini
AAA_WORKSPACE_DIR=/home/you/workspace
AAA_AUTH_PROVIDER=password
AAA_BEHIND_TLS_PROXY=1
AAA_PUSH_CONTACT=you@example.com
```

```
# Caddyfile
aaa.example.com {
    reverse_proxy 127.0.0.1:3120
}
```

**AAA serves HTTPS itself.** Give it a certificate and a reachable address:

```ini
AAA_WORKSPACE_DIR=/home/you/workspace
AAA_AUTH_PROVIDER=password
AAA_HOST=0.0.0.0
AAA_TLS_CERT=/etc/aaa/fullchain.pem
AAA_TLS_KEY=/etc/aaa/privkey.pem
AAA_PUSH_CONTACT=you@example.com
```

The service's user must be able to read the key. On a LAN, [mkcert](https://github.com/FiloSottile/mkcert)
can issue the certificate: install its root on the iPhone, then trust it under **Settings**,
**General**, **About**, **Certificate Trust Settings**.

**On an open internet port, one password guards a shell.** Use a long, unique password, keep
the lockout defaults, and watch the log for `failed sign-in`.

## The service

**AAA runs as you, with your Claude Code.** `deploy/aaa.service` runs as `User=`, which must
be the account signed in to Claude Code, from `WorkingDirectory=`, where it reads `.env`.
AAA picks up that user's Claude Code sign-in, settings, skills and MCP servers.

systemd's `PATH` often leaves out `~/.local/bin`, where `claude` is installed. AAA looks
there too; if yours is elsewhere, set `AAA_CLAUDE_BIN`. Every setting:
[configuration.md](configuration.md).

## Updating

```bash
cd /opt/always-on-agent-app && git pull && npm install --omit=optional
sudo systemctl restart aaa
```

Then fully close and reopen the app. **Settings**, **Developer** shows the build you're on.

## Backups

**Back up `data/`: it holds everything AAA owns.** Losing `vapid-keys.json` stops every
device's notifications without an error. Conversations aren't in
`data/`. They live in Claude Code's own transcript store.

## Troubleshooting

| Symptom | Check |
|---|---|
| Replies stop with an authentication error | Claude Code's sign-in lapsed. Run `claude`, then `/login`, on the machine |
| Service won't start | `journalctl -u aaa -e`: each line names the setting to fix |
| 401 on every request | Tailscale or Cloudflare: are you coming through the proxy, as `AAA_ALLOWED_USER`? Password: sign in again |
| 403 "cross-site request" | A proxy must pass `Host` or `X-Forwarded-Host` through |
| 429 at sign-in | Lockout after repeated failures. Wait 15 minutes, or restart the service |
| Old UI after updating | Close every window of the app and reopen it |
| Notifications silent | iOS 16.4 or later, launched from the Home Screen, permission granted. Check **Settings**, **Notifications** for mute or quiet hours |
| Everything denied | The permission mode, and whether `AAA_EXTRA_DIRS` covers the path |

Server logs: `journalctl -u aaa -f`. **Settings**, **Developer**, **Run check** runs
`claude doctor`.
