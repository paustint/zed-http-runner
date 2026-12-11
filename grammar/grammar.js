/**
 * @file Scratch files of HTTP requests for zed-http-runner.
 *
 * One grammar covers:
 *   - REST Client style requests:  `METHOD URL [HTTP/x]`, headers, blank line, body
 *   - pasted curl commands (Chrome / Firefox "Copy as cURL"), with `\` line
 *     continuations and '…', "…" and $'…' quoting
 *   - `###` separators, `#` and `//` comments, `@name = value` file variables
 *   - the response documents that the zed-http CLI writes (status line,
 *     headers, blank line, body)
 *
 * There is no external scanner. The grammar is line oriented: a newline is
 * attached to the line it terminates (the parser prefers to shift it), so a
 * newline that reaches the document level is a blank line. A request body
 * starts after a blank line (or right after the headers, for a line that
 * cannot be a header) and runs until the next `###` line or the end of the
 * file, the same rule VS Code REST Client uses. A line straight after the
 * blank line that starts a new block (comment, request, curl, `@var`)
 * means the request has no body.
 */

/* eslint-disable no-undef */

const METHODS = [
  'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE',
  'CONNECT', 'QUERY', 'PROPFIND', 'PROPPATCH', 'MKCOL', 'COPY', 'MOVE',
  'LOCK', 'UNLOCK', 'REPORT', 'SEARCH', 'PURGE',
];

// Lexical precedences. Higher wins over a longer match of a lower one,
// which is what lets "###" beat a comment and a comment beat a body line.
const PREC = {
  body: -1,
  comment: 1,
  keyword: 2,
  // Inside a curl command a word must beat anything that could start a new
  // block (bare URL, `@name`, a method), because blocks may end without a
  // newline at the end of the file.
  word: 3,
  option: 4,
  // Body lines after the first one: beat anything that could start a new
  // block, except `###`.
  body_more: 4,
  separator: 5,
  // A shell comment inside a curl command (`#` at the start of a word).
  curl_comment: 6,
  // `HTTP/1.1` after a URL: above `trailing_text` (value), below a piece
  // glued to the URL (immediate).
  http_version: 7,
  // A quoted or bare segment glued to the previous one (no blank between)
  // continues the same shell word, even if it starts with `#`.
  immediate: 8,
  // Free text after `:` or `=` runs to the end of the line, even when it
  // looks like a URL or a separator; `{{var}}` beats the lone `{` chunk.
  value: 6,
  variable: 9,
};

// Characters that end an unquoted shell word.
const WORD_STOP = String.raw`\s'"\\;&|<>()\x60$`;

