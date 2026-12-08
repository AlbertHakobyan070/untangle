#!/usr/bin/env node
/**
 * fill-labels — give graphify's communities real names.
 *
 * BACKEND POLICY
 *   The brain for these skills is the Hermes agent's own model. This script is
 *   only the OPTIONAL bulk accelerator: naming 80+ communities is mechanical,
 *   high-volume work that would otherwise burn the agent's turns.
 *
 *   --backend hermes      (default) print a compact listing for the agent to
 *                         name in-session, then write communities.json itself.
 *   --backend freellmapi  call the local FreeLLMAPI proxy (:3001) to do it.
 *
 * Either way the names land in .graphify/label-instructions/communities.json
 * and are ingested with `graphify label --label-lang en`.
 *
 * `--label-lang en` is not optional: graphify guesses a language per community
 * and gets it wrong (it tagged several English test communities [lang=pt]),
 * which produces a report with names in mixed languages.
 *
 * Usage:
 *   node fill-labels.mjs <src-dir|recon.json> [--backend hermes|freellmapi]
 *                        [--model auto] [--batch 25] [--dry-run] [--no-ingest]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const argv = process.argv.slice(2);
if (!argv.length || argv.includes('-h') || argv.includes('--help')) {
  console.error('usage: node fill-labels.mjs <src-dir|recon.json> [--backend hermes|freellmapi] [--model auto] [--batch 25] [--dry-run] [--no-ingest] [--strict]');
  console.error('  --strict  exit non-zero if any community still has a generic name after the retry pass');
  process.exit(2);
}
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
const backend = val('--backend', 'hermes');
const model = val('--model', 'auto');
const BATCH = Number(val('--batch', 25));
const dry = argv.includes('--dry-run');

// ---------------------------------------------------------------- locate src
let target = argv.find((a) => !a.startsWith('--') && a !== model && a !== String(BATCH) && a !== backend);
if (!target) { console.error('error: pass a source dir or a recon.json'); process.exit(2); }
if (/recon\.json$/i.test(target)) {
  try { target = JSON.parse(fs.readFileSync(target, 'utf8')).source.path; }
  catch (e) { console.error('error: could not read source.path from recon.json'); process.exit(2); }
}
const gdir = path.join(target, '.graphify');
if (!fs.existsSync(gdir)) { console.error(`error: no .graphify in ${target} — run repo-recon first`); process.exit(3); }

// --------------------------------------------------------- resolve the tool
function resolveTool(name) {
  if (process.platform !== 'win32') return { cmd: name, pre: [] };
  const dirs = [path.dirname(process.execPath)];
  const raw = process.env.PATH || '';
  (raw.includes(';') ? raw.split(';') : raw.split(':')).forEach((p) => {
    p = p.trim(); if (!p) return;
    const m = p.match(/^\/([a-z])\/(.*)$/i);
    dirs.push(m ? `${m[1].toUpperCase()}:/${m[2]}` : p);
  });
  for (const d of [...new Set(dirs)]) {
    const shim = path.join(d, `${name}.cmd`);
    if (!fs.existsSync(shim)) continue;
    const body = fs.readFileSync(shim, 'utf8');
    const hits = [...body.matchAll(/(?:%~dp0|%dp0%)\\?([^"'\s%]+\.(?:exe|js|mjs|cjs))/gi)].map((m) => m[1]);
    const pick = hits.find((h) => /node_modules/i.test(h)) || hits[0];
    if (!pick) continue;
    const t = path.resolve(d, pick.replace(/^\\+/, ''));
    if (fs.existsSync(t)) return /\.exe$/i.test(t) ? { cmd: t, pre: [] } : { cmd: process.execPath, pre: [t] };
  }
  return { cmd: name, pre: [] };
}
function run(cmd, args, opts = {}) {
  const { cmd: real, pre } = resolveTool(cmd);
  return execFileSync(real, [...pre, ...args], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, timeout: 1_800_000, windowsHide: true, ...opts });
}

// ------------------------------------------------- make sure instructions exist
const instrMd = path.join(gdir, 'label-instructions', 'communities.md');
// Always regenerate unless told otherwise: the instruction file is written
// against whatever graph existed at the time, so a rebuilt graph leaves a
// stale listing behind and only part of the communities get named.
if (!fs.existsSync(instrMd) || !argv.includes('--reuse')) {
  console.error('[labels] emitting a fresh instruction file for the current graph…');
  try { run('graphify', ['label', target, '--label-mode', 'assistant', '--label-lang', 'en'], { stdio: ['ignore', 'ignore', 'inherit'] }); }
  catch (e) { console.error('error: graphify label failed — ' + e.message.slice(0, 300)); process.exit(4); }
}
if (!fs.existsSync(instrMd)) { console.error(`error: ${instrMd} still missing`); process.exit(4); }

// --------------------------------------------------------------- parse listing
const md = fs.readFileSync(instrMd, 'utf8');
const comms = [];
// Parse by hand rather than with a `.`-based regex: graphify copies docstrings
// verbatim, so a community line can contain a LONE \r in the middle of its
// member list. `.` does not match \r, which silently dropped 36 of 83
// communities and left them named "Community N".
for (const raw of md.split('\n')) {
  const line = raw.replace(/[\r\u2028\u2029]/g, ' ').trimEnd();
  const m = line.match(/^Community\s+(\d+):/);
  if (!m) continue;
  const members = line.slice(m[0].length).replace(/\[lang=\w+\]\s*$/, '').trim();
  if (members) comms.push({ id: m[1], members });
}
if (!comms.length) { console.error('error: no communities found in the instruction file'); process.exit(5); }
const outJson = path.join(gdir, 'label-instructions', 'communities.json');
console.error(`[labels] ${comms.length} communities to name · backend=${backend}`);

const SYSTEM = 'You name clusters of source code. Given a community id and the symbols/files in it, '
  + 'reply with a 2-5 word plain-English name describing what that part of the codebase DOES. '
  + 'Prefer the domain role ("Bid enforcement", "OCR ingestion lanes") over generic words '
  + '("Utilities", "Helpers"). Names must be in English. Reply ONLY with a JSON object mapping '
  + 'each id (as a string) to its name — no prose, no code fences.';

const batches = [];
for (let i = 0; i < comms.length; i += BATCH) batches.push(comms.slice(i, i + BATCH));
const prompt = (b) => b.map((c) => `Community ${c.id}: ${c.members.slice(0, 400)}`).join('\n');

// ------------------------------------------------------------------ hermes mode
if (backend === 'hermes') {
  const payload = batches.map((b, i) => ({ batch: i + 1, prompt: prompt(b) }));
  const outFile = path.join(gdir, 'label-instructions', 'agent-prompt.json');
  fs.writeFileSync(outFile, JSON.stringify({ system: SYSTEM, write_to: outJson, batches: payload }, null, 2));
  console.error(`[labels] wrote ${batches.length} batch prompt(s) → ${outFile.replace(/\\/g, '/')}`);
  console.error(`[labels] ${comms.length} communities to name. Read that file, then:`);
  console.error('[labels]   1. write {"0":"Name","1":"Name",...} covering every id to:');
  console.error('              ' + outJson.replace(/\\/g, '/'));
  console.error('[labels]   2. ingest with:');
  console.error(`              graphify label "${target}" --label-lang en`);
  console.error('[labels] --label-lang en is required; graphify otherwise guesses the');
  console.error('[labels] language per community and sometimes guesses wrong.');
  console.log(outFile.replace(/\\/g, '/'));
  process.exit(0);
}

// -------------------------------------------------------------- freellmapi mode
function apiKey() {
  if (process.env.FREELLMAPI_API_KEY) return process.env.FREELLMAPI_API_KEY.trim();
  for (const f of ['A:/Hermes/Agents/argus/.env', path.join(os.homedir(), '.freellmapi')]) {
    try {
      const m = fs.readFileSync(f, 'utf8').match(/^FREELLMAPI_API_KEY=(.+)$/m);
      if (m) return m[1].trim();
    } catch { /* next */ }
  }
  return null;
}
const BASE = (process.env.FREELLMAPI_BASE_URL || 'http://127.0.0.1:3001').replace(/\/+$/, '');
const KEY = apiKey();
if (!KEY) { console.error('error: no FREELLMAPI_API_KEY (env, or A:/Hermes/Agents/argus/.env)'); process.exit(6); }

