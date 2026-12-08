#!/usr/bin/env node
/**
 * distribute — derive every distribution of this project from one tree.
 *
 * The working tree, the two Hermes profile installs and the private gb-run
 * mirror are independent snapshots, and nothing had ever kept them
 * together. By 2026-08-05 the mirror was 13 files behind out of 30 — and
 * the drift ran BOTH ways: the working tree had two waves of engine work the
 * mirror lacked, while the mirror's README carried a section the working tree
 * had dropped and a `docs/` page that existed nowhere else.
 *
 * That is the actual blocker on shipping this as anything hosted: you cannot
 * run a service off snapshots whose contents nobody can state.
 *
 * So the default is to REPORT, never to write:
 *
 *   node bin/distribute.mjs                 # what has drifted, in both directions
 *   node bin/distribute.mjs --apply         # bring the derived copies up to date
 *   node bin/distribute.mjs --apply --only mirror
 *
 * Files that exist only in a target are always reported and never deleted:
 * losing the one copy of something is worse than leaving a stale file behind.
 * Deleting is a decision for a person, so `--apply` prints what it would prune
 * and leaves it alone unless `--prune` is passed too.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const PRUNE = args.includes('--prune');
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
if (args.includes('-h') || args.includes('--help')) {
  console.log('usage: node distribute.mjs [--apply] [--prune] [--only <name>]');
  process.exit(0);
}

const PROFILES = process.env.GB_RUN_PROFILES_DIR
  || `C:/Users/${process.env.USERNAME || process.env.USER}/AppData/Local/hermes/profiles`;
const MIRROR = process.env.GB_RUN_MIRROR_DIR || 'A:/hermes-mirror/gb-run';
// The hand-maintained macOS fork this used to track is retired. It was a byte
// copy that had to be remembered, and it was not: it sat a week and several
// waves stale with nothing reporting it. `bin/pack-macos.mjs` derives `macos/`
// from `skills/` instead, `--check` fails when it falls behind, and `macos/` is
// carried in ENGINE below like any other directory.

/**
 * What each distribution is supposed to contain, as source-relative paths.
 * `skills/gb-run` is what a Hermes profile consumes; the mirror is the whole
 * engine minus the things that are local working state.
 */
const SKILL_ONLY = ['skills/gb-run'];
// `run-artifacts`, not `runs`: the mirror's .gitignore carries `Runs/` for the
// vault output, git sets core.ignorecase on Windows AND on a default macOS
// volume, so a directory called `runs` is silently never committed. It cost a
// push that shipped a MIGRATION.md pointing at files no clone would contain.
const ENGINE = ['bin', 'docs', 'macos', 'run-artifacts', 'schema', 'skills', 'templates',
  'tests', 'install.sh', 'README.md', 'MIGRATION.md', 'HANDOFF.md', 'HANDOFF-NEXT.md'];
/**
 * Never distributed: local state, scratch, and the handoff notes.
 *
 * `saas` is the exception that needs saying out loud. It is the hosted-product
 * working tree (landing page, console preview, plans.json), it lives at
 * G:/Big Projects/untangle, and it is a sibling project rather than part of
 * the engine. It is pushed to the mirror so the Mac can read it, but this tool
 * is not its source of truth and must not report it as a stray file.
 *
 * `examples` used to be here and no longer is. Skipping it made this tool blind
 * to the one file each skill tells an agent to go and read, so the mirror was
 * an incomplete clone: SKILL.md pointed at a worked example that a fresh clone
 * did not contain, and nothing reported it. Measured before removing it: three
 * files join the mirror and both Hermes profiles stay in sync, because they
 * already carry identical copies that this tool simply could not see.
 *
 * The two HANDOFF files left this set for a blunter reason: the vault they used
 * to live beside is not a repository, so nothing else carries them, and a
 * machine that clones the engine without them cannot pick the work up. They are
 * the working notes, and the working notes are the point.
 */
const SKIP = new Set(['backups', 'node_modules', 'Runs', 'saas', 'scratchpad', '.git']);

