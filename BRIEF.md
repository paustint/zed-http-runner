# Brief: a REST-client extension for the Zed editor

You are working unattended overnight. The person who asked for this is asleep and
cannot answer questions, so make reasonable decisions yourself, write them down in
the README, and keep going until the work meets the "Done" section below.

## What they want

They are moving from VS Code to Zed. The one thing they still use an IDE for is
the VS Code "REST Client" extension (github.com/Huachao/vscode-restclient). Their
actual workflow:

1. Open a scratch file and paste a curl command (usually "Copy as cURL" from
   browser devtools: multi-line, backslash continuations, many `-H` flags, `-b`
   cookies, `--data-raw`). Sometimes they write `GET https://…` style requests.
2. Several requests can sit in one file, separated by comments / `###` lines.
3. Each detected request gets a "Send Request" affordance.
4. The response opens in a new editor tab: status line, response headers, blank
   line, then the body, with JSON pretty-printed and syntax highlighted.

Reproduce that in Zed as closely as Zed allows. They tried the existing community
extensions (ToyVoDev/zed-http, OgDev-01/zed-restclient), got no highlighting on a
pasted curl command, and consider both unmaintained. Read them for ideas if
useful, but build our own.

## Starting design (verify every Zed claim against current docs before relying on it)

My knowledge of Zed's extension system may be out of date. Read the current docs
(zed.dev/docs/extensions, …/extensions/languages, zed.dev/docs/tasks) and the
zed-industries/zed source where the docs are thin. Treat this list as hypotheses.

- Zed extensions cannot add panels, webviews or commands. The route is:
  a tree-sitter grammar + `highlights.scm` + `runnables.scm` (gutter play button
  per request) + a task that calls a small CLI.
- **Grammar**: one language that recognises `###` separators, `#` and `//`
  comments, `METHOD URL [HTTP/x]` requests with headers and body, AND curl
  commands (with line continuations and quoting). It should also highlight the
  response document the CLI writes (status line, headers, body). Use
  `injections.scm` for JSON (and ideally XML/HTML) bodies. Avoid an external C
  scanner unless you truly need one; Zed compiles the grammar to WebAssembly.
- **Runnables**: each request block gets a runnable tag. Check how capture names
  in `runnables.scm` become task variables (I believe extra captures are exposed
  as `ZED_CUSTOM_<name>`).
- **Unsaved scratch buffers are the main risk.** An untitled buffer has no file
  path, so a task built on `$ZED_FILE` + `$ZED_ROW` may not be offered at all.
  Find out what really happens, and prefer a design that works on an unsaved
  buffer (for example passing the captured request text itself to the CLI). If
  that is impossible, say so plainly in the README and give the least painful
  workaround. File-level variables (`@host = …`, `{{host}}`) need the whole
  file; treat them as a stretch goal that works when the file is saved.
- **CLI**: takes the request (text, or file + line), sends it, writes the
  response to a file and opens that file as a tab with the `zed` CLI. The task
  should not pop the terminal open on success, and should show it on failure.
  For curl blocks the simplest correct thing is probably to run the user's own
  curl with response headers included. Node 24 is installed here (fnm, in zsh)
  and Node is on the Mac too (v-check it at run time); a zero-dependency Node
  CLI is a fine choice, but it is your call. The editor command is `zed` on
  macOS and can be `zeditor` on Linux, so make it configurable.
- Response file: stable, predictable location so repeated sends reuse a tab
  rather than littering; include the elapsed time and status somewhere visible.
- Ship the task definition with the extension if Zed supports that; otherwise
  document the `tasks.json` snippet.

Scope: curl and plain requests first, done well. Environments, request
chaining, auth helpers, history and GraphQL are out of scope unless everything
else is finished and reviewed.

## Where it will actually be used

A Mac (Apple Silicon or Intel unknown, macOS, `zed` at /usr/local/bin/zed, Node
installed), with the repo cloned to a different path than here. Zed loads a dev
extension's grammar from a git repository URL + commit; `file://` URLs work for
local development as far as I know. Because the absolute path differs between
this machine and the Mac, provide a small setup script (or documented step) that
points the manifest at the right local path and commit, and installs/links the
CLI. Check whether Zed supports a grammar living in a subdirectory of the same
repo (`path = …`) so that one repo can hold everything.

## This machine's limits

- Ubuntu 24.04 on WSL2. **`sudo` needs a password you do not have. Do not try to
  get around that.** Install tools in user space only (npm packages, rustup,
  prebuilt binaries under ~/.local or the project).
- There is no C compiler (no gcc/cc/clang) and no Rust. `tree-sitter test`
  normally wants a C compiler; options include the CLI's WebAssembly mode, or a
  user-space compiler such as zig. Work out what is cleanest.
- Zed is not installed and there is no display for you to drive, so you cannot
  click a gutter button. Do not burn hours on getting a GUI up. Instead verify
  everything that can be verified headlessly (see below) and list precisely what
  remains unverified. If you can validate the extension with Zed's own
  extension-packaging tooling in user space at reasonable cost, do it; if not,
  say so.
- Other Claude sessions and git worktrees on this machine belong to other work.
  Stay inside `~/dev/zed-http-runner` (plus user-space tool installs).
- Do not push anywhere, create GitHub repositories, or publish to the Zed
  extension registry. Local git commits only; commit as you go. No attribution
  lines in commit messages.
- Do not send requests to third-party sites as part of tests. Test against a
  local HTTP server you start yourself.

## Verification expected

- Grammar: corpus tests covering real "Copy as cURL" output from Chrome and
  Firefox styles (single quotes, `$'…'` ANSI-C quoting, `--data-raw`, `-b`,
  `--compressed`, continuations), several requests per file, comments between
  them, plain requests with JSON bodies, and response documents. No ERROR nodes
  on the realistic samples.
- The grammar builds to WebAssembly.
- Every `.scm` query compiles against the grammar, and highlighting output on
  the samples looks right (check it, do not assume).
- CLI: automated tests against a local server covering methods, headers,
  bodies, cookies, redirects, non-2xx, binary and large responses, invalid
  input, connection failure, and shell-quoting edge cases. Pay attention to
  safety: the request text is untrusted input from a paste, so nothing in it
  beyond the curl invocation itself may be executed (no command substitution,
  no chained commands, no arbitrary binaries).
- Run the whole thing end to end as the task would run it, with a stub in place
  of the `zed` command, and confirm the response file content.

## Review loops

When a milestone works, review your own diff critically (this machine has
`/code-review` and `/thermo-review` commands; fresh-context subagent reviewers
are also good), fix what is real, and repeat until a review pass turns up
nothing worth fixing. Do at least two full passes after the last substantial
change.

## Done

- All of the verification above passes, from a clean clone.
- README.md covers: what it does, install steps for the Mac (clone, setup
  script, "zed: install dev extension"), how to use it, design decisions and
  why, known gaps versus VS Code REST Client.
- A short "Morning checklist" at the top of the README: the exact manual steps
  to try in Zed, what should happen at each, and which Zed behaviours you could
  not verify here, most doubtful first, each with the fallback you would try.
- Everything committed. Then stop and leave a final summary in the terminal.

Do not claim something works in Zed unless you verified it; say "untested in
Zed" where that is the truth.
