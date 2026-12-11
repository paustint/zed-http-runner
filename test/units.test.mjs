import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseCurlArgs, parseSize } from '../cli/lib/curl.mjs';
import { firstRequest, makeSubstituter, parseDocument, requestAtRow } from '../cli/lib/document.mjs';
import { decodeBody, extensionFor, finalHeaderBlock, renderResponse } from '../cli/lib/format.mjs';
import { prettyJson } from '../cli/lib/json.mjs';
import { scanCommand } from '../cli/lib/shell.mjs';

const words = (src, opts) => {
  const r = scanCommand(src, 0, opts);
  assert.deepEqual(r.errors.map((e) => e.message), [], `unexpected errors for ${src}`);
  return r.words;
};
const errorsOf = (src) => scanCommand(src).errors.map((e) => e.message);

describe('shell word splitting', () => {
  it('handles the quoting browsers produce', () => {
    assert.deepEqual(words(`curl 'https://x/a?b=1&c=2' -H 'a: "q"'`), ['curl', 'https://x/a?b=1&c=2', '-H', 'a: "q"']);
    assert.deepEqual(words(`curl "a \\"b\\" \\$c \\\\ \\x"`), ['curl', 'a "b" $c \\ \\x']);
    assert.deepEqual(words(`curl a'b c'"d"\\ e`), ['curl', 'ab cd e']);
  });

  it('joins backslash-newline continuations (LF and CRLF)', () => {
    assert.deepEqual(words('curl \\\n  -H x \\\r\n  url'), ['curl', '-H', 'x', 'url']);
    assert.deepEqual(words('curl ab\\\ncd'), ['curl', 'abcd']);
  });

  it("decodes $'…' like bash", () => {
    assert.deepEqual(words(`curl $'it\\'s\\n\\t\\\\ \\u00e9 \\x41\\101 \\U0001F600 \\cA'`), [
      'curl',
      "it's\n\t\\ é AA 😀 \x01",
    ]);
    assert.deepEqual(words(`curl $'\\xc3\\xa9'`), ['curl', 'é']); // raw UTF-8 bytes
    assert.match(errorsOf(`curl $'\\xff'`)[0], /not valid UTF-8/);
  });

  it('ends the command at an unquoted newline or a comment', () => {
    const src = "curl a 'multi\nline' b\nnext line";
    const r = scanCommand(src);
    assert.deepEqual(r.words, ['curl', 'a', 'multi\nline', 'b']);
    assert.equal(src[r.end], '\n');
    assert.equal(src.slice(r.end + 1), 'next line');
    assert.deepEqual(scanCommand('curl a # comment \\\ncurl b').words, ['curl', 'a']);
    assert.deepEqual(words('curl a#b'), ['curl', 'a#b']);
  });

  it('expands a leading ~ only when given a home directory', () => {
    assert.deepEqual(words('curl --cacert ~/ca.pem x~y', { home: '/h' }), ['curl', '--cacert', '/h/ca.pem', 'x~y']);
    assert.deepEqual(words('curl ~/ca.pem'), ['curl', '~/ca.pem']);
  });

  it('refuses expansions, substitutions and operators, once each', () => {
    for (const [src, re] of [
      ['curl $HOME', /expansion "\$HOME"/],
      ['curl "${TOKEN}"', /expansion "\$\{TOKEN\}"/],
      ['curl x/$(id; rm -rf /)', /expansion "\$\(id; rm -rf \/\)"/],
      ['curl `id`', /backticks/],
      ['curl "a`id`"', /backticks/],
      ['curl a; rm -rf /', /operator ";"/],
      ['curl a | sh', /operator "\|"/],
      ['curl a && b', /operator "&&"/],
      ['curl a > f', /operator ">"/],
      ['curl a 2>&1', /operator ">&"/],
      ['curl (a)', /operator "\("/],
      ["curl 'unterminated", /unterminated single quote/],
      ['curl "unterminated', /unterminated double quote/],
      ["curl $'unterminated", /unterminated \$'…'/],
    ]) {
      const errors = errorsOf(src);
      assert.ok(errors.some((e) => re.test(e)), `${src}: ${errors}`);
    }
    assert.equal(errorsOf('curl x/$(id; rm -rf /)').length, 1);
  });

  it('refuses NUL bytes anywhere and handles very long $\'…\' strings', () => {
    for (const src of ["curl $'a\\x00b'", "curl $'\\0'", "curl $'\\u0000'", "curl 'a\0b'", 'curl "a\0b"', 'curl a\\\0b']) {
      assert.match(errorsOf(src).join(), /NUL/, JSON.stringify(src));
    }
    const started = Date.now();
    const many = scanCommand('curl http://x ' + ';a'.repeat(200000));
    assert.ok(Date.now() - started < 2000);
    assert.equal(many.errors.length, 21);
    const long = 'x'.repeat(300000);
    assert.equal(words(`curl $'${long}'`)[1].length, 300000);
  });

  it('keeps metacharacters inside quotes literal', () => {
    assert.deepEqual(words(`curl '$(id)' $'$(id)' "\\$(id)" '\`id\`' 'a;b|c&&d>e'`), [
      'curl', '$(id)', '$(id)', '$(id)', '`id`', 'a;b|c&&d>e',
    ]);
  });
});

