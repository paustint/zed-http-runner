// Re-indents JSON without going through JSON.parse, so the text of every
// number and string is kept exactly (no float rounding of big integer IDs,
// no reordering, duplicate keys kept). Returns null if the text is not JSON,
// or if the re-indented text would be longer than `maxLength` characters.

const MAX_DEPTH = 512;
const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const WHITESPACE = /[ \t\n\r]*/y;

export function prettyJson(text, indent = '  ', maxLength = Infinity) {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const parts = [];
  let length = 0;
  let tooLong = false;
  const out = {
    push(piece) {
      length += piece.length;
      if (length > maxLength) tooLong = true;
      parts.push(piece);
    },
  };

  const skip = () => {
    WHITESPACE.lastIndex = i;
    WHITESPACE.exec(text);
    i = WHITESPACE.lastIndex;
  };

  const string = () => {
    const start = i;
    i++; // opening quote
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        i++;
        out.push(text.slice(start, i));
        return true;
      }
      if (c === 0x5c) {
        const e = text[i + 1];
        if (e === 'u') {
          if (!/^[0-9A-Fa-f]{4}$/.test(text.slice(i + 2, i + 6))) return false;
          i += 6;
        } else if (e !== undefined && '"\\/bfnrt'.includes(e)) {
          i += 2;
        } else {
          return false;
        }
        continue;
      }
      if (c < 0x20) return false;
      i++;
    }
    return false;
  };

  const value = (depth) => {
    if (depth > MAX_DEPTH || tooLong) return false;
    skip();
    const c = text[i];
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']';
      i++;
      skip();
      if (text[i] === close) {
        i++;
        out.push(c + close);
        return true;
      }
      const inner = indent.repeat(depth + 1);
      out.push(`${c}\n`);
      for (;;) {
        out.push(inner);
        if (c === '{') {
          skip();
          if (text[i] !== '"' || !string()) return false;
          skip();
          if (text[i] !== ':') return false;
          i++;
          out.push(': ');
        }
        if (!value(depth + 1)) return false;
        skip();
        if (text[i] === ',') {
          i++;
          out.push(',\n');
          continue;
        }
        if (text[i] === close) {
          i++;
          out.push(`\n${indent.repeat(depth)}${close}`);
          return true;
        }
        return false;
      }
    }
    if (c === '"') return string();
    for (const literal of ['true', 'false', 'null']) {
      if (text.startsWith(literal, i)) {
        i += literal.length;
        out.push(literal);
        return true;
      }
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (m) {
      i = NUMBER.lastIndex;
      out.push(m[0]);
      return true;
    }
    return false;
  };

  if (!value(0) || tooLong) return null;
  skip();
  if (i !== text.length) return null;
  return parts.join('');
}
