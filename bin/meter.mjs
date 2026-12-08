#!/usr/bin/env node
/**
 * meter — what one analysis actually consumed.
 *
 * §15.2 of the handoff says to instrument clone bytes, graph CPU, model tokens,
 * wall time, artifact storage and support load per job, and to choose included
 * usage from observed gross margin. None of that was being measured, so the
 * USD 29 hypothesis had nothing behind it.
 *
 *   node bin/meter.mjs <run-dir> [--tokens-in N] [--tokens-out N]
 *                      [--model NAME] [--rates rates.json] [--json]
 *
 * Reports UNITS. It converts to money only when given a rate file, because
 * §15.2 also says commercial values live in billing configuration and never in
 * the code — a price compiled into a tool is a price nobody can change without
 * a release, and one that leaks into artifacts that outlive it.
 *
 * The agent step is the dominant cost and this tool cannot observe it: token
 * counts come from whoever ran the model. They are recorded as reported and
 * marked as such, rather than estimated from character counts, which would be a
 * made-up number wearing a precise one's clothes.
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (!args.length || args.includes('-h') || args.includes('--help')) {
  console.error('usage: node meter.mjs <run-dir> [--tokens-in N] [--tokens-out N] [--model NAME] [--rates rates.json] [--json]');
  process.exit(2);
}
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const JSON_OUT = args.includes('--json');
const consumed = new Set([val('--tokens-in'), val('--tokens-out'), val('--model'), val('--rates')].filter(Boolean));
const dir = args.find((a) => !a.startsWith('-') && !consumed.has(a));

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const size = (p) => { try { return fs.statSync(p).size; } catch { return 0; } };

const recon = readJson(path.join(dir, 'recon.json'));
const arch = readJson(path.join(dir, 'architecture.json'));
const htmlBytes = size(path.join(dir, 'architecture.html'));

/** Bytes on disk under a directory, for the source checkout. */
function dirBytes(root, budget = { files: 0, bytes: 0 }) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return budget; }
  for (const e of entries) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const abs = path.join(root, e.name);
    if (e.isDirectory()) dirBytes(abs, budget);
    else { budget.files++; budget.bytes += size(abs); }
  }
  return budget;
}

const m = { run: path.resolve(dir).replace(/\\/g, '/'), measured_at: new Date().toISOString() };

if (recon) {
  const t = recon.timings || {};
  m.fetch_seconds = t.fetch_seconds ?? null;
  m.graph_seconds = t.graph_seconds ?? null;
  m.recon_seconds = t.total_seconds ?? null;
  m.repo = recon.repo ? `${recon.repo.owner}/${recon.repo.name}` : null;
  m.sha = (recon.source && recon.source.sha) || null;
  m.cache_hit = (recon.source && recon.source.cache_hit) ?? null;
  m.source_files = (recon.source && recon.source.file_count) ?? null;
  m.graph_nodes = recon.graph && recon.graph.nodes || null;
  m.graph_edges = recon.graph && recon.graph.edges || null;
  // Clone bytes are the storage and egress term; only measurable while the
  // checkout still exists, so a cold report says so rather than guessing.
  const src = recon.source && recon.source.path;
  if (src && fs.existsSync(src)) {
    const b = dirBytes(src);
    m.checkout_files = b.files;
    m.checkout_bytes = b.bytes;
  } else {
    m.checkout_files = null;
    m.checkout_bytes = null;
    m.checkout_note = src ? 'checkout no longer on disk — re-run before it is evicted to measure clone bytes' : 'no source path recorded';
  }
}

if (arch) {
  m.components = (arch.nodes || []).length;
  m.edges = (arch.edges || []).length;
  m.flows = (arch.flows || []).length;
  m.steps = (arch.flows || []).reduce((k, f) => k + (f.steps || []).length, 0);
  const snips = arch.snippets || {};
  m.snippet_files = Object.keys(snips).length;
  // A snippet is {lang, total_lines, github, outline, blocks}, not a string —
  // String(v) on it yields "[object Object]" and reported every run as 0 kB.
  m.snippet_bytes = Object.values(snips).reduce((k, v) => k + JSON.stringify(v).length, 0);
  m.snippet_lines = Object.values(snips).reduce((k, v) => k + (v && v.total_lines || 0), 0);
  m.json_bytes = size(path.join(dir, 'architecture.json'));
}
m.html_bytes = htmlBytes;
m.artifact_bytes = (m.json_bytes || 0) + htmlBytes;

