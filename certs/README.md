# certs/

TLS material for route-manager's `ssl` blocks.

## ⚠️ The `origin.pem` / `origin.key` here are self-signed PLACEHOLDERS

They exist only so the HTTPS path can be tested locally (`curl -k ...`). They are
**not** valid for production behind Cloudflare: **Full (strict)** rejects a self-signed
certificate with **HTTP 526**.

### For production behind Cloudflare

Replace both files with a genuine **Cloudflare Origin Certificate**
(Dashboard → SSL/TLS → Origin Server → Create Certificate), in **PEM** format:

- `origin.pem` — the Origin Certificate
- `origin.key` — the Private Key (shown only once at creation)

Optionally, for **Authenticated Origin Pulls** (mTLS), also add Cloudflare's
origin-pull CA cert (e.g. `cf-origin-pull-ca.pem`) and reference it as `clientCA`.

See [../CLOUDFLARE.md](../CLOUDFLARE.md) for the full procedure.

> Everything in this folder except this README and `.gitignore` is excluded from
> version control. Never commit private keys.
