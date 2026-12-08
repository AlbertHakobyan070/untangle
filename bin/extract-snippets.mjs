#!/usr/bin/env node
/**
 * extract-snippets — embed real source excerpts into an architecture.json so
 * the rendered page can drill from a flow step down into the actual code.
 *
 * Reads every path referenced by nodes[].files and flows[].steps[].files,
 * pulls a bounded excerpt, and writes them back under `snippets`. Also mints a
 * GitHub permalink per file (pinned to the analysed commit) so "show me more"
 * never requires embedding the whole repo.
 *
 * A path may carry an explicit range:  src/pipeline.py#L117-L165
 *
 * Usage:
 *   node extract-snippets.mjs <architecture.json> [--src DIR] [--recon recon.json]
 *                             [--max-lines N] [--in-place | -o out.json]
 */

import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (!argv.length || argv.includes('-h') || argv.includes('--help')) {
  console.error('usage: node extract-snippets.mjs <architecture.json> [--src DIR] [--recon recon.json] [--max-lines N] [-o out.json]');
  process.exit(2);
}
const val = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
const positional = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--src' && argv[i - 1] !== '--recon' && argv[i - 1] !== '--max-lines' && argv[i - 1] !== '-o');
const inPath = positional[0];
const outPath = val('-o') || inPath;
const MAX = Number(val('--max-lines') || 140);

const A = JSON.parse(fs.readFileSync(inPath, 'utf8'));

// --- locate the source tree ------------------------------------------------
let src = val('--src');
const reconPath = val('--recon') || path.join(path.dirname(inPath), 'recon.json');
if (!src && fs.existsSync(reconPath)) {
  try { src = JSON.parse(fs.readFileSync(reconPath, 'utf8')).source?.path; } catch { /* optional */ }
}
if (!src || !fs.existsSync(src)) {
  console.error(`error: source tree not found. tried: ${src || '(none)'}`);
  console.error(`  Normally this is read from ${reconPath} (field: source.path).`);
  console.error('  If that file is missing or is not a recon bundle, re-run repo-recon,');
  console.error('  or point at the fetched tree directly with --src <DIR>.');
  process.exit(3);
}

const LANG_BY_EXT = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', js: 'javascript', jsx: 'javascript',
  mjs: 'javascript', cjs: 'javascript', py: 'python', go: 'go', rs: 'rust', java: 'java',
  kt: 'kotlin', rb: 'ruby', php: 'php', cs: 'csharp', swift: 'swift', c: 'c', h: 'c',
  cc: 'cpp', cpp: 'cpp', hpp: 'cpp', sql: 'sql', sh: 'bash', bash: 'bash', yml: 'yaml',
  yaml: 'yaml', json: 'json', toml: 'toml', md: 'markdown', vue: 'vue', svelte: 'svelte',
};

/** Lines that usually mark the start of something worth reading. */
const STRUCTURE = /^\s*(export\s+)?(async\s+)?(class|def|func|function|interface|type|struct|impl|enum|const|public|private|protected|@|module\.exports)\b/;

/**
 * Could this string be a file path, for something that is NOT on disk?
 *
 * Only consulted after a stat has already failed. Anything that exists is
 * embedded on the strength of the filesystem, so extensionless real files
 * (Dockerfile, Makefile, bin/run) never reach this test — which is the point,
 * because no name-shaped heuristic gets those right.
 */
function couldBePath(s) {
  if (/\s/.test(s)) return false;                       // prose, or a shell command
  const base = s.split('/').pop();
  return /\.[A-Za-z0-9]{1,12}$/.test(base);             // a plausible extension
}

/**
 * Collect every referenced string, remembering any explicit line range.
 *
 * `risks[].evidence` is free text in practice — agents write things like
 * "grep 'from app.nlp.substrate' in backend/app/ -> 10 hits". Those used to be
 * stat'd and counted as missing files, so a clean run reported a dozen
 * "referenced path(s) not found on disk" and looked broken when it was not.
 */
function collectRefs(A) {
  const refs = new Map();          // referenced string -> Set of "from-to" (or "auto")
  const skipped = { dirs: 0 };
  const push = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const [p, frag] = raw.split('#');
    const clean = p.replace(/^\.?\//, '');
    if (!clean) return;
    if (clean.endsWith('/')) { skipped.dirs++; return; }   // stated as a directory
    if (!refs.has(clean)) refs.set(clean, new Set());
    const m = frag && frag.match(/^L(\d+)(?:-L?(\d+))?$/i);
    refs.get(clean).add(m ? `${m[1]}-${m[2] || m[1]}` : 'auto');
  };
  for (const n of A.nodes || []) (n.files || []).forEach(push);
  for (const f of A.flows || []) for (const s of f.steps || []) (s.files || []).forEach(push);
  for (const r of A.risks || []) (r.evidence || []).forEach(push);
  for (const a of (A.sections?.abstractions || [])) if (a.excerpt?.file) push(a.excerpt.file);
  return { refs, skipped };
}

