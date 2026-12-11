// A deliberately small POSIX-shell word splitter for pasted curl commands.
//
// It understands exactly what "Copy as cURL" produces: blanks between words,
// backslash-newline continuations, backslash escapes, '…', "…" and $'…'.
// It never runs anything. Constructs that would make a real shell do more
// than run one command ($VAR, ${…}, $(…), `…`, ;, |, &, <, >, (, )) are
// reported as errors so the caller can refuse the whole command; the
// scanner keeps going only to find where the command ends.

const EXPANSION_START = /[A-Za-z_{(0-9#?*@!$-]/;
const OPERATOR_CHARS = new Set([';', '&', '|', '<', '>', '(', ')']);

export class ShellError extends Error {
  constructor(message, offset) {
    super(message);
    this.offset = offset;
  }
}

const encoder = new TextEncoder();
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Scan one shell command starting at `start`.
 *
 * @param {string} src
 * @param {number} [start]
 * @param {{ home?: string }} [options]
 * @returns {{ words: string[], end: number, errors: ShellError[] }}
 *   `end` is the offset of the newline that ends the command (or src.length).
 */
export function scanCommand(src, start = 0, options = {}) {
  const words = [];
  const errors = [];
  let word = null; // null: between words
  let i = start;
  const fail = (message, at = i) => errors.push(new ShellError(message, at));
  const begin = () => {
    if (word === null) word = '';
  };
  const finish = () => {
    if (word !== null) {
      // Quoted or escaped NULs cannot be passed to curl as an argument.
      if (word.includes('\0')) errors.push(new ShellError('NUL character in an argument', i));
      words.push(word);
      word = null;
    }
  };

  scan: while (i < src.length) {
    const c = src[i];
    switch (c) {
      case ' ':
      case '\t':
        finish();
        i++;
        continue;
      case '\n':
        break scan;
      case '\r':
        if (src[i + 1] === '\n') break scan;
        begin();
        word += c;
        i++;
        continue;
      case '\\': {
        const next = src[i + 1];
        if (next === '\n') {
          i += 2; // line continuation
        } else if (next === '\r' && src[i + 2] === '\n') {
          i += 3;
        } else if (next === undefined) {
          i += 1;
        } else {
          begin();
          word += next;
          i += 2;
        }
        continue;
      }
      case "'": {
        begin();
        const close = src.indexOf("'", i + 1);
        if (close < 0) {
          fail('unterminated single quote');
          word += src.slice(i + 1);
          i = src.length;
          break scan;
        }
        word += src.slice(i + 1, close);
        i = close + 1;
        continue;
      }
      case '"': {
        begin();
        const r = scanDoubleQuoted(src, i + 1, fail);
        word += r.value;
        i = r.next;
        if (r.unterminated) break scan;
        continue;
      }
      case '$': {
        const next = src[i + 1];
        if (next === "'") {
          begin();
          const r = scanAnsiC(src, i + 2, fail);
          word += r.value;
          i = r.next;
          if (r.unterminated) break scan;
          continue;
        }
        if (next === '"') {
          i += 1; // $"…" (locale translation) behaves like "…" here
          continue;
        }
        if (next !== undefined && EXPANSION_START.test(next)) {
          // Report it once and step over it, so "$(a; b)" is one error.
          const preview = expansionPreview(src, i);
          fail(`shell expansion "${short(preview)}" is not supported; write the value out`);
          begin();
          word += preview;
          i += preview.length;
          continue;
        }
        begin();
        word += '$';
        i++;
        continue;
      }
      case '`': {
        // Step over the whole `…` (to the closing backtick or the end of the
        // line), as the grammar does, so quotes inside it open nothing.
        fail('command substitution with backticks is not supported');
        const span = backtickSpan(src, i);
        begin();
        word += span;
        i += span.length;
        continue;
      }
      case '#':
        if (word === null) {
          // Comment: runs to the end of the line and ends the command.
          const nl = src.indexOf('\n', i);
          i = nl < 0 ? src.length : nl;
          if (src[i - 1] === '\r') i -= 1;
          break scan;
        }
        word += c;
        i++;
        continue;
      case '~':
        if (word === null && options.home && /^(\/|[ \t\r\n]|$)/.test(src.slice(i + 1, i + 2))) {
          begin();
          word += options.home;
          i++;
          continue;
        }
        begin();
        word += c;
        i++;
        continue;
      case '\0':
        fail('NUL character in command');
        i++;
        continue;
      default:
        if (OPERATOR_CHARS.has(c)) {
          // One error per run of operator characters (`;;;;…` is one).
          const run = operatorPreview(src, i);
          fail(`shell operator "${short(run)}" is not supported; paste a single curl command`);
          finish();
          i += run.length;
          continue;
        }
        begin();
        word += c;
        i++;
    }
  }
  finish();
  // A hostile paste can hold thousands of errors; a few are enough.
  if (errors.length > MAX_ERRORS) {
    const extra = errors.length - MAX_ERRORS;
    errors.length = MAX_ERRORS;
    errors.push(new ShellError(`…and ${extra} more problems`, i));
  }
  return { words, end: i, errors };
}

const MAX_ERRORS = 20;

function short(text, n = 60) {
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
}

function expansionPreview(src, i) {
  // Same shapes as the grammar's `expansion` token.
  const m = /^\$(\{[^}\r\n]*\}?|\([^)\r\n]*\)?|[A-Za-z_][A-Za-z0-9_]*|.)/.exec(src.slice(i, i + 10000));
  return m ? m[0] : '$';
}

function backtickSpan(src, i) {
  const m = /^`[^`\r\n]*`?/.exec(src.slice(i, i + 10000));
  return m[0];
}

function operatorPreview(src, i) {
  const m = /^[;&|<>()]+/.exec(src.slice(i));
  return m ? m[0] : src[i];
}

function scanDoubleQuoted(src, i, fail) {
  let value = '';
  while (i < src.length) {
    const c = src[i];
    if (c === '"') return { value, next: i + 1 };
    if (c === '\\') {
      const next = src[i + 1];
      if (next === '$' || next === '`' || next === '"' || next === '\\') {
        value += next;
        i += 2;
      } else if (next === '\n') {
        i += 2;
      } else if (next === '\r' && src[i + 2] === '\n') {
        i += 3;
      } else {
        value += '\\';
        i += 1;
      }
      continue;
    }
    if (c === '$') {
      const next = src[i + 1];
      if (next !== undefined && EXPANSION_START.test(next)) {
        const preview = expansionPreview(src, i);
        fail(`shell expansion "${short(preview)}" is not supported; write the value out`, i);
        value += preview;
        i += preview.length;
        continue;
      }
      value += '$';
      i++;
      continue;
    }
    if (c === '`') {
      fail('command substitution with backticks is not supported', i);
      const span = backtickSpan(src, i);
      value += span;
      i += span.length;
      continue;
    }
    value += c;
    i++;
  }
  fail('unterminated double quote', i);
  return { value, next: src.length, unterminated: true };
}

