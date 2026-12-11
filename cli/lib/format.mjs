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

// Matched against the media type only (no parameters), so
// "application/vnd.start+json" or a "boundary=…tar…" is not "binary".
const TEXTUAL_TYPE = /^text\/|[/+](json|xml|javascript|ecmascript|yaml|x-yaml|csv|graphql|x-www-form-urlencoded|ndjson|x-ndjson|html|svg\+xml)$|\/json[^/]*$/i;
const BINARY_TYPE = /^(image|audio|video|font)\/|^application\/(octet-stream|pdf|zip|gzip|x-gzip|x-tar|x-7z-compressed|x-bzip2|x-protobuf|protobuf|msgpack|x-msgpack|wasm|vnd\.ms-excel|vnd\.openxmlformats-[\w.-]+)$/i;
// The grammar's header_name (no `#`, so a line can never read as a comment).
const HEADER_LINE = /^[A-Za-z0-9!$%&'*+.^_`|~-]+[ \t]*:/;
// The grammar's status token: anything else would not parse as a response.
const STATUS_LINE = /^HTTP\/[0-9](\.[0-9])?[ \t]+[0-9]{3}([ \t]|$)/;
// Saved bodies are server-written: never give them an extension whose Zed
// language has runnables (.js, .html, .py, …) or that is ours (.http).
const EXTENSIONS = [
  [/json/i, 'json'], [/svg/i, 'svg'], [/xml/i, 'xml'], [/csv/i, 'csv'],
  [/^text\//i, 'txt'], [/^image\/png$/i, 'png'], [/^image\/jpe?g$/i, 'jpg'],
  [/^image\/gif$/i, 'gif'], [/^image\/webp$/i, 'webp'], [/^image\/avif$/i, 'avif'], [/^image\/(x-icon|vnd\.microsoft\.icon)$/i, 'ico'],
  [/pdf/i, 'pdf'], [/zip/i, 'zip'], [/gzip/i, 'gz'],
];

function mediaTypeOf(contentType) {
  return (contentType ?? '').split(';')[0].trim().toLowerCase();
}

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
  return `# ${controlsToText(String(text).replace(/[\r\n]+/g, ' '))}`;
}

// Zed reads Emacs/Vim modelines (`-*- mode: python -*-`, `vim: ft=sh`) in
// the first and last lines of a file (5 by default, `modeline_lines`), and
// they override the file's language. A server must not be able to choose
// the response tab's language (and with it, runnable ▶ buttons).
// Matched anywhere, whatever comes before: Zed cuts its 1024-byte windows
// mid-line, and Rust's \s includes characters JavaScript's does not (U+0085).
// (Versioned forms like `vim600:` too, which Vim knows and Zed may learn.)
const MODELINE_MARKERS = /-\*-|(vi|vim|ex)([<>=]{0,2}\d+)?:|Local Variables:|^(\u00ef\u00bb\u00bf|\ufeff)?#!/im;

export function hasModelineMarker(text) {
  return MODELINE_MARKERS.test(text);
}

/**
 * True if raw bytes, read as Latin-1 or as UTF-16 (either byte order and
 * alignment, as Zed may detect), contain a modeline marker or a #! line.
 */
// Bodies Zed shows in its image viewer (never as text): only these formats,
// each recognised by its own signature, not by the server's Content-Type.
const IMAGE_SIGNATURES = {
  png: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  gif: (b) => ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('latin1')),
  webp: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};

export function isViewableImage(ext, buf) {
  return Object.hasOwn(IMAGE_SIGNATURES, ext) && IMAGE_SIGNATURES[ext](buf);
}

