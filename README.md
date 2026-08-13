# route-manager

An **nginx-like HTTP server** written in plain Node.js — **zero dependencies**.
It reads a JSON config and gives you the features you reach nginx for:

- **Virtual hosts** — route by `Host` header (`server_name`, incl. `*.example.com` wildcards)
- **Location routing** — `prefix`, `exact`, and `regex` matches with nginx-style precedence (exact → longest-prefix → regex)
- **Static file serving** — MIME types, directory index, autoindex, `root` **and** `alias` semantics
- **HTTP caching** — `ETag`, `Last-Modified`, conditional `304`, byte-range (`206`) requests
- **gzip** — on-the-fly compression for compressible types
- **Reverse proxy** — forward to a backend URL or a named **upstream** group
- **Load balancing** — `round-robin`, `random`, `ip-hash`, with passive health checks (eject after `maxFails`, retry after `failTimeout`)
- **Redirects & fixed responses** — `return { status, location, body }`
- **HTTP basic auth**, custom response headers, `client_max_body_size`
- **Graceful shutdown**, combined-format access logs

> Requires Node.js ≥ 18. No `npm install` needed.

## Quick start

```bash
# 1) (optional) start two demo backends so the /api proxy has something to talk to
npm run demo:upstream        # listens on :9001 and :9002

# 2) start the server
npm start                    # == node src/server.js --config config.json
# -> listening on http://0.0.0.0:8080
```

Then try:

```bash
curl http://localhost:8080/                 # static site (public/index.html)
curl http://localhost:8080/health           # -> "OK"  (return directive)
curl -i http://localhost:8080/old           # -> 301 redirect to /
curl http://localhost:8080/files/           # directory listing (autoindex)
curl http://localhost:8080/files/notes.txt  # a static file
curl http://localhost:8080/api/users        # reverse-proxied + load-balanced (A/B)
curl -u admin:changeme http://localhost:8080/admin/   # basic auth
```

## Configuration

`config.json` is the single source of truth. Top-level shape:

```jsonc
{
 "logLevel": "info",          // debug | info | warn | error
 "accessLog": true,
 "proxyTimeout": 30,          // seconds

 "upstreams": {
   "app_backend": {
     "strategy": "round-robin",     // round-robin | random | ip-hash
     "maxFails": 3,                 // failures before a backend is ejected
     "failTimeout": 10,             // seconds before a dead backend is retried
     "servers": [
       { "url": "http://127.0.0.1:9001", "weight": 1 },
       { "url": "http://127.0.0.1:9002" }
     ]
   }
 },

 "servers": [
   {
     "listen": 8080,
     "host": "0.0.0.0",
     "serverName": ["example.com", "*.example.com", "_"],  // "_" = catch-all
     "clientMaxBodySize": 10485760,                        // bytes
     "addHeaders": { "X-Powered-By": "route-manager" },
     "ssl": {                                              // omit for plain HTTP
       "cert": "certs/origin.pem",                         // PEM certificate
       "key": "certs/origin.key",                          // PEM private key
       "clientCA": "certs/cf-origin-pull-ca.pem",          // optional: mTLS (Authenticated Origin Pulls)
       "requireClientCert": true                           // reject clients without a valid cert
     },
     "locations": [ /* ... */ ]
   }
 ]
}
```

### HTTPS / TLS

Add an `ssl` block to a server to make its `listen` port HTTPS. route-manager reads
the PEM `cert`/`key` from disk and terminates TLS, selecting the certificate by **SNI**
when multiple TLS server blocks share a port. Setting `clientCA` turns on mutual TLS
(client-certificate verification) — used for Cloudflare **Authenticated Origin Pulls**.

To run behind **Cloudflare** (present a Cloudflare Origin Certificate and route
`abc.mydomain.com → :8081`, `bca.mydomain.com → :5000`), see **[CLOUDFLARE.md](CLOUDFLARE.md)**
and the ready-made [examples/cloudflare.json](examples/cloudflare.json).

### Location options

| Field               | Purpose                                                                 |
| ------------------- | ----------------------------------------------------------------------- |
| `path`              | The URL to match.                                                       |
| `match`             | `prefix` (default), `exact`, or `regex`.                                |
| `root`              | Static dir; the **full** request path is appended (`/a/b` → `root/a/b`).|
| `alias`             | Static dir; the **matched prefix is stripped**, then joined to alias.   |
| `index`             | Index filenames for directory requests (default `index.html`).          |
| `autoindex`         | `true` to render a directory listing when no index exists.              |
| `tryFiles`          | Fallback list, e.g. `["$uri", "/index.html"]` for SPAs.                 |
| `gzip`              | Compress compressible responses (default `true`).                       |
| `proxyPass`         | A backend URL (`http://host:port`) **or** `"@upstreamName"`.            |
| `stripPrefix`       | Remove the location prefix before proxying (`/api/x` → `/x`).           |
| `proxyPreserveHost` | Keep the client's `Host` header instead of rewriting it.                |
| `return`            | `{ status, location?, body? }` for redirects / fixed responses.         |
| `basicAuth`         | `{ realm, users: { user: "password" } }`.                               |
| `addHeaders`        | Extra response headers for this location.                               |

### `root` vs `alias` (same as nginx)

```jsonc
// request: GET /files/notes.txt
{ "path": "/files/", "root":  "public" }  // -> public/files/notes.txt
{ "path": "/files/", "alias": "public" }  // -> public/notes.txt
```

## How it works

```
                      ┌──────────── config.json ───────────┐
request ──▶ matchServer(port, Host) ──▶ matchLocation(path) ─┼─▶ return / redirect
                                                            ├─▶ serveStatic  (handlers/static.js)
                                                            └─▶ proxyRequest (handlers/proxy.js)
                                                                    └─▶ upstream load balancer
```

- **[src/server.js](src/server.js)** — entry point; one listener per unique `listen` port (HTTP or HTTPS with SNI), request pipeline, basic auth, `return`, error/access logging, graceful shutdown.
- **[src/config.js](src/config.js)** — loads, validates, and normalizes the config (sorts locations by precedence, expands upstreams).
- **[src/router.js](src/router.js)** — `Host`-based virtual-host selection and location matching.
- **[src/handlers/static.js](src/handlers/static.js)** — static files, caching, ranges, gzip, autoindex, traversal protection.
- **[src/handlers/proxy.js](src/handlers/proxy.js)** — reverse proxy, load-balancing strategies, passive health checks, forwarded headers.
- **[src/mime.js](src/mime.js)** / **[src/logger.js](src/logger.js)** — MIME lookup and logging.

## Notes & limitations

- **TLS termination is supported** (`ssl` block → HTTPS, SNI, optional mTLS). It does **not** auto-renew certificates or do OCSP stapling; supply/rotate PEM files yourself.
- Health checks are **passive** (based on real request failures), not active probes.
- `regex` locations run after prefix matches (nginx's `^~` override isn't modeled).
- `X-Forwarded-For` is appended, not sanitized. If the origin is reachable directly, a client can spoof it — trust `XFF` only from Cloudflare (lock the origin per [CLOUDFLARE.md](CLOUDFLARE.md)).
- This is a compact, readable implementation for internal/dev use — not a drop-in replacement for nginx at production scale.

## License

MIT