const SIMPLE_ESCAPES = {
  a: 0x07, b: 0x08, e: 0x1b, E: 0x1b, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b,
  '\\': 0x5c, "'": 0x27, '"': 0x22, '?': 0x3f,
};

// $'…': bash ANSI-C quoting. \xHH and \NNN produce raw bytes, \u and \U code
// points (UTF-8 encoded), like bash in a UTF-8 locale.
function scanAnsiC(src, i, fail) {
  const bytes = [];
  // A loop, not push(...array): one argument per byte overflows the stack
  // for long bodies.
  const pushText = (text) => {
    for (const b of encoder.encode(text)) bytes.push(b);
  };
  while (i < src.length) {
    const c = src[i];
    if (c === "'") return { value: decodeAnsiBytes(bytes, fail, i), next: i + 1 };
    if (c !== '\\') {
      // Copy a run of plain characters at once.
      let j = i;
      while (j < src.length && src[j] !== "'" && src[j] !== '\\') j++;
      pushText(src.slice(i, j));
      i = j;
      continue;
    }
    const e = src[i + 1];
    if (e === undefined) break;
    if (e in SIMPLE_ESCAPES) {
      bytes.push(SIMPLE_ESCAPES[e]);
      i += 2;
    } else if (e === 'x') {
      const m = /^[0-9A-Fa-f]{1,2}/.exec(src.slice(i + 2, i + 4));
      if (m) {
        bytes.push(parseInt(m[0], 16));
        i += 2 + m[0].length;
      } else {
        pushText('\\x');
        i += 2;
      }
    } else if (e === 'u' || e === 'U') {
      const max = e === 'u' ? 4 : 8;
      const m = new RegExp(`^[0-9A-Fa-f]{1,${max}}`).exec(src.slice(i + 2, i + 2 + max));
      if (m) {
        const cp = parseInt(m[0], 16);
        if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          fail(`invalid Unicode escape \\${e}${m[0]}`, i);
        } else {
          pushText(String.fromCodePoint(cp));
        }
        i += 2 + m[0].length;
      } else {
        pushText(`\\${e}`);
        i += 2;
      }
    } else if (e >= '0' && e <= '7') {
      const m = /^[0-7]{1,3}/.exec(src.slice(i + 1, i + 4));
      bytes.push(parseInt(m[0], 8) & 0xff);
      i += 1 + m[0].length;
    } else if (e === 'c' && src[i + 2] !== undefined && src[i + 2] !== "'") {
      bytes.push(src.charCodeAt(i + 2) & 0x1f);
      i += 3;
    } else {
      // Unknown escape: bash keeps the backslash.
      pushText(`\\${e}`);
      i += 2;
    }
  }
  fail("unterminated $'…' string", i);
  return { value: decodeAnsiBytes(bytes, fail, i), next: src.length, unterminated: true };
}

function decodeAnsiBytes(bytes, fail, at) {
  try {
    return strictUtf8.decode(Uint8Array.from(bytes));
  } catch {
    fail("$'…' string contains bytes that are not valid UTF-8; such raw bytes cannot be passed on", at);
    return new TextDecoder('utf-8').decode(Uint8Array.from(bytes));
  }
}
