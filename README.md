# zed-http-runner

A REST client for [Zed](https://zed.dev), in the spirit of VS Code's
[REST Client](https://github.com/Huachao/vscode-restclient): put HTTP requests
or pasted `curl` commands in a `.http` file, click the run button next to one,
and the response opens in an editor tab with the status line, headers, and a
pretty-printed, highlighted body.

Everything here was built and tested on Linux without the Zed GUI. The parts
that only Zed can show (gutter buttons, tabs, the task terminal) are
**untested in Zed**. The checklist below is how to find out quickly.

## Morning checklist

Setup, about 5 minutes:

```sh
git clone <this repo> ~/dev/zed-http-runner      # any path works
cd ~/dev/zed-http-runner
./setup.sh --global-task                         # needs node 18+, git, curl
node scripts/demo-server.mjs                     # leave running; serves http://127.0.0.1:8787
```

`setup.sh` should end with `zed-http doctor` output showing a node, a curl, an
`editor:` line that ends in `zed`, and the path of the response file. It writes
`extension.toml` (git-ignored), installs `~/.local/bin/zed-http`, and (with
`--global-task`) adds one task to `~/.config/zed/tasks.json` after saving a
`.bak` copy.

Then in Zed:

0. If the community extensions "http" (ToyVoDev/zed-http) or "REST Client"
   (OgDev-01/zed-restclient) are installed, uninstall them. They also claim
   `.http` (and `.rest`) files, and which language wins is not defined.
1. **Command palette → `zed: install dev extension` → pick the repo directory.**
   Expect: "HTTP Request Runner" listed under installed extensions. Zed clones
   the grammar from `file://…` into `<repo>/grammars/`, then compiles it to
   WebAssembly (it downloads wasi-sdk the first time).
2. **Open `examples/try-me.http`.** Expect: the language selector in the status
   bar says **HTTP Request**. Methods, URLs, `{{variables}}`, header names,
   curl options and the `###` separator titles are coloured, and the JSON body
   is highlighted as JSON.
3. **Click the ▶ in the gutter next to `GET {{base}}/echo?hello=world`.**
   Expect: within about a second a `response.http-response` tab opens (its
   language shows as **HTTP Response**), starting
   `# GET http://127.0.0.1:8787/echo?hello=world → 200 OK · N ms · …`, then
   `HTTP/1.1 200 OK`, the headers, a blank line and an indented JSON body. The
   terminal panel should *not* pop open.
4. **Click ▶ on the other requests.** Expect the same tab to be reused and
   reloaded each time. Try: the Chrome-style curl (the echoed body should show
   `"cookie": "session=abc123; theme=dark"`); `/status/404` (a 404 response,
   not an error); `/redirect/2` (a `# followed 2 redirects` line); `/png` (a
   `[binary body … saved to …/response-body.png]` line); the port 9 curl (a
   `# zed-http: request failed` document).
5. **Paste your own "Copy as cURL"** into a new `.http` file you have saved,
   for example `~/scratch.http`, and click ▶.
6. **Unsaved buffer:** `cmd-n`, paste a curl command, then set the buffer's
   language to **HTTP Request** with the language selector in the status bar.
   That gives highlighting, and it removes Shell Script's own tasks (see
   Safety). Select all, then `task: spawn` → **HTTP: send selection**.

What I could not verify here, most doubtful first, with what to try if it
fails:

| # | Unverified Zed behaviour | If it does not work |
|---|---|---|
| 1 | Installing the dev extension builds the grammar from a `file://` URL plus `rev` and `path = "grammar"` (a subdirectory of this same repository). I replicated Zed's clone-and-compile commands exactly (see "How it was verified"), but not inside Zed. | Open `zed: open log` and search for `http_request`. If it complains about the revision, check that `git status` shows `grammar/` committed and re-run `./setup.sh`. If it complains about the grammar directory, delete `<repo>/grammars/` and reinstall. Last resort: copy `grammar/` to its own repository (`git init` there, commit) and point `extension.toml` at it with no `path`. |
| 2 | Opening the response tab: `zed <file>` from inside Zed's task terminal opens the file in the current window, reuses the tab when it is already open, and reloads it after the file changes on disk. Which pane it opens in, and whether it steals focus, is unknown. | If it opens a new window, set `export ZED_HTTP_EDITOR="zed --existing"` (or `--add`) in your shell profile. If it keeps stealing focus, drag the response tab into a split once and set `ZED_HTTP_OPEN=never`: the file is still rewritten, and Zed reloads the open tab. |
| 3 | The gutter ▶ appears and runs the extension's task (`languages/http-request/tasks.json`). The source says Zed loads `tasks.json` from an extension's language directory and offers it for runnables with a matching tag. | Use the command palette: `task: spawn` → "HTTP: send request" with the cursor inside a request. If the task is missing there too, copy the task from `languages/http-request/tasks.json` into `~/.config/zed/tasks.json` (keep `"tags": ["http-request"]`). Check that `"gutter": {"runnables": true}` is not turned off in your settings. |
| 4 | The task finds the launcher. Zed runs the command through your login shell; the command is `"$HOME/.local/bin/zed-http" send`, so PATH does not matter. | Open the terminal panel. The task's tab shows the error. Run `~/.local/bin/zed-http doctor` there. |
| 5 | Terminal behaviour: `"reveal": "never"` keeps the terminal hidden; `"hide": "on_success"` closes the task's tab after a success. On a failure the tab stays in the terminal panel without popping up, but the error document opens in the editor instead. | If you would rather see the terminal on every run, override the task in `~/.config/zed/tasks.json` with `"reveal": "no_focus"`. Failures that happen before any document can be written (node missing, so the launcher exits 127; no `zed` command found) only show in that hidden terminal tab: open the terminal panel. |
| 6 | Theme colours: the capture names are standard (`@keyword`, `@link_uri`, `@property`, `@string`, `@attribute`, `@title`, ...). JSON and XML bodies are injected (XML highlights only if Zed's XML extension is installed; HTML is deliberately not injected, see Safety). | Cosmetic. Edit `languages/http-request/highlights.scm` and reinstall. |
| 7 | `"save": "current"` saves the file before sending, so `@variables` read from disk are current. | Harmless if it does nothing; variables then come from the last save. |
| 8 | The global "HTTP: send selection" task gets the selection as `$ZED_SELECTED_TEXT` (Zed exports it for every task). It is listed in every buffer and only ever sends the selection (`--selection-only`); with nothing selected it writes a "select a request" document. | Check `zed: open log`; run `~/.local/bin/zed-http doctor` in Zed's terminal. |
| 9 | Zed picks the "HTTP Response" language for the `.http-response` file (a second language in this extension, same grammar, no ▶). | Select the language by hand once; the highlighting is the same. |

Known from Zed's source, not a guess: **an unsaved (untitled) buffer never
shows gutter run buttons.** `Editor::refresh_runnables` returns early for
buffers without a file (`crates/editor/src/runnables.rs`). Zed also
auto-detects a pasted curl command in a new buffer as "Shell Script", so the
extension's task is not offered there either. That is why the
selection-based global task exists. The least painful workflow is to keep a
saved scratch file (for example `~/scratch.http`) open.

## What it does

- **Requests in a file.** Any mix of:
  - pasted curl commands: Chrome's and Firefox's "Copy as cURL" (bash/POSIX),
    with multi-line `\` continuations, `'…'`, `"…"` and `$'…'` quoting, `-H`,
    `-b`, `--data-raw`, `--compressed`, `-X`, and so on;
  - REST Client style requests: `METHOD URL [HTTP/1.1]`, header lines, a blank
    line, then the body;
  - `###` separators (with an optional title), `#` and `//` comments, and file
    variables `@name = value` used as `{{name}}`.
- **One ▶ per request** in the gutter. The response goes to a single file,
  `~/Library/Caches/zed-http/response.http-response` on macOS, which opens as
  a tab:

  ```
  # POST http://127.0.0.1:8787/echo → 200 OK · 4 ms · 261 B · 2026-12-10 21:03:04
  HTTP/1.1 200 OK
  content-type: application/json; charset=utf-8
  content-length: 261

  {
    "id": 12345678901234567890,
    ...
  }
  ```

  The first line holds the timing and size. JSON is re-indented without
  changing a single number or string (big integer IDs survive), then
  highlighted. Bodies that are not text are saved next to the response file
  (`response-body.png`, `response-body.bin.http-response`, …: only real
  images keep their own extension). Bodies over 2 MB are truncated in the tab and
  saved whole.
- **Errors appear in the same tab:** connection failures, timeouts, and
  refused or invalid input.

## Install (macOS)

Requirements: Zed, Node.js 18 or newer (any install method: Homebrew, fnm,
nvm, volta), git, and curl (macOS has it).

```sh
git clone <this repo> ~/dev/zed-http-runner
cd ~/dev/zed-http-runner
./setup.sh                  # add --global-task for the unsaved-buffer task
```

Then run `zed: install dev extension` in Zed and choose the directory.

Re-run `./setup.sh` after a `git pull` that changes `grammar/`, or after moving
the checkout. Zed builds the grammar from a git commit, and `setup.sh` points
`extension.toml` at the current one. Then reinstall the dev extension, or
click "Rebuild" on the Extensions page.

Recommended in Zed's settings (`zed: open settings`): `"modeline_lines": 0`
(see Safety).

`setup.sh` changes nothing outside the repo except
`~/.local/bin/zed-http` and, with `--global-task`, `~/.config/zed/tasks.json`
(backed up to `tasks.json.bak` first).

To uninstall: remove the extension in Zed, then delete
`~/.local/bin/zed-http`, the "HTTP: send selection" entry in
`~/.config/zed/tasks.json`, and `~/Library/Caches/zed-http`.

## Use

- **Saved `.http` or `.rest` file:** click ▶ next to a request. You can also
  put the cursor in it and run `task: spawn` → "HTTP: send request".
  Optional keybinding, in `keymap.json`:

  ```json
  { "context": "Editor", "bindings": { "cmd-alt-r": ["task::Spawn", { "task_name": "HTTP: send request" }] } }
  ```

  (untested in Zed: with the cursor inside a request this should send that
  request, like the gutter button).
- **Unsaved buffer:** set its language to "HTTP Request" first (Zed guesses
  "Shell Script" for a pasted curl), select the request (or all of it), then
  `task: spawn` → "HTTP: send selection" (installed by
  `setup.sh --global-task`).
- **Where the request comes from**, first match wins: the request whose ▶
  was clicked (or, from `task: spawn`, the one holding the cursor) → the
  selection (unsaved buffers) → the request at the cursor row in the saved
  file. A selection holding several requests sends the first one and says so.
- **One request per line:** anything after `METHOD URL [HTTP/x]` other than
  a `# comment` makes the line malformed. It gets no ▶, and the CLI refuses
  it.
- **Separating requests:** curl commands end at the end of the command, so
  pasted curls can simply follow each other, with or without comments
  between them. A plain request without a body ends at its blank line, or
  at the next request, `curl` or `@var` line. Comment lines directly under
  the request line or between headers belong to it (`# X-Off: 1` turns a
  header off); after the blank line a comment ends it. A plain request's
  **body runs to the next `###` line** (or the end of the file), as in REST
  Client, so put `###` after a request with a body. A body can then contain
  anything: `// comments`, `# yaml`, `DELETE FROM …`, URLs.
- **Variables:** `@host = localhost:8080` anywhere in the file, used as
  `{{host}}` in URLs, headers, bodies and curl arguments. Variables can refer
  to each other. Also supported: `{{$guid}}`, `{{$uuid}}`, `{{$timestamp}}`,
  `{{$isoTimestamp}}`, `{{$randomInt 1 100}}`, `{{$datetime iso8601}}`, and
  `{{$datetime rfc1123}}`. Unknown variables are sent as written and listed in
  a note.
- **Plain requests** follow redirects and accept compressed responses (like
  REST Client). curl commands do exactly what their flags say: add `-L` to
  follow redirects.

### Settings (environment variables)

Put these in your shell profile. Zed tasks run in a login shell.

| Variable | Default | Meaning |
|---|---|---|
| `ZED_HTTP_EDITOR` | `zed`, `zeditor`, ... found on PATH, then `/usr/local/bin/zed`, `/Applications/Zed.app/Contents/MacOS/cli` | Command that opens a file in Zed; may include flags, e.g. `zed --existing` |
| `ZED_HTTP_OPEN` | `always` | `never`: only rewrite the response file (Zed reloads an open tab) |
| `ZED_HTTP_RESPONSE_DIR` | `~/Library/Caches/zed-http` (macOS), `$XDG_CACHE_HOME/zed-http` | Where `response.http-response` and saved bodies go |
| `ZED_HTTP_TIMEOUT` | `120` | Seconds before a request is abandoned (a curl `-m` wins) |
| `ZED_HTTP_MAX_DISPLAY_BYTES` | `2097152` | Body bytes shown in the tab |
| `ZED_HTTP_MAX_FILESIZE` | `1G` | Largest download (`500M`, `1G`, plain bytes, …); a curl command's `--max-filesize` can only lower it |
| `ZED_HTTP_ALLOW_FILE_READS` | unset | `1` lets curl read local files (`-d @file`, `-F f=@file`, `-T`, `-b file`, `-H @file`) |
| `ZED_HTTP_CURL` | `curl` | curl executable |

`zed-http doctor` prints what it resolved. `zed-http send --help` lists the
command-line flags (`--file`/`--line`, `--text`, `--stdin`, `--print`).

## Safety

The text you paste is treated as untrusted. Nothing in it runs except one
`curl`, which is started directly with an argument list (never through a
shell):

- The command is split into words by a small parser
  ([`cli/lib/shell.mjs`](cli/lib/shell.mjs)) that understands quoting and
  continuations, and **refuses** `$VAR`, `${…}`, `$(…)`, backticks, `;`, `|`,
  `&`, `&&`, `<`, `>`, and `(…)` outside quotes. Inside single quotes they are
  plain text. The first word must be exactly `curl`. The `curl` binary that
  runs is always the one from your PATH (or `ZED_HTTP_CURL`), never a path from
  the paste.
- curl options are checked against an allow-list
  ([`cli/lib/curl.mjs`](cli/lib/curl.mjs)). Output options (`-o`, `-O`, `-D`,
  `-w`, `-i`, `-v`, ...) are dropped with a note, because the response is
  shown in the editor. Options that are refused:
  - writing files: `-c`, `--libcurl`, `--trace`, ...;
  - reading a config: `-K`; reading `~/.netrc`;
  - `--variable`;
  - talking to a local socket: `--unix-socket`, which could reach the Docker
    daemon;
  - sending your system credentials or running helpers: `--ntlm`,
    `--negotiate`, `--anyauth` (which can pick Negotiate/NTLM), `--ntlm-wb`,
    `--delegation`, SOCKS proxies (which may use Kerberos);
  - extra lookups: `--doh-url`;
  - more transfers: `--next`, `-Z`.

  Unknown options are refused rather than guessed at. Anything that reads a
  local file is refused unless `ZED_HTTP_ALLOW_FILE_READS=1`: `-d @file`,
  `-F name=@file`, `-F 'x;headers=<file'`, `-T`, `-b file`, `-H @file`, client
  certificates and keys (`-E`, `--key`), CA files (`--cacert`), and `-z file`.
  Downloads stop at 1 GB (`ZED_HTTP_MAX_FILESIZE`), measured on the decoded
  body (curl writes it to zed-http, which counts it and stops curl), and a pasted
  `--max-filesize` can only lower that. A pasted `-m` is capped at one hour.
  URLs starting with `@` are refused, because newer curl reads `--url @file`
  from a file.
- curl runs with `-q` (ignore `~/.curlrc`), `--globoff`,
  `--proto =http,https --proto-redir =http,https`, and without a controlling
  terminal, so it can never stop at an invisible password prompt
  (`-u user` without a password sends an empty one).
- **Never pick Zed's own "execute selection" task for a pasted request.**
  Zed offers it in Shell Script buffers (which is what it guesses for a
  pasted curl in a new buffer). It runs the selected text in your shell,
  `$(…)` and all, which is exactly what zed-http refuses to do. Switch the
  buffer to "HTTP Request" and that task is not offered.
- **Recommended:** set `"modeline_lines": 0` in Zed's settings. It turns
  off modelines everywhere, which closes this whole class of tricks for
  any file you open, not only zed-http's.
- Editor modelines from a server (`-*- mode: … -*-`, `vim: …`) are defused
  in the response tab: a zero-width space goes into every marker in the
  first and last 16 KB (Zed reads 1 KB at each end). This is display only;
  text copied from there may carry the invisible character. A body that
  contains one near either end, or starts with `#!` (checked as Latin-1
  and UTF-16), is not saved to a file. So a server cannot choose the
  language Zed uses for what it sent.
- Request files do not inject HTML either: it would bring JavaScript's test
  runnables into a file of pasted text.
- The response file has its own language ("HTTP Response") with no runnables
  query, so nothing a server sends can become a ▶ button. Saved bodies
  (`response-body.bin.http-response`, …) cannot turn into request files either: the
  request language is chosen by file extension only (no first-line
  detection). The response body is highlighted by injecting JSON only (HTML
  would bring JavaScript and its test runnables along). Zed evaluates the
  JSON language's own runnable query too, but its tasks only apply to
  `package.json`/`composer.json` files. If that ever changes, delete
  `languages/http-response/injections.scm`.
- A pasted `~` is sent as written. Only with `ZED_HTTP_ALLOW_FILE_READS=1`
  does a `~` at the start of a word expand to your home directory, as in a
  shell (`--cacert ~/ca.pem`, `-T ~/file`; like bash, not `-d @~/file`).
- `{{variables}}` are substituted into the already-split words, so a variable
  value can never become shell syntax.
- Request text reaches the CLI through an environment variable, never through
  the task's command line. Zed joins task arguments into a shell command
  without quoting them.

## Design decisions (and why)

- **Grammar, queries, a task, and a CLI.** Zed extensions cannot add panels,
  webviews or commands. What they can ship is a tree-sitter grammar, queries,
  and, verified in Zed's source (`load_plugin_language` in
  `crates/extension_host`), a `tasks.json` next to a language's `config.toml`.
  A `runnables.scm` match tagged `http-request` puts a ▶ in the gutter. That
  runs the extension's task, which runs `zed-http`.
- **The request travels in `$ZED_CUSTOM_request`.** Every non-underscore
  capture in `runnables.scm` becomes a `ZED_CUSTOM_<name>` task variable, and
  every task variable is also exported to the task's environment
  (`crates/task/src/task_template.rs`). So the CLI gets the exact text of the
  request, including unsaved edits, without reading the file. The file
  (`$ZED_FILE`) is only read for `@variables`. The task saves first
  (`"save": "current"`), so those are current.
- **One grammar for requests, curl, and responses; two languages.** The
  response tab uses the same grammar and highlighting, but as a separate
  language ("HTTP Response", `.http-response`) that ships no
  `runnables.scm` and no task. A response is written by a server, and a
  hostile one must not be able to put ▶ buttons in front of you. In the
  grammar a response is always the last thing in a file, so its body may
  contain anything (even `###`). Its status line is one token
  (`HTTP/x NNN`, any three digits), so a body line that merely starts with
  `HTTP/1.1` never starts a response.
- **No external scanner.** The grammar is line oriented. Newlines are attached
  to the line they end (the parser prefers to shift them), and tree-sitter's
  lexical precedence picks between "body text" and "start of a new block":
  the first body line has the lowest precedence (so a comment there means
  "no body"), later body lines outrank everything except `###`.
  `test/consistency.test.mjs` checks that the CLI's own parser
  (`cli/lib/document.mjs`) splits documents exactly like the grammar, on the
  samples, every corpus case, and 1000 generated documents.
- **curl does the HTTP, for curl commands and plain requests alike.** Pasted
  commands behave exactly as in a terminal. Plain requests become a curl
  argument list (`--request`, `--url`, `--header`, `--data-binary @-` with the
  body on stdin). A POST with a body leaves the method to curl, so a 303
  redirect turns it into a GET as in a browser; a body without a
  `Content-Type` header is sent without one (curl would otherwise add a form
  content type). curl is on every Mac, so the only other runtime is Node.
  Node's own HTTP client would differ from curl in many small ways (HTTP/2,
  proxies, TLS, cookies).