module.exports = grammar({
  name: 'http_request',

  // Spaces and tabs may appear between tokens. Shell line continuations are
  // only part of curl commands.
  extras: _ => [/[ \t]+/],

  conflicts: $ => [],

  rules: {
    document: $ => seq(
      repeat($._item),
      optional($.response),
    ),

    _item: $ => choice(
      $._nl,
      $._comment_line,
      $._separator_line,
      $._variable_line,
      $.request,
      $.curl_command,
    ),

    _nl: _ => /\r?\n/,

    line_continuation: _ => token(/\\\r?\n/),

    // ------------------------------------------------------------------
    // Comments, separators, variables

    comment: _ => token(prec(PREC.comment, choice(
      /#[^\r\n]*/,
      /\/\/[^\r\n]*/,
    ))),

    _comment_line: $ => prec.right(seq($.comment, optional($._nl))),

    separator: $ => seq(
      token(prec(PREC.separator, /###+/)),
      // The rest of the line, even if it reads like a request ("### POST a body").
      optional(field('title', alias(token.immediate(prec(PREC.value, /[^\r\n]+/)), $.title))),
    ),

    _separator_line: $ => prec.right(seq($.separator, optional($._nl))),

    variable_declaration: $ => seq(
      token(prec(PREC.keyword, '@')),
      field('name', alias(token.immediate(/[A-Za-z_][A-Za-z0-9_.-]*/), $.variable_name)),
      '=',
      optional(field('value', $.value)),
    ),

    _variable_line: $ => prec.right(seq($.variable_declaration, optional($._nl))),

    // `{{name}}` template reference (file variables, REST Client style).
    variable: _ => token(prec(PREC.variable, /\{\{[^}\r\n]*\}\}/)),
    _immediate_variable: $ => alias(token.immediate(prec(PREC.variable, /\{\{[^}\r\n]*\}\}/)), $.variable),

    // Free text up to the end of the line, with `{{…}}` references inside.
    value: $ => prec.right(seq(
      choice($.variable, $._value_text),
      repeat(choice($._immediate_variable, $._immediate_value_text)),
    )),
    _value_text: _ => token(prec(PREC.value, /[^\r\n{ \t][^\r\n{]*|\{/)),
    _immediate_value_text: _ => token.immediate(prec(PREC.value, /[^\r\n{]+|\{/)),

    // ------------------------------------------------------------------
    // REST Client style request

    // Newlines lead the line they introduce, which keeps this LR(1): after a
    // newline, a header continues the request, a second newline starts the
    // body, and anything else ends the request.
    request: $ => prec.right(seq(
      $.request_line,
      repeat(seq($._nl, choice($.header, $.comment))),
      optional(seq(
        $._nl,
        optional(choice(
          // Body right after the headers: only for lines that cannot start a
          // header, e.g. `{`, `[`, `<`.
          alias($._direct_body, $.body),
          seq(repeat1($._nl), optional($.body)),
        )),
      )),
    )),

    request_line: $ => prec.right(choice(
      seq(
        field('method', $.method),
        field('url', $.url),
        optional(choice(
          seq(field('version', $.http_version), optional($._after_version)),
          $._line_end,
        )),
      ),
      // A bare URL means GET, as in REST Client.
      seq(field('url', alias($._bare_url, $.url)), optional($._line_end)),
    )),

    // After `HTTP/x` even glued text (`HTTP/1.1GET …`) is trailing, so it can
    // never start a second block on the line; `#…` / `//…` stay comments.
    _after_version: $ => choice(
      alias(token(prec(PREC.value, /(#|\/\/)[^\r\n]*/)), $.comment),
      field('trailing', alias(token.immediate(prec(PREC.value, /[ \t]*(([^#\/ \t\r\n]|\/[^\/\r\n])[^\r\n]*|\/)/)), $.trailing_text)),
    ),

    // The rest of a request line: `# note` / `// note` is a comment (the
    // headers below still belong to the request); anything else is
    // `trailing` text, so a second request can never start on the same line.
    // Both outrank every token that could start a new block, even `###`.
    _line_end: $ => choice(
      alias(token(prec(PREC.value, /(#|\/\/)[^\r\n]*/)), $.comment),
      // Must be set off by blanks (the token includes them): text glued to
      // the URL is part of the URL.
      field('trailing', alias(token.immediate(prec(PREC.value, /[ \t]+(([^#\/ \t\r\n]|\/[^\/\r\n])[^\r\n]*|\/)/)), $.trailing_text)),
    ),

    // The trailing blank is part of the token so that a body line such as
    // "GETTING STARTED" is not mistaken for a request line.
    method: _ => token(prec(PREC.keyword, new RegExp(`(${METHODS.join('|')})[ \\t]`))),

    url: $ => prec.right(seq(
      choice($.variable, $._url_text),
      repeat(choice($._immediate_variable, $._immediate_url_text)),
    )),
    _url_text: _ => token(/[^\s{]+|\{/),
    // Glued to the previous piece of the URL; outranks tokens that could start
    // a new block (`{{user}}@host`, `{{page}}#top`, `{{base}}https://…`).
    _immediate_url_text: _ => token.immediate(prec(PREC.immediate, /[^\s{]+|\{/)),

    _bare_url: $ => prec.right(seq(
      // No backslash: in `curl http://x\⏎` the URL is a curl word.
      token(prec(PREC.keyword, /https?:\/\/[^\s{\\]*/)),
      repeat(choice($._immediate_variable, $._immediate_url_text)),
    )),

    http_version: _ => token(prec(PREC.http_version, /HTTP\/[0-9](\.[0-9])?/)),

    header: $ => seq(
      field('name', $.header_name),
      ':',
      optional(field('value', $.value)),
    ),

    header_name: _ => /[A-Za-z0-9!$%&'*+.^_`|~-]+/,

    // Everything after the blank line, up to the next `###` or end of file.
    // The first line has the lowest precedence (a comment or request there
    // means "no body"); later lines outrank everything but `###`.
    body: $ => prec.right(seq(
      $._body_line,
      repeat(choice($._body_more, $._nl)),
    )),

    _body_line: _ => token(prec(PREC.body, /[^\r\n]+/)),
    _direct_body: $ => prec.right(seq(
      token(prec(PREC.body, /[^A-Za-z0-9!$%&'*+.^_`|~\-\r\n \t][^\r\n]*/)),
      repeat(choice($._body_more, $._nl)),
    )),
    _body_more: _ => token(prec(PREC.body_more, /[^\r\n]+/)),

    // ------------------------------------------------------------------
    // curl command

    curl_command: $ => prec.right(seq(
      field('command', $.command_name),
      repeat(choice(
        field('option', $.option),
        field('argument', $.argument),
        $.shell_operator,
        $.line_continuation,
        // In a shell, `#` at the start of a word starts a comment, even `###`.
        alias(token(prec(PREC.curl_comment, /#[^\r\n]*/)), $.comment),
      )),
      optional($._nl),
    )),

    // The whole shell word: `-H#x` and `-XPOST` are one option with an
    // attached value, as curl reads them.
    // `curl ` or `curl\⏎` plus an indented next line (`curl\⏎url` would be
    // the single word "curlurl" to a shell). Two tokens, so that inside a
    // command a word `curl\⏎` is at least as long as this keyword.
    command_name: _ => token(prec(PREC.keyword, /curl([ \t]+|\\\r?\n[ \t]+)/)),

    // A word may hold a backslash-newline: the shell joins the lines.
    option: $ => prec.right(seq(
      token(prec(PREC.option, /--?[A-Za-z0-9][^\s'"\\;&|<>()\x60$]*/)),
      // `-H\⏎#x` is one shell word, as is `-H'x: y'`.
      repeat($._immediate_segment),
    )),

    // Anything that would make a shell do more than run curl. The CLI
    // refuses commands containing these; the grammar only flags them.
    shell_operator: _ => token(prec(PREC.option, choice('|', '||', '&', '&&', ';', ';;', '<', '>', '>>', '<<', '(', ')', '2>', '2>&1', '&>'))),

    argument: $ => prec.right(seq(
      $._segment,
      repeat($._immediate_segment),
    )),

    _segment: $ => choice(
      $.raw_string,
      $.ansi_c_string,
      $.string,
      $.word,
      $.expansion,
      // A `$` that starts nothing is a literal dollar (also `$"…"`).
      alias(token(prec(-1, '$')), $.word),
    ),

    _immediate_segment: $ => choice(
      // `word\⏎` glued to the word: the next line continues the same word.
      alias(token.immediate(prec(PREC.immediate, /\\\r?\n/)), $.line_continuation),
      alias($._immediate_raw_string, $.raw_string),
      alias($._immediate_ansi_c_string, $.ansi_c_string),
      alias($._immediate_string, $.string),
      alias(token.immediate(prec(PREC.immediate, new RegExp(`([^${WORD_STOP}]|\\\\[^\\r\\n]|\\\\\\r?\\n)+`))), $.word),
      alias(token.immediate(/\$\{[^}\r\n]*\}?|\$\([^)\r\n]*\)?|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9#?*@!$-]|\x60[^\x60\r\n]*\x60?/), $.expansion),
      alias(token.immediate(prec(-1, '$')), $.word),
    ),

    word: _ => token(prec(PREC.word, new RegExp(`([^${WORD_STOP}#]|\\\\[^\\r\\n])([^${WORD_STOP}]|\\\\[^\\r\\n]|\\\\\\r?\\n)*`))),

    // $VAR, ${VAR}, $(cmd), `cmd`: highlighted so they stand out; never run.
    expansion: _ => token(/\$\{[^}\r\n]*\}?|\$\([^)\r\n]*\)?|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9#?*@!$-]|\x60[^\x60\r\n]*\x60?/),

    // '…' : no escapes at all.
    raw_string: $ => seq(
      "'",
      optional(alias(token.immediate(/[^']+/), $.string_content)),
      token.immediate("'"),
    ),
    _immediate_raw_string: $ => seq(
      token.immediate(prec(PREC.immediate, "'")),
      optional(alias(token.immediate(/[^']+/), $.string_content)),
      token.immediate("'"),
    ),

    // $'…' : ANSI-C quoting, as produced by Chrome for bodies with newlines.
    ansi_c_string: $ => seq(
      token(prec(PREC.keyword, "$'")),
      repeat(choice(
        alias(token.immediate(/[^'\\]+/), $.string_content),
        alias(token.immediate(/\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|c[^'\r\n]|[^\r\n]|\r?\n)/), $.escape_sequence),
      )),
      token.immediate("'"),
    ),
    _immediate_ansi_c_string: $ => seq(
      token.immediate(prec(PREC.immediate, "$'")),
      repeat(choice(
        alias(token.immediate(/[^'\\]+/), $.string_content),
        alias(token.immediate(/\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|c[^'\r\n]|[^\r\n]|\r?\n)/), $.escape_sequence),
      )),
      token.immediate("'"),
    ),

    // "…" : backslash escapes and expansions.
    string: $ => seq(
      '"',
      repeat($._string_part),
      token.immediate('"'),
    ),
    _immediate_string: $ => seq(
      token.immediate(prec(PREC.immediate, '"')),
      repeat($._string_part),
      token.immediate('"'),
    ),
    _string_part: $ => choice(
      alias(token.immediate(/[^"\\$\x60]+/), $.string_content),
      alias(token.immediate(/\\[^\r\n]|\\\r?\n/), $.escape_sequence),
      alias(token.immediate(/\$\{[^}\r\n]*\}?|\$\([^)\r\n]*\)?|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9#?*@!$-]|\x60[^\x60\r\n]*\x60?/), $.expansion),
      alias(token.immediate('$'), $.string_content),
    ),

    // ------------------------------------------------------------------
    // Response document written by the CLI (always the last thing in a file)

    response: $ => prec.right(seq(
      $.status_line,
      repeat(seq($._nl, $.header)),
      optional(seq(
        $._nl,
        optional(seq(repeat1($._nl), optional(alias($._response_body, $.body)))),
      )),
    )),

    // "HTTP/1.1 200" is one token, so a line that merely starts with
    // "HTTP/1.1" (in a body, say) never starts a response. Any three digits:
    // curl accepts them, and an unparsed status line would let the body be
    // read as requests.
    status_line: $ => seq(
      field('status', alias(token(prec(PREC.keyword, /HTTP\/[0-9](\.[0-9])?[ \t]+[0-9][0-9][0-9]/)), $.status)),
      optional(field('reason', $.reason_phrase)),
    ),

    reason_phrase: _ => token(prec(PREC.option, /[^\r\n]+/)),

    // Unlike a request body, a response body ignores `###`.
    _response_body: $ => prec.right(seq($._any_line, repeat(choice($._any_line, $._nl)))),
    _any_line: _ => token(prec(PREC.body, /[^\r\n]+/)),
  },
});
