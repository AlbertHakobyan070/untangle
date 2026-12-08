#!/usr/bin/env node
/**
 * render-lego — turn an architecture.json into a self-contained interactive
 * HTML map (lanes + canvas modes, zoom/pan, routed edges, code drill-down,
 * themeable).
 *
 * The JSON is the source of truth (and the artifact the next agent reads);
 * the HTML is a pure function of it, so the same JSON always renders the same
 * page. Nothing here invents content — it only lays out what the JSON states.
 * The app shell lives in ../templates/lego-app.html so the HTML/CSS/JS stays
 * editable with normal tooling instead of hiding inside a template literal.
 *
 * Usage: node render-lego.mjs <architecture.json> [-o out.html] [--template FILE]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ID_PATTERN,
  normalizeIdentityKey,
  normalizePrimaryPath,
} from './scaffold-lego.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
if (!args.length || args.includes('-h') || args.includes('--help')) {
  console.error('usage: node render-lego.mjs <architecture.json> [-o out.html] [--template FILE]');
  process.exit(2);
}
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const consumed = new Set([val('-o'), val('--template')].filter(Boolean));
const inPath = args.find((a) => !a.startsWith('-') && !consumed.has(a));
const outPath = val('-o') || inPath.replace(/\.json$/i, '.html');
const tplPath = val('--template') || path.join(HERE, '..', 'templates', 'lego-app.html');

const A = JSON.parse(fs.readFileSync(inPath, 'utf8'));

// --------------------------------------------------------------- validation
const errs = [];
if (!Array.isArray(A.lanes) || !A.lanes.length) errs.push('lanes[] missing or empty');
if (!Array.isArray(A.nodes) || !A.nodes.length) errs.push('nodes[] missing or empty');
const laneIds = new Set((A.lanes || []).map((l) => l.id));
const nodeIds = new Set();
const identities = new Map();
for (const n of A.nodes || []) {
  const nodeId = n?.id;
  if (!ID_PATTERN.test(String(nodeId ?? ''))) errs.push(`node has invalid id "${nodeId ?? '<missing>'}"`);
  if (nodeIds.has(nodeId)) errs.push(`duplicate node id "${nodeId}"`);
  nodeIds.add(nodeId);

  if (n.primary_path != null && n.identity_key != null)
    errs.push(`node "${nodeId}" may not define both primary_path and identity_key`);
  let anchorKey = null;
  let anchorLabel = null;
  if (n.primary_path != null) {
    try {
      const canonical = normalizePrimaryPath(n.primary_path);
      anchorKey = `path:${canonical}`;
      anchorLabel = `primary_path "${canonical}"`;
      if (canonical !== n.primary_path)
        errs.push(`node "${nodeId}" has non-canonical primary_path "${n.primary_path}" (use "${canonical}")`);
    } catch (error) {
      errs.push(`node "${nodeId}" has invalid primary_path: ${error.message}`);
    }
  } else if (n.identity_key != null) {
    try {
      const canonical = normalizeIdentityKey(n.identity_key);
      anchorKey = `key:${canonical}`;
      anchorLabel = `identity_key "${canonical}"`;
      if (canonical !== n.identity_key)
        errs.push(`node "${nodeId}" has non-canonical identity_key "${n.identity_key}" (use "${canonical}")`);
    } catch (error) {
      errs.push(`node "${nodeId}" has invalid identity_key: ${error.message}`);
    }
  }
  if (anchorKey) {
    if (identities.has(anchorKey))
      errs.push(`duplicate node ${anchorLabel} on "${identities.get(anchorKey)}" and "${nodeId}"`);
    else identities.set(anchorKey, nodeId);
  }
}
for (const n of A.nodes || []) if (!laneIds.has(n.lane)) errs.push(`node "${n.id}" references unknown lane "${n.lane}"`);
const seenLanes = new Set();
for (const l of A.lanes || []) {
  // A repeated lane id renders a second, permanently empty band: nothing can
  // land in it, because every node resolves to the first lane of that id.
  if (seenLanes.has(l.id)) errs.push(`duplicate lane id "${l.id}"`);
  seenLanes.add(l.id);
}
for (const e of A.edges || []) {
  if (!nodeIds.has(e.from)) errs.push(`edge references unknown node "${e.from}"`);
  if (!nodeIds.has(e.to)) errs.push(`edge references unknown node "${e.to}"`);
}
// Flows are validated hard rather than warned about. The page degrades in ways
// that do not look like data errors: a flow with no `title` renders a nameless
// row reading only "7 steps", and — because the staged flow keys each wire's
// draggable joint on `s.n` — steps with no `n` collapse every joint in the flow
// onto one shared override, so moving one joint re-routes every other edge.
// Neither failure points back at the JSON, so neither may pass silently.
const ALIASES = {
  flow: { label: 'title', description: 'summary', name: 'title', summary_text: 'summary' },
  step: { evidence: 'files', file: 'files', text: 'detail', description: 'detail', label: 'title' },
};
for (const f of A.flows || []) {
  const where = `flow "${f.id ?? '<missing id>'}"`;
  if (!f.id) errs.push(`${where} has no id`);
  if (typeof f.title !== 'string' || !f.title.trim())
    errs.push(`${where} has no title — the flow list renders the title, so it would show as a nameless row`);
  for (const [bad, good] of Object.entries(ALIASES.flow))
    if (f[bad] !== undefined) errs.push(`${where} uses "${bad}" — the field is "${good}"`);
  if (!Array.isArray(f.steps) || !f.steps.length) errs.push(`${where} has no steps`);

  const seenN = new Set();
  (f.steps || []).forEach((s, i) => {
    const at = `${where} step ${s.n ?? `#${i + 1} (no n)`}`;
    if (!Number.isInteger(s.n) || s.n < 1)
      errs.push(`${at} has no integer n — every step needs one, numbered from 1`);
    else if (seenN.has(s.n)) errs.push(`${at} repeats step number ${s.n}`);
    else seenN.add(s.n);

    for (const [bad, good] of Object.entries(ALIASES.step))
      if (s[bad] !== undefined) errs.push(`${at} uses "${bad}" — the field is "${good}"`);

    if (!s.from) errs.push(`${at} has no from`);
    else if (!nodeIds.has(s.from)) errs.push(`${at} references unknown node "${s.from}"`);
    if (!s.to) errs.push(`${at} has no to`);
    else if (!nodeIds.has(s.to)) errs.push(`${at} references unknown node "${s.to}"`);
    // The staged flow drops these (focusRoutes filters `s.from !== s.to`), so a
    // self-step vanishes from the picture while still being listed in the panel.
    // If two parts of one box really do talk, they are two boxes.
    if (s.from && s.from === s.to)
      errs.push(`${at} goes from "${s.from}" to itself — the staged flow cannot draw that, so split the component or drop the step`);
  });
}
if (errs.length) {
  console.error(`architecture.json is inconsistent (${errs.length} problem${errs.length > 1 ? 's' : ''}):`);
  for (const e of errs.slice(0, 25)) console.error('  - ' + e);
  if (errs.length > 25) console.error(`  ... and ${errs.length - 25} more`);
  process.exit(3);
}

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Inline the payload safely: `</script>` inside a string would close the tag early. */
const jsonForScript = (o) => JSON.stringify(o)
  .replace(/</g, '\\u003c')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029');