- **A stable response path** (`response.http-response` in a cache directory, rewritten
  atomically, mode 0600) so repeated sends reuse one tab instead of littering.
  Timing, size and status are in the first line. Notes (dropped options,
  unresolved variables, redirects, truncation) are `#` comment lines above the
  status line.
- **Errors go to the editor, not the terminal.** Zed can reveal a task's
  terminal always or never, but not "on failure only". So the task never
  reveals it, and closes it on success. On failure the CLI opens an error
  document in the same tab, and the terminal tab stays in the panel for
  details.
- **`extension.toml` is generated** from `extension.toml.in` by `setup.sh`.
  Zed needs the grammar's repository URL and commit. Those differ per
  machine (absolute `file://` path), so a committed value would always be
  wrong or dirty the working tree. `rev` is the last commit that touched
  `grammar/`, and setup refuses to run while `grammar/` has uncommitted
  changes. Zed builds from the commit, not the working tree.
- **Parser ABI 14** (`tree-sitter generate --abi 14`), accepted by every Zed
  release of the last two years. Zed's current tree-sitter accepts ABI 13–15.
- **Launcher with a remembered node.** `~/.local/bin/zed-http` records the
  node that `setup.sh` found. Stable paths such as `/opt/homebrew/bin/node`
  are kept as they are; fnm's temporary per-shell shims are resolved to the
  real binary. If that node goes away, the launcher falls back to `node` on
  PATH and the usual install locations.

