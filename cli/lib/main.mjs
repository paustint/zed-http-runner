// zed-http: send the HTTP request under the cursor and show the response.

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

import { parseCurlArgs, parseSize } from './curl.mjs';
import { firstRequest, makeSubstituter, parseDocument, requestAtRow } from './document.mjs';
import { openInEditor, resolveEditor, which } from './editor.mjs';
import { bytesHaveModelineMarker, isViewableImage, finalHeaderBlock, formatBytes, renderFailure, renderResponse } from './format.mjs';
import { runCurl } from './run.mjs';
import { scanCommand } from './shell.mjs';

export const VERSION = '0.1.0';
// Its own extension and language ("HTTP Response"): no ▶ buttons there.
const RESPONSE_FILE = 'response.http-response';
const MIN_NODE_MAJOR = 18;

const USAGE = `zed-http ${VERSION}: send an HTTP request or curl command and open the response in Zed

Usage:
  zed-http send [--file FILE --line N] [--text TEXT | --stdin] [--selection-only] [--print] [--no-open]
  zed-http doctor
  zed-http --version | --help

Where the request comes from (first that applies):
  1. ZED_CUSTOM_request (the request whose gutter button was clicked)
  2. ZED_SELECTED_TEXT, if the selection contains a request
  3. --text / --stdin
  4. ZED_FILE + ZED_ROW, or --file + --line (1-based)

Environment:
  ZED_HTTP_EDITOR            command that opens a file in Zed (default: zed, zeditor, ...)
  ZED_HTTP_OPEN              "always" (default) or "never" (just rewrite the response file)
  ZED_HTTP_RESPONSE_DIR      where response.http-response is written
  ZED_HTTP_CURL              curl executable (default: curl)
  ZED_HTTP_TIMEOUT           seconds before giving up (default 120; a curl -m wins)
  ZED_HTTP_ALLOW_FILE_READS  1 to allow curl -d @file, -F x=@file, -T, ...
  ZED_HTTP_MAX_DISPLAY_BYTES body bytes shown in the editor (default 2097152)
  ZED_HTTP_MAX_FILESIZE      largest download, as for curl --max-filesize (default 1G)
`;

class InputError extends Error {
  constructor(details, context = {}) {
    super(details[0]);
    this.details = details;
    this.context = context;
  }
}

function parseFlags(argv) {
  const flags = { command: 'send', print: false, open: true, stdin: false };
  const args = [...argv];
  if (args[0] && !args[0].startsWith('-')) flags.command = args.shift();
  while (args.length) {
    const a = args.shift();
    switch (a) {
      case '--file': flags.file = args.shift(); break;
      case '--line': flags.line = Number(args.shift()); break;
      case '--text': flags.text = args.shift(); break;
      case '--stdin': flags.stdin = true; break;
      case '--print': flags.print = true; flags.open = false; break;
      case '--no-open': flags.open = false; break;
      case '--allow-file-reads': flags.allowFileReads = true; break;
      case '--selection-only': flags.selectionOnly = true; break;
      case '-h': case '--help': flags.command = 'help'; break;
      case '-V': case '--version': flags.command = 'version'; break;
      default: throw new InputError([`unknown argument ${a}`, 'run zed-http --help']);
    }
  }
  return flags;
}

/** Text for a terminal: control characters (ESC, BEL, C1, …) become '?'. */
export function forTerminal(text) {
  return String(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '?');
}

