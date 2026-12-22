# NanoMail

Self-hosted mail server on Alpine Linux.

- **OpenSMTPD** handles mail transport (SMTP), mail delivery (Maildir) and authenticated submission.
- **RSPAMD** filters inbound mail: greylisting, DNS blocklists (RBL) and auto-updated blacklist/whitelist maps.
- **5 GB** dedicated ext4 filesystem for mail storage (`mail.img`, mounted at `/var/mail`).
- **SvelteKit** webmail client with a login page that uses **Forgejo OAuth2**.

## Layout

```
Dockerfile                  Alpine image: OpenSMTPD + RSPAMD + Redis + Node webmail
docker-compose.yml          Ports, volumes, environment (prebuilt image; used by Portainer) and optional cloudflared HTTPS profile
docker-compose.override.yml Local image build, loaded automatically by Docker Compose
docker/entrypoint.sh        Creates the 5 GB mail filesystem, tables, temporary TLS fallback, RSPAMD dirs
docker/smtpd.conf           OpenSMTPD template (MX, submission, RSPAMD filter, Maildir)
docker/supervisord.conf     Runs Redis, RSPAMD, OpenSMTPD, TLS manager, Forgejo sync, updater and webmail
docker/tls-acme.sh          Issues and renews the OpenSMTPD TLS certificate with acme.sh
docker/cloudflare-dns.mjs   Creates and updates Cloudflare DNS records for mail and webmail
docker/forgejo-sync.mjs     Provisions and removes mailboxes to follow active Forgejo users
docker/migrate-sender-lists.mjs  Converts legacy global sender-list entries to mailbox-scoped entries at startup
docker/rspamd/local.d/      RSPAMD settings: RBL, greylist, multimap, DKIM signing, Redis, logging
docker/rspamd-update.sh     Refreshes blacklist/whitelist maps on a timer
docker/storage-watch.sh     Logs a warning when free space on the mail filesystem is low
docker/assert-webmail-isolation.sh  Startup check for webmail file permissions
scripts/backup-restore.sh  Backs up and restores mail files, DKIM keys and sender maps
scripts/cloudflare-dns.sh  Runs one Cloudflare DNS sync in the running container
scripts/smoke-test.sh      Builds and runs an isolated Compose stack and runs all smoke checks
scripts/e2e-test.sh        Alias for smoke-test.sh
scripts/publish-image.sh   Pushes a tested image archive and checks digest preservation
scripts/ghcr-retention.sh  Removes old GHCR package versions with only CI commit tags
scripts/upgrade-test.sh    Tests an image upgrade on the same volumes and restores an old backup
scripts/integration-test.sh Mail-server integration checks for a running Compose stack
webmail/                    SvelteKit webmail app (adapter-node)
```

## Quick start

1. Copy `.env.example` to `.env` and fill in the values. The defaults use domain `nano-cloud.cc` and hostname `mail.nano-cloud.cc`.
2. Create a Forgejo OAuth2 application (user **Settings → Applications → Create OAuth2 Application**):
   - Redirect URI: `<ORIGIN>/auth/callback` (the default `ORIGIN` is `https://webmail.nano-cloud.cc`, so use `https://webmail.nano-cloud.cc/auth/callback`)
   - Copy the Client ID and Client Secret into `.env`.
3. Generate a session secret: `openssl rand -hex 32`.
4. Optional: provision mailboxes from Forgejo. Create a Forgejo site administrator access token with the `read:admin` scope and set `FORGEJO_ADMIN_TOKEN` in `.env` (see **Forgejo mailbox provisioning**). `MAIL_USERS` (default `postmaster`) lists extra static mailboxes that are always provisioned. Each mailbox name becomes `name@MAIL_DOMAIN`. Without `FORGEJO_ADMIN_TOKEN`, only the static `MAIL_USERS` mailboxes exist. The webmail accepts sign-in only for an active mailbox with an existing Maildir folder, so a Forgejo account without one is refused and cannot use an old or stray mail folder.
5. Optional: set `CLOUDFLARE_API_TOKEN` in `.env` to let the container manage Cloudflare DNS records for `nano-cloud.cc` automatically (see **Cloudflare DNS automation**).
6. Choose an HTTPS path for the webmail and set `ORIGIN` to its public HTTPS URL. The default `ORIGIN` is `https://webmail.nano-cloud.cc`. The included Cloudflare Tunnel is optional; set `CLOUDFLARE_TUNNEL_TOKEN` and start with its profile, or use a TLS reverse proxy (see **HTTPS for the webmail**). Do not expose port 3000 to the internet or sign in over plain HTTP.
7. Start the stack:

```bash
docker compose up -d --build
```

For the included Cloudflare Tunnel, start with its profile instead:

```bash
docker compose --profile cloudflare-tunnel up -d --build
```

Compose publishes host port 3000 on `127.0.0.1` only by default (`NANOMAIL_PUBLISH_WEBMAIL=127.0.0.1:3000:3000`). Use the public HTTPS URL at `ORIGIN` to open the webmail. Port 3000 is only for local health checks and reverse-proxy or tunnel targets.

Automatic Let's Encrypt issuance is enabled by default for OpenSMTPD mail TLS. It replaces the temporary self-signed fallback once `MAIL_HOSTNAME` resolves to this server and port 80 is reachable (see **Automatic TLS certificates (ACME)**). Mounted certificates in `/etc/smtpd/tls` are kept as they are. This certificate is separate from the webmail HTTPS path; see **HTTPS for the webmail**.

> The container does not run with `privileged: true`. It gets only `CAP_SYS_ADMIN` for the loop mount, allows only the loop-control device (`10:237`) and loop block devices (major `7`) through the device cgroup, and sets `apparmor=unconfined` because Docker's default AppArmor profile blocks `mount` on AppArmor hosts (this option is a no-op on other hosts). The entrypoint creates the `/dev/loop*` nodes, removes them after mount, and drops `SYS_ADMIN` and `MKNOD` from the capability bounding set before it starts supervisord. The host kernel must support loop devices (`modprobe loop` if needed). Without loop mounts, change the entrypoint to use a plain directory and remove the `cap_add`, `security_opt` and `device_cgroup_rules` options.

## Portainer

Portainer cannot reliably build an image from a Git stack. Use `docker-compose.yml` for Portainer. It runs a prebuilt image and has no `build` step. The local build is in `docker-compose.override.yml`, which Docker Compose loads only for local CLI commands, not in Portainer.

1. Make the image available on the Docker host that Portainer manages:
   - Build it on that host:

     ```bash
     docker build -t nanomail:local .
     ```

     Run the command from a checkout of this repository on the Docker host. If Portainer manages a remote Docker host, build the image there or push it to a registry instead.
   - Or use the image published by CI for `linux/amd64` and `linux/arm64`. Pushes to the default branch publish `ghcr.io/<owner>/<repo>:latest`. Tag pushes also publish a matching image tag; characters that are not valid in image tags are replaced with `-`. The same tag works on both architectures. When Alpine's repository lacks a fixed `busybox` or `sqlite-libs` package for a supported architecture, the build compiles the missing package group from a pinned Alpine `aports` commit. It never installs a built package over a same or newer package from the Alpine repository, even after a later repository update removes the pinned version from the index. To rebuild and publish the image without a new commit, run the CI workflow manually from the default branch (**Actions → CI → Run workflow**). Manual runs publish only from the default branch, and the strict amd64 and arm64 scans still block publishing on any fixable HIGH or CRITICAL finding, except for the temporary, expiring arm64 exception for `busybox` and `sqlite-libs` findings described under **Publish digest test**. Make the package public or add registry credentials in Portainer, and set `NANOMAIL_IMAGE=ghcr.io/<owner>/<repo>:latest` in the stack environment. On an architecture other than `linux/amd64` or `linux/arm64`, build the image on that host.

2. In Portainer, open **Stacks → Add stack**:
   - For **Git repository**, select the repository and branch and keep **Compose path** as `docker-compose.yml`.
   - Alternatively, use **Web editor** or **Upload** with `docker-compose.yml`.
   - Use a **Docker Standalone** environment. Docker Swarm does not support `device_cgroup_rules`. An administrator must deploy the stack because it adds `SYS_ADMIN`, `apparmor=unconfined` and loop device rules.

