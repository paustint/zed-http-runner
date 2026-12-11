// Runs curl (never through a shell) and collects the final response.

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Must not start with '@': curl reads --write-out @file from a file.
const MARK = '\n:zed-http:';
const WRITE_OUT = `${MARK}${[
  '%{http_code}',
  '%{time_total}',
  '%{size_download}',
  '%{num_redirects}',
  '%{url_effective}',
  '%{content_type}',
  '%{http_version}',
].join('\t')}`;

/**
 * @param {object} o
 * @param {string} o.curl         curl executable
 * @param {string[]} o.args       request arguments (validated)
 * @param {Buffer|string} [o.stdin]  request body for `--data-binary @-`
 * @param {number} o.timeoutSeconds  default --max-time when args lack one
 * @param {boolean} o.hasMaxTime
 */
export async function runCurl({ curl, args, stdin, timeoutSeconds, hasMaxTime }) {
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
    ...(hasMaxTime ? [] : ['--max-time', String(timeoutSeconds)]),
  ];
  try {
    const started = process.hrtime.bigint();
    const { code, signal, stdout, stderr, spawnError } = await spawnCollect(
      curl,
      fullArgs,
      stdin,
      // Backstop only; curl's own --max-time normally ends the transfer first.
      hasMaxTime ? null : (timeoutSeconds + 15) * 1000,
    );
    const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
    const headersText = await readFile(headerFile, 'utf8').catch(() => '');
    const body = await readFile(bodyFile).catch(() => Buffer.alloc(0));
    return {
      exitCode: code,
      signal,
      spawnError,
      stderr: stderr.trim(),
      meta: parseWriteOut(stdout),
      headersText,
      body,
      wallMs,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function spawnCollect(command, args, stdin, killAfterMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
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
    const timer = killAfterMs === null ? null : setTimeout(() => child.kill('SIGKILL'), killAfterMs);
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({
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
  const [code, time, size, redirects, url, contentType, httpVersion] = stdout.slice(at + MARK.length).split('\t');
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
