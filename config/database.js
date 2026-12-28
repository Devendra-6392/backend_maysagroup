const dns = require('node:dns');
const net = require('node:net');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { databaseUrl } = require('./config');

dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
  net.setDefaultAutoSelectFamilyAttemptTimeout(1000);
}

const dbHost = new URL(databaseUrl).hostname;
const fallbackResolver = new dns.Resolver();
fallbackResolver.setServers(['8.8.8.8', '1.1.1.1']);

const origLookup = dns.lookup.bind(dns);
dns.lookup = function patchedLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  if (hostname !== dbHost) {
    return origLookup(hostname, options, callback);
  }
  const opts = typeof options === 'number' ? { family: options } : { ...options, family: 4 };
  origLookup(hostname, opts, (err, address, family) => {
    if (!err && address) return callback(null, address, family || 4);
    fallbackResolver.resolve4(hostname, (rErr, addresses) => {
      if (rErr || !addresses?.length) return callback(err || rErr);
      if (opts && opts.all) {
        return callback(null, addresses.map(addr => ({ address: addr, family: 4 })));
      }
      return callback(null, addresses[0], 4);
    });
  });
};

const adapter = new PrismaPg({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 30000,
  idleTimeoutMillis: 30000,
  max: 3,
  keepAlive: true,
});

module.exports = new PrismaClient({ adapter });
