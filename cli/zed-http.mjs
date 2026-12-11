#!/usr/bin/env node
// zed-http: send the HTTP request under the cursor in Zed and open the response.
// Zero dependencies; Node.js 18+. See README.md.
import { main } from './lib/main.mjs';

main(process.argv.slice(2), process.env).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`zed-http: internal error: ${error?.stack ?? error}\n`);
    process.exitCode = 3;
  },
);
