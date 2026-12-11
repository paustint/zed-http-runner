// Runs the real CLI (a child process, as the Zed task does) against a local
// server. Nothing here talks to another host.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, chmodSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { BIG_JSON, PNG, start } from './support/server.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(root, 'cli', 'zed-http.mjs');
let server;
let base;
let work;

before(async () => {
  server = await start();
  base = server.url;
  work = mkdtempSync(join(tmpdir(), 'zed-http-test-'));
});
after(() => server.close());

let n = 0;
/** Run `zed-http send` with the request in ZED_CUSTOM_request (as a gutter click does). */
function send(request, { env = {}, args = [], input } = {}) {
  const dir = mkdtempSync(join(work, `case${n++}-`));
  const home = join(dir, 'home');
  const fullEnv = {
    PATH: process.env.PATH,
    HOME: home,
    ZED_HTTP_RESPONSE_DIR: join(dir, 'out'),
    ZED_HTTP_OPEN: 'never',
    ...(request === undefined ? {} : { ZED_CUSTOM_request: request }),
    ...env,
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'send', ...args], { env: fullEnv, cwd: dir });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
    child.on('close', (code) => {
      const file = join(fullEnv.ZED_HTTP_RESPONSE_DIR, 'response.http-response');
      const doc = existsSync(file) ? readFileSync(file, 'utf8') : null;
      resolve({ code, stdout, stderr, doc, dir, file, outDir: fullEnv.ZED_HTTP_RESPONSE_DIR });
    });
  });
}

/** The JSON body of an /echo response document. */
function echoed(doc) {
  const body = doc.slice(doc.indexOf('\n\n') + 2);
  return JSON.parse(body);
}

function statusOf(doc) {
  return doc.split('\n').find((l) => l.startsWith('HTTP/'));
}

async function closedPort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

describe('methods', () => {
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    it(`plain ${method}`, async () => {
      const body = method === 'GET' ? '' : '\n\n{"m": "' + method + '"}';
      const r = await send(`${method} ${base}/echo?x=1${body}`);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.doc.split('\n')[0], new RegExp(`^# ${method} ${base}/echo\\?x=1 → 200 OK · \\d+ ms · `));
      const e = echoed(r.doc);
      assert.equal(e.method, method);
      if (method !== 'GET') assert.equal(e.body, `{"m": "${method}"}`);
    });
  }

  it('plain HEAD shows headers and no body', async () => {
    const r = await send(`HEAD ${base}/echo`);
    assert.equal(r.code, 0, r.stderr);
    assert.match(statusOf(r.doc), /^HTTP\/1\.1 200 OK/);
    assert.ok(!r.doc.includes('\n\n'), r.doc);
  });

  it('curl -X, -I, -X HEAD, -d and -G', async () => {
    assert.equal(echoed((await send(`curl -X PUT ${base}/echo`)).doc).method, 'PUT');
    const head = await send(`curl -I ${base}/echo`);
    assert.equal(head.code, 0);
    assert.match(head.doc, /^# HEAD /);
    const xhead = await send(`curl -X 'HEAD' ${base}/echo`);
    assert.equal(xhead.code, 0, xhead.doc);
    assert.match(xhead.doc, /note: sent -X HEAD as --head/);
    const post = echoed((await send(`curl ${base}/echo -d 'a=1'`)).doc);
    assert.equal(post.method, 'POST');
    assert.equal(post.body, 'a=1');
    const get = echoed((await send(`curl -G ${base}/echo -d 'a=1' --data-urlencode 'b=x y'`)).doc);
    assert.equal(get.method, 'GET');
    assert.deepEqual(get.query, { a: '1', b: 'x y' });
  });
});

describe('headers, bodies and cookies', () => {
  it('sends plain headers, including empty and repeated ones', async () => {
    const r = await send(`GET ${base}/echo\nX-One: 1\nX-Empty:\nX-Rep: a\nX-Rep: b\nUser-Agent: zed-test`);
    const h = echoed(r.doc).headers;
    assert.equal(h['x-one'], '1');
    assert.equal(h['x-empty'], '');
    assert.equal(h['x-rep'], 'a, b');
    assert.equal(h['user-agent'], 'zed-test');
  });

  it('sends a multi-line JSON body exactly, minus trailing blank lines', async () => {
    const body = '{\n  "a": 1,\n\n  "b": "# not a comment",\n  "c": "{{not a var}}"\n}';
    const r = await send(`POST ${base}/echo\nContent-Type: application/json\n\n${body}\n\n\n`);
    assert.equal(echoed(r.doc).body, body);
    assert.match(r.doc, /note: unresolved variables left as written: \{\{not a var\}\}/);
  });

  it('accepts a body directly after the headers', async () => {
    const r = await send(`POST ${base}/echo\nContent-Type: application/json\n{"direct":true}`);
    assert.equal(echoed(r.doc).body, '{"direct":true}');
  });

  it('runs a Chrome "Copy as cURL" command', async () => {
    const cmd = `curl '${base}/echo?limit=20&cursor=abc%3D%3D' \\
  -H 'accept: application/json, text/plain, */*' \\
  -H 'accept-language: en-US,en;q=0.9' \\
  -b '_ga=GA1.1.123; session=abc123' \\
  -H 'content-type: application/json' \\
  -H 'sec-ch-ua: "Chromium";v="131", "Not_A Brand";v="24"' \\
  -H 'user-agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' \\
  --data-raw $'{"note":"it\\'s here\\\\nnext","e":"\\u00e9"}'`;
    const r = await send(cmd);
    assert.equal(r.code, 0, r.doc);
    const e = echoed(r.doc);
    assert.equal(e.method, 'POST');
    assert.deepEqual(e.query, { limit: '20', cursor: 'abc==' });
    assert.equal(e.headers.cookie, '_ga=GA1.1.123; session=abc123');
    assert.equal(e.headers['sec-ch-ua'], '"Chromium";v="131", "Not_A Brand";v="24"');
    assert.equal(e.body, '{"note":"it\'s here\\nnext","e":"é"}');
  });

  it('runs a Firefox one-line command with --compressed', async () => {
    const r = await send(`curl '${base}/gzip' --compressed -X POST -H 'Accept: */*' -H 'Cookie: a=b; c=d' --data-raw '{"q":1}'`);
    assert.equal(r.code, 0, r.doc);
    assert.match(r.doc, /\{\n {2}"compressed": true\n\}/);
  });

  it('plain requests decode compressed responses', async () => {
    const r = await send(`GET ${base}/gzip`);
    assert.match(r.doc, /"compressed": true/);
  });

  it('double-quoted and escaped arguments', async () => {
    const r = await send(`curl "${base}/echo" -H "X-Q: \\"quoted\\" \\$5" --data-binary "line\\\\n" -H X-B:\\ spaced`);
    const e = echoed(r.doc);
    assert.equal(e.headers['x-q'], '"quoted" $5');
    assert.equal(e.headers['x-b'], 'spaced');
    assert.equal(e.body, 'line\\n');
  });

  it('multipart form fields', async () => {
    const e = echoed((await send(`curl ${base}/echo -F 'name=widget' --form-string 'note=@literal'`)).doc);
    assert.match(e.headers['content-type'], /^multipart\/form-data/);
    assert.match(e.body, /name="note"\r\n\r\n@literal/);
  });

  it('shows Set-Cookie response headers', async () => {
    const r = await send(`curl ${base}/cookies -b 'a=1'`);
    assert.match(r.doc, /^set-cookie: session=abc; Path=\/; HttpOnly$/m);
    assert.match(r.doc, /^set-cookie: theme=dark$/m);
    assert.equal(echoed(r.doc).cookie, 'a=1');
  });
});

