#!/usr/bin/env node
// Renders zed-query-check --json output: each highlighted span becomes
// [capture]text[/], plus runnables, injections and outline items, so the
// highlighting can be read and checked by eye.
import { readFileSync } from 'node:fs';

const report = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'));
for (const sample of report.samples) {
  const source = readFileSync(sample.file);
  let out = '';
  let pos = 0;
  for (const h of sample.highlights) {
    out += source.subarray(pos, h.start).toString();
    out += `\x1b[2m[${h.capture}]\x1b[0m${source.subarray(h.start, h.end)}`;
    pos = h.end;
  }
  out += source.subarray(pos).toString();
  console.log(`\n===== ${sample.file} =====\n${out}`);
  for (const r of sample.runnables ?? []) {
    const text = r.captures.request ?? '';
    console.log(`runnable row ${r.row} tags=${r.tags} request=${JSON.stringify(text.slice(0, 60))}${text.length > 60 ? '…' : ''} (${text.length} chars)`);
  }
  for (const i of sample.injections ?? []) {
    console.log(`injection ${i.language} at row ${i.row}: ${JSON.stringify(i.text.slice(0, 50))}`);
  }
  for (const o of sample.outline ?? []) console.log(`outline row ${o.row}: ${o.label.slice(0, 70)}`);
}