3. Set the environment variables. Copy `.env.example` to a local file, edit it, and use **Load variables from .env file** in Portainer, or enter the variables one by one. Set at least `MAIL_DOMAIN`, `MAIL_HOSTNAME`, `ORIGIN` (the public HTTPS URL), `SESSION_SECRET`, and the Forgejo OAuth values. Portainer does not read an ignored `.env` file from Git. Set `NANOMAIL_IMAGE` when you use a registry image. For the optional Cloudflare Tunnel, set `CLOUDFLARE_TUNNEL_TOKEN` and run a `cloudflared` container on the same Docker network; set the tunnel's public hostname service to `http://<NANOMAIL_CONTAINER_NAME>:3000`. See **HTTPS for the webmail**.

4. Deploy the stack. Portainer shows the container health, logs and console. The webmail port is bound to `127.0.0.1:3000` by default and is not reachable from other hosts. Use the public HTTPS URL at `ORIGIN` (see **HTTPS for the webmail**). Do not publish port 3000 on a public interface. To change a host port, set `NANOMAIL_PUBLISH_SMTP`, `NANOMAIL_PUBLISH_HTTP`, `NANOMAIL_PUBLISH_SMTPS`, `NANOMAIL_PUBLISH_SUBMISSION` or `NANOMAIL_PUBLISH_WEBMAIL` to another mapping, for example `NANOMAIL_PUBLISH_WEBMAIL=127.0.0.1:3000:3000`.

Notes:

- The host kernel must support loop devices (`modprobe loop` if needed).
- To update a locally built image, run `docker build -t nanomail:local .` on the Docker host and redeploy the stack in Portainer. Turn off **Re-pull image** for a local-only image. For a registry image, enable **Re-pull image** during stack updates.
- Keep the stack volumes when you remove or recreate the stack. They hold mail, DKIM keys, certificates, Redis data and sender maps.
- From the Portainer console or Docker host, back up and restore with `docker exec -i nanomail /usr/local/bin/backup-restore.sh backup - > nanomail-backup.tar.gz` and `docker exec -i nanomail /usr/local/bin/backup-restore.sh restore - < nanomail-backup.tar.gz`. Replace `nanomail` if you changed `NANOMAIL_CONTAINER_NAME`.
- Local `docker compose` commands in this README still use the build override from the repository root.

## Forgejo mailbox provisioning

The optional `forgejo-sync` service (run by supervisord) makes mailboxes follow Forgejo users. It polls the Forgejo admin API (`GET <FORGEJO_URL>/api/v1/admin/users`) and creates a mailbox for each active Forgejo user.

### Setup

Create an access token while signed in to Forgejo as a site administrator (**Settings → Applications → Access Tokens**, or **Manage Access Tokens** in newer versions) and select the `read:admin` scope. Set the values in `.env`:

```dotenv
FORGEJO_URL=https://git.example.com
FORGEJO_ADMIN_TOKEN=replace-with-admin-token
# Optional: seconds between sync runs (default 300)
FORGEJO_SYNC_INTERVAL=300
```

`FORGEJO_URL` is shared with webmail OAuth. Provisioning is disabled when `FORGEJO_ADMIN_TOKEN` is empty, so a manual setup with only `MAIL_USERS` continues to work. The token owner must be a Forgejo site administrator. Set `FORGEJO_SYNC_ENABLED=false` to disable provisioning even when a token is set.

### Mailbox names and behavior

- For a new active Forgejo user, the preferred mailbox name comes from the email prefix when the email uses `MAIL_DOMAIN`, otherwise from the login, lowercased. The result must match `^[a-z0-9][a-z0-9._-]{0,63}$`. Names reserved by `MAIL_USERS`, names of existing mailboxes or vusers entries, and names already mapped to another Forgejo user are refused and logged. If two active Forgejo users map to the same new name, both users are skipped and the collision is logged.
- Mailbox ownership is stored by stable Forgejo user ID in `/var/lib/mailserver/forgejo-mailboxes.json` (override with `FORGEJO_MAILBOX_MAP`). A mapped user keeps the same mailbox after login or email changes. Inactive or deleted users keep their ownership entry and Maildir, so their mail returns when enabled again and another Forgejo user cannot claim it. Existing mailboxes without an owner entry are treated as reserved and are not assigned automatically.
- Only active users are provisioned: users with `active: false`, `is_active: false` or `prohibit_login: true` are skipped. Deleted, disabled and login-prohibited Forgejo users are removed from `/etc/smtpd/vusers`, so new SMTP delivery and webmail sessions stop working for them. Their Maildir folder stays on disk, so their mail returns if the account is enabled again.
- On each run, all Forgejo pages are fetched before any change is applied. If the API request fails (network error, HTTP error, bad token), the previous `/etc/smtpd/vusers` and mailboxes remain unchanged and the service tries again at the next interval.
- Missing Maildir folders (inbox, `.Sent`, `.Junk`, each with `tmp`, `new`, `cur`) are created and owned by `vmail:vmail`. `/etc/smtpd/vusers` is written atomically with mode `644` and contains the active Forgejo mailboxes plus the static `MAIL_USERS` list.
- When the mailbox list changes, the service reloads OpenSMTPD with `smtpctl update table vusers` (no SMTP restart). If that fails, it falls back to `supervisorctl restart smtpd`. A failed reload is retried on the next sync.
- `MAIL_USERS` (default `postmaster`) lists additional static mailboxes that are always provisioned, such as a postmaster account that is not in Forgejo. Static names are reserved and cannot be claimed by Forgejo users. Do not list a Forgejo user in `MAIL_USERS` if their mailbox should follow their Forgejo status, because static entries stay active when the Forgejo user is disabled or removed.
- The webmail accepts a Forgejo sign-in only when the Forgejo user ID has an owner-map entry, the mapped local part is not reserved by `MAIL_USERS`, it is listed in `/etc/smtpd/vusers`, and its Maildir folder exists. Login and email choices do not grant access to a different mailbox. Otherwise `/auth/callback` redirects to `/login?error=no_mailbox` without setting a session cookie. Existing sessions are also rejected after the mailbox is removed or its folder disappears.
- To keep mailboxes created by an older version, seed the owner map before the first sync. Use the Forgejo numeric user ID as the key and the existing local part as the value, for example `{"version":1,"owners":{"1":"alice"}}` in `/var/lib/mailserver/forgejo-mailboxes.json`. Run `node /usr/local/bin/forgejo-sync.mjs --once` in the container to apply it. An existing mailbox without an owner entry stays reserved and is removed from active `/etc/smtpd/vusers` entries until mapped.

Check the service log:

```bash
docker compose logs -f mailserver | grep forgejo-sync
```

To run one sync by hand inside the container:

```bash
docker compose exec mailserver node /usr/local/bin/forgejo-sync.mjs --once
```

## Ports

| Port | Service |
| --- | --- |
| 25 | SMTP inbound (MX), filtered by RSPAMD |
| 80 | HTTP-01 challenge for automatic TLS certificates (enabled by default) |
| 587 | SMTP submission, STARTTLS required, password auth |
| 465 | SMTPS submission, password auth |
| 3000 | Svelte webmail UI, published on host `127.0.0.1` only by default; use HTTPS tunnel or proxy |

Port 10025 (loopback only) is the internal relay the webmail uses to send mail through OpenSMTPD.

## Automatic TLS certificates (ACME)

The container issues and renews a trusted Let's Encrypt certificate for `MAIL_HOSTNAME` with `acme.sh` (Alpine package) using the ACME HTTP-01 challenge. Automatic issuance and renewal is **enabled by default**, so a fresh container does not stay on a self-signed certificate. On first start, the entrypoint creates a temporary self-signed certificate so OpenSMTPD can start immediately. The `tls-acme` service then replaces it with the ACME certificate.

Existing certificates take precedence. If `/etc/smtpd/tls/fullchain.pem` and `/etc/smtpd/tls/key.pem` already exist and were not generated by the entrypoint or installed by ACME (for example, mounted certificates), the entrypoint keeps them and `tls-acme` does not replace them. Set `ACME_ENABLED=false` to turn automatic certificates off.

