# Putting route-manager behind Cloudflare

Goal: requests to `abc.mydomain.com` and `bca.mydomain.com` hit Cloudflare, get
forwarded to your Windows machine, and route-manager terminates TLS and proxies
them to your local apps — `abc → 127.0.0.1:8081`, `bca → 127.0.0.1:5000`.

```
                           (public HTTPS, Cloudflare edge cert)
  Browser ───────────────▶  Cloudflare edge  ─────────────────────────┐
                                                                       │  Full (strict):
                                                                       │  HTTPS to your public IP:443,
                                                                       │  validated against the
                                                                       ▼  Cloudflare Origin Certificate
                                              ┌────────────────────────────────────┐
                                              │  Windows box (public IP), port 443   │
                                              │  route-manager (TLS termination)     │
                                              │   ├─ Host: abc.mydomain.com ─▶ 8081  │
                                              │   └─ Host: bca.mydomain.com ─▶ 5000  │
                                              └────────────────────────────────────┘
```

Two things about your setup, up front:

- **The "SSL files" you have are almost certainly a Cloudflare _Origin Certificate_**
 (from **SSL/TLS → Origin Server → Create Certificate**). That is a cert + private
 key that only Cloudflare trusts — exactly what the origin should present. It is
 **not** the edge certificate browsers see (Cloudflare manages that one; its key
 isn't downloadable). This guide assumes the Origin Certificate.
- **Exposing your Windows public IP directly is the "port-forward" model.** It works,
 but your IP is reachable from the whole internet. Cloudflare only protects the
 traffic that actually goes _through_ it, so you must additionally lock the origin
 to Cloudflare (Step 6) — or skip open ports entirely with **Cloudflare Tunnel**
 (see the alternative at the end, which is the more secure option).

> ⚠️ Publishing an internal service to the public internet is a security-sensitive
> change. Under your org's policy this typically needs InfoSec / Change-Management
> approval. Treat the steps below as the technical procedure, not authorization.

---

## Step 1 — DNS records (proxied)

In Cloudflare **DNS**, create an **A record per hostname**, both pointing at your
Windows public IP, both **Proxied** (orange cloud ☁️ — this is what makes traffic
flow through Cloudflare and use Cloudflare's SSL):

| Type | Name  | Content (IPv4)        | Proxy status |
| ---- | ----- | --------------------- | ------------ |
| A    | `abc` | `<your-public-ip>`    | Proxied      |
| A    | `bca` | `<your-public-ip>`    | Proxied      |

(If the cloud is grey/"DNS only", Cloudflare is bypassed and clients hit your IP
directly with no Cloudflare SSL — not what you want.)

## Step 2 — SSL/TLS mode = Full (strict)

Cloudflare **SSL/TLS → Overview → Configure → Custom** → **Full (strict)**.

- **Full (strict)** = Cloudflare connects to your origin over HTTPS **and** validates
 the origin certificate. A Cloudflare Origin Certificate passes this because
 Cloudflare trusts its own Origin CA. This is the recommended, most secure mode.
- Do **not** use **Flexible** — it makes the Cloudflare→origin leg plain HTTP, so
 traffic on your side of the connection is unencrypted (and causes redirect loops).
- Full (strict) requires your origin to actually **listen on HTTPS/443**, which is
 what route-manager now does.

## Step 3 — Install the Origin Certificate on the origin

> 🚨 **The `certs/origin.pem` / `certs/origin.key` in this repo are a self-signed
> _placeholder_** generated only to prove the HTTPS path works locally. Cloudflare
> **Full (strict)** rejects a self-signed cert with **HTTP 526** — you MUST replace
> them with a genuine Cloudflare Origin Certificate before going live. (Do **not**
> "fix" a 526 by dropping to Full non-strict — that disables origin validation.)

Save the two files Cloudflare gave you into the repo's `certs/` folder, overwriting
the placeholders:

```
d:\Projects\route-manager\certs\origin.pem   <- the certificate (PEM)
d:\Projects\route-manager\certs\origin.key   <- the private key  (PEM)
```

- **Choose PEM format** when creating the cert. route-manager is a Node.js server that
 reads PEM cert+key from disk (`tls.createSecureContext`) — do **not** use the
 Windows/IIS **PKCS#7 (.p7b)** option; that's for the Windows cert store, not Node.
- The certificate box in the dashboard → `certs/origin.pem`.
- The private key box (**shown only once** at creation — save it immediately) → `certs/origin.key`.
- Generate it for `mydomain.com` **and** `*.mydomain.com` so one cert covers both
 subdomains (that's the dashboard default). Origin CA certs can be valid up to 15
 years, and Cloudflare does **not** email expiry reminders — track it yourself.
- Keep `origin.key` secret and restrict its file ACLs (the included `certs/.gitignore`
 already excludes the contents from version control).

## Step 4 — Configure route-manager

Use [examples/cloudflare.json](examples/cloudflare.json) — it defines two HTTPS
server blocks on port 443, one per hostname, each proxying to a local app:

```jsonc
{
 "servers": [
   {
     "listen": 443,
     "serverName": "abc.mydomain.com",
     "ssl": { "cert": "certs/origin.pem", "key": "certs/origin.key" },
     "locations": [
       { "path": "/", "proxyPass": "http://127.0.0.1:8081", "proxyPreserveHost": true }
     ]
   },
   {
     "listen": 443,
     "serverName": "bca.mydomain.com",
     "ssl": { "cert": "certs/origin.pem", "key": "certs/origin.key" },
     "locations": [
       { "path": "/", "proxyPass": "http://127.0.0.1:5000", "proxyPreserveHost": true }
     ]
   }
 ]
}
```

Notes:
- Both blocks share the same wildcard origin cert. route-manager uses **SNI** to
 serve it and the **Host header** to route to the right backend.
- `proxyPreserveHost: true` forwards the original `Host` (`abc.mydomain.com`) to your
 app, so app-side routing / redirects / cookies see the real hostname. It also sets
 `X-Forwarded-For`, `X-Real-IP`, and `X-Forwarded-Proto: https` for you.
- Replace `mydomain.com` / ports with your real values.

## Step 5 — Open port 443 on Windows Firewall

Binding 443 needs **no admin on Windows** (unlike Linux), but the firewall must allow
inbound. In an **elevated** terminal:

```powershell
netsh advfirewall firewall add rule name="route-manager 443" dir=in action=allow protocol=TCP localport=443
```

## Step 6 — Run it

```bash
node src/server.js --config examples/cloudflare.json
# -> listening on https://0.0.0.0:443
```

Verify locally first (bypassing DNS/Cloudflare, ignoring the untrusted-by-browser
origin cert with -k):

```bash
curl -k --resolve abc.mydomain.com:443:127.0.0.1 https://abc.mydomain.com/
curl -k --resolve bca.mydomain.com:443:127.0.0.1 https://bca.mydomain.com/
```

Then from the internet: `https://abc.mydomain.com` and `https://bca.mydomain.com`.

---

## Step 7 — Lock the origin to Cloudflare (strongly recommended)

Because your public IP is exposed, anyone who discovers it can bypass Cloudflare and
hit `:443` directly. Two layers close that:

**a) Firewall allowlist — only Cloudflare IPs may reach 443.** Cloudflare publishes
its IP ranges at <https://www.cloudflare.com/ips/>. Restrict the inbound rule to
those ranges (replace the open rule from Step 5). Example shape (fill in the current
lists from that URL):

```powershell
netsh advfirewall firewall delete rule name="route-manager 443"
netsh advfirewall firewall add rule name="route-manager 443 (Cloudflare)" dir=in action=allow protocol=TCP localport=443 remoteip=173.245.48.0/20,103.21.244.0/22,<...all Cloudflare ranges...>
```

**b) Authenticated Origin Pulls (mTLS) — origin only accepts Cloudflare's client cert.**
Enable *Authenticated Origin Pulls* in Cloudflare (SSL/TLS → Origin Server), download
Cloudflare's origin-pull CA certificate, and point route-manager at it:

```jsonc
"ssl": {
 "cert": "certs/origin.pem",
 "key": "certs/origin.key",
 "clientCA": "certs/cloudflare-origin-pull-ca.pem",  // require Cloudflare's client cert
 "requireClientCert": true
}
```

With `clientCA` set, route-manager requests and verifies the client certificate on the
TLS handshake, so a direct-to-IP connection without Cloudflare's cert is rejected.

> Keep **`requireClientCert: true`**. If you set it to `false`, the server *requests*
> but does not *require* a valid client cert — direct non-Cloudflare traffic still gets
> through, defeating the purpose. Use **both** the IP allowlist (7a) and AOP (7b):
> the IP list alone is spoofable, and AOP alone still lets non-Cloudflare TCP reach the
> listener. (Cloudflare Tunnel avoids both by removing the public IP entirely.)

---

## Alternative (most secure): Cloudflare Tunnel — no open port at all

If you'd rather **not** expose your public IP or open any inbound port, use
`cloudflared`. It makes an **outbound-only** connection to Cloudflare, so there's no
port-forwarding, no firewall inbound rule, and no public IP needed — and you can drop
the DNS A records and the origin certificate entirely (Cloudflare terminates TLS and
tunnels to your local ports).

1. Install `cloudflared`, then `cloudflared tunnel login` and
  `cloudflared tunnel create route-manager`.
2. Map hostnames to local services in `config.yml`:

  ```yaml
  tunnel: <tunnel-id>
  credentials-file: C:\Users\<you>\.cloudflared\<tunnel-id>.json
  ingress:
    - hostname: abc.mydomain.com
      service: http://localhost:8081
    - hostname: bca.mydomain.com
      service: http://localhost:5000
    - service: http_status:404
  ```

3. Route DNS to the tunnel and run it:

  ```bash
  cloudflared tunnel route dns route-manager abc.mydomain.com
  cloudflared tunnel route dns route-manager bca.mydomain.com
  cloudflared tunnel run route-manager
  ```

With the tunnel, `cloudflared` itself does the hostname→port fan-out, so you don't
strictly need route-manager. Keep route-manager in front (point the tunnel at a single
route-manager port) only if you want its extra features — path routing, load
balancing across app instances, gzip, caching, basic auth, autoindex, etc.

---

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| **521 Web server is down** | Origin not listening on 443, or firewall blocks Cloudflare. Check `netstat -ano \| findstr :443` and the firewall rule. |
| **525 / 526 SSL handshake failed** | Origin cert/key wrong or not the Cloudflare Origin Cert; in Full (strict) the cert must be valid to Cloudflare. |
| **520 / redirect loop** | Usually SSL mode = Flexible. Switch to Full (strict). |
| **522 timeout** | Cloudflare can't reach the IP:443 (NAT/port-forward or ISP blocking inbound). |
| Backend gets wrong hostname | Set `proxyPreserveHost: true` (already in the sample). |
