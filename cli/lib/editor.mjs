// Finds and runs the Zed command-line launcher to open the response file.

import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

const CANDIDATES = ['zed', 'zeditor', 'zedit', 'zed-editor'];
const MAC_APPS = [
  '/Applications/Zed.app/Contents/MacOS/cli',
  '/Applications/Zed Preview.app/Contents/MacOS/cli',
];

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function which(name, env) {
  if (isAbsolute(name)) return executable(name) ? name : null;
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, name);
    if (executable(full)) return full;
  }
  return null;
}

/**
 * ZED_HTTP_EDITOR (a command, optionally with arguments separated by blanks)
 * wins; otherwise the first of zed / zeditor / … found on PATH, then the
 * usual install locations.
 * @returns {{ command: string, args: string[] } | null}
 */
export function resolveEditor(env, home) {
  const configured = (env.ZED_HTTP_EDITOR ?? '').trim();
  if (configured) {
    // A path with spaces ("/Applications/Zed Preview.app/…/cli") as a whole.
    if (executable(configured)) return { command: configured, args: [] };
    const [command, ...args] = configured.split(/\s+/);
    return { command: which(command, env) ?? command, args };
  }
  for (const name of CANDIDATES) {
    const found = which(name, env);
    if (found) return { command: found, args: [] };
  }
  const extra = [...MAC_APPS, '/usr/local/bin/zed', '/opt/homebrew/bin/zed'];
  if (home) extra.push(join(home, '.local/bin/zed'), join(home, '.local/bin/zeditor'));
  for (const path of extra) if (executable(path)) return { command: path, args: [] };
  return null;
}

/** Opens `file`. Resolves to null on success or an error message. */
export function openInEditor(editor, file, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(editor.command, [...editor.args, file], { stdio: ['ignore', 'ignore', 'pipe'], shell: false });
    } catch (error) {
      resolve(`could not run ${editor.command}: ${error.message}`);
      return;
    }
    const err = [];
    child.stderr.on('data', (d) => err.push(d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(`${editor.command} did not return within ${timeoutMs / 1000}s`);
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve(`could not run ${editor.command}: ${error.message}`);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(null);
      else resolve(`${editor.command} exited with ${code}: ${Buffer.concat(err).toString().trim()}`);
    });
  });
}
