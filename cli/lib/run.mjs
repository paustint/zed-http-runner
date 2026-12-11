// Runs curl (never through a shell) and collects the final response.
//
// The body comes through curl's stdout into a file that zed-http writes
// itself. So zed-http counts every byte after decompression (curl's own
// --max-filesize counts compressed bytes), stops curl exactly at the cap,
// and if zed-http is killed, curl dies too (broken pipe) instead of running
// on unwatched. The --write-out summary goes to stderr.

import { spawn } from 'node:child_process';
import { createWriteStream, rmSync, statSync } from 'node:fs';
import { copyFile, lstat, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Must not start with '@': curl reads --write-out @file from a file. Fields
// are separated by \x1f, which cannot occur in a URL or a header value.
const MARK = ':zed-http:';
const SEP = '\x1f';
const WRITE_OUT = `%{stderr}\n${MARK}${[
  '%{http_code}',
  '%{time_total}',
  '%{size_download}',
  '%{num_redirects}',
  '%{url_effective}',
  '%{content_type}',
  '%{http_version}',
].join(SEP)}${SEP}\n`;
// Distinctive, and paired with an owner file: only directories this tool
// made (and whose process is gone) are ever removed.
const TEMP_PREFIX = 'zed-http-tmp-';
const OWNER_FILE = '.zed-http-owner';

/**
 * @param {object} o
 * @param {string} o.curl            curl executable
 * @param {string[]} o.args          request arguments (validated)
 * @param {Buffer|string} [o.stdin]  request body for `--data-binary @-`
 * @param {number} o.timeoutSeconds  zed-http's default --max-time
 * @param {number|null} [o.maxTime]  the command's own -m, if any
 * @param {number} o.readLimit       read at most this many body bytes into memory
 * @param {string|null} [o.maxFilesize]  cap in bytes, after decompression
 * @returns {Promise<object>} call `dispose()` when done with `saveBodyTo`
 */
export async function runCurl({ curl, args, stdin, timeoutSeconds, maxTime = null, readLimit, maxFilesize = null, nobody = false }) {
  for (let k = 0; k < args.length - 1; k++) {
    // Newer curl reads `--url @file` as a list of URLs from a file.
    if (args[k] === '--url' && args[k + 1].startsWith('@')) throw new Error(`refusing URL ${args[k + 1]}`);
  }
  await removeStaleTempDirs();
  let dir;
  try {
    dir = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
    await writeFile(join(dir, OWNER_FILE), String(process.pid), { mode: 0o600 });
  } catch (error) {
    throw Object.assign(new Error(`could not create a temporary directory in ${tmpdir()}: ${error.message}`), { code: 'ZED_HTTP_SINK' });
  }
  const headerFile = join(dir, 'headers');
  const bodyFile = join(dir, 'body');
  const cap = Number(maxFilesize) || Infinity;
  const fullArgs = [
    '-q', // must come first: ignore ~/.curlrc so output options stay ours
    ...args,
    '--globoff',
    '--proto', '=http,https',
    '--proto-redir', '=http,https',
    // Not --silent: that also hides curl's warnings, which we want to show.
    '--no-progress-meter', '--show-error',
    // Its size is watched below (newer curl limits headers itself; 8.1 does not).
    '--dump-header', headerFile,
    '--output', '-',
    '--write-out', WRITE_OUT,
    ...(maxTime ? [] : ['--max-time', String(timeoutSeconds)]),
    // Stops early when the server announces a size over the cap.
    ...(Number.isFinite(cap) ? ['--max-filesize', String(cap)] : []),
  ];
  const dispose = () => rm(dir, { recursive: true, force: true });
  try {
    const started = process.hrtime.bigint();
    // Backstop only; curl's --max-time normally ends the transfer first.
    // setTimeout fires at once for delays over 2^31-1 ms; cap it (~24 days).
    const killAfterMs = Math.min(((maxTime ?? timeoutSeconds) + 15) * 1000, 2 ** 31 - 1);
    // With --head curl writes the headers to stdout: nothing to keep or count.
    const run = await spawnCollect(curl, fullArgs, stdin, killAfterMs, bodyFile, nobody ? 0 : cap, headerFile, nobody, () =>
      rmSync(dir, { recursive: true, force: true }),
    );
    if (run.sinkError) throw Object.assign(new Error(`could not write the response to ${dir}: ${run.sinkError.message}`), { code: 'ZED_HTTP_SINK' });
    const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
    // Also when curl finished between two checks.
    const headerSize = await stat(headerFile).then((s) => s.size, () => 0);
    const headersExceeded = run.headersExceeded || headerSize > MAX_HEADER_BYTES;
    const headersText = headersExceeded ? '' : await readFile(headerFile, 'utf8').catch(() => '');
    const bodySize = await stat(bodyFile).then((s) => s.size, () => 0);
    const body = await readPrefix(bodyFile, Math.min(bodySize, readLimit));
    // The start and end of the body, for the modeline check before saving.
    const bodyHead = await readRange(bodyFile, 0, Math.min(bodySize, 4096));
    const bodyTail = bodySize > 4096 ? await readRange(bodyFile, bodySize - 4096, 4096) : body.subarray(Math.max(0, body.length - 4096));
    const { meta, rest } = splitWriteOut(run.stderr);
    return {
      exitCode: run.code,
      signal: run.signal,
      spawnError: run.spawnError,
      stderr: rest.trim(),
      meta,
      headersText,
      body,
      bodySize,
      bodyHead,
      bodyTail,
      // 63: curl's own --max-filesize (announced size over the cap).
      sizeExceeded: run.sizeExceeded || run.code === 63,
      headersExceeded,
      wallMs,
      saveBodyTo: (dest) => copyFile(bodyFile, dest),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/**
 * Temp dirs of earlier runs that were killed before cleaning up: ours by
 * name, by owner file, by user id, over an hour old, and their process is
 * no longer running.
 */
async function removeStaleTempDirs() {
  const base = tmpdir();
  const hourAgo = Date.now() - 60 * 60 * 1000;
  const names = await readdir(base).catch(() => []);
  for (const name of names) {
    if (!/^zed-http-tmp-[A-Za-z0-9]{6}$/.test(name)) continue;
    const path = join(base, name);
    const info = await lstat(path).catch(() => null);
    if (!info?.isDirectory() || info.mtimeMs >= hourAgo) continue;
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) continue;
    const owner = Number(await readFile(join(path, OWNER_FILE), 'utf8').catch(() => ''));
    if (!(owner > 0) || isAlive(owner)) continue;
    await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function readRange(file, position, length) {
  if (length <= 0) return Buffer.alloc(0);
  const handle = await open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, position);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function readPrefix(file, length) {
  if (length <= 0) return Buffer.alloc(0);
  const handle = await open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const MAX_HEADER_BYTES = 8 * 1024 * 1024;

function spawnCollect(command, args, stdin, killAfterMs, bodyFile, cap, headerFile, discard, onAbort) {
  return new Promise((resolve) => {
    let child;
    try {
      // detached: a new session without a controlling terminal, so curl can
      // never stop to prompt for a password on /dev/tty (the task terminal
      // is hidden; the prompt would hang invisibly). If zed-http dies, curl
      // gets a broken pipe on its next write and stops.
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: true, windowsHide: true });
    } catch (error) {
      resolve({ code: null, signal: null, stderr: '', spawnError: error });
      return;
    }
    const killCurl = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const err = [];
    let errBytes = 0;
    let spawnError;
    let written = 0;
    let sizeExceeded = false;
    let sinkError;
    const sink = createWriteStream(bodyFile, { mode: 0o600 });
    const sinkDone = new Promise((done) => sink.on('close', done));
    // Disk full, file too large, …: stop curl and report, never crash.
    sink.on('error', (error) => {
      sinkError = error;
      // A paused stdout would never end (no 'drain' after an error): drop it.
      child.stdout.destroy();
      killCurl();
    });
    let headersExceeded = false;
    const headerWatch = setInterval(() => {
      let size = 0;
      try {
        size = statSync(headerFile).size;
      } catch {
        return;
      }
      if (size > MAX_HEADER_BYTES) {
        headersExceeded = true;
        killCurl();
      }
    }, 100);
    child.stdout.on('data', (chunk) => {
      if (discard || sizeExceeded || sinkError) return;
      const room = cap - written;
      if (chunk.length > room) {
        sizeExceeded = true;
        chunk = chunk.subarray(0, Math.max(0, room));
        killCurl();
      }
      written += chunk.length;
      if (chunk.length && !sink.write(chunk)) {
        child.stdout.pause();
        sink.once('drain', () => child.stdout.resume());
      }
    });
    child.stdout.on('end', () => sink.end());
    child.stderr.on('data', (d) => {
      // curl's own messages are short; never hold more than 1 MB of them.
      if (errBytes < 1024 * 1024) err.push(d);
      errBytes += d.length;
    });
    child.on('error', (error) => {
      spawnError = error;
      sink.end();
    });
    const timer = setTimeout(killCurl, killAfterMs);
    // If zed-http itself is stopped (the task is cancelled), take curl down
    // too; it runs in its own process group because of `detached`.
    const onSignal = (sig) => {
      killCurl();
      onAbort?.();
      process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[sig] ?? 0));
    };
    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
    for (const sig of signals) process.on(sig, onSignal);
    child.on('close', async (code, signal) => {
      for (const sig of signals) process.off(sig, onSignal);
      clearTimeout(timer);
      sink.end();
      await sinkDone;
      clearInterval(headerWatch);
      resolve({ sizeExceeded, headersExceeded, sinkError, code, signal, stderr: Buffer.concat(err).toString('utf8'), spawnError });
    });
    child.stdin.on('error', () => {}); // curl may exit before reading its input
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

/** Separate the --write-out record from curl's own messages on stderr. */
function splitWriteOut(stderr) {
  const at = stderr.lastIndexOf(`\n${MARK}`);
  if (at < 0) return { meta: null, rest: stderr };
  const start = at + 1 + MARK.length;
  const fields = stderr.slice(start).split(SEP);
  const [code, time, size, redirects, url, contentType, httpVersion] = fields;
  // Everything after the record's final separator and newline is curl's.
  const recordEnd = stderr.indexOf(`${SEP}\n`, start + fields.slice(0, 7).join(SEP).length);
  const rest = stderr.slice(0, at) + (recordEnd >= 0 ? stderr.slice(recordEnd + 2) : '');
  return {
    meta: {
      httpCode: Number(code) || 0,
      timeMs: Math.round(Number(time) * 1000),
      sizeDownload: Number(size) || 0,
      redirects: Number(redirects) || 0,
      urlEffective: url ?? '',
      contentType: contentType ?? '',
      httpVersion: httpVersion ?? '',
    },
    rest,
  };
}

