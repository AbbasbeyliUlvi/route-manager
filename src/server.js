#!/usr/bin/env node
// route-manager: an nginx-like HTTP server.
// Entry point — parses CLI args, loads config, and starts one listener per port.
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { Logger } from './logger.js';
import { matchServer, matchLocation } from './router.js';
import { serveStatic } from './handlers/static.js';
import { proxyRequest } from './handlers/proxy.js';

function parseArgs(argv) {
 const args = { config: 'config.json' };
 for (let i = 2; i < argv.length; i++) {
   const a = argv[i];
   if (a === '--config' || a === '-c') args.config = argv[++i];
   else if (a === '--help' || a === '-h') args.help = true;
   else if (a === '--version' || a === '-v') args.version = true;
 }
 return args;
}

function checkBasicAuth(req, res, basicAuth) {
 const header = req.headers['authorization'] || '';
 const [scheme, encoded] = header.split(' ');
 if (scheme === 'Basic' && encoded) {
   const [user, pass] = Buffer.from(encoded, 'base64').toString('utf8').split(':');
   if (basicAuth.users && basicAuth.users[user] === pass) return true;
 }
 res.writeHead(401, {
   'WWW-Authenticate': `Basic realm="${basicAuth.realm || 'Restricted'}"`,
   'Content-Type': 'text/plain',
 });
 res.end('401 Unauthorized\n');
 return false;
}

function sendError(res, status, extraHeaders = {}) {
 const messages = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 413: 'Payload Too Large', 502: 'Bad Gateway' };
 const body = `${status} ${messages[status] || 'Error'}\n`;
 if (!res.headersSent) {
   res.writeHead(status, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body), ...extraHeaders });
 }
 res.end(body);
 return { status, bytes: Buffer.byteLength(body) };
}

async function handleRequest(req, res, config, logger) {
 const startBytes = { status: 500, bytes: 0 };
 let result = startBytes;
 const port = req.socket.localPort;
 const remoteAddr = req.socket.remoteAddress?.replace(/^::ffff:/, '') || '-';

 try {
   const server = matchServer(config.servers, port, req.headers['host']);
   if (!server) return void (result = sendError(res, 404));

   const url = new URL(req.url, 'http://localhost');
   const pathname = decodeURIComponent(url.pathname);

   const loc = matchLocation(server, pathname);
   const extraHeaders = { Server: 'route-manager', ...server.addHeaders };

   if (!loc) return void (result = sendError(res, 404, extraHeaders));

   // client_max_body_size enforcement.
   const limit = server.clientMaxBodySize;
   if (limit && Number(req.headers['content-length'] || 0) > limit) {
     return void (result = sendError(res, 413, extraHeaders));
   }

   // Basic auth gate.
   if (loc.basicAuth && !checkBasicAuth(req, res, loc.basicAuth)) {
     return void (result = { status: 401, bytes: 0 });
   }

   // return directive (redirects / fixed responses).
   if (loc.return) {
     const { status, location, body } = loc.return;
     const headers = { ...extraHeaders, ...loc.addHeaders };
     if (location) headers['Location'] = location;
     const payload = body ?? '';
     headers['Content-Length'] = Buffer.byteLength(payload);
     res.writeHead(status, headers);
     res.end(payload);
     return void (result = { status, bytes: Buffer.byteLength(payload) });
   }

   // proxy vs static.
   if (loc.proxyPass) {
     result = await proxyRequest(req, res, loc, pathname, {
       upstreams: config.upstreams,
       timeout: config.proxyTimeout,
       logger,
       remoteAddr,
       extraHeaders,
     });
   } else if (loc.root || loc.alias) {
     result = await serveStatic(req, res, loc, pathname, extraHeaders);
     if (result.status === 403) result = sendError(res, 403, extraHeaders);
     else if (result.status === 404) result = sendError(res, 404, extraHeaders);
   } else {
     result = sendError(res, 404, extraHeaders);
   }
 } catch (err) {
   logger.error(`request handling failed: ${err.stack || err.message}`);
   if (!res.headersSent) result = sendError(res, 502);
   else { try { res.destroy(); } catch {} result = { status: 502, bytes: 0 }; }
 } finally {
   if (config.accessLog) {
     logger.access({
       remoteAddr,
       method: req.method,
       url: req.url,
       httpVersion: req.httpVersion,
       status: result.status,
       bytes: result.bytes || 0,
       userAgent: req.headers['user-agent'],
       referer: req.headers['referer'],
       upstream: result.upstream,
     });
   }
 }
}