async function ask(text) {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model, temperature: 0.2, max_tokens: 2000,
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: text }],
    }),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  return j.choices?.[0]?.message?.content || '';
}

const names = {};
if (dry) {
  console.error('[labels] --dry-run: first batch prompt follows\n');
  console.error(prompt(batches[0]).slice(0, 2000));
  process.exit(0);
}
for (let i = 0; i < batches.length; i++) {
  process.stderr.write(`[labels] batch ${i + 1}/${batches.length}… `);
  try {
    const raw = await ask(prompt(batches[i]));
    const m = raw.match(/\{[\s\S]*\}/);
    const obj = m ? JSON.parse(m[0]) : {};
    let n = 0;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && v.trim()) { names[String(k)] = v.trim().slice(0, 60); n++; }
    }
    console.error(`${n} named`);
  } catch (e) {
    console.error(`FAILED (${String(e.message).slice(0, 120)}) — leaving this batch generic`);
  }
}

// A batch can fail (rate limit, truncated JSON, a model that ignores the
// format). Retry only what is still missing, in smaller batches, before
// falling back to generic names.
for (let pass = 1; pass <= 2; pass++) {
  const missing = comms.filter((c) => !names[c.id]);
  if (!missing.length) break;
  console.error(`[labels] retry pass ${pass}: ${missing.length} unnamed`);
  const small = [];
  const size = Math.max(6, Math.floor(BATCH / (pass * 2)));
  for (let i = 0; i < missing.length; i += size) small.push(missing.slice(i, i + size));
  for (const b of small) {
    try {
      const raw = await ask(prompt(b));
      const m = raw.match(/\{[\s\S]*\}/);
      const obj = m ? JSON.parse(m[0]) : {};
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string' && v.trim() && !names[String(k)]) names[String(k)] = v.trim().slice(0, 60);
      }
    } catch { /* fall through to the generic name */ }
  }
}

