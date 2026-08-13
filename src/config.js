// Loads and validates the JSON configuration, then normalizes it into an
// internal shape the router can consume efficiently.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

function fail(msg) {
 throw new Error(`config: ${msg}`);
}

// Normalize a single "location" block. nginx-style matching modifiers are
// expressed via the `match` field: 'prefix' (default), 'exact', or 'regex'.
function normalizeLocation(loc, i) {
 if (typeof loc !== 'object' || loc === null) fail(`location[${i}] must be an object`);
 if (typeof loc.path !== 'string') fail(`location[${i}].path is required`);

 const match = loc.match || 'prefix';
 if (!['prefix', 'exact', 'regex'].includes(match)) {
   fail(`location[${i}].match must be prefix|exact|regex`);
 }

 const out = {
   path: loc.path,
   match,
   regex: match === 'regex' ? new RegExp(loc.path) : null,
   root: loc.root ? path.resolve(loc.root) : null,
   alias: loc.alias ? path.resolve(loc.alias) : null,
   index: loc.index || ['index.html', 'index.htm'],
   autoindex: loc.autoindex === true,
   gzip: loc.gzip !== false, // on by default for static
   tryFiles: Array.isArray(loc.tryFiles) ? loc.tryFiles : null,
   proxyPass: loc.proxyPass || null,   // a URL string or an upstream name "@name"
   proxyPreserveHost: loc.proxyPreserveHost === true,
   stripPrefix: loc.stripPrefix === true,
   addHeaders: loc.addHeaders || {},
   return: loc.return || null,         // e.g. { status: 301, location: "https://..." } or { status: 204 }
   basicAuth: loc.basicAuth || null,   // { realm, users: { user: "password" } }
 };

 if (!out.root && !out.alias && !out.proxyPass && !out.return) {
   fail(`location[${i}] "${loc.path}" needs one of: root, alias, proxyPass, return`);
 }
 return out;
}

function normalizeServer(srv, i) {
 if (typeof srv !== 'object' || srv === null) fail(`server[${i}] must be an object`);
 const listen = srv.listen ?? 8080;
 if (!Number.isInteger(listen)) fail(`server[${i}].listen must be an integer port`);

 const serverNames = srv.serverName
   ? (Array.isArray(srv.serverName) ? srv.serverName : [srv.serverName])
   : ['_']; // '_' = default/catch-all, like nginx

 const locations = (srv.locations || []).map(normalizeLocation);
 // Longest-prefix-first so more specific prefixes win (nginx semantics).
 locations.sort((a, b) => {
   if (a.match === 'exact' && b.match !== 'exact') return -1;
   if (b.match === 'exact' && a.match !== 'exact') return 1;
   return b.path.length - a.path.length;
 });

 // TLS/HTTPS: point at PEM files on disk. For Cloudflare, `cert`/`key` are the
 // Origin Certificate; `clientCA` enables Authenticated Origin Pulls (mTLS) so
 // the origin only accepts connections presenting Cloudflare's client cert.
 let ssl = null;
 if (srv.ssl) {
   if (!srv.ssl.cert || !srv.ssl.key) {
     fail(`server[${i}].ssl requires both "cert" and "key" file paths`);
   }
   ssl = {
     cert: path.resolve(srv.ssl.cert),
     key: path.resolve(srv.ssl.key),
     clientCA: srv.ssl.clientCA ? path.resolve(srv.ssl.clientCA) : null,
     // When clientCA is set, require & verify the client cert (mTLS).
     requireClientCert: srv.ssl.clientCA ? srv.ssl.requireClientCert !== false : false,
   };
 }

 return {
   listen,
   host: srv.host || '0.0.0.0',
   serverNames,
   locations,
   addHeaders: srv.addHeaders || {},
   clientMaxBodySize: srv.clientMaxBodySize ?? null, // bytes
   ssl,
 };
}

function normalizeUpstreams(upstreams) {
 const out = {};
 for (const [name, def] of Object.entries(upstreams || {})) {
   const servers = (def.servers || []).map((s) => {
     const url = typeof s === 'string' ? s : s.url;
     if (!url) fail(`upstream "${name}" has a server without a url`);
     return { url, weight: (typeof s === 'object' && s.weight) || 1, healthy: true, fails: 0 };
   });
   if (servers.length === 0) fail(`upstream "${name}" has no servers`);
   out[name] = {
     name,
     strategy: def.strategy || 'round-robin', // round-robin | random | ip-hash
     servers,
     maxFails: def.maxFails ?? 3,
     failTimeout: (def.failTimeout ?? 10) * 1000,
     _rr: 0,
   };
 }
 return out;
}

export async function loadConfig(file) {
 let raw;
 try {
   raw = await readFile(file, 'utf8');
 } catch (e) {
   fail(`cannot read "${file}": ${e.message}`);
 }
 let json;
 try {
   json = JSON.parse(raw);
 } catch (e) {
   fail(`invalid JSON in "${file}": ${e.message}`);
 }

 if (!Array.isArray(json.servers) || json.servers.length === 0) {
   fail('at least one server is required in "servers"');
 }

 return {
   logLevel: json.logLevel || 'info',
   accessLog: json.accessLog !== false,
   upstreams: normalizeUpstreams(json.upstreams),
   servers: json.servers.map(normalizeServer),
   proxyTimeout: (json.proxyTimeout ?? 30) * 1000,
 };
}
