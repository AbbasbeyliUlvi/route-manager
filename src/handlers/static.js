// Serves files from disk with directory index, ETag/Last-Modified caching,
// conditional (304) responses, byte-range requests, and optional gzip.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createGzip } from 'node:zlib';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { contentType, isCompressible } from '../mime.js';

// Resolve a request path safely under `root`, rejecting traversal (`..`).
function safeJoin(root, urlPath) {
 const decoded = decodeURIComponent(urlPath);
 const normalized = path.normalize(decoded).replace(/^(\.\.[/\\])+/, '');
 const full = path.join(root, normalized);
 const rel = path.relative(root, full);
 if (rel.startsWith('..') || path.isAbsolute(rel)) return null; // escaped root
 return full;
}

function weakEtag(st) {
 return `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
}

// Returns { file, stat } for the resource to serve, honoring index files and
// optional tryFiles fallback. Returns { dir: true } when an autoindex applies.
//
// nginx semantics for mapping a URI to disk:
//   - `root`  : final path = root + FULL uri path        (prefix kept)
//   - `alias` : final path = alias + (uri minus location prefix)  (prefix stripped)
async function resolveTarget(loc, pathname) {
 let rel;
 if (loc.alias && loc.match === 'prefix') {
   rel = pathname.slice(loc.path.length) || '/';
 } else {
   rel = pathname; // root: append the whole request path
 }
 const baseDir = loc.alias || loc.root;
 let base = safeJoin(baseDir, rel);
 if (base === null) return { forbidden: true };

 let st;
 try {
   st = await stat(base);
 } catch {
   st = null;
 }

 if (st && st.isFile()) return { file: base, stat: st };

 if (st && st.isDirectory()) {
   for (const idx of loc.index) {
     const candidate = path.join(base, idx);
     try {
       const ist = await stat(candidate);
       if (ist.isFile()) return { file: candidate, stat: ist };
     } catch { /* keep looking */ }
   }
   if (loc.autoindex) return { dir: base };
   return { notFound: true };
 }

 // tryFiles fallback (e.g. SPA: ["$uri", "/index.html"])
 if (loc.tryFiles) {
   for (const t of loc.tryFiles) {
     const candidatePath = t === '$uri' ? rel : t;
     const candidate = safeJoin(baseDir, candidatePath);
     if (!candidate) continue;
     try {
       const cst = await stat(candidate);
       if (cst.isFile()) return { file: candidate, stat: cst };
     } catch { /* keep looking */ }
   }
 }

 return { notFound: true };
}

async function autoindex(res, dir, pathname, addHeaders) {
 const { readdir } = await import('node:fs/promises');
 const entries = await readdir(dir, { withFileTypes: true });
 const rows = entries
   .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
   .map((e) => {
     const name = e.name + (e.isDirectory() ? '/' : '');
     const href = path.posix.join(pathname, name);
     return `<li><a href="${href}">${name}</a></li>`;
   })
   .join('\n');
 const body = `<!doctype html><html><head><meta charset="utf-8"><title>Index of ${pathname}</title></head>` +
   `<body><h1>Index of ${pathname}</h1><ul>${pathname !== '/' ? '<li><a href="../">../</a></li>' : ''}\n${rows}</ul></body></html>`;
 for (const [k, v] of Object.entries(addHeaders)) res.setHeader(k, v);
 res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
 res.end(body);
 return { status: 200, bytes: Buffer.byteLength(body) };
}

export async function serveStatic(req, res, loc, pathname, extraHeaders) {
 const target = await resolveTarget(loc, pathname);
 const headers = { ...extraHeaders, ...loc.addHeaders };

 if (target.forbidden) return { status: 403 };
 if (target.notFound) return { status: 404 };
 if (target.dir) return autoindex(res, target.dir, pathname, headers);

 const { file, stat: st } = target;
 const ext = path.extname(file);
 const etag = weakEtag(st);
 const lastMod = st.mtime.toUTCString();

 // Conditional request handling → 304.
 const inm = req.headers['if-none-match'];
 const ims = req.headers['if-modified-since'];
 if ((inm && inm === etag) || (ims && new Date(ims) >= new Date(lastMod))) {
   res.writeHead(304, { ETag: etag, 'Last-Modified': lastMod, ...headers });
   res.end();
   return { status: 304, bytes: 0 };
 }

 const baseHeaders = {
   'Content-Type': contentType(ext),
   ETag: etag,
   'Last-Modified': lastMod,
   'Accept-Ranges': 'bytes',
   ...headers,
 };

 // Byte-range request (single range only).
 const range = req.headers['range'];
 if (range && /^bytes=/.test(range)) {
   const [startStr, endStr] = range.replace('bytes=', '').split('-');
   let start = parseInt(startStr, 10);
   let end = endStr ? parseInt(endStr, 10) : st.size - 1;
   if (Number.isNaN(start)) { start = st.size - parseInt(endStr, 10); end = st.size - 1; }
   if (start > end || start >= st.size) {
     res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
     res.end();
     return { status: 416, bytes: 0 };
   }
   end = Math.min(end, st.size - 1);
   res.writeHead(206, {
     ...baseHeaders,
     'Content-Range': `bytes ${start}-${end}/${st.size}`,
     'Content-Length': end - start + 1,
   });
   if (req.method === 'HEAD') { res.end(); return { status: 206, bytes: 0 }; }
   await pipeline(createReadStream(file, { start, end }), res).catch(() => {});
   return { status: 206, bytes: end - start + 1 };
 }

 // gzip when the client accepts it and the type is compressible.
 const acceptsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
 const wantGzip = loc.gzip && acceptsGzip && isCompressible(ext) && st.size > 1024;

 if (wantGzip) {
   res.writeHead(200, { ...baseHeaders, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
   if (req.method === 'HEAD') { res.end(); return { status: 200, bytes: 0 }; }
   await pipeline(createReadStream(file), createGzip(), res).catch(() => {});
   return { status: 200, bytes: st.size };
 }

 res.writeHead(200, { ...baseHeaders, 'Content-Length': st.size });
 if (req.method === 'HEAD') { res.end(); return { status: 200, bytes: 0 }; }
 await pipeline(createReadStream(file), res).catch(() => {});
 return { status: 200, bytes: st.size };
}
