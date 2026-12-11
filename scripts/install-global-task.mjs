#!/usr/bin/env node
// Adds the "HTTP: send selection" task to Zed's global tasks.json, for
// unsaved (untitled) buffers, where Zed shows no gutter buttons and the
// extension's own task is not offered unless the buffer's language is set.
// The selection reaches zed-http as $ZED_SELECTED_TEXT, which Zed exports
// for every task. (Referencing it in the task would hide the task when
// nothing is selected, but would also copy the whole selection into a second
// environment variable, halving the size that fits.)
//
// The file is JSON with comments, so the task is inserted as text before the
// closing bracket rather than re-serialising (which would drop comments).
// A backup is written next to it first.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const LABEL = 'HTTP: send selection';
export const TASK = {
  label: LABEL,
  command: '"$HOME/.local/bin/zed-http" send --selection-only',
  use_new_terminal: false,
  allow_concurrent_runs: true,
  reveal: 'never',
  hide: 'on_success',
  save: 'none',
};

export function zedConfigDir(env = process.env, home = homedir(), os = platform()) {
  if (env.ZED_CONFIG_DIR) return env.ZED_CONFIG_DIR;
  // Zed on macOS always uses ~/.config/zed; XDG_CONFIG_HOME applies on Linux.
  if (os === 'darwin') return join(home, '.config', 'zed');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'zed');
}

/** Blank out comments and strings so brackets can be found structurally. */
function mask(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += '"' + ' '.repeat(Math.max(0, j - i - 1)) + '"';
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      const j = text.indexOf('\n', i);
      const end = j < 0 ? text.length : j;
      out += ' '.repeat(end - i);
      i = end;
    } else if (c === '/' && text[i + 1] === '*') {
      const j = text.indexOf('*/', i + 2);
      const end = j < 0 ? text.length : j + 2;
      out += text.slice(i, end).replace(/[^\n]/g, ' ');
      i = end;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// Commands written by earlier versions of this script.
const OUTDATED_COMMANDS = ['"command": "\\"$HOME/.local/bin/zed-http\\" send",'];

export function addTask(text, taskJson) {
  if (text.includes(`"${LABEL}"`)) {
    // Upgrade an entry written by an older version (no --selection-only),
    // touching only the object that holds our label: a copied
    // "HTTP: send request" task has the same old command line.
    const masked = mask(text);
    const at = text.indexOf(`"${LABEL}"`);
    let open = at;
    for (let depth = 0; open >= 0; open--) {
      if (masked[open] === '}') depth++;
      else if (masked[open] === '{' && depth-- === 0) break;
    }
    let close = at;
    for (let depth = 0; close < masked.length; close++) {
      if (masked[close] === '{') depth++;
      else if (masked[close] === '}' && depth-- === 0) break;
    }
    if (open < 0 || close >= masked.length) return { text, changed: false };
    let entry = text.slice(open, close + 1);
    for (const old of OUTDATED_COMMANDS) {
      entry = entry.replace(old, `"command": ${JSON.stringify(TASK.command)},`);
    }
    // The old "env" (whole-selection copy): drop it, keeping the JSON valid
    // whether it sat in the middle or at the end of the object.
    const env = /"env":\s*\{[^{}]*"ZED_HTTP_SELECTION_PRESENT"[^{}]*\}/;
    entry = env.test(entry.replace(/\n/g, ' '))
      ? entry.replace(new RegExp(`\\n\\s*${env.source},`), '').replace(new RegExp(`,\\s*\\n\\s*${env.source}`), '')
      : entry;
    const upgraded = text.slice(0, open) + entry + text.slice(close + 1);
    return { text: upgraded, changed: upgraded !== text };
  }
  const masked = mask(text);
  const close = masked.lastIndexOf(']');
  const open = masked.indexOf('[');
  if (open < 0 || close < open) throw new Error('tasks.json is not a JSON array');
  const inside = masked.slice(open + 1, close).replace(/\s/g, '');
  const empty = inside === '' || inside === ',';
  const trailingComma = /,\s*$/.test(masked.slice(open + 1, close));
  const indented = taskJson.split('\n').map((l) => `  ${l}`).join('\n');
  // Insert after the last non-blank character before the closing bracket.
  let at = close;
  while (at > open + 1 && /\s/.test(masked[at - 1])) at--;
  const sep = empty || trailingComma ? '' : ',';
  const insertion = `${sep}\n${indented}\n`;
  return { text: text.slice(0, at) + insertion + text.slice(at), changed: true };
}

function main() {
  const dir = zedConfigDir();
  const file = join(dir, 'tasks.json');
  const taskJson = JSON.stringify(TASK, null, 2);
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, `[\n${taskJson.split('\n').map((l) => `  ${l}`).join('\n')}\n]\n`);
    console.log(`created ${file} with the "${LABEL}" task`);
    return;
  }
  const before = readFileSync(file, 'utf8');
  let result;
  try {
    result = addTask(before, taskJson);
  } catch (error) {
    console.log(`could not edit ${file} (${error.message}); add this task by hand:\n${taskJson}`);
    return;
  }
  if (!result.changed) {
    console.log(`${file} already has the "${LABEL}" task`);
    return;
  }
  copyFileSync(file, `${file}.bak`);
  writeFileSync(file, result.text);
  const verb = before.includes(`"${LABEL}"`) ? 'updated' : 'added';
  console.log(`${verb} the "${LABEL}" task in ${file} (backup: ${file}.bak)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
