#!/usr/bin/env node
/**
 * Render an understanding.json through templates/understanding-app.html.
 * The authored JSON remains the source of truth; the output is self-contained.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (!args.length || args.includes('-h') || args.includes('--help')) {
  console.error('usage: node render-understanding.mjs <understanding.json> [-o out.html]');
  process.exit(2);
}
const oIdx = args.indexOf('-o');
if (oIdx >= 0 && !args[oIdx + 1]) throw new Error('-o requires an output path');
const inPath = args.filter((a, i) => !a.startsWith('-') && i !== oIdx + 1)[0];
if (!inPath) throw new Error('missing understanding.json input');
const outPath = oIdx >= 0 ? args[oIdx + 1] : inPath.replace(/\.json$/i, '.html');

const U = JSON.parse(fs.readFileSync(inPath, 'utf8'));
const S = U.sections || {};
const repo = U.repo || {};
const V = U.vocabulary || { unit: 'module', group: 'package' };
const rt = U.risk_table || {};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const para = (t) => t ? String(t).split(/\n{2,}/).map((p) => `<p>${esc(p)}</p>`).join('\n') : '';
const bytes = (n) => n == null ? '-' : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e3).toFixed(0)} kB`;
const repoLabel = `${repo.owner ? `${repo.owner}/` : ''}${repo.name || 'repo'}`;

const riskRows = [
  ['Languages detected', (rt.languages_detected || []).join(', ') || '-'],
  ['Graph size', `${rt.graph_nodes ?? '-'} nodes / ${rt.graph_edges ?? '-'} edges / ${bytes(rt.graph_size_bytes)}`],
  ['Unlabeled communities', rt.unlabeled_communities == null ? '-' : `${rt.unlabeled_communities} of ${rt.communities ?? '?'}`],
  ['Node descriptions filled', rt.described_pct == null ? '-' : `${rt.described_pct}%`],
  ['Analysis wall time', rt.analysis_wall_seconds == null ? '-' : `${rt.analysis_wall_seconds}s`],
  ['Source cache hit', rt.opensrc_cache_hit == null ? '-' : (rt.opensrc_cache_hit ? 'yes' : 'no - fetched fresh')],
  ['graphify version', rt.graphify_version || '-'],
  ['Commit analysed', rt.sha ? String(rt.sha).slice(0, 12) : '-']
];

const report = `<div class="wrap">
<header>
  <div class="eyebrow">understand-open-source</div>
  <h1>${esc(repoLabel)} <span style="color:var(--muted);font-weight:400;font-size:20px">${esc(repo.version || '')}</span></h1>
  <div class="meta">
    ${repo.url ? `<a href="${esc(repo.url)}">${esc(repo.url)}</a> / ` : ''}
    ${rt.files == null ? '' : `${esc(rt.files)} files / `}
    ${rt.graph_nodes == null ? '' : `${esc(rt.graph_nodes)} graph nodes / ${esc(rt.graph_edges)} edges / ${esc(rt.communities)} communities`}
    <span class="badge">${esc((U.generated_at || '').slice(0, 10))}</span>
    ${repo.private ? '<span class="badge">private</span>' : ''}
    ${(rt.languages_detected || []).map((l) => `<span class="badge">${esc(l)}</span>`).join('')}
  </div>
</header>

<main>
<section>
<h2>1 / What this repo is</h2>
${para(S.what_it_is)}
${S.key_insight ? `<div class="callout"><strong>The one thing to know:</strong> ${esc(S.key_insight)}</div>` : ''}
</section>

<section>
<h2>2 / Architecture at a glance</h2>
${para(S.architecture?.intro)}
${(S.architecture?.stats || []).length ? `<div class="grid">${S.architecture.stats.map((s) => `<div class="card"><div class="k">${esc(s.k)}</div><div class="v">${esc(s.v)}</div></div>`).join('')}</div>` : ''}
${(S.architecture?.subsystems || []).length ? `<table>
  <tr><th>${esc(V.group === 'package' ? 'Subsystem' : V.group)}</th><th>Role</th><th>Where it lives</th></tr>
  ${S.architecture.subsystems.map((s) => `<tr><td><strong>${esc(s.name)}</strong></td><td>${esc(s.role)}</td><td>${(s.files || []).map((f) => `<code>${esc(f)}</code>`).join('<br>')}</td></tr>`).join('')}
</table>` : ''}
${S.architecture?.claimed_vs_real ? `<div class="vs"><h4>Claimed vs. real</h4>
  <p><strong>README says:</strong> ${esc(S.architecture.claimed_vs_real.claimed)}</p>
  <p><strong>The imports say:</strong> ${esc(S.architecture.claimed_vs_real.real)}</p>
  ${S.architecture.claimed_vs_real.note ? `<p>${esc(S.architecture.claimed_vs_real.note)}</p>` : ''}</div>` : ''}
</section>

<section>
<h2>3 / The core abstractions</h2>
${(S.abstractions || []).map((a) => `<h3>${esc(a.name)} - ${esc(a.role)}</h3>
  ${para(a.why)}
  ${a.excerpt ? `<div class="src">${esc(a.excerpt.file)}${a.excerpt.lines ? ` / ${esc(a.excerpt.lines)}` : ''}</div><pre>${esc(a.excerpt.code)}</pre>` : ''}
  ${a.notes ? para(a.notes) : ''}`).join('')}
</section>

<section>
<h2>4 / How a typical flow works</h2>
${S.flow?.input ? `<p>Trace <code>${esc(S.flow.input)}</code>:</p>` : ''}
<ol>${(S.flow?.steps || []).map((s) => `<li>${esc(s.text || s)}${s.file ? ` - <code>${esc(s.file)}</code>` : ''}</li>`).join('')}</ol>
${S.flow?.rationale ? `<div class="callout info">${esc(S.flow.rationale)}</div>` : ''}
</section>

<section>
<h2>5 / Where to start if you want to contribute</h2>
<table><tr><th>File</th><th>Why it is the right place to start</th></tr>
${(S.start_here || []).map((r) => `<tr><td><code>${esc(r.file)}</code></td><td>${esc(r.why)}</td></tr>`).join('')}
</table>
</section>

<section>
<h2>6 / Risks &amp; sharp edges</h2>
<table class="risk-table">${riskRows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table>
${(U.risks || []).length ? `<ul>${U.risks.map((r) => `<li>${esc(typeof r === 'string' ? r : r.risk)}${r.evidence ? ` <code>${esc([].concat(r.evidence).join(' '))}</code>` : ''}</li>`).join('')}</ul>` : ''}
${rt.unlabeled_communities ? `<div class="callout warn">${esc(rt.unlabeled_communities)} graph communities retained generic names. The subsystem table comes from reading the source rather than trusting those labels.</div>` : ''}
</section>

${(S.docs_sources || []).length ? `<section>
<h2>7 / Documentation used as evidence</h2>
<table><tr><th>Source</th><th>What it contributed</th></tr>
${S.docs_sources.map((d) => `<tr><td><code>${esc(d.path)}</code></td><td>${esc(d.contributed)}</td></tr>`).join('')}
</table></section>` : ''}

${(S.vault_refs || []).length ? `<section>
<h2>8 / Vault cross-references</h2>
<ul>${S.vault_refs.map((v) => `<li>${esc(v)}</li>`).join('')}</ul></section>` : ''}
</main>

<footer>
  Generated by <code>understand-open-source</code> / repo-recon (opensrc to graphify) / real source reading / rendered from <code>${esc(path.basename(inPath))}</code>
</footer>
</div>`;

const here = path.dirname(fileURLToPath(import.meta.url));
const templatePath = path.resolve(here, '../templates/understanding-app.html');
const template = fs.readFileSync(templatePath, 'utf8');
for (const token of ['__TITLE__', '__REPORT__', '__STORE__']) {
  const count = template.split(token).length - 1;
  if (count !== 1) throw new Error(`template must contain ${token} exactly once; found ${count}`);
}
const html = template
  .replace('__TITLE__', esc(`Understanding ${repoLabel} - understand-open-source`))
  .replace('__REPORT__', report)
  .replace('__STORE__', JSON.stringify(`understanding:${repo.owner || ''}/${repo.name || 'repo'}`));

fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
fs.writeFileSync(outPath, html, 'utf8');
console.error(`[understanding] ${(S.abstractions || []).length} abstractions / ${(S.start_here || []).length} start-here files`);
console.log(path.resolve(outPath).replace(/\\/g, '/'));