### Requirements

- `MAIL_HOSTNAME` must be a public DNS name whose `A` and/or `AAAA` record points to this server. If you publish an `AAAA` record, port 80 must be reachable over IPv6 too.
- The host must accept TCP connections on port 80 from the internet. `docker-compose.yml` publishes `80:80` for the challenge. Stop any other web server on host port 80, or use mounted certificates instead. If you disable ACME or use mounted certificates, you can remove the `80:80` mapping.
- An email address for the ACME account is optional. If you set one, Let's Encrypt can send expiry notices.

### Configure automatic certificates

1. Set your real `MAIL_DOMAIN` and `MAIL_HOSTNAME` in `.env` (for example `MAIL_DOMAIN=example.com` and `MAIL_HOSTNAME=mail.example.com`).
2. The defaults in `.env.example` enable ACME. Adjust the values if needed:

```dotenv
ACME_ENABLED=true
ACME_EMAIL=admin@example.com
# Optional: Let's Encrypt production is the default
ACME_SERVER=letsencrypt
# Optional: seconds between renewal checks (default 43200 = 12 hours, minimum 60)
ACME_CHECK_INTERVAL=43200
```

`ACME_SERVER` accepts `letsencrypt` (default), `letsencrypt_test` (Let's Encrypt staging), or a full ACME directory URL. `ACME_ENABLED` defaults to `true` even when the variable is not set.

3. Start or restart the stack:

```bash
docker compose up -d --build
```

On start the entrypoint keeps any existing certificate that is mounted or managed, or creates the temporary self-signed fallback so OpenSMTPD can start immediately. For the fallback, the `tls-acme` service registers the ACME account, requests a certificate with the HTTP-01 standalone challenge on port 80, installs `/etc/smtpd/tls/fullchain.pem` and `/etc/smtpd/tls/key.pem`, and restarts OpenSMTPD. If issuance fails (DNS not ready, port 80 blocked, rate limit), the fallback stays active and the service retries every 5 minutes (or `ACME_CHECK_INTERVAL` if that is shorter).

4. Watch the log:

```bash
docker compose logs -f mailserver | grep tls-acme
```

5. Check the installed certificate:

```bash
docker compose exec mailserver openssl x509 -in /etc/smtpd/tls/fullchain.pem -noout -issuer -subject -dates
openssl s_client -connect mail.example.com:465 -servername mail.example.com </dev/null 2>/dev/null | openssl x509 -noout -issuer -dates
```

With `ACME_SERVER=letsencrypt` the issuer is Let's Encrypt. A staging certificate has a test issuer and is not trusted by clients.

### Renewal

`tls-acme` runs under supervisord and checks for renewal every `ACME_CHECK_INTERVAL` seconds (default 12 hours). When the certificate is due, `acme.sh --cron` renews it, copies the new certificate and key into `/etc/smtpd/tls`, fixes the key permissions, and runs the `tls-acme.sh reload` hook. The hook validates the certificate/key pair and restarts OpenSMTPD with `supervisorctl restart smtpd`, because OpenSMTPD has no live certificate reload. The restart causes a short connection interruption.

State is kept in two Docker volumes: `acmedata` (`/var/lib/acme`, root-only) holds the `acme.sh` account and certificate state, and `certs` (`/etc/smtpd/tls`) holds the deployed files. Keep both volumes across container upgrades. If `acmedata` is lost, a new account and certificate are created; Let's Encrypt rate limits apply.

To test with Let's Encrypt staging, set `ACME_SERVER=letsencrypt_test` and restart the container. Staging certificates are not trusted, so clients will warn while one is installed. After the test, set `ACME_SERVER=letsencrypt` and restart again. The service sees that the saved server changed, replaces the staging certificate once with a production certificate, and keeps the new server for renewals.

To use manual or mounted certificates, set `ACME_ENABLED=false`, place your certificate chain at `/etc/smtpd/tls/fullchain.pem` and private key at `/etc/smtpd/tls/key.pem` (for example over the `certs` volume), and restart the container. The entrypoint keeps existing files and fixes key permissions when the files are writable. Even with ACME enabled, a certificate that NanoMail did not generate or install is kept and is not overwritten; remove both files and restart to let ACME take over again. This includes an unmarked self-signed certificate left in the `certs` volume by an older NanoMail version: remove `/etc/smtpd/tls/fullchain.pem` and `/etc/smtpd/tls/key.pem` once and restart, and the entrypoint will create a fresh fallback that ACME replaces. To return to the self-signed fallback, disable ACME, remove both files and restart the container.

## Cloudflare DNS automation

The container can manage the DNS records for `nano-cloud.cc` through the Cloudflare API. The `cloudflare-dns` service runs on start and then every `CLOUDFLARE_DNS_INTERVAL` seconds (default 300). It is enabled when `CLOUDFLARE_API_TOKEN` is set and leaves the stack unchanged when the token is empty.

It creates or updates these records in the Cloudflare zone for `MAIL_DOMAIN`:

| Name | Type | Value |
| --- | --- | --- |
| `MAIL_HOSTNAME` (default `mail.nano-cloud.cc`) | A | detected server public IPv4 address |
| `MAIL_HOSTNAME` | AAAA (optional) | `CLOUDFLARE_PUBLIC_IPV6` when set |
| `nano-cloud.cc` | MX | `10 mail.nano-cloud.cc` |
| `nano-cloud.cc` | TXT | `v=spf1 mx -all` |
| `mail._domainkey.nano-cloud.cc` | TXT | DKIM value from `/var/lib/rspamd/dkim/dkim-value.txt` |
| `_dmarc.nano-cloud.cc` | TXT | `v=DMARC1; p=quarantine; rua=mailto:postmaster@nano-cloud.cc` |

The DKIM value is read after the entrypoint creates the key, so the published record matches the container key. Existing records with the same type and name are updated, matching SPF/DKIM/DMARC TXT records are updated, and unrelated TXT records are kept. The mail hostname `A`/`AAAA` records stay DNS-only (`proxied: false`) so SMTP traffic and the ACME HTTP-01 challenge reach the server directly.

### Setup

1. Add `nano-cloud.cc` as a zone in Cloudflare and set its nameservers at your domain registrar.
2. In Cloudflare, create an API token at **My Profile → API Tokens → Create Token**. Use the **Edit zone DNS** template, or a custom token with `Zone:Read` and `Zone:DNS:Edit` for the zone `nano-cloud.cc`.
3. Put the token in `.env` (or in the Portainer stack environment):

```dotenv
MAIL_DOMAIN=nano-cloud.cc
MAIL_HOSTNAME=mail.nano-cloud.cc
ORIGIN=https://webmail.nano-cloud.cc
CLOUDFLARE_API_TOKEN=replace-with-cloudflare-api-token
```

4. Start or restart the stack: `docker compose up -d --build`. The container detects the server public IPv4 address with Cloudflare's trace endpoint (or `api.ipify.org` as a fallback) and creates the records.
5. Serve the webmail over HTTPS at `ORIGIN` (default `https://webmail.nano-cloud.cc`) and make sure the Forgejo OAuth redirect URI is `https://webmail.nano-cloud.cc/auth/callback` (see **HTTPS for the webmail**). Open TCP ports 25, 80, 465 and 587 on the host firewall and NAT. Port 80 is needed for ACME HTTP-01. Do not open port 3000; it binds to `127.0.0.1` only by default.
6. Check the sync log:

```bash
docker compose logs -f mailserver | grep cloudflare-dns
```

To run one sync by hand:

```bash
./scripts/cloudflare-dns.sh
# or inside the container
docker compose exec mailserver node /usr/local/bin/cloudflare-dns.mjs --once
```

### Options and notes

- `CLOUDFLARE_PUBLIC_IP` overrides the detected public IPv4 address. Set it when auto-detection returns the wrong address.
- `CLOUDFLARE_PUBLIC_IPV6` publishes an `AAAA` record. Set it only if the server accepts IPv6 connections on port 80 and the SMTP ports.
- `CLOUDFLARE_DMARC_POLICY` accepts `none`, `quarantine` (default) or `reject`. Start with `none` while you check DMARC reports, then tighten it.
- `CLOUDFLARE_ZONE_ID` skips the zone lookup. `CLOUDFLARE_TTL` sets the record TTL in seconds, or `1` for automatic (default 300).
- `CLOUDFLARE_DNS_ENABLED=false` keeps the token in `.env` but stops DNS changes.
- Cloudflare DNS cannot set reverse DNS (`PTR`). Set the `PTR` record for the server IP to `mail.nano-cloud.cc` at your hosting provider.
- Keep `mail.nano-cloud.cc` **DNS-only** (proxy off). Cloudflare's HTTP proxy does not forward SMTP, and a proxied record breaks the ACME HTTP-01 challenge on port 80. Use a separate HTTPS hostname such as `webmail.nano-cloud.cc` for the webmail Cloudflare Tunnel or reverse proxy; see **HTTPS for the webmail**.

## HTTPS for the webmail

Serve the webmail over HTTPS so users do not send passwords or session cookies over plain HTTP. The SvelteKit app listens on port 3000 inside the `mailserver` container. Compose publishes this port on the host loopback address only by default (`NANOMAIL_PUBLISH_WEBMAIL=127.0.0.1:3000:3000`). Do not change the default to `3000:3000`, and do not open TCP port 3000 on the host firewall or router. If you need to change the mapping, keep the host address as `127.0.0.1`.

Set `ORIGIN` to the public HTTPS URL of the webmail. It must match the Forgejo OAuth2 redirect URI `<ORIGIN>/auth/callback`. When `ORIGIN` starts with `https://`, NanoMail marks the session and OAuth cookies as `Secure`. The default in `.env.example` is `https://webmail.nano-cloud.cc`.

### Option 1: Cloudflare Tunnel (included Compose service)

The stack includes an optional `cloudflared` service in the `cloudflare-tunnel` profile. It opens an outbound connection to Cloudflare, so no inbound webmail port is needed. Cloudflare terminates HTTPS and sends requests to `http://mailserver:3000` over the Compose network.

1. In Cloudflare Zero Trust, open **Networks → Tunnels → Create a tunnel**, select **Cloudflared**, and give it a name such as `nanomail-webmail`.
2. Add a public hostname:
   - Subdomain: `webmail`
   - Domain: `nano-cloud.cc` (or your domain)
   - Service: `HTTP`
   - URL: `mailserver:3000`

   Use a separate hostname such as `webmail.nano-cloud.cc`. Keep `mail.nano-cloud.cc` unchanged and DNS-only for SMTP and ACME.
3. Copy the tunnel token into `.env`:

```dotenv
ORIGIN=https://webmail.nano-cloud.cc
CLOUDFLARE_TUNNEL_TOKEN=replace-with-tunnel-token
```

4. Start the stack with the tunnel profile:

```bash
docker compose --profile cloudflare-tunnel up -d --build
```

5. Set the Forgejo OAuth2 application redirect URI to `https://webmail.nano-cloud.cc/auth/callback`.
6. Open `https://webmail.nano-cloud.cc/login` and check that the browser shows a valid HTTPS certificate. Check the tunnel log with:

```bash
docker compose logs -f cloudflared
```

### Option 2: TLS reverse proxy

You can also terminate HTTPS with a reverse proxy and forward to the webmail. The reverse proxy must forward to `http://127.0.0.1:3000` when it runs on the Docker host, or to `http://mailserver:3000` when it runs on the same Compose network. Keep `NANOMAIL_PUBLISH_WEBMAIL=127.0.0.1:3000:3000`; do not expose port 3000 directly.

Set `ORIGIN` and the Forgejo OAuth redirect URI to the proxy URL, for example:

```dotenv
ORIGIN=https://webmail.example.com
```

Forgejo redirect URI: `https://webmail.example.com/auth/callback`.

The proxy needs a trusted certificate for its hostname and must listen on port 443. If it runs on the same host as the mail container, do not let it conflict with the mail container's port 80 ACME challenge; use a separate proxy host, a DNS-01 certificate, or a different certificate workflow. Example nginx configuration:

```nginx
server {
    listen 443 ssl;
    server_name webmail.example.com;
    ssl_certificate /etc/letsencrypt/live/webmail.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/webmail.example.com/privkey.pem;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```

## Mail storage (5 GB)

On first start the entrypoint creates `/var/lib/mailserver/mail.img` with size `MAIL_STORAGE_SIZE` (default `5G`), formats it as ext4 and mounts it at `/var/mail`. The image lives on the `mailstore` Docker volume, so mail survives restarts. The filesystem cannot grow past 5 GB. The webmail sidebar shows used and total space.

When free space is low, the webmail sidebar shows a warning and the `storage-watch` service writes a warning to the container logs. By default it warns when free space is at or below 10% (`MAIL_LOW_SPACE_PERCENT=10`, about 500 MB on a 5 GB image) and checks every 5 minutes (`MAIL_SPACE_CHECK_INTERVAL=300`). Low space does not mark the container unhealthy.

Mail is stored in Maildir format:

```
/var/mail/vmail/<user>/{tmp,new,cur}         Inbox
/var/mail/vmail/<user>/.Junk/{tmp,new,cur}   Junk (RSPAMD-flagged spam)
/var/mail/vmail/<user>/.Sent/{tmp,new,cur}   Sent
```

## Backup and restore

The backup script saves these data sets in one gzip-compressed tar archive:

- the mail filesystem (`/var/mail/vmail`), with all mailboxes and folders;
- the DKIM keys and DNS record files (`/var/lib/rspamd/dkim`);
- the sender maps (`/var/lib/rspamd-maps`, including the user lists from the webmail);
- the Forgejo mailbox owner map (`/var/lib/mailserver/forgejo-mailboxes.json`, or `FORGEJO_MAILBOX_MAP` when set), when the file exists.

Redis data (greylist state and Bayes training), TLS certificates, SMTP credentials and configuration are not in the archive. The archive contains private keys and mail, so keep it private and store it in a safe place.

Rebuild or start the stack first so the container has the current image and script. Back up while the stack is running:

```bash
# Creates nanomail-backup-<timestamp>.tar.gz in the current directory
./scripts/backup-restore.sh backup

# Writes to a chosen file
./scripts/backup-restore.sh backup /path/to/nanomail-backup.tar.gz

# Streams the archive to stdout
./scripts/backup-restore.sh backup - > nanomail-backup.tar.gz
```

Restore from an archive:

```bash
./scripts/backup-restore.sh restore /path/to/nanomail-backup.tar.gz

# Read from stdin
./scripts/backup-restore.sh restore - < nanomail-backup.tar.gz
```

The restore command accepts a file or reads an archive from stdin. It checks the archive paths and file types first and rejects symlinks, hard links and special files. `validate` checks an archive without changing data and reads stdin once:

```bash
docker compose exec -T mailserver /usr/local/bin/backup-restore.sh validate - < nanomail-backup.tar.gz
```

It extracts into a private staging directory, prepares the restored data on each target filesystem, then stops OpenSMTPD, webmail, Forgejo sync, RSPAMD and the map updater only after preparation succeeds. It swaps in the restored mail files, DKIM keys, sender maps and mailbox owner map while keeping the previous data aside. If any swap step fails, it restores the previous data and starts the services again. After a successful swap, it removes the old backups, restores owners and permissions, and starts the services. Restore overwrites the current mail files, DKIM keys, sender maps and, when the archive contains it, the mailbox owner map. Older archives without a mailbox owner map leave the current owner map unchanged. If validation, extraction or preparation fails, the current data stays unchanged. To restore only mail, or only one of the other data sets, extract the archive manually with `tar` from the repository root; the archive stores paths relative to `/` (for example `var/mail/vmail/<user>/...`).

The script is also installed in the container as `/usr/local/bin/backup-restore.sh`. `docker compose exec mailserver /usr/local/bin/backup-restore.sh --help` shows the options for container-local use.

## OpenSMTPD

- Virtual domains come from `MAIL_DOMAIN`; virtual users come from `MAIL_USERS` and active Forgejo users provisioned by `forgejo-sync` (`/etc/smtpd/vusers`).
- Inbound mail for `user@MAIL_DOMAIN` is delivered to `/var/mail/vmail/<user>` as user `vmail`.
- The inbound action uses OpenSMTPD's `junk` argument (`maildir "..." junk`). Messages with an `X-Spam: yes` header go to `/var/mail/vmail/<user>/.Junk` instead of the inbox.
- Port 587/465 authenticate against `/etc/smtpd/creds`, generated from `SMTP_AUTH_USERS` (`address:password,...`) with SHA-512 crypt hashes.
- TLS uses `/etc/smtpd/tls/fullchain.pem` and `key.pem`. Automatic ACME issuance is enabled by default and replaces the temporary self-signed fallback; see **Automatic TLS certificates (ACME)**. Mounted or existing certificates in `/etc/smtpd/tls` take precedence and are kept unchanged. Set `ACME_ENABLED=false` to disable automatic issuance.
- The inbound RSPAMD filter is attached to the port 25 listener: `filter "rspamd" proc-exec "/usr/lib/opensmtpd/filter-rspamd"`. Ports 587, 465 and the webmail relay 10025 use `rspamd-outgoing` for DKIM signing only (see **DKIM signing and DNS records**).

## RSPAMD

Configuration lives in `docker/rspamd/local.d/` and is copied to `/etc/rspamd/local.d/`.

- **Greylisting** (`greylist.conf`): enabled, stored in local Redis (`127.0.0.1:6379`). Records expire automatically after 24 hours; new senders are asked to retry after 5 minutes.
- **RBL / DNS blocklists** (`rbl.conf`, `rbl_group.conf`): RSPAMD's built-in RBL set (Spamhaus, Mailspike, ...) stays active. Extra blocklists `bl.spamcop.net` and `b.barracudacentral.org` are added with score `+2.5` each. RSPAMD's own RBL/SURBL maps from `maps.rspamd.com` refresh over HTTP automatically.
- **Blacklist / whitelist** (`multimap.conf`): sender-domain maps at `/var/lib/rspamd-maps/blacklist.map` and `whitelist.map`. A blacklisted sender domain adds score `+8`, a whitelisted one `-8`.
- **Sender lists from the webmail** (`multimap.conf`): the **Sender** menu in the message view adds the sender address to one of three maps in `/var/lib/rspamd-maps/user/` (on the `rspamdmaps` volume, which is mounted outside RSPAMD's state directory). This directory is owned by `vmail` and group `rspamd` (mode `2750`), so the webmail can update these files and RSPAMD can read them. Each map holds entries in the form `<mailbox-address>|<sender-address>`, one per line. RSPAMD matches the SMTP recipient and the `From` header. The lists apply per mailbox: each user sees and changes only entries for their own mailbox, and other mailboxes are not affected:
  - `user-blacklist.map`: adds score `+8`. The message gets `X-Spam: yes` and goes to Junk.
  - `user-greylist.map`: adds score `4.5`. This reaches the greylist action threshold (4) and stays below the add-header threshold (6), so the greylist module delays the first contact and accepts the message when the sender retries. Other spam checks can still push the score to Junk or reject.
  - `user-whitelist.map`: subtracts score `8`, like the domain whitelist. All spam checks still run, so a spoofed sender address cannot skip them, and strong spam signals can still send the message to Junk or reject it.
  - An address is on only one list at a time. The webmail rewrites the map files atomically and RSPAMD reloads them when they change.
  - RSPAMD scores each message once. When one message has several recipients and one matches an entry, that list's score applies once to the whole message.
  - At startup, the entrypoint migrates legacy map lines that contain only a sender address. It adds that sender for every existing mailbox (`mailbox@MAIL_DOMAIN|sender`), saves the old map as `<map>.pre-mailbox-migration.bak`, and replaces the map atomically. If no mailbox exists yet, it keeps the legacy lines and tries again on the next start.
- **Bayes learning**: the default RSPAMD `bayes` classifier uses the local Redis on the `rspamddb` volume. In the message view, **Report spam** in Inbox trains the raw message as spam and moves it to `.Junk`; **Not spam** in Junk trains it as ham and moves it to Inbox. The webmail sends the raw Maildir message to RSPAMD's loopback controller (`/learnspam` or `/learnham` on `127.0.0.1:11334`) with `Learn-Type: bulk`. If training fails, the message stays in its folder. A message already learned in the same class (HTTP 208) or skipped by RSPAMD for too few tokens (HTTP 204) is accepted, so the message still moves and a retry after a move error is safe. RSPAMD's default `min_learns = 200` starts Bayes scoring after at least 200 spam learns and 200 ham learns. **Move to Inbox** moves a message without training.
- **Automatic updates** (`rspamd-update.sh`): runs at start and every `RSPAMD_UPDATE_INTERVAL` seconds (default 6 hours). It downloads the URLs in `RSPAMD_BLACKLIST_URLS` and `RSPAMD_WHITELIST_URLS` (comma-separated, plain text, one domain per line), checks size, replaces the map atomically, and RSPAMD reloads the changed map. If a download fails, the previous map is kept.
- **Junk routing**: on inbound mail, RSPAMD's `add header` action (default score 6 to 15) makes `filter-rspamd` add `X-Spam: yes`. OpenSMTPD's `junk` delivery then files the message into the user's `.Junk` folder. Messages at or above the reject threshold (default 15) are rejected during SMTP and never reach the mailbox.
- **DKIM signing** (`dkim_signing.conf`, `settings.conf`): signs outgoing mail with selector `mail` and a 2048-bit RSA key. See the next section.
- RSPAMD logs go to the container console. The controller worker listens on `127.0.0.1:11334` only. See **Reading RSPAMD logs** below.

### Reading RSPAMD logs

RSPAMD logs to the container console, not to a file in the container. All service logs (RSPAMD, OpenSMTPD, Redis, the updater, the TLS manager, the Forgejo sync service and the webmail) go to the same Docker log stream.

```bash
docker compose logs -f mailserver
docker compose logs mailserver | grep rspamd_task_write_log | tail -20
docker compose logs mailserver | grep -E 'NANOMAIL_|DKIM_SIGNED' | tail -20
docker compose logs mailserver | grep -iE 'error|cannot|failed' | tail -20
```

`rspamd_task_write_log` prints one line for each checked message. Look at these fields:

- `ip` and `from`: the sender IP address and envelope sender.
- `(default: ... (action): [score/threshold] [symbols])`: the action and score. `no action` delivers to Inbox, `add header` adds `X-Spam: yes` and delivers to Junk, `soft reject` is the greylist `451` reply, and `reject` refuses the message during SMTP.
- Each symbol has its score in parentheses, for example `NANOMAIL_USER_BLACKLIST(8.00)`, `NANOMAIL_USER_GREYLIST(4.50)`, `NANOMAIL_USER_WHITELIST(-8.00)`, `NANOMAIL_RBL_SPAMCOP(2.50)` or `DKIM_SIGNED(0.00)`.
- `settings_id: outgoing` marks mail from the webmail or ports 587/465 (DKIM signing only).

Example line from a greylisted sender:

```
... rspamd_task_write_log: id: <...>, ip: 203.0.113.2, from: <grey@slow.example>, (default: F (soft reject): [8.50/15.00] [NANOMAIL_USER_GREYLIST(4.50){grey@slow.example;}, ..., GREYLIST(0.00){greylisted;...}])
```

Log lines also show startup errors, map reloads (`rspamd_map_file_read_callback`), DKIM key errors and Redis errors. To check the RSPAMD configuration inside the container:

```bash
docker compose exec mailserver rspamadm configtest
```

## Health check

The container health check (`HEALTHCHECK` in the `Dockerfile`) runs `wget -q -O /dev/null http://127.0.0.1:3000/healthz` every 30 seconds. This checks the webmail itself: if the webmail process is down, `wget` fails and the container becomes unhealthy. The `/healthz` endpoint in the webmail returns `200` with `{"status":"ok"}` when all checks pass, and `503` with the failed checks when one fails:

- webmail: `GET http://127.0.0.1:3000/login` returns `200` with the sign-in page.
- mail storage: the mail directory (`MAILDIR_ROOT`, default `/var/mail/vmail`) exists.
- Redis: `PING` on `127.0.0.1:6379` returns `PONG`.
- RSPAMD: `GET http://127.0.0.1:11334/ping` returns `pong`.
- OpenSMTPD: the local relay on `127.0.0.1:10025` answers with an SMTP `220` banner.

The first start has a 60-second grace period. Check the status with:

```bash
docker inspect --format '{{.State.Health.Status}}' nanomail
```

Or run the check by hand:

```bash
docker compose exec mailserver wget -qO- http://127.0.0.1:3000/healthz
```

To see the failed checks as JSON, call the published port from the host:

```bash
curl -s http://localhost:3000/healthz
```

## Smoke test

Run the smoke test on a host with Docker Engine and the Docker Compose v2 plugin. From the repository root:

```bash
./scripts/smoke-test.sh
```

By default, the script builds the image from the current checkout and starts the Compose stack as an isolated project. Set `NANOMAIL_SMOKE_IMAGE` to a local image name to test an existing image without building another one. Set `NANOMAIL_SMOKE_ARCH` to `amd64` or `arm64` together with `NANOMAIL_SMOKE_IMAGE` to fail if the image has a different architecture. CI runs the full smoke test on both prebuilt images: `nanomail:ci-amd64` on an amd64 runner and `nanomail:ci-arm64` on a native arm64 runner. The script uses a unique container, network and volumes. It does not read `.env` or touch a running Compose stack, and it binds the stack's ports to random loopback ports so fixed host ports are not needed. The host must support loop devices (`modprobe loop` if needed), like the normal Compose stack.

It waits for the container health endpoint, then runs the checks inside the `mailserver` container:

- The `/healthz` endpoint returns `200` with webmail, maildir, Redis, RSPAMD and OpenSMTPD all ok.
- A normal inbound message is delivered to Inbox without `X-Spam: yes` and is not in Junk.
- A blacklisted sender gets `X-Spam: yes` and is delivered to `.Junk`, not Inbox.
- Spam scores from the sender lists are correct: blacklist `+8`, whitelist `-8` and greylist `4.5`; a whitelisted sender stays in Inbox. Entries apply only to their mailbox and count once for a message with multiple matching recipients.
- Legacy sender list entries migrate to every mailbox, and each old map is saved as a backup.
- Greylisting delays the first contact from a new external sender and accepts the retry after the timeout.
- Mail sent through the internal relay gets a `DKIM-Signature` for `MAIL_DOMAIN` (selector `mail`, `rsa-sha256`), and the signature verifies against `dkim-value.txt`.
- The smoke test saves sample mail, backs up the real mail data and DKIM keys with `backup-restore.sh`, wipes the mail and DKIM directories, restores the backup, and confirms the sample mail and DKIM key come back with matching checksums and service-user read access. It also waits for the health endpoint to recover.

The test uses `MAIL_DOMAIN=example.com`, `MAIL_HOSTNAME=mail.example.com`, `MAIL_USERS=postmaster`, `MAIL_STORAGE_SIZE=256M` and `ACME_ENABLED=false`. It disables Cloudflare DNS automation so it never changes real DNS records. Override the domain, hostname, timeout (default `180` seconds) or mail filesystem size with `NANOMAIL_SMOKE_DOMAIN`, `NANOMAIL_SMOKE_HOSTNAME`, `NANOMAIL_SMOKE_TIMEOUT` or `NANOMAIL_SMOKE_STORAGE_SIZE`. Set `NANOMAIL_SMOKE_KEEP=1` to keep the Compose project, volumes and image for debugging. On failure, the script prints the last 100 container log lines and exits non-zero. When the run finishes, it removes the test stack and its volumes. It also removes the image when it built one. `./scripts/e2e-test.sh` is kept as an alias for the same script.

## Upgrade test

The upgrade test starts the previous image, adds sample mail and a sender-list entry, backs up the data with the new image's backup script, then starts the new image on the same Compose volumes. It uses the new image's script so an older previous image with an older backup script can still be tested. It checks that the backup archive is a valid gzip tar archive and contains the sample mail, checks health and mail access, restores the old backup on the new image, and checks that the restore removed data written after the upgrade.

Pull or build both images first, then run the script from the repository root:

```bash
NANOMAIL_PREVIOUS_IMAGE=ghcr.io/josephwade82-maker/nanomail:latest \
NANOMAIL_NEW_IMAGE=nanomail:local \
./scripts/upgrade-test.sh
```

The script uses an isolated Compose project with a 256 MB mail filesystem. It does not read `.env` or touch a running stack. Set `NANOMAIL_UPGRADE_KEEP=1` to keep the test stack and backup archive for debugging. Set `NANOMAIL_UPGRADE_ARCH=amd64` or `NANOMAIL_UPGRADE_ARCH=arm64` to fail if the previous image or the new image has a different architecture.

### Scheduled image checks

The **Scheduled image checks** workflow runs daily and supports manual runs. A build job builds fresh `linux/amd64` and `linux/arm64` images natively and passes them to the other jobs as artifacts. The scan job pulls both platforms of the published `:latest` image, scans them and the fresh `linux/amd64` image, and manages the scan issue. The upgrade job runs on native `linux/amd64` and `linux/arm64` runners. Each architecture pulls its published `:latest` image, starts it on the same Compose volumes as the fresh image for that architecture, checks health, and tests backup and restore. The two architectures run as separate matrix jobs, so a failure on one architecture does not hide the upgrade test result on the other. A separate watch job checks the Alpine aarch64 package index for the fixed `busybox` (`1.37.0-r24`), `busybox-binsh`, `ssl_client` and `sqlite-libs` (`3.49.2-r2`) packages. When Alpine has all of them, the watch job opens or updates the reminder issue `Remove Alpine arm64 package-building workaround` (until the workaround is removed) and checks the published arm64 image. If the image lacks the fixes or cannot be pulled, the watch job triggers CI on the default branch to rebuild and publish the image. No empty commit or push is needed. The arm64 scan stays strict for all findings except the temporary, time-limited `busybox` and `sqlite-libs` exception described under **Publish digest test**.

The workflow has one input, `test_scenario`, with these values:

| `test_scenario` | What the workflow does |
| --- | --- |
| `none` (default) | Pulls and scans the published `linux/amd64` and `linux/arm64` images, builds fresh `linux/amd64` and `linux/arm64` images, and runs the upgrade and restore test on both architectures. This is the normal run. |
| `open` | Uses synthetic scan findings and skips all image work. Creates the test issue if no open test issue exists. |
| `update` | Uses synthetic scan findings and skips all image work. Updates the open test issue with new synthetic findings. |
| `close` | Uses synthetic scan findings with no findings and skips all image work. Closes the open test issue. |

If a normal build, scan, Alpine watch or upgrade job fails, the workflow opens a separate issue titled `Scheduled image checks failed`, or updates the open issue with the new run link and failed job and step names. For example, a missing arm64 manifest makes the scan job and the arm64 upgrade job fail, so the workflow opens or updates this issue. When a later normal run succeeds, the workflow closes the open failure issue with a comment that links to the successful workflow run. The failure report skips synthetic `open`, `update` and `close` test runs, and these test runs do not close the failure issue.

The `open`, `update` and `close` modes do not touch the real scan issue. They use a separate issue titled `Scheduled image scan test issue`. Each run fails if the test issue is not in the expected state:

1. Run `open` when no open test issue exists. It creates the test issue with synthetic `linux/amd64` and `linux/arm64` findings.
2. Run `update` while the test issue is open. It replaces the body with new synthetic findings.
3. Run `close` while the test issue is open. It sees no findings and closes the test issue with a comment.

To run a test from the GitHub web interface, open **Actions → Scheduled image checks → Run workflow**, select the `main` branch, choose the `test_scenario` value, and click **Run workflow**.

To run a test with the GitHub CLI, use one of these commands from the repository root:

```bash
gh workflow run scheduled-image-checks.yml --ref main -f test_scenario=open
gh workflow run scheduled-image-checks.yml --ref main -f test_scenario=update
gh workflow run scheduled-image-checks.yml --ref main -f test_scenario=close
```

Run the commands in that order. Wait for each run to finish before you start the next one.

### Publish digest test

CI builds `linux/amd64` on an amd64 GitHub-hosted runner and `linux/arm64` on a native `ubuntu-24.04-arm` GitHub-hosted runner. It runs the full smoke test on both platform images, then merges the tested platform images into one multi-architecture archive before the publish steps.

Every publish run first tests the publish logic against a temporary local registry. The job starts a temporary registry on `localhost:5000` and pushes two temporary tags with `scripts/publish-image.sh`. The script checks that the buildx platform digests match the published platform digests and that both tags have the same registry digest. Only after this check passes does the job log in to GitHub Container Registry and push the real tags. The temporary registry and tags exist only during the job.

CI also tests the scan gate on every run. It builds a small `linux/arm64` test image with old BusyBox package records, runs the same strict Trivy settings on it, and fails the job if the scan does not fail on a fixable HIGH or CRITICAL finding. The arm64 scan uses `.github/trivyignore-arm64.yaml` only for the seven temporary `busybox` and `sqlite-libs` findings. Each entry has an `expired_at` date of `2027-01-31`. Trivy stops honoring an expired entry, so the strict arm64 scan gate returns by itself without a manual cleanup. The amd64 scan and the vulnerable arm64 gate test do not use an ignore file. A test checks that the arm64 scan settings stay strict, that the ignore file stays limited to these findings and has an expiry on every entry, and that publish steps stay behind the scans.

The CI workflow also has a `publish_test` input for manual runs. Enable `publish_test` to run only the local registry digest test without a real release. The CI job skips the GitHub Container Registry login and the real publish when `publish_test` is enabled. This works from any branch.

From the GitHub web interface, open **Actions → CI → Run workflow**, select the branch, enable `Test publish digest checks against a local registry`, and click **Run workflow**.

From the GitHub CLI, run:

```bash
gh workflow run ci.yml --ref main -f publish_test=true
```

### GHCR retention cleanup

The **GHCR retention cleanup** workflow runs every Sunday and supports manual runs. It lists the versions of the `nanomail` container package and keeps:

- the newest 10 package versions;
- every version with a non-commit tag, such as `latest` or a release tag.

It deletes older versions whose only tags are 40-character commit tags created by CI. GHCR deletes whole package versions, so a kept release version keeps all of its tags, including its commit tag. The workflow runs `scripts/ghcr-retention.sh` with the repository `GITHUB_TOKEN` and the `packages: write` permission.

To preview a manual cleanup without deleting anything, enable `dry_run`. The `keep_newest` input changes how many newest versions are kept.

```bash
gh workflow run ghcr-retention.yml --ref main -f dry_run=true -f keep_newest=10
```

## Integration tests

To test a running Compose stack, build and start the stack from the current checkout, then run the script from the repository root:

```bash
docker compose up -d --build
./scripts/integration-test.sh
```

The script runs inside the `mailserver` container and exits non-zero when a check fails. It runs the same checks as the smoke test: health endpoint, normal Inbox delivery, Junk routing, sender lists, legacy migration with backups, greylisting and DKIM signing.

The script uses the first local address in `/etc/smtpd/vusers` (or `NANOMAIL_TEST_RECIPIENT`) and cleans up its temporary sender-list entries, test messages and Redis greylist records when it finishes. It simulates an external sender IP through RSPAMD's `/checkv2` API for the greylisting check, because container network addresses are private and RSPAMD skips greylisting for local networks.

## DKIM signing and DNS records

Outgoing mail is signed by RSPAMD with DKIM:

- The webmail relay (port 10025) and authenticated submission (ports 587 and 465) use the `rspamd-outgoing` filter (`filter-rspamd -settings-id outgoing`). The `outgoing` profile in `local.d/settings.conf` runs only the DKIM group, so inbound spam checks do not apply to your own users.
- `local.d/dkim_signing.conf` signs with selector `mail`, RSA 2048-bit, `rsa-sha256` (relaxed/relaxed), using the `From` header domain.
- On first start the entrypoint creates `/var/lib/rspamd/dkim/<MAIL_DOMAIN>.mail.key` on the `dkimkeys` volume and writes the DNS record files next to it. Inbound mail is not signed.

### Publish the DKIM record

Show the generated record:

```bash
docker compose exec mailserver cat /var/lib/rspamd/dkim/dns-record.txt
```

It looks like this (the key is split into 255-character strings):

```
mail._domainkey.example.com. IN TXT "v=DKIM1; k=rsa; p=MIIBIjAN..." "1qOjRErt..."
```

Add a `TXT` record at `mail._domainkey.<MAIL_DOMAIN>` with that value. If your DNS panel wants one single value without quotes, use:

```bash
docker compose exec mailserver cat /var/lib/rspamd/dkim/dkim-value.txt
```

That prints `v=DKIM1; k=rsa; p=...` as one line.

### Other DNS records

Replace `example.com` with `MAIL_DOMAIN` and `mail.example.com` with `MAIL_HOSTNAME`.

| Name | Type | Value |
| --- | --- | --- |
| `example.com` | MX | `10 mail.example.com.` |
| `mail.example.com` | A / AAAA | server IPv4 / IPv6 address |
| `mail._domainkey.example.com` | TXT | DKIM record from above |
| `example.com` | TXT (SPF) | `v=spf1 mx -all` |
| `_dmarc.example.com` | TXT (DMARC) | `v=DMARC1; p=quarantine; rua=mailto:postmaster@example.com` |

Start DMARC with `p=none` while you check reports, then move to `p=quarantine` or `p=reject`. Set the reverse DNS (`PTR`) of the server IP to `mail.example.com`. For `nano-cloud.cc`, the **Cloudflare DNS automation** creates and updates these records automatically.

### Verify DKIM signing

1. Check that the container has the signing key:

```bash
docker compose exec mailserver ls -l /var/lib/rspamd/dkim/
```

This shows `<MAIL_DOMAIN>.mail.key`, `dkim-value.txt` and `dns-record.txt`.

2. Send a message from the webmail to a local mailbox you own, for example `postmaster@example.com`, or to an external mailbox.

3. Check the RSPAMD log for the signing symbol:

```bash
docker compose logs mailserver | grep DKIM_SIGNED | tail -5
```

You should see a line like this (with your address in `from`):

```
... from: <alice@example.com>, (default: F (no action): [0.00/100.00] [DKIM_SIGNED(0.00){example.com:s=mail;}]) ... settings_id: outgoing
```

If the line is missing, look for `cannot load dkim key` or `signing failure` in the logs. Check that `MAIL_DOMAIN` and the `From` domain match and that the key file exists.

4. For a local delivery, check that the delivered message has the header:

```bash
docker compose exec mailserver grep -ar -m1 '^DKIM-Signature:' /var/mail/vmail/postmaster/
```

Replace `postmaster` with the recipient mailbox name. The header contains `d=example.com; s=mail;` and `a=rsa-sha256`. The `.Sent` copy saved by the webmail does not have the signature, because the webmail saves it before RSPAMD signs the message. Check the copy in the recipient mailbox.

5. To check the signature end to end, send a message to an external mailbox you control. The receiving server shows the result in its headers, for example `Authentication-Results: ... dkim=pass header.d=example.com`. Also make sure the published DNS key matches the container key:

```bash
docker compose exec mailserver cat /var/lib/rspamd/dkim/dkim-value.txt
dig +short TXT mail._domainkey.example.com
```

If RSPAMD logs `DKIM_SIGNED` but the receiver reports `dkim=permerror` or `dkim=fail`, the DNS `TXT` record is missing, has a typo, or does not match `dkim-value.txt`.

### Key rotation

1. Remove the old key and record files:

```bash
docker compose exec mailserver rm -f /var/lib/rspamd/dkim/example.com.mail.key \
  /var/lib/rspamd/dkim/dkim-value.txt /var/lib/rspamd/dkim/dns-record.txt
```

2. Restart the container: `docker compose restart mailserver`. A new key and record are generated and logged.
3. Publish the new TXT record. Keep the old record until the new one is visible in DNS (wait for the record TTL), then remove the old one.

## Webmail (SvelteKit)

- `/login` shows the sign-in page with **Sign in with Forgejo**.
- `/auth/login` starts the OAuth2 authorization code flow with PKCE (state and verifier in short-lived HttpOnly cookies).
- `/auth/callback` exchanges the code at `<FORGEJO_URL>/login/oauth/access_token`, reads the user from `<FORGEJO_URL>/api/v1/user`, and sets a signed HttpOnly session cookie (HMAC-SHA256 with `SESSION_SECRET`, 7 days).
- `/auth/callback` resolves the mailbox for a Forgejo user from the stable Forgejo user ID in the mailbox owner map (`FORGEJO_MAILBOX_MAP`, default `/var/lib/mailserver/forgejo-mailboxes.json`). It does not derive the mailbox name from the Forgejo login or email address. The mapped mailbox name must be valid (`a-z0-9._-`, starting with a letter or digit, at most 64 characters), must not be reserved by `MAIL_USERS`, must be listed in `/etc/smtpd/vusers`, and must have an existing Maildir folder. Changing the Forgejo login or email keeps the same mailbox. Unmapped Forgejo users, or users whose mapped mailbox is reserved, invalid, not active, or missing its Maildir folder, get a "no mailbox" or sign-in failed message and cannot read or send mail. `/auth/callback` redirects them to `/login?error=no_mailbox` without setting a session cookie. Existing sessions stop working when the mailbox is removed from the active mailbox list, its folder is missing, or the Forgejo user ID no longer owns the mapped mailbox in the owner map. Pre-upgrade sessions without a Forgejo user ID are rejected, so users must sign in again.
- The webmail runs as the unprivileged `vmail` user with no extra groups. It can access the mail store and update only the three sender-list map files in `/var/lib/rspamd-maps/user/`. It reads the root-owned Forgejo mailbox owner map in `/var/lib/mailserver` but cannot write it. It has no access to `/var/lib/rspamd` (DKIM keys, RSPAMD state and other maps), `/run/rspamd`, TLS keys, SMTP credentials, ACME state or Redis data. At startup the entrypoint runs `assert-webmail-isolation.sh` as `vmail`. It refuses to start the container if `vmail` can read or write these protected paths, can write config directories, or cannot write its sender maps. Redis, RSPAMD and the map updater also run as unprivileged users. Only supervisord, OpenSMTPD, the TLS certificate service (`tls-acme`) and the Forgejo sync service (`forgejo-sync`) run as root, after the entrypoint removed all loop device nodes and dropped `SYS_ADMIN` and `MKNOD`. The TLS service runs as root so `acme.sh` can bind port 80, write `/etc/smtpd/tls` and restart OpenSMTPD; its state directory `/var/lib/acme` is root-only (mode 700). The Forgejo sync service runs as root to create Maildir folders, write `/etc/smtpd/vusers` and reload OpenSMTPD; it reads `FORGEJO_ADMIN_TOKEN` from its environment. All other services get empty Forgejo admin token variables, and `SMTP_AUTH_USERS` is removed from the environment after the hashed credentials table is written.
- `/inbox`, `/junk`, and `/sent` list Maildir messages; `/mail/<id>` shows a message (HTML in a sandboxed iframe, cleaned by an allowlist sanitizer), marks it read, and supports delete and attachment download; `/compose` sends mail through OpenSMTPD and saves a copy in `.Sent`. The **Junk** folder lists messages that RSPAMD flagged as spam, with a **Move to Inbox** button on each row to rescue a message without opening it. A message in Inbox has **Report spam**, which trains RSPAMD on the message and moves it to `.Junk`. A message in Junk has **Not spam** (trains RSPAMD and moves it to Inbox) and **Move to Inbox** (moves it without training). Moves keep the read and flagged state.
- `/lists` shows the **Blacklist**, **Greylist**, and **Whitelist** sender lists for your mailbox. Each mailbox has its own lists; changes do not affect other users. You can edit an address, move it to another list, or remove it without opening a message. The **Sender** menu in the message view adds the sender address to one of these lists, or removes it. The menu shows the current list for the sender in your mailbox. Changes apply to future mail from that address.
- The webmail bounds memory use with `WEBMAIL_MAX_MESSAGE_SIZE` (default `25M`), `WEBMAIL_MAX_ATTACHMENT_SIZE` (default `10M`), `WEBMAIL_MAX_PARTS` (default `200`) and `WEBMAIL_MAX_CONCURRENCY` (default `4`). Messages over the size limit or part limit are skipped in folder lists and return HTTP 413 on the message page or attachment download. Attachments over the attachment limit return HTTP 413. The MIME parser enforces the message size, part count and attachment size limits. It counts parts while it parses and decodes an attachment only when that attachment is downloaded. The concurrency limit caps how many messages and attachments are read or parsed at the same time.
- Storage usage in the sidebar comes from `statfs` on the mail filesystem.

### Local development

```bash
cd webmail
npm install
npm run dev
```

The browser tests build the webmail first and cover the production login page, OAuth redirect flow, inbox, compose form, sender lists, and mobile layout. The message viewer test also loads a local tracking server and checks that remote images stay blocked until **Show remote images** is clicked. Install Chromium once, then run them:

```bash
cd webmail
npx playwright install chromium
npm run test:browser
```

Environment variables for the webmail: `ORIGIN` (the public HTTPS URL; it must match the Forgejo OAuth redirect URI), `FORGEJO_URL`, `FORGEJO_CLIENT_ID`, `FORGEJO_CLIENT_SECRET`, `SESSION_SECRET`, `MAIL_DOMAIN`, `MAIL_USERS` (default `postmaster`; static names reserved from Forgejo mapping), `MAIL_VUSERS_FILE` (default `/etc/smtpd/vusers`, the OpenSMTPD mailbox table written by the entrypoint and `forgejo-sync`), `FORGEJO_MAILBOX_MAP` (default `/var/lib/mailserver/forgejo-mailboxes.json`, the owner map written by `forgejo-sync` and read by webmail OAuth), `MAILDIR_ROOT` (default `/var/mail/vmail`), `SMTP_HOST` (default `127.0.0.1`), `SMTP_PORT` (default `10025`), `MAIL_STORAGE_SIZE` (default `5G`), `MAIL_LOW_SPACE_PERCENT` (default `10`, the free-space warning threshold), `WEBMAIL_MAX_MESSAGE_SIZE` (default `25M`), `WEBMAIL_MAX_ATTACHMENT_SIZE` (default `10M`), `WEBMAIL_MAX_PARTS` (default `200`), `WEBMAIL_MAX_CONCURRENCY` (default `4`), `SENDER_LISTS_DIR` (default `/var/lib/rspamd-maps/user`, where the webmail writes `user-blacklist.map`, `user-greylist.map`, and `user-whitelist.map` with mailbox-scoped `mailbox|sender` entries), `RSPAMD_URL` (default `http://127.0.0.1:11334`, the RSPAMD controller used for spam and ham training). The `forgejo-sync` service also reads `FORGEJO_ADMIN_TOKEN` (optional), `FORGEJO_SYNC_INTERVAL` (default `300`), `FORGEJO_SYNC_ENABLED`, `FORGEJO_MAILBOX_MAP`, `MAILDIR_ROOT` and `MAIL_VUSERS_FILE`.

## DNS and production notes

- For `nano-cloud.cc`, the container can manage the Cloudflare records automatically; see **Cloudflare DNS automation**. Keep `mail.nano-cloud.cc` DNS-only (Cloudflare proxy off) so SMTP and ACME HTTP-01 work.
- For another DNS provider, or for manual records: point an `MX` record for `MAIL_DOMAIN` to `MAIL_HOSTNAME`, and an `A`/`AAAA` record for `MAIL_HOSTNAME` to the server.
- Set `PTR` (reverse DNS) for the server IP to `MAIL_HOSTNAME`.
- Publish `SPF`, `DKIM` and `DMARC` records for your domain. See **DKIM signing and DNS records** above.
- Open ports 25, 465, 587 and 80 for automatic SMTP TLS (ACME), which is enabled by default. Do not open port 3000; it binds to `127.0.0.1` by default. Serve the webmail over HTTPS with a Cloudflare Tunnel or TLS reverse proxy, and set `ORIGIN` and the Forgejo redirect URI to that HTTPS URL. See **HTTPS for the webmail**.
- Check the terms of each DNS blocklist before using it in production.