const DISTS = [
  { name: 'coding-app', label: 'Hermes profile · coding-app', derived: true,
    dir: path.join(PROFILES, 'coding-app', 'skills', 'gb-run'), roots: SKILL_ONLY, strip: 'skills/gb-run' },
  { name: 'alfred', label: 'Hermes profile · alfred', derived: true,
    dir: path.join(PROFILES, 'alfred', 'skills', 'gb-run'), roots: SKILL_ONLY, strip: 'skills/gb-run' },
  { name: 'mirror', label: 'private gb-run mirror', derived: true,
    dir: MIRROR, roots: ENGINE, strip: '' },
];

const sha = (p) => crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');

/** Every distributable file under `rel`, as source-relative paths. */
function walk(rel, out = []) {
  const abs = path.join(SRC, rel);
  let st;
  try { st = fs.statSync(abs); } catch { return out; }
  if (st.isFile()) { out.push(rel.replace(/\\/g, '/')); return out; }
  for (const name of fs.readdirSync(abs)) {
    if (SKIP.has(name) || name.startsWith('.')) continue;
    walk(path.join(rel, name), out);
  }
  return out;
}

function manifest(dist) {
  const files = [];
  for (const root of dist.roots) files.push(...walk(root));
  return files.map((rel) => ({
    rel,
    target: dist.strip ? rel.slice(dist.strip.length + 1) : rel,
  })).filter((f) => f.target);
}

/** Everything actually present in a target, relative to its root. */
function existing(dir, out = [], base = dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) existing(abs, out, base);
    else out.push(path.relative(base, abs).replace(/\\/g, '/'));
  }
  return out;
}

let problems = 0, wrote = 0;
const summary = [];

for (const dist of DISTS) {
  if (only && only !== dist.name) continue;
  if (!fs.existsSync(dist.dir)) {
    if (dist.optional) { summary.push(`  ${dist.label}: not present, skipped`); continue; }
    console.error(`  MISSING  ${dist.label} — no directory at ${dist.dir}`);
    problems++;
    continue;
  }
  const want = manifest(dist);
  const have = new Set(existing(dist.dir));
  const drifted = [], missing = [], extra = [];

  for (const f of want) {
    const from = path.join(SRC, f.rel);
    const to = path.join(dist.dir, f.target);
    have.delete(f.target);
    if (!fs.existsSync(to)) { missing.push(f); continue; }
    if (sha(from) !== sha(to)) drifted.push(f);
  }
  for (const rel of have) extra.push(rel);

  const clean = !drifted.length && !missing.length && !extra.length;
  summary.push(`  ${dist.label}: ${clean ? 'in sync' : `${drifted.length} drifted · ${missing.length} missing · ${extra.length} only-there`}`);
  if (clean) continue;

  console.error(`\n${dist.label}  (${dist.dir})`);
  for (const f of drifted) console.error(`   drifted   ${f.target}`);
  for (const f of missing) console.error(`   missing   ${f.target}`);
  // Only-in-target is the dangerous category: it is the one copy of something.
  for (const rel of extra) console.error(`   ONLY HERE ${rel}  (not in the source tree — copy it back or delete it deliberately)`);

  if (!dist.derived) {
    console.error('   (not a derived copy — sync it by hand)');
    problems += drifted.length + missing.length;
    continue;
  }
  if (!APPLY) { problems += drifted.length + missing.length + extra.length; continue; }

  for (const f of drifted.concat(missing)) {
    const to = path.join(dist.dir, f.target);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    // copyFileSync rather than a temp-and-rename: the Hermes profile directory
    // is behind a junction that fails EEXIST on rename.
    fs.copyFileSync(path.join(SRC, f.rel), to);
    wrote++;
  }
  if (extra.length) {
    if (PRUNE) {
      for (const rel of extra) { fs.rmSync(path.join(dist.dir, rel), { force: true }); wrote++; }
      console.error(`   pruned ${extra.length} file(s)`);
    } else {
      console.error(`   left ${extra.length} only-there file(s) alone — pass --prune to remove them`);
      problems += extra.length;
    }
  }
}

console.error('\ndistribution status');
for (const line of summary) console.error(line);
if (APPLY) console.error(`\n${wrote} file(s) written.`);
else if (problems) console.error(`\n${problems} difference(s). Re-run with --apply to sync the derived copies.`);
else console.error('\nevery distribution matches the source tree.');
process.exit(problems && !APPLY ? 1 : 0);
