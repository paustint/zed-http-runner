// The tree-sitter grammar decides where gutter buttons appear and what text
// Zed hands to the task; cli/lib/document.mjs decides what the CLI sends for
// a cursor row or a selection. They must agree. This compares them on every
// sample, every corpus input and a batch of generated documents.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { firstRequest, parseDocument } from '../cli/lib/document.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const WASM = join(root, 'target/grammar/http_request.wasm');
const CHECKER = join(root, 'target/release/zed-query-check');
const LANG = join(root, 'languages/http-request');
for (const needed of [WASM, CHECKER]) {
  if (!existsSync(needed)) throw new Error(`${needed} is missing; run scripts/verify.sh first`);
}

function grammarView(files) {
  const out = execFileSync(CHECKER, ['--json', '--allow-errors', '--wasm', WASM, '--lang-dir', LANG, ...files], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return JSON.parse(out).samples;
}

function compare(report) {
  const text = readFileSync(report.file, 'utf8');
  const parsed = parseDocument(text);
  // A request the CLI calls malformed must not have a ▶ either.
  const jsRows = parsed.blocks
    .filter((b) => b.kind === 'curl' || (b.kind === 'request' && !b.problems.length))
    .map((b) => b.startLine);
  const tsRows = report.runnables.map((r) => r.row);
  if (report.errors.length) return; // only well-formed documents have to agree
  assert.deepEqual(jsRows, tsRows, `${report.file}: request start rows\n${text}`);
  for (const r of report.runnables) {
    const block = parsed.blocks.find((b) => b.startLine === r.row);
    const captured = firstRequest(parseDocument(r.captures.request));
    assert.equal(captured.count, 1, `${report.file} row ${r.row}: captured text holds one request`);
    assert.equal(captured.block.kind, block.kind);
    if (block.kind === 'request') {
      assert.deepEqual(block.problems, [], `${report.file} row ${r.row}: the CLI refuses what the grammar accepts`);
      for (const key of ['method', 'url', 'version', 'body']) {
        assert.deepEqual(captured.block[key], block[key], `${report.file} row ${r.row}: ${key}`);
      }
      assert.deepEqual(captured.block.headers, block.headers);
    } else {
      assert.equal(captured.block.text.trimEnd(), block.text.trimEnd(), `${report.file} row ${r.row}: curl text`);
    }
  }
}

function corpusInputs() {
  const dir = join(root, 'grammar/test/corpus');
  const inputs = [];
  for (const name of readdirSync(dir)) {
    const text = readFileSync(join(dir, name), 'utf8');
    const re = /^={3,}\n(.*)\n={3,}\n\n([\s\S]*?)\n---\n/gm;
    for (let m; (m = re.exec(text)); ) inputs.push({ name: `${name}: ${m[1]}`, input: m[2] });
  }
  return inputs;
}

// Building blocks for generated documents (each ends with a newline).
const PIECES = [
  '\n',
  '# a comment\n',
  '// another comment\n',
  '### separator\n',
  '###\n',
  '@host = localhost:8080\n',
  'GET http://{{host}}/a\n',
  'GET http://x/b HTTP/1.1\nAccept: */*\n',
  'POST http://x/c\nContent-Type: application/json\n\n{\n  "a": 1\n}\n',
  'POST http://x/d\nX: 1\n{"direct": true}\n',
  'PUT http://x/e\n\n\n<xml/>\n\n',
  'https://example.com/bare\n',
  'DELETE http://x/f\n# trailing comment\nX-A: b\n',
  "curl 'http://x/g' -H 'a: b'\n",
  "curl http://x/h \\\n  -H 'c: d' \\\n  --data-raw '{\"x\": 1}'\n",
  "curl http://x/i --data-raw '{\n  \"multi\": true\n}'\n",
  "curl http://x/j --data-raw $'it\\'s\\n' # comment\n",
  'GETTING STARTED is not a request\n',
  // Shapes the first reviews found disagreements in:
  'GET http://x/k\nhttps://example.com/l\n',
  'GET http://h/q?n={{$randomInt 1 100}}&u={{ user }}\n',
  'GET https://{{user}}@h/m#{{frag}}\n',
  'POST http://x/n\n\n{\n  // c\nDELETE FROM t\n# y\nhttps://z\nHTTP/1.1 uses\ncurl http://x\n@a = b\n}\n',
  'curl http://x/o ### note\n',
  "curl http://x/p a$ $\"loc\" \\\n  # comment ends it\n",
  "curl -H 'a: b'#x \\\n  http://x/q\n",
  'curl -H#x \\\n  http://x/r\n',
  'curl http://x/s `unclosed\n',
  'GET http://x/t\nX-A: 1\nhttp:x\n',
  'GET http://x/u\nhttps:/x/y\n',
  'POST http://x/v\nContent-Type: text/plain\nHTTP/2 is the body\n',
  "curl http://x/w `a'b`\n",
  'curl "$(a"b)" http://x/y\n',
  "curl http://x/z ${a'b\n",
  "curl $'\\c' http://x/aa\n",
  'curl http://x/ab\\\n#frag \\\n  -H a\n',
  'GET http://x/ac # note\nAccept: */*\n',
  'POST http://x/ae HTTP/1.1 # create\nContent-Type: application/json\n\n{"a": 1}\n',
  'curl -H\\\n#x \\\n  http://x/af\n',
  'GET http://x/ag http://x/ah\n',
  'GET http://x/ai HTTP/1.1 curl http://x/aj\n',
  'POST : http://x/ak\nX: y\n',
  'http://x/al https://x/am\n',
  'GET http://x/an @v = 1\n',
  'GET http://x/ao ### not a separator\n',
  'GET http://x/' + '{{a}}'.repeat(30) + ' x\n',
  'curl http://x/ap curl\\\n  http://x/aq\n',
  "curl http://x/ar -H 'X-A: 1'#\\\nGET http://x/as\n",
  'GET http://x/{{a}/b\n',
  'GET http://x/at{{\n',
  'GET http://x/{a}/b\n',
  'GET {{host\n',
  'GET http://x/aw HTTP/1.1GET http://x/ax\n',
  'curl http://x/bb 2>&1#note \\\nGET http://x/bc\n',
  'GET http://x/ay HTTP/1.1curl http://x/az\n',
  'GET http://x/ba HTTP/1.1/x\nX: y\n',
  'GET {{a}/b HTTP/1.1\n',
  'POST http://x/au\n\ncurl\\\nbody line 2\n',
  'GET http://x/av\nAccept: */*\ncurl\\\nfoo\n',
  'GET http://x/ad\u00a0e\n',
];

function generated(count, seed = 1) {
  let s = seed;
  const rand = (n) => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s % n;
  };
  const docs = [];
  for (let k = 0; k < count; k++) {
    let doc = '';
    const len = 2 + rand(8);
    for (let j = 0; j < len; j++) doc += PIECES[rand(PIECES.length)];
    if (rand(3) === 0) doc = doc.replace(/\n$/, ''); // no newline at end of file
    docs.push(doc);
  }
  return docs;
}

describe('grammar and CLI agree on requests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zed-http-consistency-'));

  it('samples and examples', () => {
    const files = [
      ...readdirSync(join(root, 'test/samples')).map((f) => join(root, 'test/samples', f)),
      join(root, 'examples/try-me.http'),
    ];
    for (const report of grammarView(files)) {
      assert.deepEqual(report.errors, [], report.file);
      compare(report);
    }
  });

  it('every corpus input', () => {
    const files = corpusInputs().map(({ input }, k) => {
      const file = join(dir, `corpus-${k}.http`);
      writeFileSync(file, input);
      return file;
    });
    for (const report of grammarView(files)) compare(report);
  });

  it('1000 generated documents', () => {
    const docs = generated(1000);
    const files = docs.map((doc, k) => {
      const file = join(dir, `gen-${k}.http`);
      writeFileSync(file, doc);
      return file;
    });
    const reports = grammarView(files);
    const clean = reports.filter((r) => r.errors.length === 0);
    // "GETTING STARTED…" at the top level is an error by design; most docs are clean.
    assert.ok(clean.length > 300, `only ${clean.length} generated documents parsed cleanly`);
    for (const report of reports) compare(report);
  });
});