// ── the model step, as reported by whoever ran it ───────────────────────────
const tin = val('--tokens-in'), tout = val('--tokens-out');
m.model = val('--model') || null;
m.tokens_in = tin != null ? Number(tin) : null;
m.tokens_out = tout != null ? Number(tout) : null;
m.tokens_source = (tin != null || tout != null) ? 'reported by caller' : null;

// ── money, only if someone supplied the rates ───────────────────────────────
const ratesPath = val('--rates');
if (ratesPath) {
  const rates = readJson(ratesPath);
  if (!rates) { console.error(`could not read rates file: ${ratesPath}`); process.exit(3); }
  const cost = {};
  const add = (k, units, per) => {
    if (units == null || per == null) return;
    cost[k] = +(units * per).toFixed(6);
  };
  add('model_in', m.tokens_in, rates.usd_per_input_token);
  add('model_out', m.tokens_out, rates.usd_per_output_token);
  add('compute', m.recon_seconds, rates.usd_per_compute_second);
  add('storage', m.artifact_bytes / 1e9, rates.usd_per_artifact_gb_month);
  add('egress', (m.checkout_bytes || 0) / 1e9, rates.usd_per_egress_gb);
  cost.total = +Object.values(cost).reduce((a, b) => a + b, 0).toFixed(6);
  m.cost_usd = cost;
  m.rates_from = path.resolve(ratesPath).replace(/\\/g, '/');
} else {
  m.cost_usd = null;
  m.cost_note = 'units only — pass --rates <file> to price a job; rates never live in this code';
}

const outPath = path.join(dir, 'meter.json');
try { fs.writeFileSync(outPath, JSON.stringify(m, null, 2) + '\n'); } catch { /* read-only run dir is fine */ }

if (JSON_OUT) { console.log(JSON.stringify(m, null, 2)); process.exit(0); }

const kb = (b) => (b == null ? '—' : `${(b / 1024).toFixed(0)} kB`);
const s = (v) => (v == null ? '—' : `${v}s`);
console.error(`  repo            ${m.repo || '—'}${m.sha ? ` @ ${m.sha.slice(0, 10)}` : ''}`);
console.error(`  fetch / graph   ${s(m.fetch_seconds)} / ${s(m.graph_seconds)}${m.cache_hit ? '  (cache hit — a cold fetch costs more)' : ''}`);
console.error(`  checkout        ${m.checkout_files == null ? m.checkout_note : `${m.checkout_files} files, ${kb(m.checkout_bytes)}`}`);
console.error(`  graph           ${m.graph_nodes || '—'} nodes, ${m.graph_edges || '—'} edges`);
console.error(`  curated         ${m.components || 0} components · ${m.flows || 0} flows · ${m.steps || 0} steps`);
console.error(`  embedded source ${m.snippet_files || 0} files, ${m.snippet_lines || 0} lines, ${kb(m.snippet_bytes)}`);
console.error(`  artifacts       ${kb(m.artifact_bytes)}  (json ${kb(m.json_bytes)} + html ${kb(m.html_bytes)})`);
console.error(`  model           ${m.model || '—'}  in ${m.tokens_in ?? '—'} / out ${m.tokens_out ?? '—'} tokens${m.tokens_source ? ` (${m.tokens_source})` : ''}`);
if (m.cost_usd) {
  for (const [k, v] of Object.entries(m.cost_usd)) if (k !== 'total') console.error(`  cost · ${k.padEnd(9)} $${v.toFixed(4)}`);
  console.error(`  COST TOTAL      $${m.cost_usd.total.toFixed(4)}`);
} else {
  console.error(`  cost            ${m.cost_note}`);
}
console.error(`\n  written to ${outPath.replace(/\\/g, '/')}`);