/** Pick a readable window when no explicit range was given. */
function autoWindow(lines) {
  // Prefer the first structural declaration; fall back to the top of the file.
  let start = 0;
  for (let i = 0; i < Math.min(lines.length, 400); i++) {
    if (STRUCTURE.test(lines[i])) { start = Math.max(0, i - 6); break; }
  }
  return [start + 1, Math.min(lines.length, start + MAX)];
}

/** Outline: the declarations in a file, for the "jump to" list in the UI. */
function outline(lines, lang) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!STRUCTURE.test(l)) continue;
    const name = l.trim().replace(/[{:(].*$/, '').replace(/\s+/g, ' ').slice(0, 90);
    if (!name || name.length < 3) continue;
    out.push({ line: i + 1, text: name, indent: (l.match(/^\s*/)[0].length / 2) | 0 });
    if (out.length >= 120) break;
  }
  return out;
}

const repo = A.repo || {};
const ghBase = repo.url && repo.sha ? `${repo.url}/blob/${repo.sha}` : (repo.url ? `${repo.url}/blob/HEAD` : null);

const { refs, skipped } = collectRefs(A);
const snippets = {};
let ok = 0, missing = 0, totalLines = 0, prose = 0;
const missingPaths = [];

for (const [rel, ranges] of refs) {
  let abs;
  try { abs = path.join(src, rel); }
  catch { prose++; continue; }                 // not even a usable path string
  let text;
  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) { skipped.dirs++; continue; }
    if (!st.isFile()) continue;
    if (st.size > 3_000_000) { console.error(`  ! ${rel} is ${(st.size / 1e6).toFixed(1)} MB — skipping`); continue; }
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    // Nothing on disk. Decide whether this was a real path (worth reporting as
    // a broken reference) or a sentence someone wrote into evidence[].
    if (couldBePath(rel)) { missing++; missingPaths.push(rel); } else prose++;
    continue;
  }

  const lines = text.split(/\r?\n/);
  const ext = (rel.split('.').pop() || '').toLowerCase();
  const lang = LANG_BY_EXT[ext] || 'text';
  const blocks = [];

  for (const r of ranges) {
    let from, to;
    if (r === 'auto') [from, to] = autoWindow(lines);
    else { const [a, b] = r.split('-').map(Number); from = Math.max(1, a); to = Math.min(lines.length, Math.max(b, a)); }
    if (to - from + 1 > MAX) to = from + MAX - 1;
    const key = `${from}-${to}`;
    if (blocks.some((b) => b.key === key)) continue;
    blocks.push({ key, from, to, code: lines.slice(from - 1, to).join('\n') });
    totalLines += to - from + 1;
  }

  snippets[rel] = {
    lang,
    total_lines: lines.length,
    github: ghBase ? `${ghBase}/${rel}` : null,
    outline: outline(lines, lang),
    blocks: blocks.map(({ from, to, code }) => ({ from, to, code })),
  };
  ok++;
}

A.snippets = snippets;
A.snippets_meta = {
  extracted_at: new Date().toISOString(),
  source: src,
  files: ok,
  missing,
  missing_paths: missingPaths.slice(0, 50),
  skipped_non_paths: prose,
  skipped_directories: skipped.dirs,
  embedded_lines: totalLines,
  max_lines_per_block: MAX,
};

fs.writeFileSync(outPath, JSON.stringify(A, null, 2), 'utf8');
console.error(`[snippets] ${ok} files · ${totalLines} lines embedded`
  + (missing ? ` · ${missing} file(s) referenced but not on disk` : '')
  + (skipped.dirs ? ` · ${skipped.dirs} directory ref(s) skipped` : '')
  + (prose ? ` · ${prose} non-path evidence string(s) skipped` : ''));
// Only genuine misses are worth a name — a path that looks like a file and is
// not there is either a typo in the map or a file the fetch did not include.
for (const m of missingPaths.slice(0, 10)) console.error(`  ! not found: ${m}`);
console.log(path.resolve(outPath).replace(/\\/g, '/'));