const DEFAULT_KIND_COLORS = {
  actor: '#ff7ab6', client: '#4dd0e1', service: '#b388ff', data: '#ffa726',
  pipeline: '#ffd54f', worker: '#4fc3f7', external: '#90a4ae', infra: '#81c784', shared: '#81c784',
};
const kinds = (A.kinds && A.kinds.length
  ? A.kinds
  : [...new Set(A.nodes.map((n) => n.kind).filter(Boolean))]
      .map((id) => ({ id, label: id.charAt(0).toUpperCase() + id.slice(1) })))
  .map((k) => ({ ...k, color: k.color || DEFAULT_KIND_COLORS[k.id] || '#8aa0b6' }));

const repo = A.repo || {};
const title = `${repo.owner ? repo.owner + '/' : ''}${repo.name || 'repo'} — Architecture & Flows`;

// Kind colours are injected as CSS variables so the theme editor can override them.
const kindCss = kinds.map((k) => `  --k-${k.id}:${k.color};`).join('\n');

const payload = {
  repo, summary: A.summary || '', generated_at: A.generated_at || '',
  lanes: A.lanes, kinds, nodes: A.nodes, edges: A.edges || [], flows: A.flows || [],
  snippets: A.snippets || {}, snippets_meta: A.snippets_meta || null,
  docs: A.docs || null, risks: A.risks || [], evidence: A.evidence || null,
};