## Known gaps compared with VS Code REST Client

- **Unsaved buffers get no ▶** (a Zed limitation, see above). Use a saved
  scratch file or the selection task.
- The response opens as a normal tab in the current pane, not side by side.
  Zed's CLI cannot split. Drag it into a split once and set `ZED_HTTP_OPEN=never`.
- No environments (`rest-client.environmentVariables`, `$shared`), no `.env` /
  `$dotenv` / `$processEnv` (left out on purpose: a pasted request should not be
  able to send your environment anywhere), and no prompt variables.
- No request chaining (`# @name login` + `{{login.response.body.token}}`),
  history, "copy as code", or saving the response from a command.
- Request metadata comments (`# @no-redirect`, `# @no-cookie-jar`, ...) are
  highlighted but ignored. Plain requests always follow redirects; use a curl
  command without `-L` for the other behaviour.
- No cookie jar shared between requests.
- No `< ./file.json` body includes (refused) or multipart file parts (sent
  as text, with a note), and no GraphQL request mode.
- No multi-line query continuation (`?a=1` / `&b=2` on the lines below the
  request line).
- curl commands copied for Windows (`cmd` `^` escapes, PowerShell) are not
  understood. Use "Copy as cURL (bash)".
- Shell features in pasted commands (`$VAR`, `$(…)`, pipes like `| jq`) are
  refused instead of interpreted. Inline the values. `jq`-style
  post-processing is unnecessary because JSON is pretty-printed.
