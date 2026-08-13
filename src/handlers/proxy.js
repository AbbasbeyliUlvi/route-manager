// Reverse proxy: forwards a request to a single backend URL or to a named
// upstream group, applying a load-balancing strategy and basic passive health
// checks (eject a backend after maxFails, retry after failTimeout).
import http from 'node:http';
import https from 'node:https';

// Deterministic hash for ip-hash balancing.
function hash(str) {
 let h = 2166136261;
 for (let i = 0; i < str.length; i++) {
   h ^= str.charCodeAt(i);
   h = Math.imul(h, 16777619);
 }
 return h >>> 0;
}

// Choose a backend server object from an upstream group.
function pickBackend(up, clientIp) {
 const now = Date.now();
 const live = up.servers.filter((s) => s.healthy || now >= s.recoverAt);
 const pool = live.length ? live : up.servers; // if all down, try anyway

 if (up.strategy === 'random') {
   return pool[Math.floor((hash(clientIp + up._rr++) / 0xffffffff) * pool.length) % pool.length];
 }
 if (up.strategy === 'ip-hash') {
   return pool[hash(clientIp) % pool.length];
 }
 // round-robin (weighted by simple repetition)
 const s = pool[up._rr % pool.length];
 up._rr = (up._rr + 1) % (pool.length * 1000);
 return s;
}

function markFail(backend, up) {
 backend.fails += 1;
 if (backend.fails >= up.maxFails) {
   backend.healthy = false;
   backend.recoverAt = Date.now() + up.failTimeout;
 }
}

function markOk(backend) {
 backend.fails = 0;
 backend.healthy = true;
}

// Resolve loc.proxyPass into { targetUrl, upstream, backend }.
function resolveTarget(loc, upstreams, clientIp) {
 const pass = loc.proxyPass;
 if (pass.startsWith('@')) {
   const up = upstreams[pass.slice(1)];
   if (!up) throw new Error(`unknown upstream "${pass}"`);
   const backend = pickBackend(up, clientIp);
   return { targetBase: backend.url, upstream: up, backend };
 }
 return { targetBase: pass, upstream: null, backend: null };
}

export function proxyRequest(req, res, loc, pathname, ctx) {
 const { upstreams, timeout, logger, remoteAddr, extraHeaders } = ctx;

 let resolved;
 try {
   resolved = resolveTarget(loc, upstreams, remoteAddr);
 } catch (e) {
   logger.error(e.message);
   if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
   res.end('502 Bad Gateway\n');
   return Promise.resolve({ status: 502, bytes: 0 });
 }

 const { targetBase, upstream, backend } = resolved;
 const base = new URL(targetBase);

 // Compute the forwarded path. `stripPrefix` removes the location prefix
 // (nginx `proxy_pass` with a trailing path). Otherwise the original URI is kept.
 let fwdPath = req.url;
 if (loc.stripPrefix && loc.match === 'prefix') {
   fwdPath = req.url.slice(loc.path.length) || '/';
   if (!fwdPath.startsWith('/')) fwdPath = '/' + fwdPath;
 }
 // Join base path (if proxyPass had one) with forwarded path.
 const basePath = base.pathname.replace(/\/$/, '');
 const fullPath = (basePath + fwdPath).replace(/\/{2,}/g, '/') || '/';

 const isHttps = base.protocol === 'https:';
 const agent = isHttps ? https : http;

 // Build outbound headers.
 const outHeaders = { ...req.headers };
 outHeaders['x-forwarded-for'] = (req.headers['x-forwarded-for']
   ? req.headers['x-forwarded-for'] + ', ' : '') + remoteAddr;
 outHeaders['x-forwarded-proto'] = req.socket.encrypted ? 'https' : 'http';
 outHeaders['x-forwarded-host'] = req.headers['host'] || '';
 outHeaders['x-real-ip'] = remoteAddr;
 if (!loc.proxyPreserveHost) outHeaders['host'] = base.host;
 delete outHeaders['connection'];

 const options = {
   protocol: base.protocol,
   hostname: base.hostname,
   port: base.port || (isHttps ? 443 : 80),
   method: req.method,
   path: fullPath + (req.url.includes('?') ? '' : ''),
   headers: outHeaders,
   timeout,
 };
 // Preserve query string from original request.
 const qIdx = req.url.indexOf('?');
 if (qIdx !== -1) options.path = fullPath.split('?')[0] + req.url.slice(qIdx);

 return new Promise((resolve) => {
   let settled = false;
   const done = (result) => { if (!settled) { settled = true; resolve(result); } };

   const upstreamReq = agent.request(options, (upstreamRes) => {
     if (backend) markOk(backend);
     const headers = { ...upstreamRes.headers, ...loc.addHeaders, ...extraHeaders };
     res.writeHead(upstreamRes.statusCode || 502, headers);
     let bytes = 0;
     upstreamRes.on('data', (c) => { bytes += c.length; });
     upstreamRes.pipe(res);
     upstreamRes.on('end', () => done({ status: upstreamRes.statusCode, bytes, upstream: options.hostname + ':' + options.port }));
     upstreamRes.on('error', () => { res.destroy(); done({ status: 502, bytes }); });
   });

   upstreamReq.on('timeout', () => {
     upstreamReq.destroy(new Error('upstream timeout'));
   });

   upstreamReq.on('error', (err) => {
     if (backend && upstream) markFail(backend, upstream);
     logger.warn(`upstream ${options.hostname}:${options.port} error: ${err.message}`);
     if (!res.headersSent) {
       res.writeHead(502, { 'Content-Type': 'text/plain' });
       res.end('502 Bad Gateway\n');
     } else {
       res.destroy();
     }
     done({ status: 502, bytes: 0, upstream: options.hostname + ':' + options.port });
   });

   req.pipe(upstreamReq);
   req.on('error', () => upstreamReq.destroy());
 });
}