// Build a TLS SecureContext from an ssl config block (cert/key, optional client CA).
function loadSecureContext(ssl) {
 try {
   const opts = { cert: readFileSync(ssl.cert), key: readFileSync(ssl.key) };
   if (ssl.clientCA) opts.ca = readFileSync(ssl.clientCA);
   return tls.createSecureContext(opts);
 } catch (e) {
   throw new Error(`failed to load TLS material (${ssl.cert} / ${ssl.key}): ${e.message}`);
 }
}

// Pick a SecureContext for the SNI servername, honoring "*.domain" wildcards.
function matchSniContext(contexts, servername) {
 if (!servername) return null;
 const host = servername.toLowerCase();
 if (contexts.has(host)) return contexts.get(host);
 for (const [name, ctx] of contexts) {
   if (name.startsWith('*.') && host.endsWith(name.slice(1))) return ctx;
 }
 return null;
}

// Create an https.Server for a port that has one or more TLS server blocks.
// SNICallback selects the right certificate per hostname; if any block enables
// Authenticated Origin Pulls (clientCA), the whole listener requests/verifies
// the client certificate (Cloudflare presents its origin-pull cert).
function createTlsServer(tlsBlocks, handler) {
 const contexts = new Map();
 let clientCA = null;
 let requireClient = false;
 for (const b of tlsBlocks) {
   const ctx = loadSecureContext(b.ssl);
   for (const name of b.serverNames) {
     if (name !== '_') contexts.set(name.toLowerCase(), ctx);
   }
   if (b.ssl.clientCA) {
     clientCA = b.ssl.clientCA;
     if (b.ssl.requireClientCert) requireClient = true;
   }
 }

 const fallback = tlsBlocks[0].ssl;
 const opts = {
   cert: readFileSync(fallback.cert),
   key: readFileSync(fallback.key),
   SNICallback: (servername, cb) => {
     cb(null, matchSniContext(contexts, servername) || loadSecureContext(fallback));
   },
 };
 if (clientCA) {
   opts.ca = readFileSync(clientCA);
   opts.requestCert = true;
   opts.rejectUnauthorized = requireClient;
 }
 return https.createServer(opts, handler);
}

async function main() {
 const args = parseArgs(process.argv);
 if (args.help) {
   process.stdout.write(
     'route-manager — an nginx-like HTTP server\n\n' +
     'Usage: route-manager [--config <file>]\n\n' +
     'Options:\n' +
     '  -c, --config <file>   Path to JSON config (default: config.json)\n' +
     '  -h, --help            Show this help\n' +
     '  -v, --version         Show version\n');
   return;
 }
 if (args.version) { process.stdout.write('route-manager 1.0.0\n'); return; }

 const config = await loadConfig(args.config);
 const logger = new Logger(config.logLevel);

 // One listener per unique listen port. The Host header then selects the
 // matching server block (virtual hosting), exactly like nginx. A port becomes
 // HTTPS if any of its server blocks defines an `ssl` block.
 const byPort = new Map(); // port -> { host, tls: [serverBlock, ...] }
 for (const s of config.servers) {
   if (!byPort.has(s.listen)) byPort.set(s.listen, { host: s.host, tls: [] });
   if (s.ssl) byPort.get(s.listen).tls.push(s);
 }

 const httpServers = [];
 for (const [port, info] of byPort) {
   const handler = (req, res) => handleRequest(req, res, config, logger);
   const secure = info.tls.length > 0;
   const srv = secure ? createTlsServer(info.tls, handler) : http.createServer(handler);
   const scheme = secure ? 'https' : 'http';

   srv.on('clientError', (err, socket) => {
     if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
   });
   srv.on('tlsClientError', (err) => logger.debug(`TLS handshake error: ${err.message}`));
   srv.listen(port, info.host, () => {
     logger.info(`listening on ${scheme}://${info.host}:${port}`);
   });
   httpServers.push(srv);
 }

 const shutdown = (sig) => {
   logger.info(`${sig} received, shutting down...`);
   let remaining = httpServers.length;
   for (const srv of httpServers) {
     srv.close(() => { if (--remaining === 0) process.exit(0); });
   }
   // Force-exit if connections linger.
   setTimeout(() => process.exit(0), 5000).unref();
 };
 process.on('SIGINT', () => shutdown('SIGINT'));
 process.on('SIGTERM', () => shutdown('SIGTERM'));

 logger.info(`route-manager started with ${config.servers.length} server block(s), ` +
   `${Object.keys(config.upstreams).length} upstream(s)`);
}

main().catch((err) => {
 process.stderr.write(`fatal: ${err.message}\n`);
 process.exit(1);
});
 