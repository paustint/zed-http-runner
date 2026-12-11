// Runs curl (never through a shell) and collects the final response.

import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, rmSync, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { copyFile, mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Must not start with '@': curl reads --write-out @file from a file. Fields
// are separated by \x1f, which cannot occur in a URL or a header value.
const MARK = '\n:zed-http:';
const SEP = '\x1f';
const WRITE_OUT = `${MARK}${[
  '%{http_code}',
  '%{time_total}',
  '%{size_download}',
  '%{num_redirects}',
  '%{url_effective}',
  '%{content_type}',
  '%{http_version}',
].join(SEP)}`;

/**
 * @param {object} o
 * @param {string} o.curl            curl executable
 * @param {string[]} o.args          request arguments (validated)
 * @param {Buffer|string} [o.stdin]  request body for `--data-binary @-`
 * @param {number} o.timeoutSeconds  zed-http's default --max-time
 * @param {number|null} [o.maxTime]  the command's own -m, if any
 * @param {number} o.readLimit       read at most this many body bytes into memory
 * @returns {Promise<object>} call `dispose()` when done with `saveBodyTo`
 */
export async function runCurl({ curl, args, stdin, timeoutSeconds, maxTime = null, readLimit, maxFilesize = null }) {
  for (let k = 0; k < args.length - 1; k++) {
    // Newer curl reads `--url @file` as a list of URLs from a file.
    if (args[k] === '--url' && args[k + 1].startsWith('@')) throw new Error(`refusing URL ${args[k + 1]}`);
  }
  const dir = await mkdtemp(join(tmpdir(), 'zed-http-'));
  const headerFile = join(dir, 'headers');
  const bodyFile = join(dir, 'body');
  const fullArgs = [
    '-q', // must come first: ignore ~/.curlrc so output options stay ours
    ...args,
    '--globoff',
    '--proto', '=http,https',
    '--proto-redir', '=http,https',
    // Not --silent: that also hides curl's warnings, which we want to show.
    '--no-progress-meter', '--show-error',
    '--dump-header', headerFile,
    '--output', bodyFile,
    '--write-out', WRITE_OUT,
    ...(maxTime ? [] : ['--max-time', String(timeoutSeconds)]),
    // A hostile server could otherwise fill the disk for the whole timeout.
    ...(maxFilesize ? ['--max-filesize', maxFilesize] : []),
  ];
  const dispose = () => rm(dir, { recursive: true, force: true });
  try {
    const started = process.hrtime.bigint();
    // Backstop only; curl's --max-time normally ends the transfer first.
    // setTimeout fires at once for delays over 2^31-1 ms; cap it (~24 days).
    const killAfterMs = Math.min(((maxTime ?? timeoutSeconds) + 15) * 1000, 2 ** 31 - 1);
    // curl's --max-filesize counts bytes on the wire; a compressed response
    // can decode to far more. Watch what actually lands on disk.
    const cap = Number(maxFilesize) || Infinity;
    const { code, signal, stdout, stderr, spawnError, sizeExceeded } = await spawnCollect(
      curl,
      fullArgs,
      stdin,
      killAfterMs,
      () => rmSync(dir, { recursive: true, force: true }),
      { file: bodyFile, maxBytes: cap },
    );
    const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
    const headersText = await readFile(headerFile, 'utf8').catch(() => '');
    const bodySize = await stat(bodyFile).then((s) => s.size, () => 0);
    const body = await readPrefix(bodyFile, Math.min(bodySize, readLimit));
    return {
      exitCode: code,
      signal,
      spawnError,
      stderr: stderr.trim(),
      meta: parseWriteOut(stdout),
      headersText,
      body,
      bodySize: Math.min(bodySize, cap),
      // Also when curl finished before the next poll.
      sizeExceeded: sizeExceeded || bodySize > cap,
      wallMs,
      // Never copies more than the cap.
      saveBodyTo: (dest) =>
        Number.isFinite(cap)
          ? pipeline(createReadStream(bodyFile, { end: Math.max(0, cap - 1) }), createWriteStream(dest))
          : copyFile(bodyFile, dest),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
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

function spawnCollect(command, args, stdin, killAfterMs, onAbort, watch) {
  return new Promise((resolve) => {
    let child;
    try {
      // detached: a new session without a controlling terminal, so curl can
      // never stop to prompt for a password on /dev/tty (the task terminal
      // is hidden; the prompt would hang invisibly).
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: true, windowsHide: true });
    } catch (error) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', spawnError: error });
      return;
    }
    const out = [];
    const err = [];
    let spawnError;
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (error) => {
      spawnError = error;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), killAfterMs);
    let sizeExceeded = false;
    const poll =
      watch && Number.isFinite(watch.maxBytes)
        ? setInterval(() => {
            let size = 0;
            try {
              size = statSync(watch.file).size;
            } catch {
              return; // not created yet
            }
            if (size > watch.maxBytes) {
              sizeExceeded = true;
              try {
                process.kill(-child.pid, 'SIGKILL');
              } catch {
                child.kill('SIGKILL');
              }
            }
          }, 100)
        : null;
    // If zed-http itself is stopped (the task is cancelled), take curl down
    // too; it runs in its own process group because of `detached`.
    const onSignal = (sig) => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      onAbort?.();
      process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[sig] ?? 0));
    };
    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
    for (const sig of signals) process.on(sig, onSignal);
    child.on('close', (code, signal) => {
      for (const sig of signals) process.off(sig, onSignal);
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      resolve({
        sizeExceeded,
        code,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        spawnError,
      });
    });
    child.stdin.on('error', () => {}); // curl may exit before reading its input
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

function parseWriteOut(stdout) {
  const at = stdout.lastIndexOf(MARK);
  if (at < 0) return null;
  const [code, time, size, redirects, url, contentType, httpVersion] = stdout.slice(at + MARK.length).split(SEP);
  return {
    httpCode: Number(code) || 0,
    timeMs: Math.round(Number(time) * 1000),
    sizeDownload: Number(size) || 0,
    redirects: Number(redirects) || 0,
    urlEffective: url ?? '',
    contentType: contentType ?? '',
    httpVersion: httpVersion ?? '',
  };
}