describe('curl option checks', () => {
  const ok = (args, opts) => {
    const r = parseCurlArgs(args, opts);
    assert.deepEqual(r.errors, []);
    return r;
  };

  it('accepts Chrome and Firefox output', () => {
    const r = ok(['https://x/', '-H', 'accept: */*', '-b', 'a=b; c=d', '--data-raw', '{"a":1}', '--compressed']);
    assert.equal(r.method, 'POST');
    assert.equal(r.url, 'https://x/');
    assert.deepEqual(r.args.slice(-2), ['--url', 'https://x/']);
    assert.equal(ok(['https://x/', '--compressed', '-X', 'POST', '-H', 'A: b']).method, 'POST');
  });

  it('splits bundled short options and attached values', () => {
    const r = ok(['-sSLXPOST', '-H"x: 1"', '-m5', 'http://x']);
    assert.ok(r.args.includes('-L'));
    assert.deepEqual(r.args.slice(r.args.indexOf('-X'), r.args.indexOf('-X') + 2), ['-X', 'POST']);
    assert.ok(r.maxTime === 5 && r.followsRedirects);
    assert.ok(!r.args.includes('-s') && !r.args.includes('-S'));
  });

  it('works out the method like curl does', () => {
    assert.equal(ok(['http://x']).method, 'GET');
    assert.equal(ok(['-d', 'a=1', 'http://x']).method, 'POST');
    assert.equal(ok(['-G', '-d', 'a=1', 'http://x']).method, 'GET');
    assert.equal(ok(['-I', 'http://x']).method, 'HEAD');
    assert.equal(ok(['-F', 'a=b', 'http://x']).method, 'POST');
    assert.equal(ok(['-X', 'patch', 'http://x']).method, 'PATCH');
  });

  it('sends -X HEAD as --head', () => {
    const r = ok(['-X', 'HEAD', 'http://x']);
    assert.ok(r.args.includes('--head') && !r.args.includes('-X'));
    assert.match(r.warnings.join(), /--head/);
  });

  it('drops output options with a note', () => {
    const r = ok(['-o', 'out.json', '-D', 'h.txt', '-w', '%{http_code}', '-O', '-i', '-v', 'http://x']);
    assert.deepEqual(r.args, ['--url', 'http://x']);
    assert.equal(r.warnings.length, 4);
  });

  it('refuses options that write files, read config or add transfers', () => {
    for (const args of [
      ['-K', 'cfg', 'http://x'],
      ['-c', 'jar', 'http://x'],
      ['--libcurl', 'x.c', 'http://x'],
      ['--trace', 't', 'http://x'],
      ['--next', 'http://y'],
      ['-Z', 'http://x'],
      ['--variable', 'h@/etc/passwd', 'http://x'],
      ['-n', 'http://x'],
      ['--frobnicate', 'http://x'],
      ['-%', 'http://x'],
      ['--unix-socket', '/var/run/docker.sock', 'http://x/containers/json'],
      ['--url', '@urls.txt'],
      ['@urls.txt'],
    ]) {
      assert.ok(parseCurlArgs(args).errors.length > 0, args.join(' '));
    }
  });

  it('refuses local file reads unless allowed', () => {
    const cases = [
      ['-d', '@/etc/passwd'],
      ['--data-binary', '@file'],
      ['--json', '@f.json'],
      ['--data-urlencode', 'name@file'],
      ['--data-urlencode', '@file'],
      ['-F', 'upload=@file.png'],
      ['-F', 'text=<file.txt'],
      ['-H', '@headers.txt'],
      ['-b', 'cookies.txt'],
      ['-T', 'file'],
      ['--url-query', '+a@file'],
    ];
    for (const extra of cases) {
      const r = parseCurlArgs([...extra, 'http://x']);
      assert.match(r.errors.join(), /local file/, extra.join(' '));
      assert.deepEqual(parseCurlArgs([...extra, 'http://x'], { allowFileReads: true }).errors, [], extra.join(' '));
    }
    // Not file reads:
    ok(['--data-raw', '@literal', '--data-urlencode', 'a=b@c', '-F', 'a=b', '-b', 'k=v', 'http://x']);
  });

  it('needs exactly one URL', () => {
    assert.match(parseCurlArgs(['-H', 'a: b']).errors.join(), /no URL/);
    assert.match(parseCurlArgs(['http://a', 'http://b']).errors.join(), /2 URLs/);
    assert.match(parseCurlArgs(['--url', 'http://a', 'http://b']).errors.join(), /2 URLs/);
    assert.deepEqual(ok(['--', '-weird']).args, ['--url', '-weird']);
  });

  it('review findings: -F part headers from files, system credentials, TLS files, -z files', () => {
    for (const args of [
      ['-F', 'a=b;headers=@/etc/hostname'],
      ['-F', 'a=b;HEADERS="</etc/hostname"'],
      ['--cert', 'client.pem'],
      ['-E', 'client.pem'],
      ['--key', 'k.pem'],
      ['--cacert', 'ca.pem'],
      ['--pinnedpubkey', 'key.pem'],
      ['-z', '/etc/passwd'],
    ]) {
      assert.match(parseCurlArgs([...args, 'http://x']).errors.join(), /local file/, args.join(' '));
      assert.deepEqual(parseCurlArgs([...args, 'http://x'], { allowFileReads: true }).errors, [], args.join(' '));
    }
    for (const args of [['--ntlm'], ['--ntlm-wb'], ['--negotiate'], ['--proxy-negotiate'], ['--delegation', 'always'], ['--doh-url', 'https://d/'], ['--ssl-auto-client-cert']]) {
      assert.match(parseCurlArgs([...args, '-u', ':', 'http://x']).errors.join(), /not supported/, args.join(' '));
    }
    ok(['--pinnedpubkey', 'sha256//abc=', '-z', 'Wed, 01 Jan 2025 00:00:00 GMT', 'http://x']);
  });

  it('review findings: negated flags, -X HEAD, -I with -X, -G with -F, -m 0', () => {
    const noHead = ok(['--no-head', 'http://x']);
    assert.equal(noHead.method, 'GET');
    assert.equal(noHead.nobody, false);
    assert.equal(ok(['-d', 'a=1', '--no-get', 'http://x']).method, 'POST');
    assert.match(parseCurlArgs(['--no-no-buffer', 'http://x']).errors.join(), /not supported/);
    const twoX = ok(['-X', 'POST', '-X', 'HEAD', 'http://x']);
    assert.deepEqual(twoX.args, ['--head', '--url', 'http://x']);
    assert.ok(twoX.nobody);
    const headData = ok(['-X', 'HEAD', '-d', 'x', 'http://x']);
    assert.ok(headData.args.includes('-X') && !headData.nobody, 'no rewrite when there is a body');
    const iPost = ok(['-I', '-X', 'POST', 'http://x']);
    assert.equal(iPost.method, 'POST');
    assert.ok(iPost.nobody);
    assert.equal(ok(['-G', '-F', 'a=1', 'http://x']).method, 'POST');
    const m0 = ok(['-m', '0', 'http://x']);
    assert.equal(m0.maxTime, null);
    assert.ok(!m0.args.includes('-m'));
    assert.match(m0.warnings.join(), /not a positive number/);
  });

  it('review pass 2: rewriting -X HEAD never shifts values into option slots', () => {
    const r = ok(['-X', 'HEAD', '-A', '-X', '-k', '-H', '-H@/etc/passwd', 'http://x']);
    // -A takes "-X" as its value and -H takes "-H@/etc/passwd" as a header, exactly as curl reads them.
    assert.deepEqual(r.args, ['-A', '-X', '-k', '-H', '-H@/etc/passwd', '--head', '--url', 'http://x']);
    const g = ok(['-X', 'HEAD', '-G', '-d', 'a=1', 'http://x']);
    assert.ok(g.nobody && g.args.includes('--head') && !g.args.includes('-X'));
  });

  it('review pass 2: anyauth, SOCKS, -b @file, -z paths', () => {
    for (const args of [['--anyauth'], ['--proxy-anyauth'], ['--socks5', 'h:1080'], ['--preproxy', 'socks5://h'], ['-x', 'socks5h://h:1080'], ['-x', 'SOCKS4://h']]) {
      assert.match(parseCurlArgs([...args, 'http://x']).errors.join(), /not supported/, args.join(' '));
    }
    ok(['-x', 'http://proxy:3128', 'http://x']);
    for (const v of ['@/tmp/cookies=1.txt', '/tmp/test-1', 'cookies']) {
      const flag = v.startsWith('/tmp/test') ? '-z' : '-b';
      assert.match(parseCurlArgs([flag, v, 'http://x']).errors.join(), /local file/, `${flag} ${v}`);
    }
    for (const date of ['20250101', '2025-01-01', '2025-01-01T12:00:00Z', 'Wed, 01 Jan 2025 00:00:00 GMT', '-01 Jan 2025']) {
      ok(['-z', date, 'http://x']);
    }
  });

  it('review pass 3: whitespace before ;headers=, -b empty, -m forms, strict -z dates', () => {
    for (const v of ['a=b;\nheaders=@/f', 'a=b;\vheaders=@/f', 'a=b;\fheaders=@/f', 'a=b;\r\nheaders=@/f', 'a=(;\nheaders=</f']) {
      assert.match(parseCurlArgs(['-F', v, 'http://x']).errors.join(), /local file/, JSON.stringify(v));
    }
    ok(['-L', '-b', '', 'http://x']);
    for (const m of ['0x10', '1e10', '-1', '']) {
      const r = ok(['-m', m, 'http://x']);
      assert.equal(r.maxTime, null, m);
    }
    assert.equal(ok(['-m', '5', '-m', '0', 'http://x']).maxTime, 5);
    assert.equal(ok(['-m', '2.5', 'http://x']).maxTime, 2.5);
    for (const z of ['99-foo-99', '99999999', 'notes.txt', '20251399']) {
      assert.match(parseCurlArgs(['-z', z, 'http://x']).errors.join(), /local file/, z);
    }
  });

  it('review pass 5: --max-filesize can only lower the cap, sizes in plain bytes', () => {
    assert.equal(ok(['--max-filesize', '0', 'http://x']).maxFilesize, null);
    assert.deepEqual(ok(['--max-redirs', '-1', 'http://x']).args.slice(0, 2), ['--max-redirs', '50']);
    assert.deepEqual(ok(['--max-redirs', '5', 'http://x']).args.slice(0, 2), ['--max-redirs', '5']);
    const clamped = ok(['-m', '2000000', 'http://x']);
    assert.equal(clamped.maxTime, 3600);
    assert.deepEqual(clamped.args.slice(0, 2), ['-m', '3600'], 'curl gets the clamped value');
    assert.equal(ok(['--max-filesize', '10k', 'http://x']).maxFilesize, 10240);
    assert.ok(!ok(['--max-filesize', '10k', 'http://x']).args.includes('--max-filesize'));
    assert.equal(parseSize('1G'), 1024 ** 3);
    assert.equal(parseSize('1.5M'), 1572864);
    assert.ok(Number.isNaN(parseSize('-1')) && Number.isNaN(parseSize('1T')));
  });

  it('accepts --no-<flag> for boolean options only', () => {
    ok(['--no-compressed', '--no-keepalive', 'http://x']);
    assert.ok(parseCurlArgs(['--no-header', 'x', 'http://x']).errors.length);
  });
});