- A request text larger than the OS limit for one environment variable (about
  128 KB on Linux, about 1 MB in total on macOS) cannot be passed by Zed. For
  huge bodies, save the file and use the cursor-row fallback (`zed-http send
  --file … --line …`). The same limit applies to a single URL, header or curl
  argument (refused with a clear message); plain-request bodies go to curl on
  stdin and have no such limit.
- `{{variables}}` resolve at most about 1 MB per value and 4 MB per request
  (protection against variables that expand each other exponentially).
- A body that starts with `< ./file` (REST Client's file include) gets a ▶,
  but sending it is refused with an explanation (files are not read).
- `$'…'` strings that decode to bytes which are not valid UTF-8 (`$'\xff'`)
  are refused, because they cannot be passed through as an argument.

## How it was verified

`scripts/verify.sh` runs everything below from a clean clone. It needs node,
npm, git, curl, a C compiler, Rust, and cmake; it downloads wasi-sdk 34.

1. `tree-sitter generate --abi 14` reproduces the committed `grammar/src`
   exactly.
2. `tree-sitter test`: 46 corpus cases (Chrome and Firefox curl output,
   `$'…'`, continuations, operators, plain requests and bodies, separators,
   variables, CRLF, missing final newline, response documents). None
   contains an ERROR node.
3. `scripts/build-grammar-wasm.sh` builds `http_request.wasm` the way Zed's
   `ExtensionBuilder` does: `git init`, `remote add`, `fetch --depth 1 origin
   <rev>`, `checkout`, then wasi-sdk 34 `clang -fPIC -shared -Os
   -Wl,--export=tree_sitter_http_request …` on `grammar/src/parser.c`. It reads
   the URL, rev and path from the generated `extension.toml`.
4. `tools/zed-query-check` (Rust, pinned to the tree-sitter revision Zed uses,
   with wasmtime) loads that `.wasm` through `WasmStore` as Zed does, compiles
   every `.scm`, and reports ERROR nodes, highlights (last capture wins, as in
   Zed), injections, runnables (with the `ZED_CUSTOM_*` values Zed would export)
   and outline items for the samples. `node scripts/show-highlights.mjs` renders
   its `--json` output for reading. The highlighting was read through by hand.
5. `node --test "test/*.test.mjs"` (unit, CLI and end-to-end suites):
   - CLI against a local server: methods, headers (empty and repeated), bodies,
     cookies, redirects, 4xx/5xx, `--fail`, binary, large, gzip, charsets,
     invalid JSON, invalid input, connection refused, timeouts, a missing curl,
     a missing editor, 15 injection attempts (each checks that its marker
     file is never created), and a regression test for every finding of the
     review passes (see "Reviews");
   - end to end: `setup.sh` into a temporary `$HOME`, the runnable texts taken
     from the `.wasm` grammar, `tasks.json` resolved with Zed's variable rules,
     run through `sh -c` with a stub `zed`, and the response documents parsed
     again by the grammar (no ▶ even for a hostile response);
   - grammar/CLI consistency on the samples, the corpus inputs, and 1000
     generated documents.

Not verified: anything inside the Zed GUI (see the checklist), and macOS
itself. The scripts avoid GNU-only tools and bash 4 features, but have only run
on Linux.

## Reviews

Besides my own review, two independent reviewers read the code with the
threat model above, then tried to break it with concrete inputs: a
fresh-context Claude agent and Gemini 4 Neon (via `agy`). Codex was not
available on this machine. Every finding that held up was fixed and has a
regression test (`review findings` / `review pass 2` / `review regressions`
in `test/`). The main ones:

- **pass 1:**
  - local file reads through `-F 'x;headers=<file'`, client certificates and
    CA files, `-z file`;
  - `--unix-socket` (Docker daemon);
  - Kerberos/NTLM (`--negotiate`, `--ntlm-wb`);
  - a hostile server could put ▶ buttons into the response tab (hence the
    separate "HTTP Response" language);
  - bodies cut silently at `// comment` or `DELETE …` lines (hence bodies
    run to `###`);
  - grammar/CLI disagreements around `{{var}}@host` and bare URLs under a
    request;
  - `-m 0` disabling every timeout;
  - curl prompting for a password on an invisible terminal;
  - a stack overflow on long `$'…'` strings;
  - unbounded memory for huge bodies or deeply nested JSON;
  - bash 3.2 failing on `"$@"`.
- **pass 2:**
  - rewriting `-X HEAD` could shift option values into option positions,
    getting around the allow-list. Options are now kept as whole entries;
  - `--anyauth` and SOCKS proxies;
  - `-b @file=x`;
  - `-z` paths that JavaScript's `Date.parse` accepts;
  - `#` glued to a word, and unclosed backticks (grammar/CLI disagreements);
  - memoised, bounded variable expansion;
  - UTF-8 cut at a truncation boundary;
  - (second reviewer) saved binary bodies could open as request files via
    first-line detection (removed);
  - the global task could send a request from any open file (now
    `--selection-only`);
  - `http:x` or `HTTP/2 …` lines under headers parsed differently;
  - huge `-m` values overflowing Node's timer;
  - curl and its temporary files outliving a cancelled task.
- **pass 3** (both reviewers again):
  - `-F 'a=b;⏎headers=@file'`: curl skips newlines and other whitespace
    after `;`;
  - a pasted `~` expanded to your home directory;
  - `--selection-only` still looked at the clicked request and the open
    file;
  - an unreadable clicked request fell through to a different request;
  - older installs of the global task were not upgraded by `setup.sh`;
  - HTML injection in the response tab;
  - grammar/CLI disagreements on backtick and `$(…)` spans containing
    quotes, an unclosed `${`, `$'\c'`, `word\⏎#x`, inline `# comments`,
    and non-ASCII spaces in URLs;
  - `#` in response header names;
  - stricter `-m` and `-z` parsing;
  - `-b ''`;
  - a note for multipart `< file` lines.
  - Two reported issues were not bugs: curl accepts `-G -d … --head`, and
    curl has no `--name=value` syntax either.
- **pass 4:**
  - text after a request line (`GET http://a http://b`) could start a
    second request on the same line; it is now `trailing_text`, and such a
    line gets no ▶;
  - an inline `# comment` detached the headers below it;
  - exponential regex backtracking on URLs full of `{{a}}`, and a cubic
    `{{   …` regex (hidden hangs before curl ran);
  - a crash on tens of thousands of shell operators;
  - HTML injection in request files (JavaScript test runnables);
  - saved bodies named `.js`/`.html`;
  - the global-task upgrade could touch a copied "HTTP: send request" task;
  - `XDG_CONFIG_HOME` on macOS;
  - no download size cap (now 1 GB, which a pasted `--max-filesize` can
    only lower).
- **pass 5:**
  - a pasted `--max-filesize 0` lifted the cap;
  - the `1G` suffix that older curl (macOS 13) rejects; plain bytes now;
  - `{{p}}HTTP/2/x` split by token precedence;
  - `curl\⏎url` with no indent (one word to a shell);
  - `HTTP/1.1#note`;
  - error objects allocated before the cap;
  - saved-file extensions chosen from Content-Type parameters;
  - (second reviewer) the download cap counted compressed bytes: a 93-byte
    brotli response decoded to 50 MB (now enforced on the decoded file, by
    zed-http itself);
  - quadratic header and `{{` scanning (hidden multi-minute hangs);
  - one curl command split into two ▶ by a mid-word `\⏎`;
  - an unterminated `{{` in a URL;
  - pasted `-m` above an hour (now lowered to 3600 s).
- **pass 6:**
  - the lowered `-m` was not what curl received;
  - the capped body could still show bytes past the cap, and could be
    misread as binary;
  - the note named the wrong limit;
  - variable expansion was budgeted per argument, so 800 `-H {{b}}` reached
    gigabytes; now 4 MB per request;
  - if zed-http was killed outright, curl ran on unwatched. The body now
    streams through zed-http (curl `--output -`), which counts every
    decoded byte and stops curl exactly at the cap. If zed-http is killed
    outright, curl stops at its next write (broken pipe), and otherwise at
    its time limit (at most an hour). Stale temp dirs are cleaned on a later
    run;
  - text glued to a URL (`{{a}/b`, `{{host`) is URL text: trailing text
    needs blanks before it;
  - `curl\⏎` inside a body;
  - U+2028 in header values.
- **pass 7:**
  - the stale-temp cleanup removed *any* `$TMPDIR/zed-http-*` directory over
    an hour old, `zed-http-runner` included. It now only removes
    `zed-http-tmp-XXXXXX` directories that carry this tool's owner file,
    belong to you, are over an hour old, and whose process is gone;
  - a server's status line could put terminal escape sequences (OSC 52
    clipboard writes, screen clears) into the task terminal; control
    characters are now replaced in all terminal output and in the
    document's notes, status and header lines;
  - text glued to `HTTP/1.1` (`HTTP/1.1GET …`) started a second request on
    the line;
  - the variable budget was checked after resolving;
  - HEAD output counted against the download cap;
  - a write error (disk full) or an unusable `TMPDIR` crashed instead of
    writing a failure document;
  - response headers are capped at 8 MB (older curl has no limit);
  - a pasted `--max-redirs` is at most 50.