export function bytesHaveModelineMarker(buf) {
  // 7-bit data with ESC may be decoded by Zed as ISO-2022-JP, where escape
  // sequences vanish and padding can push a marker past any fixed window:
  // treat it as suspect outright (binary formats use 8-bit bytes).
  if (buf.includes(0x1b) && !buf.some((b) => b >= 0x80)) return true;
  const latin1 = buf.toString('latin1');
  // Files with ESC go through Zed's encoding detector; ISO-2022-JP escape
  // sequences (ESC ( B …) decode to nothing and can split a marker.
  const views = [latin1, latin1.replace(/\x1b(\$\(?|\(|\))[@-Z]/g, ''), latin1.replace(/\x1b/g, '')];
  for (const enc of ['utf-16le', 'utf-16be']) {
    for (const offset of [0, 1]) views.push(new TextDecoder(enc).decode(buf.subarray(offset)));
  }
  return views.some(hasModelineMarker);
}

// Zed reads at most 1024 bytes at each end of a file for modelines
// (MAX_MODELINE_BYTES in crates/project/src/lsp_store.rs); 16K characters
// covers that in any encoding, and leaves the middle of a big body exact.
const MODELINE_WINDOW = 16 * 1024;

/** Break modeline markers with a zero-width space near both ends (display only). */
export function neutralizeModelines(document) {
  const fix = (text) =>
    text
      .replace(/-\*(?=-)/g, '-*\u200b')
      .replace(/(vi|vim|ex)([<>=]{0,2}\d+)?:/gi, '$1$2\u200b:')
      .replace(/Local Variables:/gi, (m) => `${m.slice(0, 5)}\u200b${m.slice(5)}`);
  if (document.length <= 2 * MODELINE_WINDOW) return fix(document);
  return (
    fix(document.slice(0, MODELINE_WINDOW)) +
    document.slice(MODELINE_WINDOW, -MODELINE_WINDOW) +
    fix(document.slice(-MODELINE_WINDOW))
  );
}

/** Control characters (other than tab) from a server shown as '?'. */
export function controlsToText(text) {
  return text.replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g, '?');
}

/**
 * Split curl's --dump-header output into response blocks and return the last
 * real one (after redirects, 100 Continue and proxy CONNECT responses).
 */
export function finalHeaderBlock(headersText) {
  const blocks = headersText
    .split(/\r?\n\r?\n/)
    .map((b) => b.split(/\r?\n/).map((l) => l.replace(/\r/g, ' ')).filter((l) => l.trim() !== ''))
    .filter((lines) => lines.length && /^HTTP\/\S+\s+\d{3}/.test(lines[0]))
    // A proxy's "200 Connection established" is not the server's response.
    .filter((lines) => !/^HTTP\/\S+\s+200\s+Connection established/i.test(lines[0]));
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
    if (!HEADER_LINE.test(line)) {
      dropped++;
      continue;
    }
    const colon = line.indexOf(':');
    const name = line.slice(0, colon);
    if (/-\*-/.test(name)) {
      dropped++; // a modeline marker in a header name
      continue;
    }
    // `X-Index:` ends in a Vim marker ("ex:"). A blank before the colon
    // breaks it and keeps a valid header line (a zero-width space would not).
    const spaced = /(vi|vim|ex)([<>=]{0,2}\d+)?$/i.test(name.trimEnd()) ? `${name} :` : `${name}:`;
    headers.push(controlsToText(spaced + line.slice(colon + 1)));
  }
  return { statusLine: statusLine.trim(), headers, dropped };
}

function charsetOf(contentType) {
  const m = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? '');
  return m ? m[1].toLowerCase() : 'utf-8';
}

/**
 * Decode body text, or return null if it should be treated as binary.
 * `truncated`: the buffer is a prefix of the body, so its last character may
 * be cut; it is dropped rather than counted as invalid.
 */
export function decodeBody(body, contentType, truncated = false) {
  if (body.length === 0) return '';
  const type = mediaTypeOf(contentType);
  if (BINARY_TYPE.test(type) && !TEXTUAL_TYPE.test(type)) return null; // svg+xml is text
  // NUL means binary whatever the declared type: NUL-interleaved "text"
  // would make Zed read the file as UTF-16 (where a modeline could hide).
  if (body.includes(0)) return null;
  // Canonical name: "utf8", "UTF-8" and "unicode-1-1-utf-8" all become "utf-8".
  let charset;
  try {
    charset = new TextDecoder(charsetOf(contentType)).encoding;
  } catch {
    charset = 'utf-8';
  }
  let bytes = body;
  if (truncated && charset === 'utf-8') {
    // Drop a last character whose bytes were cut off (but not a complete one).
    let lead = body.length - 1;
    while (lead > 0 && body.length - lead < 4 && (body[lead] & 0xc0) === 0x80) lead--;
    const b = body[lead];
    // 0xf8 and above never start a character: leave them to fail decoding.
    const need = b >= 0xf8 ? 1 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    if (body.length - lead < need) bytes = body.subarray(0, lead);
  }
  try {
    // Fatal for UTF-8 (invalid UTF-8 means binary); other charsets decode
    // leniently when cut.
    return new TextDecoder(charset, { fatal: !truncated || charset === 'utf-8' }).decode(bytes);
  } catch {
    return null;
  }
}