// Every substitution uses a replacer FUNCTION, never a replacement string.
// A string replacement interprets $-patterns, and `$'` means "insert everything
// after the match" — argus's embedded PowerShell contains `\.exe$'`, which
// silently truncated the payload and produced a page that booted to nothing.
let html = fs.readFileSync(tplPath, 'utf8');
html = html
  .replace('__TITLE__', () => esc(title))
  .replace('__PAYLOAD__', () => jsonForScript(payload))
  .replace('/* __KIND_COLORS__ */', () => kindCss)
  .replace('<!-- __EXTRAS__ -->', () => renderExtras(A));

fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
fs.writeFileSync(outPath, html, 'utf8');

const snipFiles = Object.keys(A.snippets || {}).length;
console.error(`[lego] ${A.nodes.length} nodes · ${(A.edges || []).length} edges · ${(A.flows || []).length} flows`
  + (snipFiles ? ` · ${snipFiles} files of source embedded` : ' · no source embedded (run extract-snippets.mjs)')
  + ` · ${(fs.statSync(outPath).size / 1024).toFixed(0)} kB`);
console.log(path.resolve(outPath).replace(/\\/g, '/'));

// ------------------------------------------------------- optional extra tabs
function renderExtras(A) {
  const out = [];
  const d = A.docs || {};
  if ((d.systems || []).length || (d.key_pages || []).length || (d.api || []).length) {
    out.push(`<details class="extra"><summary>Documentation harvested from the repo</summary>
      ${(d.systems || []).length ? `<table><tr><th>System</th><th>Config</th><th>Notes</th></tr>
        ${d.systems.map((s) => `<tr><td>${esc(s.type)}</td><td><code>${esc(s.config || '')}</code></td><td>${esc(s.note || s.site_name || '')}</td></tr>`).join('')}</table>` : ''}
      ${(d.key_pages || []).length ? `<table><tr><th>Page</th><th>What it covers</th></tr>
        ${d.key_pages.map((p) => `<tr><td><code>${esc(p.path)}</code></td><td>${esc(p.summary || p.title || '')}</td></tr>`).join('')}</table>` : ''}
      ${(d.api || []).length ? `<table><tr><th>API spec</th><th>Endpoints</th></tr>
        ${d.api.map((a) => `<tr><td><code>${esc(a.file)}</code></td><td>${esc((a.paths || []).slice(0, 20).join(', '))}</td></tr>`).join('')}</table>` : ''}
    </details>`);
  }
  if ((A.risks || []).length) {
    out.push(`<details class="extra"><summary>Risks &amp; sharp edges</summary>
      <table><tr><th>Area</th><th>Risk</th><th>Evidence</th></tr>
      ${A.risks.map((r) => `<tr><td>${esc(r.area || '')}</td><td>${esc(r.risk || r)}</td><td><code>${esc((r.evidence || []).join(' '))}</code></td></tr>`).join('')}</table>
    </details>`);
  }
  const ev = A.evidence || {};
  if (Object.keys(ev).length) {
    out.push(`<details class="extra"><summary>How this map was produced</summary>
      <table>${Object.entries(ev).map(([k, v]) => `<tr><th>${esc(k.replace(/_/g, ' '))}</th><td>${esc(Array.isArray(v) ? v.join(', ') : String(v))}</td></tr>`).join('')}</table>
    </details>`);
  }
  return out.join('\n');
}