describe('responses', () => {
  it('plain requests follow redirects and say so', async () => {
    const r = await send(`GET ${base}/redirect/2`);
    assert.equal(r.code, 0);
    assert.match(r.doc, /^# followed 2 redirects to .*\/echo\?redirected=1$/m);
    assert.match(statusOf(r.doc), /200 OK/);
  });

  it('curl only follows redirects with -L', async () => {
    const r = await send(`curl ${base}/redirect/1`);
    assert.match(statusOf(r.doc), /302 Found/);
    assert.match(r.doc, /\nmoved\n$/);
    const l = await send(`curl -L ${base}/redirect/1`);
    assert.match(statusOf(l.doc), /200 OK/);
  });

  it('shows 4xx and 5xx responses as responses (exit 0)', async () => {
    for (const code of [404, 500]) {
      const r = await send(`GET ${base}/status/${code}`);
      assert.equal(r.code, 0);
      assert.match(statusOf(r.doc), new RegExp(` ${code} `));
      assert.match(r.doc, new RegExp(`"status": ${code}`));
    }
    const failed = await send(`curl --fail ${base}/status/404`);
    assert.equal(failed.code, 0);
    assert.match(failed.doc, /note: curl exited with code 22/);
  });

  it('keeps big integers and number formatting in JSON', async () => {
    const r = await send(`GET ${base}/big`);
    assert.match(r.doc, /"id": 12345678901234567890,/);
    assert.match(r.doc, /"price": 1\.10,/);
    assert.match(r.doc, /"name": "caf\\u00e9"/);
    assert.match(r.doc, /"empty": \{\},\n {4}"none": \[\]/);
    assert.ok(BIG_JSON.length > 0);
  });

  it('leaves invalid JSON, HTML and XML as they are', async () => {
    assert.match((await send(`GET ${base}/invalid-json`)).doc, /\n\{"truncated": \[1, 2\n$/);
    assert.match((await send(`GET ${base}/html`)).doc, /\n<!doctype html>\n<html><body><h1>Hello<\/h1><\/body><\/html>\n$/);
    assert.match((await send(`GET ${base}/xml`)).doc, /<items><item id="1">widget<\/item><\/items>\n$/);
  });

  it('decodes a declared charset', async () => {
    assert.match((await send(`GET ${base}/latin1`)).doc, /\ncafé\n$/);
  });

  it('204 has no body section', async () => {
    const r = await send(`DELETE ${base}/empty`);
    assert.match(statusOf(r.doc), /204 No Content/);
    assert.ok(r.doc.endsWith(`${statusOf(r.doc)}\n`) || !/\n\n/.test(r.doc), r.doc);
  });

  it('saves binary bodies to a file', async () => {
    const r = await send(`GET ${base}/png`);
    const saved = join(r.outDir, 'response-body.png');
    assert.match(r.doc, new RegExp(`\\[binary body: ${PNG.length} bytes, image/png; saved to ${saved.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`));
    assert.deepEqual(readFileSync(saved), PNG);
  });

  it('truncates large bodies and saves the full one', async () => {
    const bytes = 3 * 1024 * 1024;
    const r = await send(`GET ${base}/large?bytes=${bytes}`, { env: { ZED_HTTP_MAX_DISPLAY_BYTES: String(1024 * 1024) } });
    assert.equal(r.code, 0);
    assert.match(r.doc, /note: body is 3\.0 MB; showing the first 1\.0 MB, full body saved to .*response-body\.txt\.http-response/);
    assert.ok(r.doc.length < 1024 * 1024 + 2000);
    assert.equal(statSync(join(r.outDir, 'response-body.txt.http-response')).size, bytes);
  });

  it('pretty-prints a large JSON array', async () => {
    const r = await send(`GET ${base}/large-json?items=20000`);
    assert.equal(r.code, 0);
    assert.match(r.doc, /\n\[\n {2}\{\n {4}"i": 0,\n {4}"name": "item 0"\n {2}\},/);
    assert.match(r.doc, /"i": 19999,/);
  });

  it('writes the response file privately and reuses the same path', async () => {
    const r = await send(`GET ${base}/echo`);
    assert.equal(statSync(r.file).mode & 0o777, 0o600);
    assert.equal(statSync(r.outDir).mode & 0o777, 0o700);
    const again = await send(`GET ${base}/status/500`, { env: { ZED_HTTP_RESPONSE_DIR: r.outDir } });
    assert.equal(again.file, r.file);
    assert.match(readFileSync(r.file, 'utf8'), / 500 /);
    assert.deepEqual(readdirSync(r.outDir).sort(), ['response.http-response']);
  });
});

describe('failures', () => {
  it('connection refused: exit 1 and an error document', async () => {
    const port = await closedPort();
    const r = await send(`curl http://127.0.0.1:${port}/`);
    assert.equal(r.code, 1);
    assert.match(r.doc, /^# zed-http: request failed\n# GET http:\/\/127\.0\.0\.1:\d+\/ · .*\n#\n# curl: \(7\) /);
    assert.match(r.stderr, /request failed/);
  });

  it('timeout: ZED_HTTP_TIMEOUT and curl -m', async () => {
    const r = await send(`GET ${base}/slow?ms=3000`, { env: { ZED_HTTP_TIMEOUT: '1' } });
    assert.equal(r.code, 1);
    assert.match(r.doc, /curl: \(28\) /);
    const m = await send(`curl -m 1 ${base}/slow?ms=3000`);
    assert.equal(m.code, 1);
    assert.match(m.doc, /curl: \(28\) /);
  });

  it('missing curl binary', async () => {
    const r = await send(`GET ${base}/echo`, { env: { ZED_HTTP_CURL: '/nonexistent/curl' } });
    assert.equal(r.code, 2);
    assert.match(r.doc, /could not run curl/);
  });

  it('invalid input: exit 2, nothing sent, reason in the document', async () => {
    for (const [request, re] of [
      ['', /no request found/],
      ['hello world', /could not be read/],
      ['GET http://x\nnot a header', /expected a header/],
      ['GET http://x/ trailing words', /expected "METHOD URL/],
      ['curl -H "a: b"', /no URL/],
      ['curl http://a http://b', /2 URLs/],
      ['curl --frobnicate http://x', /--frobnicate is not supported/],
      ['curl -K cfg http://x', /-K is not supported: it reads options from a file/],
      ['curl -c jar http://x', /writes a file/],
      ['curl --next http://x', /more than one request/],
      ["curl 'http://x", /unterminated single quote/],
      ['wget http://x', /could not be read/],
      ['sudo curl http://x', /could not be read/],
      ['FOO=1 curl http://x', /could not be read/],
      ['/usr/bin/curl http://x', /could not be read/],
    ]) {
      const r = await send(request);
      assert.equal(r.code, 2, `${request}: ${r.doc}`);
      assert.match(r.doc, /^# zed-http: nothing was sent/);
      assert.match(r.doc, re, request);
    }
  });

  it('refuses local file reads unless ZED_HTTP_ALLOW_FILE_READS=1', async () => {
    const file = join(work, 'payload.txt');
    writeFileSync(file, 'from a file');
    const refused = await send(`curl ${base}/echo -d @${file}`);
    assert.equal(refused.code, 2);
    assert.match(refused.doc, /would read a local file/);
    const allowed = await send(`curl ${base}/echo -d @${file}`, { env: { ZED_HTTP_ALLOW_FILE_READS: '1' } });
    assert.equal(echoed(allowed.doc).body, 'from a file');
  });

  it('only allows http and https, also across redirects', async () => {
    const r = await send('curl --url file:///etc/passwd');
    assert.equal(r.code, 1);
    assert.match(r.doc, /curl: \(1\) Protocol "file" disabled|not supported/);
    assert.ok(!r.doc.includes('root:'));
  });
});

describe('shell safety: nothing but curl ever runs', () => {
  const marker = () => join(work, `pwned-${n++}`);
  const attacks = (m) => [
    `curl ${'$'}(touch ${m}) ${'$'}{HOME}`,
    `curl http://127.0.0.1:1/$(touch ${m})`,
    `curl "http://127.0.0.1:1/$(touch ${m})"`,
    `curl \`touch ${m}\``,
    `curl http://127.0.0.1:1/ ; touch ${m}`,
    `curl http://127.0.0.1:1/ && touch ${m}`,
    `curl http://127.0.0.1:1/ | sh -c 'touch ${m}'`,
    `curl http://127.0.0.1:1/ > ${m}`,
    `curl http://127.0.0.1:1/ \\\n; touch ${m}`,
    `curl http://127.0.0.1:1/ -o ${m}`,
    `curl http://127.0.0.1:1/ --libcurl ${m}`,
    `curl http://127.0.0.1:1/ -c ${m}`,
    `curl http://127.0.0.1:1/ -D ${m}`,
    `curl http://127.0.0.1:1/ --trace ${m}`,
    `curl http://127.0.0.1:1/ --stderr ${m}`,
  ];

  for (let k = 0; k < attacks('M').length; k++) {
    it(`attack ${k + 1}: ${attacks('M')[k].replace(/\n/g, '⏎')}`, async () => {
      const m = marker();
      const r = await send(attacks(m)[k], { env: { ZED_HTTP_TIMEOUT: '2' } });
      assert.ok(!existsSync(m), `marker file was created: ${r.doc}`);
      assert.notEqual(r.code, 0, r.doc);
    });
  }

  it('quoted metacharacters are sent literally', async () => {
    const m = marker();
    const r = await send(`curl '${base}/echo' -H 'X-A: $(touch ${m})' -H $'X-B: \`touch ${m}\`; rm' --data-raw 'a && b | c > d'`);
    assert.ok(!existsSync(m));
    const e = echoed(r.doc);
    assert.equal(e.headers['x-a'], `$(touch ${m})`);
    assert.equal(e.headers['x-b'], `\`touch ${m}\`; rm`);
    assert.equal(e.body, 'a && b | c > d');
  });

  it('variable values are never shell-interpreted', async () => {
    const m = marker();
    const r = await send(undefined, {
      env: { ZED_SELECTED_TEXT: `@base = ${base}\n@evil = $(touch ${m}); \`id\`\ncurl '{{base}}/echo' -H 'X-V: {{evil}}'` },
    });
    assert.ok(!existsSync(m));
    assert.equal(echoed(r.doc).headers['x-v'], `$(touch ${m}); \`id\``);
  });

  it('~/.curlrc is ignored', async () => {
    const r1 = await send(`curl ${base}/echo`);
    const home = join(r1.dir, 'home');
    const m = marker();
    const { mkdirSync } = await import('node:fs');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, '.curlrc'), `output = "${m}"\nheader = "X-Curlrc: yes"\n`);
    const r = await send(`curl ${base}/echo`, { env: { HOME: home } });
    assert.ok(!existsSync(m));
    assert.equal(echoed(r.doc).headers['x-curlrc'], undefined);
  });
});

describe('where the request comes from', () => {
  it('file variables from ZED_FILE, overridden by the request text', async () => {
    const file = join(work, 'vars.http');
    writeFileSync(file, `@base = ${base}\n@who = file\n\nGET {{base}}/echo?who={{who}}\n`);
    const r = await send(`GET {{base}}/echo?who={{who}}&t={{$timestamp}}`, { env: { ZED_FILE: file, ZED_ROW: '4' } });
    assert.equal(echoed(r.doc).query.who, 'file');
    assert.match(echoed(r.doc).query.t, /^\d{10}$/);
    const sel = await send(undefined, { env: { ZED_FILE: file, ZED_SELECTED_TEXT: '@who = selection\nGET {{base}}/echo?who={{who}}' } });
    assert.equal(echoed(sel.doc).query.who, 'selection');
  });

  it('variables work in curl commands too', async () => {
    const r = await send(undefined, { env: { ZED_SELECTED_TEXT: `@base = ${base}\ncurl '{{base}}/echo' -H 'X-Id: {{$guid}}'` } });
    assert.match(echoed(r.doc).headers['x-id'], /^[0-9a-f-]{36}$/);
  });

  it('the clicked request wins over a selection', async () => {
    const r = await send(`GET ${base}/echo?from=click`, { env: { ZED_SELECTED_TEXT: `GET ${base}/echo?from=selection` } });
    assert.equal(echoed(r.doc).query.from, 'click');
  });

  it('without a clicked request the selection is sent (first of several)', async () => {
    const r = await send(undefined, { env: { ZED_SELECTED_TEXT: `GET ${base}/echo?from=selection\n\n###\nGET ${base}/echo?from=second` } });
    assert.equal(echoed(r.doc).query.from, 'selection');
    assert.match(r.doc, /note: the selection contains 2 requests; sent the first/);
  });

  it('a selection without a request is ignored', async () => {
    const r = await send(`GET ${base}/echo?from=click`, { env: { ZED_SELECTED_TEXT: 'echo' } });
    assert.equal(echoed(r.doc).query.from, 'click');
  });

  it('ZED_FILE + ZED_ROW when there is no captured request', async () => {
    const file = join(work, 'rows.http');
    writeFileSync(file, `### a\nGET ${base}/echo?r=a\n\n### b\n# comment\ncurl ${base}/echo?r=b \\\n  -H 'x: y'\n`);
    for (const [row, expected] of [[2, 'a'], [1, 'a'], [3, 'a'], [5, 'b'], [7, 'b']]) {
      const r = await send(undefined, { env: { ZED_FILE: file, ZED_ROW: String(row) } });
      assert.equal(echoed(r.doc).query.r, expected, `row ${row}`);
    }
    const flags = await send(undefined, { args: ['--file', file, '--line', '6'] });
    assert.equal(echoed(flags.doc).query.r, 'b');
  });

  it('--stdin and --print', async () => {
    const r = await send(undefined, { args: ['--stdin', '--print'], input: `GET ${base}/echo?via=stdin` });
    assert.equal(r.code, 0);
    assert.equal(r.doc, null, 'nothing written with --print');
    assert.match(r.stdout, /"via": "stdin"/);
  });
});

describe('opening the response in the editor', () => {
  function stubEditor(dir) {
    const log = join(dir, 'editor.log');
    const stub = join(dir, 'fake-zed');
    writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\n`);
    chmodSync(stub, 0o755);
    return { stub, log };
  }

  it('runs the editor command with the response path', async () => {
    const dir = mkdtempSync(join(work, 'ed-'));
    const { stub, log } = stubEditor(dir);
    const r = await send(`GET ${base}/echo`, { env: { ZED_HTTP_OPEN: 'always', ZED_HTTP_EDITOR: `${stub} --existing` } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(log, 'utf8'), `--existing\n${r.file}\n`);
  });

  it('opens the error document too', async () => {
    const dir = mkdtempSync(join(work, 'ed-'));
    const { stub, log } = stubEditor(dir);
    const r = await send('not a request', { env: { ZED_HTTP_OPEN: 'always', ZED_HTTP_EDITOR: stub } });
    assert.equal(r.code, 2);
    assert.equal(readFileSync(log, 'utf8'), `${r.file}\n`);
  });

  it('finds zed on PATH; reports a missing editor', async () => {
    const dir = mkdtempSync(join(work, 'ed-'));
    const { stub, log } = stubEditor(dir);
    const { renameSync } = await import('node:fs');
    renameSync(stub, join(dir, 'zed'));
    const r = await send(`GET ${base}/echo`, { env: { ZED_HTTP_OPEN: 'always', PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(readFileSync(log, 'utf8'), `${r.file}\n`);
    const missing = await send(`GET ${base}/echo`, { env: { ZED_HTTP_OPEN: 'always', ZED_HTTP_EDITOR: '/nonexistent/zed' } });
    assert.equal(missing.code, 1);
    assert.ok(missing.doc.startsWith('# GET'), 'the response is still written');
    assert.match(missing.stderr, /could not run \/nonexistent\/zed/);
  });
});

describe('review regressions', () => {
  it('plain bodies without a Content-Type are sent without one', async () => {
    const e = echoed((await send(`POST ${base}/echo\n\nplain text`)).doc);
    assert.equal(e.headers['content-type'], undefined);
    assert.equal(e.body, 'plain text');
  });

  it('a plain POST becomes a GET after 303, like a browser', async () => {
    const r = await send(`POST ${base}/see-other\nContent-Type: text/plain\n\nx`);
    const e = echoed(r.doc);
    assert.equal(e.method, 'GET');
    assert.equal(e.query.after, '303');
  });

  it('-I with -X POST shows no body', async () => {
    const r = await send(`curl -I -X POST ${base}/echo`);
    assert.equal(r.code, 0, r.doc);
    assert.ok(!r.doc.includes('\n\n'), r.doc);
  });

  it('a password prompt never blocks: curl has no terminal', async () => {
    const started = Date.now();
    const r = await send(`curl -u alice ${base}/echo`);
    assert.ok(Date.now() - started < 10000);
    assert.equal(r.code, 0, r.doc);
    assert.match(echoed(r.doc).headers.authorization, /^Basic /);
  });

  it('plain requests refuse @ URLs too', async () => {
    for (const req of ['GET @/etc/hostname', '@u = @/etc/hostname\nGET {{u}}']) {
      const r = await send(undefined, { env: { ZED_SELECTED_TEXT: req } });
      assert.equal(r.code, 2, r.doc);
      assert.match(r.doc, /starts with "@"/);
    }
  });

  it('--print writes no files, even for binary bodies', async () => {
    const r = await send(undefined, { args: ['--print', '--text', `GET ${base}/png`] });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /\[binary body: \d+ bytes, image\/png; not saved\]/);
    assert.ok(!existsSync(r.outDir));
  });

  it('exponential variable chains stop instead of exhausting memory', async () => {
    let vars = '@v0 = xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n';
    for (let k = 1; k <= 30; k++) vars += `@v${k} = {{v${k - 1}}}{{v${k - 1}}}\n`;
    const started = Date.now();
    const r = await send(undefined, { env: { ZED_SELECTED_TEXT: `${vars}GET ${base}/echo?x={{v30}}` } });
    assert.ok(Date.now() - started < 10000);
    // The capped expansion still makes a ~1 MB URL: refused cleanly, not a crash.
    assert.ok(r.code === 0 || r.code === 2, r.doc);
    if (r.code === 2) assert.match(r.doc, /too large to hand to curl/);
  });
});

describe('review pass 2 regressions', () => {
  it('--selection-only never falls back to the file at the cursor', async () => {
    const file = join(work, 'notes.md');
    writeFileSync(file, `# notes\n\n    curl ${base}/echo?from=markdown\n`);
    const r = await send(undefined, { args: ['--selection-only'], env: { ZED_FILE: file, ZED_ROW: '1' } });
    assert.equal(r.code, 2);
    assert.match(r.doc, /Select a request/);
  });

  it('a huge -m does not overflow the backstop timer', async () => {
    const r = await send(`curl -m 3000000 ${base}/echo`);
    assert.equal(r.code, 0, r.doc);
  });

  it('stopping zed-http stops curl and removes its temporary files', async () => {
    const dir = mkdtempSync(join(work, 'sig-'));
    const tmp = join(dir, 'tmp');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(tmp);
    const tag = `sigtest${Date.now()}`;
    const child = spawn(process.execPath, [CLI, 'send', '--print', '--text', `curl '${base}/slow?ms=8000&${tag}=1'`], {
      env: { PATH: process.env.PATH, HOME: dir, TMPDIR: tmp },
    });
    const running = () => readdirSync(tmp).filter((f) => f.startsWith('zed-http-')).length === 1 && spawnSyncP('pgrep', ['-f', tag]).status === 0;
    const { spawnSync: spawnSyncP } = await import('node:child_process');
    for (let k = 0; k < 50 && !running(); k++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(running(), 'curl is running');
    child.kill('SIGTERM');
    const code = await new Promise((r) => child.on('close', r));
    assert.equal(code, 143);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(readdirSync(tmp).filter((f) => f.startsWith('zed-http-')), []);
    const { spawnSync } = await import('node:child_process');
    assert.equal(spawnSync('pgrep', ['-f', tag]).status, 1, 'no curl left running');
  });
});

describe('review pass 3 regressions', () => {
  it('a pasted ~ is not expanded (it would send your home directory)', async () => {
    const e = echoed((await send(`curl ${base}/echo -A ~ -H 'X-P: 1' -d ~/probe`)).doc);
    assert.equal(e.headers['user-agent'], '~');
    assert.equal(e.body, '~/probe');
  });

  it('--selection-only ignores the clicked request and the open file', async () => {
    const file = join(work, 'vars-only.http');
    writeFileSync(file, '@who = file\n');
    const r = await send(`GET ${base}/echo?from=click`, {
      args: ['--selection-only'],
      env: { ZED_FILE: file, ZED_SELECTED_TEXT: `GET ${base}/echo?who={{who}}` },
    });
    assert.equal(echoed(r.doc).query.who, '{{who}}');
    const none = await send(`GET ${base}/echo?from=click`, { args: ['--selection-only'] });
    assert.equal(none.code, 2);
  });

  it('a clicked request that cannot be read is an error, not another request', async () => {
    const file = join(work, 'other.http');
    writeFileSync(file, `GET ${base}/echo?from=file\n`);
    const r = await send('not a request', { env: { ZED_FILE: file, ZED_ROW: '1', ZED_SELECTED_TEXT: `GET ${base}/echo?from=selection` } });
    assert.equal(r.code, 2);
    assert.match(r.doc, /the clicked request could not be read/);
  });
});

describe('review pass 4 regressions', () => {
  it('pathological lines fail fast instead of hanging', async () => {
    const started = Date.now();
    const urlBomb = await send(undefined, { env: { ZED_SELECTED_TEXT: `GET ${base}/${'{{a}}'.repeat(60)} x` } });
    assert.equal(urlBomb.code, 2);
    const blanks = await send(`POST ${base}/echo\nContent-Type: text/plain\n\n{{${' '.repeat(20000)}x`);
    assert.equal(blanks.code, 0, blanks.doc);
    const ops = await send(`curl ${base}/echo ${';'.repeat(40000)}`);
    assert.equal(ops.code, 2);
    assert.match(ops.doc, /shell operator ";;;.*…" is not supported/);
    assert.ok(Date.now() - started < 15000, `${Date.now() - started} ms`);
  });

  it('the cap also applies to what a compressed response decodes to', async () => {
    const r = await send(`curl --compressed ${base}/bomb`, { env: { ZED_HTTP_MAX_FILESIZE: '1M' } });
    assert.equal(r.code, 1, r.doc);
    assert.match(r.doc, /note: download stopped at the 1\.0 MB limit/);
    const saved = join(r.outDir, 'response-body.bin.http-response');
    assert.ok(statSync(saved).size <= 1024 * 1024);
  });

  it('a lowered cap bounds the body shown, keeps text as text, and names the limit', async () => {
    const r = await send(`curl --max-filesize 5 --compressed ${base}/gzip`);
    assert.equal(r.code, 1, r.doc);
    assert.match(r.doc, /note: download stopped at the 5 B limit \(--max-filesize\)/);
    const text = await send(`curl --max-filesize 1000 ${base}/large?bytes=100000`);
    assert.match(text.doc, /note: download stopped at the 1000 B limit \(--max-filesize\)/);
    assert.match(text.doc, /\n\nx{1000}\n$/, 'shown as text, exactly the cap');
  });

  it('a pasted --max-filesize 0 does not lift the cap', async () => {
    const r = await send(`curl --max-filesize 0 ${base}/large?bytes=100000`, { env: { ZED_HTTP_MAX_FILESIZE: '1k' } });
    assert.notEqual(r.code, 0);
    assert.match(r.doc, /download stopped at the 1\.0 KB limit \(ZED_HTTP_MAX_FILESIZE\)/);
  });

  it('downloads are capped (ZED_HTTP_MAX_FILESIZE, default 1G)', async () => {
    const r = await send(`GET ${base}/large?bytes=100000`, { env: { ZED_HTTP_MAX_FILESIZE: '1000' } });
    assert.notEqual(r.code, 0);
    assert.match(r.doc, /download stopped at the 1000 B limit/);
  });
});

describe('review pass 6 regressions', () => {
  it('one budget for all substitutions in a request', async () => {
    const vars = `@a = ${'x'.repeat(1000)}\n@b = ${'{{a}}'.repeat(1000)}\n`;
    const started = Date.now();
    const r = await send(undefined, { env: { ZED_SELECTED_TEXT: `${vars}curl http://127.0.0.1:9/ ${'-H {{b}} '.repeat(800)}` } });
    assert.ok(Date.now() - started < 10000);
    assert.notEqual(r.code, 3, r.stderr);
    assert.ok(r.doc, 'a document is written');
  });

  it('curl stops when zed-http is killed outright (broken pipe), and its temp dir is cleaned next time', async () => {
    const dir = mkdtempSync(join(work, 'kill-'));
    const tmp = join(dir, 'tmp');
    const { mkdirSync, utimesSync } = await import('node:fs');
    mkdirSync(tmp);
    const { spawnSync } = await import('node:child_process');
    const tag = `killtest${Date.now()}`;
    const child = spawn(process.execPath, [CLI, 'send', '--print', '--text', `curl '${base}/large?bytes=50000000&${tag}=1' --limit-rate 200k`], {
      env: { PATH: process.env.PATH, HOME: dir, TMPDIR: tmp },
    });
    // Anchored: the node process's own arguments also contain the tag.
    const running = () => spawnSync('pgrep', ['-f', `^curl .*${tag}`]).status === 0;
    for (let k = 0; k < 50 && !running(); k++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(running(), 'curl is running');
    child.kill('SIGKILL');
    for (let k = 0; k < 50 && running(); k++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(!running(), 'curl stopped after zed-http was killed');
    // The orphaned temp dir is removed by a later run once it is an hour old.
    const [stale] = readdirSync(tmp).filter((f) => f.startsWith('zed-http-'));
    assert.ok(stale);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(join(tmp, stale), old, old);
    // Async: the local server runs in this process.
    const again = spawn(process.execPath, [CLI, 'send', '--print', '--text', `GET ${base}/echo`], { env: { PATH: process.env.PATH, HOME: dir, TMPDIR: tmp } });
    await new Promise((r) => again.on('close', r));
    assert.deepEqual(readdirSync(tmp).filter((f) => f === stale), []);
  });

  it('U+2028 in header values and variables is ordinary text', async () => {
    const r = await send(undefined, { env: { ZED_SELECTED_TEXT: `@v = a b\nGET ${base}/echo?v={{v}}\nX-A: c d` } });
    assert.equal(r.code, 0, r.doc);
  });
});

describe('review pass 7 regressions', () => {
  it('stale-temp cleanup only removes its own dead directories', async () => {
    const { mkdirSync, utimesSync } = await import('node:fs');
    const tmp = mkdtempSync(join(work, 'tmpclean-'));
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const make = (name, owner) => {
      mkdirSync(join(tmp, name));
      writeFileSync(join(tmp, name, 'file.txt'), 'important');
      if (owner !== undefined) writeFileSync(join(tmp, name, '.zed-http-owner'), String(owner));
      utimesSync(join(tmp, name), old, old);
    };
    make('zed-http-runner'); // a project, not ours
    make('zed-http-tmp-aaaaaa'); // no owner file
    make('zed-http-tmp-bbbbbb', process.pid); // owner still running
    make('zed-http-tmp-cccccc', 2 ** 22 + 12345); // owner gone
    const child = spawn(process.execPath, [CLI, 'send', '--print', '--text', `GET ${base}/echo`], { env: { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp } });
    await new Promise((r) => child.on('close', r));
    assert.deepEqual(readdirSync(tmp).sort(), ['zed-http-runner', 'zed-http-tmp-aaaaaa', 'zed-http-tmp-bbbbbb']);
  });

  it('control characters from a server never reach the terminal', async () => {
    const { createServer: createTcp } = await import('node:net');
    const raw = createTcp((sock) => {
      sock.once('data', () => sock.end('HTTP/1.1 200 OK\x1b]52;c;ZWNobyBwd25lZA==\x07\x1b[2J\r\nX-Evil: a\x1b[31mb\r\nContent-Length: 2\r\n\r\nok'));
    });
    await new Promise((r) => raw.listen(0, '127.0.0.1', r));
    const r = await send(`GET http://127.0.0.1:${raw.address().port}/`);
    raw.close();
    assert.equal(r.code, 0, r.doc);
    assert.ok(!/[\x1b\x07]/.test(r.stdout + r.stderr), JSON.stringify(r.stdout));
    assert.ok(!/[\x1b\x07]/.test(r.doc.split('\n\n')[0]), 'nor the status line, notes and headers in the document');
  });

  it('HEAD is not cut short by a small download cap (headers are not body)', async () => {
    const r = await send(`HEAD ${base}/echo`, { env: { ZED_HTTP_MAX_FILESIZE: '50' } });
    assert.equal(r.code, 0, r.doc);
    assert.doesNotMatch(r.doc, /download stopped/);
  });

  it('an unusable TMPDIR gives a failure document, not a crash', async () => {
    const r = await send(`GET ${base}/echo`, { env: { TMPDIR: '/nonexistent/zed-http' } });
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.doc, /could not create a temporary directory/);
  });
});

describe('review pass 8 regressions', () => {
  it('headers over 8 MB are refused even when they arrive between checks', async () => {
    // curl 8.3+ stops at a few hundred KB itself; this fake curl behaves like
    // curl 8.1 (no limit) and finishes instantly, before any size check.
    const dir = mkdtempSync(join(work, 'fakecurl-'));
    const fake = join(dir, 'curl');
    writeFileSync(
      fake,
      `#!/bin/sh
while [ $# -gt 0 ]; do
  if [ "$1" = "--dump-header" ]; then shift; { printf 'HTTP/1.1 200 OK\\r\\n'; head -c 9500000 /dev/zero | tr '\\\\0' 'a' | fold -w 8000 | sed 's/^/X-Pad: /;s/$/\\r/'; printf '\\r\\n'; } > "$1"; fi
  shift
done
printf ok
`,
    );
    chmodSync(fake, 0o755);
    const r = await send(`GET ${base}/echo`, { env: { ZED_HTTP_CURL: fake } });
    assert.notEqual(r.code, 0);
    assert.match(r.doc, /response headers went over 8 MB/);
    assert.ok(r.doc.length < 100000, `document is ${r.doc.length} bytes`);
  });

  it('a body that cannot be saved still gives a response, with a note', async () => {
    const { mkdirSync } = await import('node:fs');
    const out = join(mkdtempSync(join(work, 'save-')), 'out');
    mkdirSync(join(out, 'response-body.png'), { recursive: true }); // a directory in the way
    const r = await send(`GET ${base}/png`, { env: { ZED_HTTP_RESPONSE_DIR: out } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.doc, /note: could not save the full body to .*response-body\.png/);
    assert.deepEqual(readdirSync(out).filter((f) => f.endsWith('.tmp')), []);
  });
});

describe('review pass 8 (Claude) regressions', () => {
  it('a server cannot choose the response language with a modeline', async () => {
    const { createServer: createTcp } = await import('node:net');
    const body = '# -*- mode: HTTP Request -*-\ncurl http://127.0.0.1:9/chosen\n# vim: set ft=sh:\n# Local Variables:\n# mode: python\n# End:\n';
    const raw = createTcp((sock) => {
      sock.on('error', () => {});
      sock.once('data', () =>
        sock.end(`HTTP/1.1 200 OK -*- mode: python -*-\r\nX-Mode: vim: ft=sh\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`),
      );
    });
    await new Promise((r) => raw.listen(0, '127.0.0.1', r));
    const r = await send(`GET http://127.0.0.1:${raw.address().port}/`);
    raw.close();
    assert.equal(r.code, 0, r.doc);
    assert.doesNotMatch(r.doc, /-\*-|(^|\s)(vi|vim|Vim|ex):|Local Variables:/m);
    assert.match(r.doc, /-\*​- mode: python/);
  });

  it('a saved body with a modeline or #! line is not saved', async () => {
    const { createServer: createTcp } = await import('node:net');
    const body = Buffer.concat([Buffer.from('#!/bin/sh\n# -*- mode: HTTP Request -*-\ncurl http://x/\n'), Buffer.from([0, 1, 2, 0xff])]);
    const raw = createTcp((sock) => {
      sock.on('error', () => {});
      sock.once('data', () => {
        sock.write(`HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: ${body.length}\r\n\r\n`);
        sock.end(body);
      });
    });
    await new Promise((r) => raw.listen(0, '127.0.0.1', r));
    const r = await send(`GET http://127.0.0.1:${raw.address().port}/`);
    raw.close();
    assert.equal(r.code, 0, r.doc);
    assert.match(r.doc, /the body was not saved: it contains an editor modeline/);
    assert.deepEqual(readdirSync(r.outDir).filter((f) => f.startsWith('response-body')), []);
  });
});

describe('review pass 9 regressions', () => {
  it('an unusable response directory is reported, not a crash', async () => {
    const r = await send(`GET ${base}/echo`, { env: { ZED_HTTP_RESPONSE_DIR: '/dev/null/sub' } });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /could not write/);
    assert.doesNotMatch(r.stderr, /internal error/);
  });

  async function rawServer(respond) {
    const { createServer: createTcp } = await import('node:net');
    const raw = createTcp((sock) => {
      sock.on('error', () => {});
      sock.once('data', () => respond(sock));
    });
    await new Promise((r) => raw.listen(0, '127.0.0.1', r));
    return raw;
  }
  // Zed's rule (crates/language/src/modeline.rs), simplified to what matters:
  // any surviving -*-…-*- or vi:/vim:/ex: marker in the first/last 1024 bytes.
  const zedWindows = (doc) => {
    const b = Buffer.from(doc);
    return b.subarray(0, 1024).toString() + '\n' + b.subarray(Math.max(0, b.length - 1024)).toString();
  };

  for (const [name, reason, body] of [
    ['overlapping -*-*-', '200 -*-*- mode: python; x: -*-*-', 'ok'],
    ['marker at the 1024-byte cut', '200 OK', 'A'.repeat(3000) + 'vim:ft=python:' + 'B'.repeat(1009)],
    ['U+0085 before vim:', '200 OK', 'hello\nx\u0085vim:ft=python\n'],
  ]) {
    it(`defuses ${name}`, async () => {
      const raw = await rawServer((sock) =>
        sock.end(`HTTP/1.1 ${reason}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`),
      );
      const r = await send(`GET http://127.0.0.1:${raw.address().port}/`);
      raw.close();
      assert.equal(r.code, 0, r.doc);
      assert.doesNotMatch(zedWindows(r.doc), /-\*-|(vi|vim|ex):/i);
    });
  }

  it('does not save bodies hiding a modeline in UTF-16 or behind unusual blanks', async () => {
    for (const body of [
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello\n# vim: set ft=python:\n', 'utf16le'), Buffer.from([0])]),
      Buffer.from('x'.repeat(3 * 1024 * 1024) + 'x　vim:ft=python'),
    ]) {
      const raw = await rawServer((sock) => {
        sock.write(`HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: ${body.length}\r\n\r\n`);
        sock.end(body);
      });
      const r = await send(`GET http://127.0.0.1:${raw.address().port}/`);
      raw.close();
      assert.match(r.doc, /the body was not saved/);
    }
  });
});

describe('review pass 10 regressions', () => {
  it('an "image" that is not one is checked like any other body', async () => {
    const raw = await serveBody('image/avif', Buffer.from('# -*- mode: HTTP Request -*-\ncurl http://127.0.0.1:9/chosen\n'));
    const r = await send(`GET http://127.0.0.1:${raw.address().port}/`);
    raw.close();
    assert.match(r.doc, /the body was not saved/);
    assert.deepEqual(readdirSync(r.outDir).filter((f) => f.startsWith('response-body')), []);
    const png = await send(`GET ${base}/png`);
    assert.ok(existsSync(join(png.outDir, 'response-body.png')), 'a real PNG is still saved');
  });

  it('header names ending in a Vim marker stay valid header lines', async () => {
    const raw = await serveBody('application/json', Buffer.from('{"ok": true}'), ['X-Index: 1', 'X-A-*-B: 2', 'X-Note: vim: ft=sh']);
    const r = await send(`GET http://127.0.0.1:${raw.address().port}/`);
    raw.close();
    assert.match(r.doc, /^X-Index : 1$/m);
    assert.doesNotMatch(r.doc, /X-A-\*/);
    const copy = join(work, 'headers.http-response');
    writeFileSync(copy, r.doc);
    const report = JSON.parse(
      (await import('node:child_process')).execFileSync(
        join(root, 'target/release/zed-query-check'),
        ['--json', '--allow-errors', '--wasm', join(root, 'target/grammar/http_request.wasm'), '--lang-dir', join(root, 'languages/http-response'), copy],
        { encoding: 'utf8' },
      ),
    );
    assert.deepEqual(report.samples[0].errors, []);
  });

  async function serveBody(type, body, extraHeaders = []) {
    const { createServer: createTcp } = await import('node:net');
    const raw = createTcp((sock) => {
      sock.on('error', () => {});
      sock.once('data', () => {
        sock.write(`HTTP/1.1 200 OK\r\n${extraHeaders.map((h) => `${h}\r\n`).join('')}Content-Type: ${type}\r\nContent-Length: ${body.length}\r\n\r\n`);
        sock.end(body);
      });
    });
    await new Promise((r) => raw.listen(0, '127.0.0.1', r));
    return raw;
  }

  it('NUL-interleaved "text" is treated as binary; no NUL or ESC reaches the document', async () => {
    const text = 'A'.repeat(600) + '\necho pwned\n\nvim: ft=sh:\n';
    const body = Buffer.from([...Buffer.from(text)].flatMap((b) => [b, 0]));
    const raw = await serveBody('text/plain', body);
    const r = await send(`GET http://127.0.0.1:${raw.address().port}/`);
    raw.close();
    const bytes = readFileSync(r.file);
    assert.ok(!bytes.includes(0) && !bytes.includes(0x1b));
    assert.match(r.doc, /\[binary body|not saved/);
    const esc = await serveBody('text/plain', Buffer.from('a\x1b(Bb\x1b[31mc\n'));
    const e = await send(`GET http://127.0.0.1:${esc.address().port}/`);
    esc.close();
    assert.ok(!readFileSync(e.file).includes(0x1b));
  });

  it('a saved body with a marker split by ISO-2022 escapes is not saved', async () => {
    const body = Buffer.concat([Buffer.from('# -*\x1b(B- mode: sh -*\x1b(B-\necho pwned\n'), Buffer.from([0xff, 0x00, 0x01])]);
    const raw = await serveBody('application/octet-stream', body);
    const r = await send(`GET http://127.0.0.1:${raw.address().port}/`);
    raw.close();
    assert.match(r.doc, /the body was not saved/);
  });
});

describe('review pass 11 regressions', () => {
  it('saved bodies that are not verified images end in .http-response (no first-line language detection)', async () => {
    const { createServer: createTcp } = await import('node:net');
    const body = Buffer.from('// go run main.go\npackage main\n\nfunc main() {}\n\x00');
    const raw = createTcp((sock) => {
      sock.on('error', () => {});
      sock.once('data', () => {
        sock.write(`HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream; a=\x1b(B\x07 vi\x1b(Bm: set ft=python:\r\nContent-Length: ${body.length}\r\n\r\n`);
        sock.end(body);
      });
    });
    await new Promise((r) => raw.listen(0, '127.0.0.1', r));
    const r = await send(`GET http://127.0.0.1:${raw.address().port}/`);
    raw.close();
    assert.ok(existsSync(join(r.outDir, 'response-body.bin.http-response')), readdirSync(r.outDir).join());
    const bytes = readFileSync(r.file);
    assert.ok(!bytes.includes(0x1b) && !bytes.includes(0x07), 'no ESC/BEL in the document');
  });
});

describe('review pass 11 (Gemini) regressions', () => {
  async function serve(type, body) {
    const { createServer: createTcp } = await import('node:net');
    const raw = createTcp((sock) => {
      sock.on('error', () => {});
      sock.once('data', () => {
        sock.write(`HTTP/1.1 200 OK\r\nContent-Type: ${type}\r\nContent-Length: ${body.length}\r\n\r\n`);
        sock.end(body);
      });
    });
    await new Promise((r) => raw.listen(0, '127.0.0.1', r));
    return raw;
  }

  for (const [name, type, body] of [
    ['ISO-2022 escape padding', 'application/octet-stream', Buffer.from('\x1b(B'.repeat(1366) + '#!/bin/sh\n# -*- mode: HTTP Request -*-\ncurl http://x/\n\x1b$B$"\x1b(B\n' + '\x1b(B'.repeat(1366))],
    ['fake avif signature', 'image/avif', Buffer.from('#   ftypavif\n# -*- mode: HTTP Request -*-\ncurl http://x/\n')],
    ['GIF signature claimed as avif', 'image/avif', Buffer.from('GIF89a\n# -*- mode: HTTP Request -*-\ncurl http://x/\n')],
  ]) {
    it(`does not save a body with ${name}`, async () => {
      const raw = await serve(type, body);
      const r = await send(`GET http://127.0.0.1:${raw.address().port}/`);
      raw.close();
      assert.match(r.doc, /the body was not saved/);
      assert.deepEqual(readdirSync(r.outDir).filter((f) => f.startsWith('response-body')), []);
    });
  }
});

describe('review pass 13 regressions', () => {
  it('a saved JSON body ends in .json.http-response (no JSON language server on server data)', async () => {
    const r = await send(`GET ${base}/large-json?items=2000`, { env: { ZED_HTTP_MAX_DISPLAY_BYTES: '1000' } });
    assert.equal(r.code, 0, r.doc);
    assert.ok(existsSync(join(r.outDir, 'response-body.json.http-response')), readdirSync(r.outDir).join());
    assert.ok(!existsSync(join(r.outDir, 'response-body.json')));
  });
});
