// Splits a scratch file into blocks with the same rules as the tree-sitter
// grammar (grammar/grammar.js), so "the request under the cursor" means the
// same thing to the CLI as to the editor's highlighting and gutter buttons.
// test/consistency.test.mjs checks that the two agree.

import { scanCommand } from './shell.mjs';

export const METHODS = [
  'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE',
  'CONNECT', 'QUERY', 'PROPFIND', 'PROPPATCH', 'MKCOL', 'COPY', 'MOVE',
  'LOCK', 'UNLOCK', 'REPORT', 'SEARCH', 'PURGE',
];

const RE = {
  blank: /^[ \t]*$/,
  separator: /^[ \t]*###/,
  comment: /^[ \t]*(#|\/\/)/,
  // [^\r\n]*, not .*: `.` stops at U+2028/U+2029, the grammar does not.
  variable: /^[ \t]*@([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*=([^\r\n]*)$/,
  curl: /^[ \t]*curl([ \t]|\\\r?$)/,
  // A trailing `# …` / `// …` is a comment on the same line, as in the grammar.
  methodStart: new RegExp(`^[ \\t]*(${METHODS.join('|')})[ \\t]`),
  bareUrlStart: /^[ \t]*https?:\/\//,
  // The value is trimmed in code: a lazy `(.*?)[ \t]*$` is quadratic.
  header: /^[ \t]*([A-Za-z0-9!$%&'*+.^_`|~-]+)[ \t]*:([^\r\n]*)$/,
  headerNameStart: /^[ \t]*[A-Za-z0-9!$%&'*+.^_`|~-]/,
  status: /^[ \t]*HTTP\/[0-9](\.[0-9])?[ \t]+[0-9]{3}/,
};

/**
 * `curl ` or `curl\⏎` starts a curl command; `curl\` on the last line (no
 * newline after the backslash) does not, as in the grammar.
 */
function isCurlStart(lines, n) {
  if (!RE.curl.test(lines[n])) return false;
  if (!/^[ \t]*curl\\$/.test(lines[n])) return true;
  // `curl\⏎url` would be the single word "curlurl" to a shell: the next line
  // must be indented (and exist), as in the grammar.
  return n + 1 < lines.length && /^[ \t]/.test(lines[n + 1]);
}

/**
 * True if a line would start a new block at the top level of a file. On the
 * line right after a request's blank line, such a line means "no body"; a
 * body that has started runs on to the next `###`.
 */
function startsBlock(line, lines, n) {
  return (
    RE.status.test(line) ||
    RE.separator.test(line) ||
    RE.comment.test(line) ||
    RE.variable.test(line) ||
    /^[ \t]*@/.test(line) ||
    (lines ? isCurlStart(lines, n) : RE.curl.test(line)) ||
    RE.methodStart.test(line) ||
    RE.bareUrlStart.test(line)
  );
}

/**
 * Split text into lines, remembering each line's start offset.
 * A trailing "\r" is removed from each line.
 */
function splitLines(text) {
  const lines = [];
  const offsets = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    const end = nl < 0 ? text.length : nl;
    let line = text.slice(start, end);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    lines.push(line);
    offsets.push(start);
    if (nl < 0) break;
    start = nl + 1;
  }
  return { lines, offsets };
}

function lineAt(offsets, offset) {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * @typedef {{ kind: 'curl', startLine: number, endLine: number, text: string }} CurlBlock
 * @typedef {{ kind: 'request', startLine: number, endLine: number, text: string,
 *             method: string, url: string, version?: string,
 *             headers: [string, string][], body: string | null,
 *             problems: string[] }} RequestBlock
 * @typedef {{ kind: 'variable', startLine: number, endLine: number, name: string, value: string }} VariableBlock
 * @typedef {{ kind: 'separator' | 'comment' | 'invalid' | 'response', startLine: number, endLine: number, text: string }} OtherBlock
 */

/**
 * Parse a whole document (or a selection, or one captured request).
 * Lines are 0-based; endLine is inclusive.
 */
export function parseDocument(text) {
  const { lines, offsets } = splitLines(text);
  const blocks = [];
  const variables = new Map();
  let n = 0;

  while (n < lines.length) {
    const line = lines[n];
    if (RE.blank.test(line)) {
      n++;
      continue;
    }
    if (RE.separator.test(line)) {
      blocks.push({ kind: 'separator', startLine: n, endLine: n, text: line });
      n++;
      continue;
    }
    if (RE.comment.test(line)) {
      blocks.push({ kind: 'comment', startLine: n, endLine: n, text: line });
      n++;
      continue;
    }
    const v = RE.variable.exec(line);
    if (v) {
      const value = v[2].trim();
      variables.set(v[1], value);
      blocks.push({ kind: 'variable', startLine: n, endLine: n, name: v[1], value });
      n++;
      continue;
    }
    if (isCurlStart(lines, n)) {
      // The command ends at the first newline that is not escaped or quoted.
      const { end } = scanCommand(text, offsets[n]);
      const endLine = Math.max(n, lineAt(offsets, end));
      blocks.push({
        kind: 'curl',
        startLine: n,
        endLine,
        text: text.slice(offsets[n], end).replace(/\r$/, ''),
      });
      n = endLine + 1;
      continue;
    }
    if (RE.methodStart.test(line) || RE.bareUrlStart.test(line)) {
      const block = parseRequest(lines, n);
      blocks.push(block);
      n = block.endLine + 1;
      continue;
    }
    if (RE.status.test(line)) {
      // A response document runs to the end of the file.
      blocks.push({ kind: 'response', startLine: n, endLine: lines.length - 1, text: lines.slice(n).join('\n') });
      break;
    }
    blocks.push({ kind: 'invalid', startLine: n, endLine: n, text: line });
    n++;
  }
  return { blocks, variables, lineCount: lines.length };
}

function parseRequest(lines, start) {
  const problems = [];
  const notes = [];
  const first = lines[start];
  let method;
  let url;
  let version;
  const parsed = scanRequestLine(first);
  method = parsed.method;
  url = parsed.url;
  version = parsed.version;
  if (!parsed.ok) {
    problems.push(`line ${start + 1}: expected "METHOD URL [HTTP/version]", found ${JSON.stringify(first.trim().slice(0, 200))}`);
  }

  const headers = [];
  let n = start + 1;
  let lastContent = start;
  // Header section: headers and comments, up to the first blank line.
  while (n < lines.length) {
    const line = lines[n];
    if (RE.blank.test(line)) break;
    if (RE.separator.test(line)) break;
    if (RE.comment.test(line)) {
      lastContent = n;
      n++;
      continue;
    }
    // Checked before headers: "https://x" would otherwise read as a header
    // named "https" (the grammar's tokens for these outrank a header name).
    if (startsBlock(line, lines, n)) {
      // The next block starts on the very next line.
      return finish(null);
    }
    const h = RE.header.exec(line);
    if (h) {
      headers.push([h[1], h[2].trim()]);
      lastContent = n;
      n++;
      continue;
    }
    if (!RE.headerNameStart.test(line)) {
      // A line that cannot be a header ({, [, <, …) starts the body directly.
      return readBody(n);
    }
    problems.push(`line ${n + 1}: expected a header ("Name: value") or a blank line before the body, found ${JSON.stringify(line.trim())}`);
    lastContent = n;
    n++;
  }
  if (n >= lines.length || RE.separator.test(lines[n])) return finish(null);
  // Blank line(s): a body follows unless the next non-blank line starts a block.
  let next = n;
  while (next < lines.length && RE.blank.test(lines[next])) next++;
  if (next >= lines.length || startsBlock(lines[next], lines, next)) return finish(null);
  return readBody(next);

  function readBody(from) {
    let end = from;
    let lastNonBlank = from;
    while (end < lines.length && !RE.separator.test(lines[end])) {
      if (!RE.blank.test(lines[end])) lastNonBlank = end;
      end++;
    }
    lastContent = lastNonBlank;
    const bodyLines = lines.slice(from, lastNonBlank + 1);
    return finish(bodyLines.join('\n'));
  }

  function finish(body) {
    if (body !== null) {
      if (/^[ \t]*<[ \t]+\S/.test(body)) {
        problems.push('request bodies loaded from a file ("< path") are not supported; paste the content instead');
      } else if (/^[ \t]*<[ \t]+\S/m.test(body)) {
        notes.push('lines starting with "< path" (REST Client file parts) are sent as text; files are not read');
      }
    }
    return {
      kind: 'request',
      startLine: start,
      endLine: lastContent,
      text: lines.slice(start, lastContent + 1).join('\n'),
      method: method.toUpperCase(),
      url,
      version,
      headers,
      body,
      problems,
      notes,
    };
  }
}

const BLANK = /[\t\n\v\f\r ]/; // ASCII whitespace, like tree-sitter's \s

/**
 * Read `METHOD URL [HTTP/x] [# comment]` or `https://… [# comment]` the way
 * the grammar's tokens do, in one linear pass (no backtracking regex: a URL
 * full of `{{a}}` must not take exponential time).
 * `ok` is false when anything else follows on the line.
 */
export function scanRequestLine(line) {
  let i = 0;
  const skip = () => {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  };
  skip();
  let method = 'GET';
  const m = RE.methodStart.exec(line);
  if (m) {
    method = m[1];
    i = m[0].length;
    skip();
  } else if (!RE.bareUrlStart.test(line)) {
    return { ok: false, method, url: '', version: undefined };
  }
  const urlStart = i;
  // The URL runs to the first blank; a complete {{…}} may contain blanks.
  // `nextClose` caches the next `}` so long runs of `{{` stay linear.
  let nextClose = -2;
  while (i < line.length && !BLANK.test(line[i])) {
    if (line.startsWith('{{', i)) {
      if (nextClose !== -1 && nextClose < i + 2) nextClose = line.indexOf('}', i + 2);
      if (nextClose >= 0 && line[nextClose + 1] === '}') {
        i = nextClose + 2;
        continue;
      }
    }
    i++;
  }
  const url = line.slice(urlStart, i);
  skip();
  let version;
  const v = /^HTTP\/[0-9](\.[0-9])?(?=[ \t#]|\/\/|$)/.exec(line.slice(i));
  if (m && v && i > urlStart) {
    version = v[0];
    i += v[0].length;
    skip();
  }
  const rest = line.slice(i);
  const ok = url !== '' && (rest === '' || rest.startsWith('#') || rest.startsWith('//'));
  return { ok, method, url, version };
}

const SENDABLE = new Set(['request', 'curl']);

/** The first request or curl block in a parsed document, and how many there are. */
export function firstRequest(parsed) {
  const sendable = parsed.blocks.filter((b) => SENDABLE.has(b.kind));
  return { block: sendable[0] ?? null, count: sendable.length };
}

/**
 * The request for a cursor row (0-based): the block containing the row, else
 * the closest one above it within the same `###` section, else the first one
 * below it within that section.
 */
export function requestAtRow(parsed, row) {
  const { blocks } = parsed;
  const containing = blocks.find((b) => b.startLine <= row && row <= b.endLine);
  if (containing && SENDABLE.has(containing.kind)) return containing;
  let sectionStart = -1;
  let sectionEnd = Infinity;
  for (const b of blocks) {
    if (b.kind !== 'separator') continue;
    if (b.startLine <= row) sectionStart = b.startLine;
    else if (b.startLine > row) {
      sectionEnd = b.startLine;
      break;
    }
  }
  const inSection = blocks.filter(
    (b) => SENDABLE.has(b.kind) && b.startLine > sectionStart && b.startLine < sectionEnd,
  );
  const above = inSection.filter((b) => b.startLine <= row).pop();
  if (above) return above;
  return inSection.find((b) => b.startLine > row) ?? null;
}

// ------------------------------------------------------------------ variables

const MAX_VALUE_LENGTH = 1024 * 1024;
const MAX_TOTAL_SUBSTITUTED = 4 * 1024 * 1024;
// Linear: the name is trimmed in code (a lazy `[ \t]*…*?[ \t]*` regex is
// cubic on long runs of blanks).
const VARIABLE_REF = /\{\{([^{}\r\n]*)\}\}/g;

/**
 * Replace {{name}} references. File variables may refer to each other.
 * A few REST Client system variables are supported: {{$guid}}, {{$uuid}},
 * {{$timestamp}}, {{$isoTimestamp}}, {{$randomInt min max}},
 * {{$datetime iso8601|rfc1123}}. Unknown references are left as they are
 * and reported in `unresolved`.
 */
export function makeSubstituter(variables, { now = () => new Date(), random = Math.random, uuid } = {}) {
  const unresolved = new Set();
  const resolving = new Set();

  const system = (expr) => {
    const [name, ...args] = expr.split(/[ \t]+/);
    switch (name) {
      case '$guid':
      case '$uuid':
        return uuid ? uuid() : globalThis.crypto.randomUUID();
      case '$timestamp':
        return String(Math.floor(now().getTime() / 1000));
      case '$isoTimestamp':
        return now().toISOString();
      case '$datetime': {
        const fmt = (args[0] ?? 'iso8601').replace(/^["']|["']$/g, '');
        if (fmt === 'rfc1123') return now().toUTCString();
        if (fmt === 'iso8601') return now().toISOString();
        return undefined;
      }
      case '$randomInt': {
        const min = Number.parseInt(args[0] ?? '0', 10);
        const max = Number.parseInt(args[1] ?? '1000', 10);
        if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return undefined;
        return String(min + Math.floor(random() * (max - min)));
      }
      default:
        return undefined;
    }
  };

  // Each file variable is resolved once (memoised, including failures), and
  // no single substitution may produce more than MAX_VALUE_LENGTH
  // characters, so chains like @v2 = {{v1}}{{v1}}… cannot blow up.
  const cache = new Map();
  // One budget for the whole request (URL, every header, every curl word):
  // per-call limits alone let 800 headers of 1 MB each through.
  let totalBudget = MAX_TOTAL_SUBSTITUTED;
  let cachedBytes = 0;
  const substitute = (text, depth = 0) => {
    let produced = 0;
    return text.replace(VARIABLE_REF, (whole, rawExpr) => {
      const expr = rawExpr.trim();
      // Out of budget: resolve nothing more (not even into the cache).
      if (totalBudget <= 0 || produced > MAX_VALUE_LENGTH || cachedBytes > MAX_TOTAL_SUBSTITUTED) {
        unresolved.add(expr);
        return whole;
      }
      let value;
      if (expr.startsWith('$')) {
        value = system(expr);
      } else if (cache.has(expr)) {
        value = cache.get(expr);
      } else if (variables.has(expr) && !resolving.has(expr) && depth <= 20) {
        resolving.add(expr);
        value = substitute(variables.get(expr), depth + 1);
        resolving.delete(expr);
        if (value === null || value.length > MAX_VALUE_LENGTH) value = undefined;
        cache.set(expr, value);
        cachedBytes += value?.length ?? 0;
      }
      if (value !== undefined) produced += value.length;
      if (value !== undefined && depth === 0) totalBudget -= value.length;
      if (value === undefined || produced > MAX_VALUE_LENGTH || totalBudget < 0) {
        unresolved.add(expr);
        return whole;
      }
      return value;
    });
  };

  return { substitute: (text) => substitute(text), unresolved };
}