const covered = Object.keys(names).length;
if (!covered) { console.error('error: nothing was named; not writing communities.json'); process.exit(7); }
// graphify needs an entry for every id; fall back to the generic name.
const generic = comms.filter((c) => !names[c.id]).map((c) => c.id);
for (const id of generic) names[id] = `Community ${id}`;
fs.writeFileSync(outJson, JSON.stringify(names, null, 2));
console.error(`[labels] wrote ${covered}/${comms.length} real names → ${outJson.replace(/\\/g, '/')}`);
// The retry pass is quiet by design, so a partial run reads the same as a clean
// one. Name what stayed generic, and let a caller that cannot tolerate gaps
// (a pipeline, a scheduled run) fail on them instead of shipping "Community 7".
if (generic.length) {
  console.error(`  ! ${generic.length} community/communities kept the generic name: ${generic.slice(0, 12).join(', ')}${generic.length > 12 ? ' …' : ''}`);
  if (argv.includes('--strict')) {
    console.error('  ! --strict: exiting non-zero because the naming pass is incomplete.');
    process.exit(8);
  }
}

if (!argv.includes('--no-ingest')) {
  console.error('[labels] ingesting with graphify label --label-lang en …');
  try {
    run('graphify', ['label', target, '--label-lang', 'en'], { stdio: ['ignore', 'ignore', 'inherit'] });
    console.error('[labels] ingested.');
  } catch (e) { console.error('  ! ingest failed: ' + String(e.message).slice(0, 300)); }
}
console.log(outJson.replace(/\\/g, '/'));