export function defaultResponseDir(env, home = homedir()) {
  if (env.ZED_HTTP_RESPONSE_DIR) return env.ZED_HTTP_RESPONSE_DIR;
  if (platform() === 'darwin') return join(home, 'Library', 'Caches', 'zed-http');
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'zed-http');
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/** Which request to send, and the file variables in scope. */
function resolveInput(flags, env) {
  const notes = [];
  // --selection-only (the global task, offered in every file type) uses the
  // selection and nothing else: no clicked request, no file at the cursor,
  // and no @variables from whatever file happens to be open.
  if (flags.selectionOnly) {
    env = { ZED_SELECTED_TEXT: env.ZED_SELECTED_TEXT };
    flags = { ...flags, file: undefined, line: undefined };
  }
  const file = flags.file ?? env.ZED_FILE;
  const row = flags.line ?? (env.ZED_ROW ? Number(env.ZED_ROW) : undefined);
  let fileText = null;
  if (file) {
    try {
      fileText = readFileSync(file, 'utf8');
    } catch (error) {
      if (!env.ZED_CUSTOM_request && !env.ZED_SELECTED_TEXT && flags.text === undefined && !flags.stdin) {
        throw new InputError([`cannot read ${file}: ${error.message}`]);
      }
    }
  }
  const fileDoc = fileText !== null ? parseDocument(fileText) : null;
  const variables = new Map(fileDoc?.variables ?? []);

  const fromText = (text, label) => {
    const doc = parseDocument(text);
    const { block, count } = firstRequest(doc);
    if (!block) return null;
    for (const [k, v] of doc.variables) variables.set(k, v);
    if (count > 1) notes.push(`${label} contains ${count} requests; sent the first`);
    return block;
  };

  // The request whose ▶ was clicked (or that holds the cursor) wins; a
  // selection is for buffers without runnables (unsaved scratch buffers).
  let block = null;
  let source = null;
  if (env.ZED_CUSTOM_request && env.ZED_CUSTOM_request.trim()) {
    block = fromText(env.ZED_CUSTOM_request, 'the request');
    source = 'request';
    // Never fall through to a different request than the one clicked.
    if (!block) throw new InputError(['the clicked request could not be read:', env.ZED_CUSTOM_request.split('\n')[0].slice(0, 120)]);
  }
  if (!block && env.ZED_SELECTED_TEXT && env.ZED_SELECTED_TEXT.trim()) {
    block = fromText(env.ZED_SELECTED_TEXT, 'the selection');
    source = 'selection';
  }
  if (!block && (flags.text !== undefined || flags.stdin)) {
    block = fromText(flags.stdin ? readStdin() : flags.text, 'the input');
    source = 'text';
  }
  if (!block && fileDoc && row !== undefined && Number.isFinite(row)) {
    block = requestAtRow(fileDoc, Math.max(0, row - 1));
    source = 'file';
  }
  if (!block) {
    const details = ['no request found to send.'];
    if (env.ZED_SELECTED_TEXT) details.push('The selection does not contain a request (a curl command or "METHOD URL" line).');
    else if (flags.selectionOnly) details.push('Select a request (a curl command or "METHOD URL" line) and run the task again.');
    else if (!file && !env.ZED_CUSTOM_request) details.push('Put the cursor in a request (or select one) and run the task again.');
    else details.push('Put the cursor on a curl command or a "METHOD URL" line.');
    throw new InputError(details);
  }
  return { block, variables, notes, source };
}