- **pass 8** (Gemini):
  - a disk-full error while streaming could leave zed-http waiting
    forever;
  - headers over 8 MB slipped through when curl finished between two
    checks;
  - a failed copy of a saved body crashed and left a partial file (now a
    note in the response).
- **pass 8** (Claude):
  - Zed reads Emacs/Vim modelines (`-*- mode: python -*-`, `vim: ft=sh`,
    5 lines at each end by default) and they override the extension, so a
    server could pick the response tab's language through its reason
    phrase, a header or the end of the body. Markers are now broken with a
    zero-width space in the document's first and last 50 lines, and saved
    bodies containing a modeline or `#!` line are not saved;
  - `2>&1#note` split one curl command in the grammar.
- **pass 9** (both reviewers, with Zed's modeline parser compiled into a
  harness): the pass-8 defence was bypassable:
  - an overlapping `-*-*-`;
  - Zed's 1024-byte window starting mid-line (so `vim:` needs no blank before it);
  - U+0085 (whitespace to Rust, not to JavaScript);
  - more lines than the 50 I scanned;
  - UTF-16 or multibyte blanks in saved bodies;
  - versioned `vim600:`;
  - a BOM before `#!`.

  Markers are now broken wherever they appear in the first and last 16 KB
  (Zed reads 1 KB), and saved bodies are checked as Latin-1 and UTF-16. Also:
  - image extensions are matched exactly;
  - an unusable response directory is reported instead of crashing.