export function extensionFor(contentType, isText) {
  const type = mediaTypeOf(contentType); // not parameters like name="x.json"
  for (const [re, ext] of EXTENSIONS) if (re.test(type)) return ext;
  return isText ? 'txt' : 'bin';
}

/**
 * @param {object} o
 * @param {string} o.method
 * @param {string} o.url
 * @param {object} o.result     from runCurl (body may be a prefix of bodySize bytes)
 * @param {string[]} o.notes    lines for the comment header
 * @param {Date} o.now
 * @param {number} o.maxDisplayBytes
 * @param {(ext: string) => Promise<string|null>} o.saveBody  saves the full body; returns its path
 */
export async function renderResponse({ method, url, result, notes, now, maxDisplayBytes, saveBody }) {
  const { meta } = result;
  const size = result.bodySize ?? result.body.length;
  const block = finalHeaderBlock(result.headersText);
  const lines = [];
  const status = block ? block.statusLine.replace(/^HTTP\/\S+\s+/, '') : `${meta?.httpCode ?? '?'}`;
  const ms = meta ? meta.timeMs : Math.round(result.wallMs);
  lines.push(commentLine(`${method} ${url} → ${status} · ${ms} ms · ${formatBytes(size)} · ${timestamp(now)}`));
  if (meta?.redirects) {
    lines.push(commentLine(`followed ${meta.redirects} redirect${meta.redirects === 1 ? '' : 's'} to ${meta.urlEffective}`));
  }
  if (block?.dropped) lines.push(commentLine(`${block.dropped} malformed header line(s) not shown`));

  const contentType = meta?.contentType || headerValue(block?.headers ?? [], 'content-type') || '';
  // Cut short for display, or by the download cap: either way the last
  // character may be incomplete.
  const truncated = size > maxDisplayBytes || Boolean(result.sizeExceeded);
  let text = decodeBody(result.body.subarray(0, maxDisplayBytes), contentType, truncated);
  let bodyText;
  if (text === null) {
    const saved = await saveBody(extensionFor(contentType, false));
    const where = saved ? `saved to ${saved}` : 'not saved';
    bodyText = `[binary body: ${size.toLocaleString('en-US')} bytes${contentType ? `, ${controlsToText(contentType)}` : ''}; ${where}]`;
  } else {
    if (size > maxDisplayBytes) {
      const saved = await saveBody(extensionFor(contentType, true));
      notes = [...notes, `body is ${formatBytes(size)}; showing the first ${formatBytes(maxDisplayBytes)}${saved ? `, full body saved to ${saved}` : ''}`];
    } else if (/json/i.test(mediaTypeOf(contentType)) || /^\s*[[{]/.test(text)) {
      // Re-indenting can multiply the size of deeply nested JSON; past the
      // display limit it is shown as it came.
      text = prettyJson(text, '  ', maxDisplayBytes) ?? text;
    }
    // Display only: a lone CR would not parse as part of a line, and other
    // control characters (ESC, …) would send Zed's encoding detector off
    // the plain-UTF-8 path, where a server could hide a modeline.
    bodyText = text
      .replace(/\r\n?/g, '\n')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '\ufffd')
      .trimEnd();
  }
  for (const note of notes) lines.push(commentLine(`note: ${note}`));

  if (block && STATUS_LINE.test(block.statusLine)) {
    lines.push(controlsToText(block.statusLine));
  } else {
    if (block) lines.push(commentLine(`status line as received: ${block.statusLine}`));
    lines.push(`HTTP/1.1 ${String(meta?.httpCode ?? 0).padStart(3, '0')}`);
  }
  if (block) lines.push(...block.headers);
  if (bodyText) {
    lines.push('');
    lines.push(bodyText);
  }
  return neutralizeModelines(`${lines.join('\n')}\n`);
}

/** Document for a request that could not be sent or got no response. */
export function renderFailure({ title, method, url, details, now }) {
  const lines = [commentLine(`zed-http: ${title}`)];
  if (method || url) lines.push(commentLine(`${[method, url].filter(Boolean).join(' ')} · ${timestamp(now)}`));
  else lines.push(commentLine(timestamp(now)));
  lines.push('#');
  for (const d of details) lines.push(commentLine(d));
  return neutralizeModelines(`${lines.join('\n')}\n`);
}

function headerValue(headers, name) {
  const lower = name.toLowerCase();
  for (const line of headers) {
    const at = line.indexOf(':');
    if (line.slice(0, at).trim().toLowerCase() === lower) return line.slice(at + 1).trim();
  }
  return '';
}
