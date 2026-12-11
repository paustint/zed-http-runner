#!/usr/bin/env node
// Local server for trying the extension: node scripts/demo-server.mjs [port]
// Routes: /echo /status/404 /redirect/2 /big /png /large /large-json /slow
// /cookies /latin1 /gzip /empty /html /xml /invalid-json
import { start } from '../test/support/server.mjs';

const port = Number(process.argv[2] ?? 8787);
const { url } = await start(port);
console.log(`demo server on ${url} (Ctrl-C to stop)`);