- **pass 10** (Claude, against Zed's own decoding code):
  - a NUL-interleaved "text" body made Zed read the whole response tab as
    UTF-16, where a modeline could hide. Text containing NUL is now
    binary, and other control characters in a displayed body become
    U+FFFD;
  - an ISO-2022-JP escape (`-*ESC(B-`) could hide a marker in a saved body;
    such views are checked too.
- **pass 10** (Gemini):
  - a server could skip the saved-body check by calling its text
    `image/avif`; images are now recognised by their bytes;
  - the zero-width space broke header lines such as `X-Index:` in the
    response grammar; those names get a blank before the colon instead.
- **pass 11** (Claude):
  - a saved `.bin` body starting `// go run` would open as Go (Zed's
    first-line detection, with ▶ buttons). Saved bodies other than
    verified images now end in `.http-response` (pass 12 found that
    `.txt` does not work: Zed's Plain Text is not matched by suffix). That
    suffix belongs to the runnable-free "HTTP Response" language, and a
    suffix match wins over content detection, whatever patterns installed
    extensions add;
  - the `[binary body: …]` line carried the raw Content-Type (ESC/BEL).
- **pass 11** (Gemini):
  - thousands of zero-width ISO-2022 escapes could push a marker past the
    4 KB check windows; 7-bit bodies containing ESC are no longer saved;
  - only PNG, JPEG, GIF and WebP count as images (Zed's viewer), each
    checked against its own signature.
- **pass 12** (Claude): the `.txt` suffix from pass 11 did not block
  Zed's first-line detection (Plain Text is not matched by suffix in Zed);
  saved bodies now end in `.http-response`.
- **pass 15** (both, final): no code findings. Gemini's passes 12–15 found
  nothing, and Claude's 14–15 found nothing in the code. Claude noted that
  Zed's Shell Script "execute selection" task sits next to "HTTP: send
  selection" in the unsaved-buffer flow; the instructions now switch the
  buffer to HTTP Request first.
- **pass 13** (Claude): a saved `.json` body would start Zed's JSON
  language server, which may fetch a `$schema` URL the server chose; JSON
  is saved as `.json.http-response` too.

## Layout

```
extension.toml.in        template; setup.sh writes extension.toml
grammar/                 tree-sitter grammar (grammar.js), generated src/, corpus tests
languages/http-request/  config.toml, highlights/injections/runnables/outline queries, tasks.json
languages/http-response/ the response tab: same grammar and highlighting, no runnables, no task
cli/                     zed-http (Node, no dependencies)
setup.sh                 manifest + launcher (+ --global-task)
scripts/                 verify.sh, build-grammar-wasm.sh, demo-server.mjs, …
tools/zed-query-check/   Rust harness: wasm grammar + queries, the way Zed loads them
test/                    node:test suites, samples, local test server
examples/try-me.http     requests against the demo server
```
