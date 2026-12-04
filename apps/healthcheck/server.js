const http = require('http');
const PORT = process.env.PORT || 3001;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok', uptime: process.uptime() }));
}).listen(PORT, '127.0.0.1', () => console.log('healthcheck on ' + PORT));
