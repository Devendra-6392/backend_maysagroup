const http = require('node:http');
const handleRequest = require('./routes');
const attachSocket = require('./realtime/attachSocket');

const { port } = require('./config/config');
const prisma = require('./config/database');

function createServer(db = prisma) {
  const server = http.createServer((req, res) => handleRequest(req, res, db));
  attachSocket(server, db);
  return server;
}

if (require.main === module) {
  const server = createServer();
  server.listen(port, () => {
    console.log('Server listening on port', server.address().port);
  });
}

module.exports = createServer;
