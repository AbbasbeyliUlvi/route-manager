// Minimal MIME-type lookup by file extension, mirroring nginx's mime.types.
const TYPES = {
 '.html': 'text/html; charset=utf-8',
 '.htm': 'text/html; charset=utf-8',
 '.css': 'text/css; charset=utf-8',
 '.js': 'text/javascript; charset=utf-8',
 '.mjs': 'text/javascript; charset=utf-8',
 '.json': 'application/json; charset=utf-8',
 '.map': 'application/json; charset=utf-8',
 '.xml': 'application/xml; charset=utf-8',
 '.txt': 'text/plain; charset=utf-8',
 '.md': 'text/markdown; charset=utf-8',
 '.csv': 'text/csv; charset=utf-8',
 '.svg': 'image/svg+xml',
 '.png': 'image/png',
 '.jpg': 'image/jpeg',
 '.jpeg': 'image/jpeg',
 '.gif': 'image/gif',
 '.webp': 'image/webp',
 '.avif': 'image/avif',
 '.ico': 'image/x-icon',
 '.bmp': 'image/bmp',
 '.woff': 'font/woff',
 '.woff2': 'font/woff2',
 '.ttf': 'font/ttf',
 '.otf': 'font/otf',
 '.eot': 'application/vnd.ms-fontobject',
 '.pdf': 'application/pdf',
 '.zip': 'application/zip',
 '.gz': 'application/gzip',
 '.wasm': 'application/wasm',
 '.mp4': 'video/mp4',
 '.webm': 'video/webm',
 '.mp3': 'audio/mpeg',
 '.ogg': 'audio/ogg',
 '.wav': 'audio/wav',
};

const DEFAULT_TYPE = 'application/octet-stream';

// Extensions whose responses are worth gzipping (text-based, compressible).
const COMPRESSIBLE = new Set([
 '.html', '.htm', '.css', '.js', '.mjs', '.json', '.map',
 '.xml', '.txt', '.md', '.csv', '.svg', '.wasm',
]);

export function contentType(ext) {
 return TYPES[ext.toLowerCase()] || DEFAULT_TYPE;
}

export function isCompressible(ext) {
 return COMPRESSIBLE.has(ext.toLowerCase());
}