/** Turn a request block into curl arguments. */
export function prepareRequest(block, variables, { allowFileReads = false, home } = {}) {
  const { substitute, unresolved } = makeSubstituter(variables);
  const notes = [];
  if (block.kind === 'curl') {
    // `~` is only expanded when file reads are allowed: otherwise a pasted
    // `-A ~` would send your home directory (and user name) to the server.
    const { words, errors } = scanCommand(block.text, 0, { home: allowFileReads ? home : undefined });
    if (errors.length) {
      throw new InputError(
        ['the curl command was not run:', ...errors.map((e) => e.message)],
        { method: 'curl', url: '' },
      );
    }
    if (words[0] !== 'curl') {
      throw new InputError([`expected a command starting with "curl", found ${JSON.stringify(words[0] ?? '')}`]);
    }
    const substituted = words.slice(1).map(substitute);
    const parsed = parseCurlArgs(substituted, { allowFileReads });
    if (parsed.errors.length) {
      const shown = parsed.errors.slice(0, 20);
      if (parsed.errors.length > 20) shown.push(`…and ${parsed.errors.length - 20} more problems`);
      throw new InputError(['the curl command was not run:', ...shown], { method: parsed.method, url: parsed.url });
    }
    if (unresolved.size) notes.push(`unresolved variables left as written: ${[...unresolved].map((v) => `{{${v}}}`).join(', ')}`);
    return {
      method: parsed.method,
      url: parsed.url,
      args: parsed.args,
      stdin: undefined,
      maxTime: parsed.maxTime,
      maxFilesize: parsed.maxFilesize,
      nobody: parsed.nobody,
      notes: [...parsed.warnings, ...notes],
    };
  }

  // REST Client style request.
  if (block.problems.length) throw new InputError(['the request was not sent:', ...block.problems]);
  notes.push(...(block.notes ?? []));
  const url = substitute(block.url);
  if (url.startsWith('@')) throw new InputError([`URL ${JSON.stringify(url.slice(0, 40))} starts with "@"; curl may read it as a file name`]);
  const method = block.method;
  // A POST with a body needs no --request: curl infers it, and then turns it
  // into a GET on a 301/302/303 redirect the way browsers do.
  const args = method === 'HEAD' ? ['--head'] : method === 'POST' && block.body !== null ? [] : ['--request', method];
  args.push('--url', url, '--location', '--compressed');
  if (block.version === 'HTTP/1.0') args.push('--http1.0');
  else if (block.version === 'HTTP/1.1') args.push('--http1.1');
  else if (block.version === 'HTTP/2' || block.version === 'HTTP/2.0') args.push('--http2');
  for (const [name, rawValue] of block.headers) {
    const value = substitute(rawValue);
    // curl drops a header given as "Name:"; "Name;" sends it with an empty value.
    args.push('--header', value === '' ? `${substitute(name)};` : `${substitute(name)}: ${value}`);
  }
  let stdin;
  if (block.body !== null) {
    stdin = substitute(block.body);
    args.push('--data-binary', '@-');
    // Without this curl adds "Content-Type: application/x-www-form-urlencoded".
    if (!block.headers.some(([name]) => name.toLowerCase() === 'content-type')) args.push('--header', 'Content-Type:');
  }
  if (unresolved.size) notes.push(`unresolved variables left as written: ${[...unresolved].map((v) => `{{${v}}}`).join(', ')}`);
  return { method, url, args, stdin, maxTime: null, nobody: method === 'HEAD', notes };
}

function writeAtomic(path, content) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function nodeVersionProblem() {
  const major = Number(process.versions.node.split('.')[0]);
  return major < MIN_NODE_MAJOR ? `zed-http needs Node.js ${MIN_NODE_MAJOR} or newer; this is ${process.version} (${process.execPath})` : null;
}

function doctor(env, out) {
  const home = env.HOME || homedir();
  const lines = [];
  lines.push(`zed-http ${VERSION}`);
  lines.push(`node: ${process.version} at ${process.execPath}${nodeVersionProblem() ? '  <-- too old' : ''}`);
  const curl = env.ZED_HTTP_CURL || 'curl';
  const curlPath = which(curl, env);
  let curlVersion = 'NOT FOUND';
  if (curlPath) {
    try {
      curlVersion = execFileSync(curlPath, ['--version'], { encoding: 'utf8' }).split('\n')[0];
    } catch (error) {
      curlVersion = `error: ${error.message}`;
    }
  }
  lines.push(`curl: ${curlPath ?? curl} (${curlVersion})`);
  const editor = resolveEditor(env, home);
  lines.push(`editor: ${editor ? [editor.command, ...editor.args].join(' ') : 'NOT FOUND (set ZED_HTTP_EDITOR)'}`);
  lines.push(`open response: ${env.ZED_HTTP_OPEN === 'never' ? 'never' : 'always'}`);
  lines.push(`response file: ${join(defaultResponseDir(env, home), RESPONSE_FILE)}`);
  out(lines.join('\n'));
  return curlPath && editor && !nodeVersionProblem() ? 0 : 1;
}

