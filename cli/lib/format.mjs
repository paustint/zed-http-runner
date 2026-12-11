// Builds the response document shown in the editor:
//
//   # GET http://… → 200 OK · 12 ms · 64 B · 2026-12-10 21:03:04
//   # (notes)
//   HTTP/1.1 200 OK
//   header: value
//
//   body (JSON re-indented)
//
// Everything above the status line is a comment, so the grammar highlights
// it as such; the body runs to the end of the file.

import { prettyJson } from './json.mjs';

const TEXTUAL_TYPE = /^text\/|json|xml|javascript|ecmascript|yaml|x-www-form-urlencoded|graphql|csv|ndjson|svg|html/i;
const BINARY_TYPE = /^(image|audio|video|font)\/|octet-stream|pdf|zip|gzip|tar|protobuf|msgpack|wasm|x-binary/i;
const HEADER_LINE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+[ \t]*:/;
const EXTENSIONS = [
  [/json/i, 'json'], [/html/i, 'html'], [/svg/i, 'svg'], [/xml/i, 'xml'], [/csv/i, 'csv'],
  [/javascript/i, 'js'], [/yaml/i, 'yaml'], [/^text\//i, 'txt'], [/png/i, 'png'], [/jpe?g/i, 'jpg'],
  [/gif/i, 'gif'], [/webp/i, 'webp'], [/avif/i, 'avif'], [/x-icon|vnd.microsoft.icon/i, 'ico'],
  [/pdf/i, 'pdf'], [/zip/i, 'zip'], [/gzip/i, 'gz'],
];

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function timestamp(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

/** One-line comment text: never lets a value break out of its `#` line. */
export function commentLine(text) {
  return `# ${String(text).replace(/[\r\n]+/g, ' ')}`;
}

/**
 * Split curl's --dump-header output into response blocks and return the last
 * real one (after redirects, 100 Continue and proxy CONNECT responses).
 */
export function finalHeaderBlock(headersText) {
  const blocks = headersText
    .split(/\r?\n\r?\n/)
    .map((b) => b.split(/\r?\n/).filter((l) => l !== ''))
    .filter((lines) => lines.length && /^HTTP\/\S+\s+\d{3}/.test(lines[0]));
  if (!blocks.length) return null;
  let last = blocks[blocks.length - 1];
  // A trailing interim response (1xx) is never final; prefer the last non-1xx.
  for (let k = blocks.length - 1; k >= 0; k--) {
    if (!/^HTTP\/\S+\s+1\d\d/.test(blocks[k][0])) {
      last = blocks[k];
      break;
    }
  }
  const [statusLine, ...rest] = last;
  const headers = [];
  let dropped = 0;
  for (const line of rest) {
    if (HEADER_LINE.test(line)) headers.push(line);
    else dropped++;
  }
  return { statusLine: statusLine.trim(), headers, dropped };
}

function charsetOf(contentType) {
  const m = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? '');
  return m ? m[1].toLowerCase() : 'utf-8';
}

/** Decode body text, or return null if it should be treated as binary. */
export function decodeBody(body, contentType) {
  if (body.length === 0) return '';
  const type = contentType ?? '';
  if (BINARY_TYPE.test(type) && !/svg/i.test(type)) return null;
  if (!TEXTUAL_TYPE.test(type) && body.subarray(0, 8192).includes(0)) return null;
  let decoder;
  try {
    decoder = new TextDecoder(charsetOf(type), { fatal: true });
  } catch {
    decoder = new TextDecoder('utf-8', { fatal: true });
  }
  try {
    return decoder.decode(body);
  } catch {
    return null;
  }
}

export function extensionFor(contentType, isText) {
  for (const [re, ext] of EXTENSIONS) if (re.test(contentType ?? '')) return ext;
  return isText ? 'txt' : 'bin';
}

/**
 * @param {object} o
 * @param {string} o.method
 * @param {string} o.url
 * @param {object} o.result     from runCurl
 * @param {string[]} o.notes    lines for the comment header
 * @param {Date} o.now
 * @param {number} o.maxDisplayBytes
 * @param {(body: Buffer, ext: string) => string} o.saveBody  returns the saved path
 */
export function renderResponse({ method, url, result, notes, now, maxDisplayBytes, saveBody }) {
  const { meta } = result;
  const block = finalHeaderBlock(result.headersText);
  const lines = [];
  const status = block ? block.statusLine.replace(/^HTTP\/\S+\s+/, '') : `${meta?.httpCode ?? '?'}`;
  const ms = meta ? meta.timeMs : Math.round(result.wallMs);
  lines.push(commentLine(`${method} ${url} → ${status} · ${ms} ms · ${formatBytes(result.body.length)} · ${timestamp(now)}`));
  if (meta?.redirects) {
    lines.push(commentLine(`followed ${meta.redirects} redirect${meta.redirects === 1 ? '' : 's'} to ${meta.urlEffective}`));
  }
  if (block?.dropped) lines.push(commentLine(`${block.dropped} malformed header line(s) not shown`));

  const contentType = meta?.contentType || headerValue(block?.headers ?? [], 'content-type') || '';
  let text = decodeBody(result.body, contentType);
  let bodyText;
  if (text === null) {
    const saved = saveBody(result.body, extensionFor(contentType, false));
    bodyText = `[binary body: ${result.body.length.toLocaleString('en-US')} bytes${contentType ? `, ${contentType}` : ''}; saved to ${saved}]`;
  } else {
    if (Buffer.byteLength(text) > maxDisplayBytes) {
      const saved = saveBody(result.body, extensionFor(contentType, true));
      notes = [...notes, `body is ${formatBytes(result.body.length)}; showing the first ${formatBytes(maxDisplayBytes)}, full body saved to ${saved}`];
      text = truncateUtf8(text, maxDisplayBytes);
    } else if (/json/i.test(contentType) || /^\s*[[{]/.test(text)) {
      text = prettyJson(text) ?? text;
    }
    bodyText = text.trimEnd();
  }
  for (const note of notes) lines.push(commentLine(`note: ${note}`));

  lines.push(block ? block.statusLine : `HTTP/1.1 ${meta?.httpCode ?? 0}`);
  if (block) lines.push(...block.headers);
  if (bodyText) {
    lines.push('');
    lines.push(bodyText);
  }
  return `${lines.join('\n')}\n`;
}

/** Document for a request that could not be sent or got no response. */
export function renderFailure({ title, method, url, details, now }) {
  const lines = [commentLine(`zed-http: ${title}`)];
  if (method || url) lines.push(commentLine(`${[method, url].filter(Boolean).join(' ')} · ${timestamp(now)}`));
  else lines.push(commentLine(timestamp(now)));
  lines.push('#');
  for (const d of details) lines.push(commentLine(d));
  return `${lines.join('\n')}\n`;
}

function headerValue(headers, name) {
  const lower = name.toLowerCase();
  for (const line of headers) {
    const at = line.indexOf(':');
    if (line.slice(0, at).trim().toLowerCase() === lower) return line.slice(at + 1).trim();
  }
  return '';
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text);
  let end = Math.min(maxBytes, buf.length);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--; // don't cut a character in half
  return buf.subarray(0, end).toString('utf8');
}