describe('document model', () => {
  const doc = `@host = localhost:1
@base = http://{{host}}/api

### one
# @name first
GET {{base}}/a HTTP/1.1
Accept: application/json
# X-Off: 1

### two
POST {{base}}/b
Content-Type: application/json

{
  "a": 1,

  "b": "# not a comment"
}


### three
curl 'http://x/c' \\
  -H 'a: b' --data-raw '{
  "multi": "line"
}'
# between
curl http://x/d
GET http://x/e
X-A: 1
{"direct": true}
###
https://example.com/bare

POST http://x/f
X: y

GET http://x/g
`;
  const parsed = parseDocument(doc);
  const kinds = parsed.blocks.map((b) => `${b.kind}@${b.startLine}-${b.endLine}`);

  it('splits blocks like the grammar does', () => {
    assert.deepEqual(kinds, [
      'variable@0-0', 'variable@1-1', 'separator@3-3', 'comment@4-4', 'request@5-7',
      'separator@9-9', 'request@10-17', 'separator@20-20', 'curl@21-24', 'comment@25-25',
      'curl@26-26', 'request@27-29', 'separator@30-30', 'request@31-31', 'request@33-34',
      'request@36-36',
    ]);
  });

  it('parses request parts', () => {
    const [a, b] = parsed.blocks.filter((x) => x.kind === 'request');
    assert.equal(a.method, 'GET');
    assert.equal(a.version, 'HTTP/1.1');
    assert.deepEqual(a.headers, [['Accept', 'application/json']]);
    assert.equal(a.body, null);
    assert.equal(b.body, '{\n  "a": 1,\n\n  "b": "# not a comment"\n}');
    const direct = parsed.blocks.find((x) => x.kind === 'request' && x.url === 'http://x/e');
    assert.equal(direct.body, '{"direct": true}');
    const bare = parsed.blocks.find((x) => x.url === 'https://example.com/bare');
    assert.equal(bare.method, 'GET');
    const f = parsed.blocks.find((x) => x.url === 'http://x/f');
    assert.equal(f.body, null, 'a following request line is not a body');
  });

  it('finds the request for a cursor row', () => {
    const at = (row) => {
      const b = requestAtRow(parsed, row);
      return b && (b.url ?? b.text.split('\n')[0]);
    };
    assert.equal(at(5), '{{base}}/a');
    assert.equal(at(7), '{{base}}/a');
    assert.equal(at(3), '{{base}}/a', 'separator line: first request below in its section');
    assert.equal(at(8), '{{base}}/a', 'blank line after a request: the request above');
    assert.equal(at(14), '{{base}}/b', 'inside the body');
    assert.equal(at(23), "curl 'http://x/c' \\", 'inside a multi-line curl');
    assert.equal(at(25), "curl 'http://x/c' \\", 'comment between: the one above');
    assert.equal(at(26), 'curl http://x/d');
    assert.equal(at(0), null, 'no request before the first separator');
  });

  it('resolves variables, including nested and system ones', () => {
    const vars = new Map([...parsed.variables, ['loop', '{{loop}}']]);
    const { substitute, unresolved } = makeSubstituter(vars, {
      now: () => new Date('2026-12-10T21:03:04Z'),
      random: () => 0.5,
      uuid: () => 'uuid-1',
    });
    assert.equal(substitute('{{base}}/x'), 'http://localhost:1/api/x');
    assert.equal(substitute('{{ host }}'), 'localhost:1');
    assert.equal(substitute('{{$timestamp}} {{$isoTimestamp}} {{$guid}} {{$randomInt 10 20}}'),
      '1796936584 2026-12-10T21:03:04.000Z uuid-1 15');
    assert.equal(substitute('{{$datetime rfc1123}}'), 'Thu, 10 Dec 2026 21:03:04 GMT');
    assert.equal(substitute('{{missing}} {{loop}} {{$processEnv HOME}}'), '{{missing}} {{loop}} {{$processEnv HOME}}');
    assert.deepEqual([...unresolved].sort(), ['$processEnv HOME', 'loop', 'missing']);
  });

  it('reports malformed requests', () => {
    const r = parseDocument('GET http://x\nnot a header\n').blocks[0];
    assert.match(r.problems[0], /expected a header/);
    const r2 = parseDocument('GET http://x extra words\n').blocks[0];
    assert.match(r2.problems[0], /expected "METHOD URL/);
  });

  it('review findings: block starts under a request, URLs with {{ … }}, bodies to ###', () => {
    const d = parseDocument('GET http://x/a\nhttps://example.com/b\n  https://example.com/c\nGET http://h/q?n={{$randomInt 1 100}}\nhttps://h/{{ v }}\nPOST http://x/d\n\n{\n  // jsonc\n# yaml\nDELETE FROM t;\nhttps://listed\nHTTP/1.1 uses keep-alive\n}\n### end\nGET http://x/e\nHTTP/1.1 999 X\n');
    assert.deepEqual(d.blocks.map((b) => `${b.kind}:${b.url ?? ''}`), [
      'request:http://x/a', 'request:https://example.com/b', 'request:https://example.com/c',
      'request:http://h/q?n={{$randomInt 1 100}}', 'request:https://h/{{ v }}', 'request:http://x/d',
      'separator:', 'request:http://x/e', 'response:',
    ]);
    assert.ok(d.blocks.every((b) => !b.problems?.length));
    assert.equal(d.blocks[5].body, '{\n  // jsonc\n# yaml\nDELETE FROM t;\nhttps://listed\nHTTP/1.1 uses keep-alive\n}');
  });

  it('review pass 2: variable chains are memoised and bounded', () => {
    const v = new Map([['v0', 'x']]);
    for (let k = 1; k <= 12; k++) v.set(`v${k}`, `{{v${k - 1}}}`.repeat(10));
    const started = Date.now();
    const { substitute, unresolved } = makeSubstituter(v);
    const out = substitute('{{v12}}{{v12}}');
    assert.ok(Date.now() - started < 2000);
    assert.ok(out.length <= 2 * 1024 * 1024);
    assert.ok(unresolved.size > 0);
  });

  it('review pass 3: spans, inline comments, non-ASCII spaces, curl\\ at EOF, file parts', () => {
    const kinds = (t) => parseDocument(t).blocks.map((b) => `${b.kind}${b.startLine}-${b.endLine}`).join(' ');
    assert.equal(kinds("curl http://x `a'b`\ncurl http://y 'c'"), 'curl0-0 curl1-1');
    assert.equal(kinds('curl "$(a"b)" http://x\ncurl "http://y"'), 'curl0-0 curl1-1');
    assert.equal(kinds("curl http://x ${a'b\nGET http://y'"), 'curl0-0 request1-1');
    assert.equal(kinds("curl $'\\c' http://x\nGET http://y"), 'curl0-0 request1-1');
    assert.equal(kinds('curl http://x/4\\\n#frag \\\n  -H a'), 'curl0-2');
    assert.equal(kinds('curl\\'), 'invalid0-0');
    const inline = parseDocument('GET http://x/a # note\nhttps://x/b // note\n').blocks;
    assert.deepEqual(inline.map((b) => [b.url, b.problems.length]), [['http://x/a', 0], ['https://x/b', 0]]);
    assert.equal(parseDocument('GET http://x/a\u00a0b').blocks[0].url, 'http://x/a\u00a0b');
    const mp = parseDocument('POST http://x\nContent-Type: multipart/form-data; boundary=b\n\n--b\n< ./a.txt\n--b--\n').blocks[0];
    assert.match(mp.notes.join(), /files are not read/);
  });

  it('review pass 5: HTTP/1.1#note, curl\\ needs an indented next line', () => {
    const v = parseDocument('GET http://h/ HTTP/1.1#note\nGET http://h/{{p}}HTTP/2/status\n').blocks;
    assert.deepEqual(v.map((b) => [b.url, b.version, b.problems.length]), [['http://h/', 'HTTP/1.1', 0], ['http://h/{{p}}HTTP/2/status', undefined, 0]]);
    const kinds = (t) => parseDocument(t).blocks.map((b) => b.kind).join(' ');
    assert.equal(kinds('curl\\\nhttp://x/\n'), 'invalid request');
    assert.equal(kinds('curl\\\n  http://x/\n'), 'curl');
  });

  it('review pass 5 (2): linear on blank runs and {{ runs; unterminated {{ ends the URL', () => {
    const started = Date.now();
    const blanks = parseDocument(`GET http://x/\nX: a${' '.repeat(300000)}b\n`).blocks[0];
    assert.equal(blanks.headers[0][1].length, 300002);
    const braces = parseDocument(`GET http://x/${'{{'.repeat(500000)} x`).blocks[0];
    assert.ok(braces.problems.length);
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
    // Braces glued to a URL are URL text, as in the grammar (trailing text
    // needs blanks before it).
    for (const line of ['GET http://x/{{a}/b', 'GET http://x/a{{', 'GET {{host', 'GET http://x/{a}/b']) {
      assert.equal(parseDocument(line).blocks[0].problems.length, 0, line);
    }
  });

  it('review pass 7: the variable budget stops resolution before resolving', () => {
    const v = new Map([['a', 'x'.repeat(1000)], ['b', '{{a}}'.repeat(100)]]);
    for (let k = 1; k <= 2500; k++) v.set(`v${k}`, '{{b}}'.repeat(10));
    const { substitute } = makeSubstituter(v);
    const started = Date.now();
    const used = process.memoryUsage().heapUsed;
    substitute(Array.from({ length: 2500 }, (_, k) => `{{v${k + 1}}}`).join(''));
    assert.ok(Date.now() - started < 3000);
    assert.ok(process.memoryUsage().heapUsed - used < 200 * 1024 * 1024);
  });

  it('first request in a selection', () => {
    const sel = parseDocument('# hi\n\nGET http://x/1\n\n###\ncurl http://x/2\n');
    const { block, count } = firstRequest(sel);
    assert.equal(block.url, 'http://x/1');
    assert.equal(count, 2);
  });
});

describe('JSON re-indenting', () => {
  it('keeps numbers and strings exactly', () => {
    assert.equal(
      prettyJson('{"id":12345678901234567890,"p":1.10,"e":1E+400,"s":"caf\\u00e9 \\"q\\"","d":{"a":1,"a":2}}'),
      '{\n  "id": 12345678901234567890,\n  "p": 1.10,\n  "e": 1E+400,\n  "s": "caf\\u00e9 \\"q\\"",\n  "d": {\n    "a": 1,\n    "a": 2\n  }\n}',
    );
  });

  it('handles empty containers, scalars, BOM and whitespace', () => {
    assert.equal(prettyJson(' [ {}, [], null, true ] \n'), '[\n  {},\n  [],\n  null,\n  true\n]');
    assert.equal(prettyJson('﻿"x"'), '"x"');
    assert.equal(prettyJson('42'), '42');
  });

  it('gives up when the re-indented text would be too long', () => {
    const deep = '['.repeat(500) + '0,'.repeat(600000) + '0' + ']'.repeat(500);
    assert.equal(prettyJson(deep, '  ', 2 * 1024 * 1024), null);
    assert.equal(prettyJson('[1,2]', '  ', 5), null);
    assert.equal(prettyJson('[1,2]', '  ', 100), '[\n  1,\n  2\n]');
  });

  it('rejects what is not JSON', () => {
    for (const bad of ['{"a":1', '{a:1}', "{'a':1}", '[1,]', '[01]', '{"a":1} x', '"\u0001"', '"\\q"', '', 'nul']) {
      assert.equal(prettyJson(bad), null, bad);
    }
    assert.equal(prettyJson('['.repeat(600) + ']'.repeat(600)), null, 'too deep');
  });
});

describe('response formatting', () => {
  it('takes the final header block after redirects and 100 Continue', () => {
    const block = finalHeaderBlock(
      'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 302 Found\r\nLocation: /b\r\n\r\nHTTP/2 200\r\ncontent-type: text/plain\r\n folded\r\n\r\n',
    );
    assert.equal(block.statusLine, 'HTTP/2 200');
    assert.deepEqual(block.headers, ['content-type: text/plain']);
    assert.equal(block.dropped, 1);
  });

  it('decodes by charset and detects binary', () => {
    assert.equal(decodeBody(Buffer.from([0x63, 0xe9]), 'text/plain; charset=iso-8859-1'), 'cé');
    assert.equal(decodeBody(Buffer.from([0x89, 0x50, 0x00]), 'image/png'), null);
    assert.equal(decodeBody(Buffer.from([0xff, 0xfe, 0x00]), ''), null);
    assert.equal(decodeBody(Buffer.from('{"a":1}'), ''), '{"a":1}');
    assert.equal(decodeBody(Buffer.from('<svg/>'), 'image/svg+xml'), '<svg/>');
    assert.equal(decodeBody(Buffer.from('{}'), 'application/vnd.start+json'), '{}');
    assert.equal(decodeBody(Buffer.from('a'), 'multipart/form-data; boundary=---tar---'), 'a');
    // A prefix cut in the middle of "é" decodes without the partial character.
    assert.equal(decodeBody(Buffer.from('café').subarray(0, 4), 'text/plain', true), 'caf');
    assert.equal(decodeBody(Buffer.from('café'), 'text/plain', true), 'café', 'a complete last character is kept');
    assert.equal(decodeBody(Buffer.from('ab€').subarray(0, 4), 'text/plain; charset=UTF8', true), 'ab');
    assert.equal(decodeBody(Buffer.from([0x61, 0xff]), 'text/plain; charset=utf8', true), null);
  });

  it('drops response header names the grammar cannot read', () => {
    const block = finalHeaderBlock('HTTP/1.1 200 OK\r\n#debug: 1\r\nx#id: 2\r\nok: 3\r\n\r\n');
    assert.deepEqual(block.headers, ['ok: 3']);
    assert.equal(block.dropped, 2);
  });

  it('saved bodies never get an extension with runnables', () => {
    for (const type of ['application/javascript', 'text/javascript', 'text/html', 'application/x-python', 'text/x-shellscript']) {
      assert.ok(['txt', 'bin'].includes(extensionFor(type, true)), type);
    }
    assert.equal(extensionFor('application/json', true), 'json');
    assert.equal(extensionFor('application/octet-stream; name="dump.json"', false), 'bin');
    assert.equal(extensionFor('text/plain; filename=x.svg', true), 'txt');
    assert.equal(extensionFor('image/png', false), 'png');
  });

  it('defuses and detects modeline markers in every form', async () => {
    const { neutralizeModelines, bytesHaveModelineMarker } = await import('../cli/lib/format.mjs');
    const out = neutralizeModelines('a -*-*- mode: python -*-*-\nvim600: ft=sh\nx vim>=700: ft=sh\nexvim:x\n# local variables:\n');
    assert.doesNotMatch(out, /-\*-|(vi|vim|ex)([<>=]{0,2}\d+)?:|local variables:/i);
    for (const text of ['\ufeff#!/usr/bin/env python3\n', '# local variables:\n# mode: python\n', 'x vim600: ft=sh']) {
      assert.ok(bytesHaveModelineMarker(Buffer.from(text)), text);
    }
    assert.equal(extensionFor('application/x-png', true), 'txt');
  });

  it('skips a proxy CONNECT response', () => {
    assert.equal(finalHeaderBlock('HTTP/1.1 200 Connection established\r\n\r\n'), null);
    assert.equal(
      finalHeaderBlock('HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 404\r\nx: y\r\n\r\n').statusLine,
      'HTTP/2 404',
    );
  });

  it('keeps notes and values on their comment lines', async () => {
    const doc = await renderResponse({
      method: 'GET',
      url: 'http://x/\nHTTP/1.1 200 OK',
      result: {
        meta: { httpCode: 200, timeMs: 5, redirects: 0, contentType: 'text/plain' },
        headersText: 'HTTP/1.1 200 OK\r\nx: y\r\n\r\n',
        body: Buffer.from('hi\n'),
        wallMs: 5,
      },
      notes: ['two\nlines'],
      now: new Date(2026, 11, 10, 21, 3, 4),
      maxDisplayBytes: 1000,
      saveBody: async () => '/tmp/x',
    });
    assert.equal(doc, '# GET http://x/ HTTP/1.1 200 OK → 200 OK · 5 ms · 3 B · 2026-12-10 21:03:04\n# note: two lines\nHTTP/1.1 200 OK\nx: y\n\nhi\n');
  });
});

describe('global task installer', async () => {
  const { addTask, LABEL } = await import('../scripts/install-global-task.mjs');
  const task = '{\n  "label": "HTTP: send selection"\n}';
  const parse = (text) => JSON.parse(text.replace(/\/\/[^\n]*/g, '').replace(/,(\s*[\]}])/g, '$1'));

  it('keeps comments and existing tasks', () => {
    const before = '// Static tasks configuration.\n//\n// Example: [ "x" ]\n[\n  {\n    "label": "Example task", // trailing\n    "command": "echo ]"\n  }\n]\n';
    const { text, changed } = addTask(before, task);
    assert.ok(changed);
    assert.ok(text.startsWith('// Static tasks configuration.\n//\n// Example: [ "x" ]\n'));
    assert.deepEqual(parse(text).map((t) => t.label), ['Example task', LABEL]);
  });

  it('uses ~/.config/zed on macOS even with XDG_CONFIG_HOME', async () => {
    const { zedConfigDir } = await import('../scripts/install-global-task.mjs');
    assert.equal(zedConfigDir({ XDG_CONFIG_HOME: '/x' }, '/h', 'darwin'), '/h/.config/zed');
    assert.equal(zedConfigDir({ XDG_CONFIG_HOME: '/x' }, '/h', 'linux'), '/x/zed');
  });

  it('upgrades an entry written by an older version', () => {
    const old = '[\n  {\n    "label": "HTTP: send selection",\n    "command": "\\"$HOME/.local/bin/zed-http\\" send",\n    "env": {\n      "ZED_HTTP_SELECTION_PRESENT": "$ZED_SELECTED_TEXT"\n    },\n    "reveal": "never"\n  }\n]\n';
    const { text, changed } = addTask(old, task);
    assert.ok(changed);
    const [t] = parse(text);
    assert.equal(t.command, '"$HOME/.local/bin/zed-http" send --selection-only');
    assert.equal(t.env, undefined);
    assert.equal(addTask(text, task).changed, false);
  });

  it('never touches a copied "HTTP: send request" task', () => {
    const both = '[\n  {\n    "label": "HTTP: send request",\n    "command": "\\"$HOME/.local/bin/zed-http\\" send",\n    "tags": ["http-request"]\n  },\n  {\n    "label": "HTTP: send selection",\n    "command": "\\"$HOME/.local/bin/zed-http\\" send",\n    "env": {\n      "ZED_HTTP_SELECTION_PRESENT": "$ZED_SELECTED_TEXT"\n    }\n  }\n]\n';
    const tasks = parse(addTask(both, task).text);
    assert.equal(tasks[0].command, '"$HOME/.local/bin/zed-http" send');
    assert.equal(tasks[1].command, '"$HOME/.local/bin/zed-http" send --selection-only');
    assert.equal(tasks[1].env, undefined);
  });

  it('handles empty arrays, trailing commas and repeats', () => {
    assert.deepEqual(parse(addTask('[]', task).text).map((t) => t.label), [LABEL]);
    assert.deepEqual(parse(addTask('[\n  // nothing yet\n]\n', task).text).map((t) => t.label), [LABEL]);
    assert.deepEqual(parse(addTask('[{"label": "a", "command": "b"},]', task).text).map((t) => t.label), ['a', LABEL]);
    const once = addTask('[]', task).text;
    assert.equal(addTask(once, task).changed, false);
    assert.throws(() => addTask('{"not": "an array"}', task), /not a JSON array/);
  });
});