/**
 * @param {string[]} argv
 * @param {Record<string, string|undefined>} env
 * @param {{ stdout?: (s: string) => void, stderr?: (s: string) => void, now?: () => Date }} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, env, io = {}) {
  // The task terminal interprets escape sequences (a server's reason phrase
  // could set the clipboard via OSC 52): never print control characters.
  const stdout = io.stdout ?? ((s) => process.stdout.write(`${forTerminal(s)}\n`));
  const stderr = io.stderr ?? ((s) => process.stderr.write(`${forTerminal(s)}\n`));
  const now = io.now ?? (() => new Date());
  const home = env.HOME || homedir();

  let flags;
  try {
    flags = parseFlags(argv);
  } catch (error) {
    stderr(`zed-http: ${error.details.join('\n')}`);
    return 2;
  }
  if (flags.command === 'help') {
    stdout(USAGE);
    return 0;
  }
  if (flags.command === 'version') {
    stdout(VERSION);
    return 0;
  }
  if (flags.command === 'doctor') return doctor(env, stdout);
  if (flags.command !== 'send') {
    stderr(`zed-http: unknown command ${flags.command}\n\n${USAGE}`);
    return 2;
  }

  const responseDir = defaultResponseDir(env, home);
  const responseFile = join(responseDir, RESPONSE_FILE);
  const maxDisplayBytes = Number(env.ZED_HTTP_MAX_DISPLAY_BYTES) > 0 ? Number(env.ZED_HTTP_MAX_DISPLAY_BYTES) : 2 * 1024 * 1024;
  const timeoutSeconds = Number(env.ZED_HTTP_TIMEOUT) > 0 ? Number(env.ZED_HTTP_TIMEOUT) : 120;
  const allowFileReads = flags.allowFileReads || env.ZED_HTTP_ALLOW_FILE_READS === '1';
  const configuredCap = parseSize(env.ZED_HTTP_MAX_FILESIZE ?? '');
  const maxFilesizeCap = configuredCap > 0 ? configuredCap : 1024 ** 3;
  const effectiveCap = (request) => Math.min(request.maxFilesize ?? Infinity, maxFilesizeCap);

  let document;
  let exitCode = 0;
  let summary;
  const nodeProblem = nodeVersionProblem();
  try {
    if (nodeProblem) throw new InputError([nodeProblem]);
    const { block, variables, notes: inputNotes } = resolveInput(flags, env);
    const request = prepareRequest(block, variables, { allowFileReads, home });
    const result = await runCurl({
      curl: env.ZED_HTTP_CURL || 'curl',
      args: request.args,
      stdin: request.stdin,
      timeoutSeconds,
      maxTime: request.maxTime,
      readLimit: maxDisplayBytes,
      nobody: request.nobody,
      // Plain bytes: older curl (macOS 13's 8.1) has no k/M/G suffixes.
      maxFilesize: String(effectiveCap(request)),
    });
    try {
      if (result.spawnError) {
        const tooBig = result.spawnError.code === 'E2BIG';
        throw new InputError(
          [
            tooBig
              ? 'the request is too large to hand to curl: a URL, header or curl argument is over the operating system limit (about 128 KB on Linux). Large bodies are fine in a plain request, which sends them on stdin.'
              : `could not run curl (${env.ZED_HTTP_CURL || 'curl'}): ${result.spawnError.message}`,
          ],
          request,
        );
      }
      // With --head curl copies the headers into --output; there is no body.
      if (request.nobody) {
        result.body = Buffer.alloc(0);
        result.bodySize = 0;
      }
      const gotResponse = finalHeaderBlock(result.headersText) !== null;
      if (result.headersExceeded) request.notes.unshift('the response headers went over 8 MB; the request was stopped');
      if (!gotResponse) {
        exitCode = 1;
        document = renderFailure({
          title: 'request failed',
          method: request.method,
          url: request.url,
          details: [result.stderr || `curl exited with code ${result.exitCode}${result.signal ? ` (${result.signal})` : ''}`, ...request.notes],
          now: now(),
        });
        summary = `request failed: ${result.stderr || `curl exit ${result.exitCode}`}`;
      } else {
        const notes = [...inputNotes, ...request.notes];
        if (result.exitCode === 0 && result.stderr) {
          notes.push(...result.stderr.split('\n').map((l) => `curl: ${l.replace(/^curl: /, '')}`));
        }
        if (result.sizeExceeded) {
          exitCode = 1;
          const lowered = effectiveCap(request) < maxFilesizeCap;
          notes.unshift(
            `download stopped at the ${formatBytes(effectiveCap(request))} limit (${lowered ? '--max-filesize' : 'ZED_HTTP_MAX_FILESIZE'}); the body is incomplete`,
          );
        } else if (result.exitCode !== 0) {
          notes.unshift(`curl exited with code ${result.exitCode}: ${result.stderr || 'no message'} (the response may be incomplete)`);
          if (result.exitCode !== 22) exitCode = 1; // 22 is --fail on an HTTP error status
        }
        document = await renderResponse({
          method: request.method,
          url: request.url,
          result,
          notes,
          now: now(),
          maxDisplayBytes,
          // --print writes nothing to disk.
          saveBody: async (ext) => {
          if (flags.print) return null;
          const image = isViewableImage(ext, result.bodyHead);
          // Only verified images keep their own extension (not even JSON: a
          // .json file starts Zed's JSON language server, which may fetch a
          // server-chosen "$schema" URL). Anything
          // else ends in .http-response, which this extension's runnable-free
          // "HTTP Response" language claims: a language claiming the suffix
          // wins over Zed's first-line detection (`// go run` → Go, with ▶
          // buttons). (.txt would not: Plain Text is not matched by suffix.)
          const keepsExtension = image;
          const path = join(responseDir, keepsExtension ? `response-body.${ext}` : `response-body.${ext}.http-response`);
          // A saved body is byte-exact, so an editor directive in it would
          // pick its language in Zed (modelines, #!): don't save those.
          if (!image && (bytesHaveModelineMarker(result.bodyHead) || bytesHaveModelineMarker(result.bodyTail))) {
            notes.push('the body was not saved: it contains an editor modeline or #! line, which would choose its language in Zed');
            return null;
          }
          const tmp = `${path}.${process.pid}.tmp`;
          try {
            mkdirSync(responseDir, { recursive: true, mode: 0o700 });
            await result.saveBodyTo(tmp);
            chmodSync(tmp, 0o600);
            renameSync(tmp, path);
            return path;
          } catch (error) {
            // Disk full, permissions, …: show the response without the copy.
            rmSync(tmp, { force: true });
            notes.push(`could not save the full body to ${path}: ${error.message}`);
            return null;
          }
        },
        });
        summary = document.split('\n')[0].replace(/^# /, '');
      }
    } finally {
      await result.dispose();
    }
  } catch (error) {
    if (error.code === 'ZED_HTTP_SINK') {
      exitCode = 1;
      document = renderFailure({ title: 'request failed', details: [error.message], now: now() });
      summary = error.message;
    } else {
      if (!(error instanceof InputError)) throw error;
      exitCode = 2;
      document = renderFailure({
        title: 'nothing was sent',
        method: error.context.method,
        url: error.context.url,
        details: error.details,
        now: now(),
      });
      summary = error.details.join(' ');
    }
  }

  if (flags.print) {
    stdout(document.trimEnd());
    return exitCode;
  }

  try {
    mkdirSync(responseDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(responseDir, 0o700);
    } catch {
      // not ours to change (e.g. a shared ZED_HTTP_RESPONSE_DIR); keep going
    }
    writeAtomic(responseFile, document);
  } catch (error) {
    stderr(`zed-http: could not write ${responseFile}: ${error.message}\n${summary}`);
    return exitCode || 1;
  }
  (exitCode === 0 ? stdout : stderr)(`${summary}\nresponse: ${responseFile}`);

  if (flags.open && env.ZED_HTTP_OPEN !== 'never') {
    const editor = resolveEditor(env, home);
    if (!editor) {
      stderr('zed-http: could not find the zed command; set ZED_HTTP_EDITOR (see zed-http doctor)');
      return exitCode || 1;
    }
    const problem = await openInEditor(editor, responseFile);
    if (problem) {
      stderr(`zed-http: ${problem}`);
      return exitCode || 1;
    }
  }
  return exitCode;
}
