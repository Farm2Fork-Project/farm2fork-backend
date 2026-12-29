// Sits between the API and the real local AI service so tests can inject
// faults. POST /__mode {"mode": "..."} switches behaviour; "pass" forwards.
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const hooks = fileURLToPath(new URL('./mobile-hooks.mjs', import.meta.url));

const upstream = new URL(process.env.AI_UPSTREAM ?? 'http://127.0.0.1:8100');
let mode = 'pass';

const reply = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'content-type': type });
  res.end(body);
};

http
  .createServer((req, res) => {
    if (req.url === '/__mode') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        mode = JSON.parse(body || '{}').mode ?? 'pass';
        reply(res, 200, JSON.stringify({ mode }));
      });
      return;
    }
    // Lets the Flutter tests, running inside the simulator, seed and inspect data.
    if (req.url.startsWith('/__run/')) {
      return execFile(process.execPath, [hooks, ...req.url.slice(7).split('/').map(decodeURIComponent)], (error, stdout, stderr) =>
        error
          ? reply(res, 500, JSON.stringify({ error: stderr || error.message }))
          : reply(res, 200, stdout.split('__RESULT__')[1]),
      );
    }
    if (mode === 'down') return req.socket.destroy();
    if (mode === 'error500') return reply(res, 500, '{"detail":"boom"}');
    if (mode === 'garbage') return reply(res, 200, '<html>not json', 'text/html');
    if (mode === 'badschema') {
      return reply(res, 200, JSON.stringify({ qualityGrade: 'Z', confidenceScore: 7, predictedMinPrice: -1 }));
    }
    if (mode === 'slow') return void req.resume(); // never answer
    const forward = http.request(
      { host: upstream.hostname, port: upstream.port, path: req.url, method: req.method, headers: req.headers },
      (answer) => {
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
      },
    );
    forward.on('error', () => reply(res, 502, '{"detail":"AI upstream unreachable"}'));
    req.pipe(forward);
  })
  .listen(Number(process.env.AI_PROXY_PORT ?? 8101), '127.0.0.1');
