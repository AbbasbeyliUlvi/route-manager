// Matches an incoming request to a server block (by Host header) and then to
// the best location within it, following nginx-like precedence rules.

// Pick the server block for a given listen port + Host header.
// Exact server_name match wins; otherwise fall back to the '_' catch-all.
export function matchServer(servers, port, hostHeader) {
 const host = (hostHeader || '').split(':')[0].toLowerCase();
 const onPort = servers.filter((s) => s.listen === port);

 let wildcard = null;
 for (const s of onPort) {
   for (const name of s.serverNames) {
     if (name === '_') { wildcard = wildcard || s; continue; }
     if (name.toLowerCase() === host) return s;
     // Leading-wildcard support: "*.example.com"
     if (name.startsWith('*.')) {
       const suffix = name.slice(1).toLowerCase(); // ".example.com"
       if (host.endsWith(suffix)) return s;
     }
   }
 }
 return wildcard || onPort[0] || null;
}

// Select the matching location. Order in `server.locations` is already sorted
// exact-first then longest-prefix-first, so the first match wins — except regex
// locations, which nginx evaluates in source order after prefix matches.
export function matchLocation(server, pathname) {
 let bestPrefix = null;
 const regexLocs = [];

 for (const loc of server.locations) {
   if (loc.match === 'exact') {
     if (pathname === loc.path) return loc; // exact match short-circuits
   } else if (loc.match === 'regex') {
     regexLocs.push(loc);
   } else {
     // prefix
     if (pathname.startsWith(loc.path) && !bestPrefix) {
       bestPrefix = loc; // list is longest-first, so first hit is the longest
     }
   }
 }

 // Regex locations override a plain prefix match in nginx (unless prefix is "^~"),
 // but for simplicity we let regex win only when no prefix matched.
 for (const loc of regexLocs) {
   if (loc.regex.test(pathname)) return loc;
 }
 return bestPrefix;
}
