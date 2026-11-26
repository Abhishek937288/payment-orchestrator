// Local resolver workaround for this machine: it returns EAI_AGAIN for
// *.aws.neon.tech, while public DNS resolves those names correctly.
// Loaded via NODE_OPTIONS (see .npmrc) before the Prisma CLI / app starts.
const dns = require('node:dns');

dns.setServers(['1.1.1.1', '8.8.8.8', '9.9.9.9']);

const originalLookup = dns.lookup;

function isNeonHost(hostname) {
  return typeof hostname === 'string' && hostname.endsWith('.aws.neon.tech');
}

function lookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  if (!isNeonHost(hostname)) {
    return originalLookup.call(dns, hostname, options, callback);
  }
  dns.resolve4(hostname, (err, addresses) => {
    if (err || !addresses || addresses.length === 0) {
      return originalLookup.call(dns, hostname, options, callback);
    }
    if (options && options.all) {
      return callback(null, addresses.map((address) => ({ address, family: 4 })));
    }
    callback(null, addresses[0], 4);
  });
}

dns.lookup = lookup;

if (dns.promises) {
  const originalPromiseLookup = dns.promises.lookup;
  dns.promises.lookup = async (hostname, options) => {
    if (!isNeonHost(hostname)) {
      return originalPromiseLookup.call(dns.promises, hostname, options);
    }
    const addresses = await dns.promises.resolve4(hostname);
    if (options && options.all) {
      return addresses.map((address) => ({ address, family: 4 }));
    }
    return { address: addresses[0], family: 4 };
  };
}
