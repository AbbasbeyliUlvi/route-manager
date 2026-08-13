// Simple leveled logger with nginx-style access logging.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function ts() {
 // Local time, nginx-ish: 13/Aug/2026:15:04:05 +0000
 const d = new Date();
 const pad = (n, w = 2) => String(n).padStart(w, '0');
 const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
   'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
 const off = -d.getTimezoneOffset();
 const sign = off >= 0 ? '+' : '-';
 const oh = pad(Math.floor(Math.abs(off) / 60));
 const om = pad(Math.abs(off) % 60);
 return `${pad(d.getDate())}/${months[d.getMonth()]}/${d.getFullYear()}:` +
   `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${sign}${oh}${om}`;
}

export class Logger {
 constructor(level = 'info') {
   this.level = LEVELS[level] ?? LEVELS.info;
 }

 _log(level, msg) {
   if (LEVELS[level] < this.level) return;
   const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
   stream.write(`[${new Date().toISOString()}] [${level}] ${msg}\n`);
 }

 debug(m) { this._log('debug', m); }
 info(m) { this._log('info', m); }
 warn(m) { this._log('warn', m); }
 error(m) { this._log('error', m); }

 // Combined-log-format-ish access line.
 access({ remoteAddr, method, url, httpVersion, status, bytes, userAgent, referer, upstream }) {
   const line =
     `${remoteAddr} - - [${ts()}] "${method} ${url} HTTP/${httpVersion}" ` +
     `${status} ${bytes} "${referer || '-'}" "${userAgent || '-'}"` +
     (upstream ? ` -> ${upstream}` : '');
   process.stdout.write(line + '\n');
 }
}
