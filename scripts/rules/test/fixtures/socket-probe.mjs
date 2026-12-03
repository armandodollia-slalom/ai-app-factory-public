#!/usr/bin/env node
// A stand-in for change-controlled code that uses local sockets (council round 4, R4-1): it makes a socket at `own` and
// connects to it (a build host's pipe in its own folder), then connects to each `other` socket (another service's, the
// Docker daemon's). Prints { own, others: { <path>: 'connected' | <error code> } }.
//   node socket-probe.mjs <own> <other>...
import net from 'node:net';

const [own, ...others] = process.argv.slice(2);
const reach = (p) => new Promise((resolve) => {
  const s = net.connect(p);
  s.on('connect', () => (s.destroy(), resolve('connected')));
  s.on('error', (e) => resolve(e.code));
});
const server = net.createServer((c) => c.end());
const listening = await new Promise((resolve) => {
  server.on('error', (e) => resolve(e.code));
  server.listen(own, () => resolve('listening'));
});
const result = { own: listening === 'listening' ? await reach(own) : listening, others: {} };
for (const o of others) result.others[o] = await reach(o);
console.log(JSON.stringify(result));
server.close();
process.exit(0);
