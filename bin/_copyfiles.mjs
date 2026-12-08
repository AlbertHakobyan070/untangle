#!/usr/bin/env node
/**
 * Mirror <src> into <dst>: copy every file, preserving relative paths, then
 * delete any file in <dst> the source no longer has. Directories are retained.
 *
 * The prune half matters because this is how skills are installed. Copying
 * alone means a bundled file that is renamed or deleted upstream lingers in
 * every installed profile forever — `<repo>-architecture.json` had to be
 * cleaned out by hand after it was replaced, and nothing would have caught it.
 *
 * Directories must already exist — the caller creates them with bash `mkdir`,
 * because node's mkdirSync cannot create directories under
 * %LOCALAPPDATA%\hermes\profiles on this machine (it uses \\?\ long paths,
 * which a filter driver rejects) while node's file writes work fine there.
 *
 * Prints "<copied>" or "<copied> (pruned <n>)".
 */
import fs from 'node:fs';
import path from 'node:path';

const [src, dst] = process.argv.slice(2);
if (!src || !dst) { console.error('usage: node _copyfiles.mjs <src> <dst>'); process.exit(2); }

let n = 0;
const want = new Set();
const walk = (rel = '') => {
  for (const e of fs.readdirSync(path.join(src, rel), { withFileTypes: true })) {
    const r = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) { walk(r); continue; }
    want.add(r);
  }
};
walk();

// Validate the complete destination tree before changing any files. A missing
// directory means the caller's directory-creation pass was incomplete; a
// partial copy must not be reported as a successful mirror.
let missingDirectory = false;
if (!fs.existsSync(dst) || !fs.statSync(dst).isDirectory()) {
  console.error(`  ! missing destination dir: ${dst}`);
  missingDirectory = true;
}
for (const r of want) {
  const parent = path.dirname(path.join(dst, r));
  if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) {
    console.error(`  ! missing dir for ${r} — caller should have created it`);
    missingDirectory = true;
  }
}
if (missingDirectory) process.exit(1);

for (const r of want) {
  fs.writeFileSync(path.join(dst, r), fs.readFileSync(path.join(src, r)));
  n++;
}

// Prune files only. Directories are deliberately never removed: deleting a
// directory under the profiles tree can leave it delete-pending, so a later
// install would be unable to recreate it.
let pruned = 0;
let pruneFailed = false;
const sweep = (rel = '') => {
  const here = path.join(dst, rel);
  if (!fs.existsSync(here)) return;
  for (const e of fs.readdirSync(here, { withFileTypes: true })) {
    const r = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) { sweep(r); continue; }
    if (want.has(r)) continue;
    try { fs.unlinkSync(path.join(dst, r)); pruned++; }
    catch (err) {
      console.error(`  ! could not prune ${r}: ${err.message}`);
      pruneFailed = true;
    }
  }
};
sweep();
if (pruneFailed) process.exit(1);

console.log(pruned ? `${n} (pruned ${pruned})` : String(n));
