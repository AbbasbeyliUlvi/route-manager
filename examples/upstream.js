// A tiny demo backend so you can exercise the reverse proxy / load balancer.
// Starts two instances on ports 9001 and 9002; each labels its responses so
// you can see round-robin balancing in action.
import http from 'node:http';

function start(port, label) {
 http
   .createServer((req, res) => {
     res.writeHead(200, { 'Content-Type': 'application/json' });
     res.end(JSON.stringify({
       backend: label,
       port,
       method: req.method,
       path: req.url,
       headers: {
         'x-forwarded-for': req.headers['x-forwarded-for'],
         'x-real-ip': req.headers['x-real-ip'],
         host: req.headers['host'],
       },
     }, null, 2) + '\n');
   })
   .listen(port, () => console.log(`demo upstream "${label}" listening on :${port}`));
}

start(9001, 'A');
start(9002, 'B');
