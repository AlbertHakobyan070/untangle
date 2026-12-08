#!/usr/bin/env node
/**
 * project-diff — folding the graph delta onto the curated components.
 *
 * The failure modes here are quieter than diff-graphs': everything still
 * renders, the numbers are just wrong.
 *
 *   summed flow churn   a shared backend counted once per flow that reaches it,
 *                       so every flow ranks by "does it touch the busy box".
 *   dropped files       a changed file matching no component vanishing silently,
 *                       which makes every map look like it covered the change.
 *   directory entries   files[] may hold a directory; aiq has seven.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.resolve(HERE, '..', 'bin', 'project-diff.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-lego-project-'));

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.message}`); }
}

let n = 0;
function project(arch, gd) {
  const dir = path.join(tmp, `case-${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  const a = path.join(dir, 'architecture.json');
  const d = path.join(dir, 'graph-diff.json');
  const o = path.join(dir, 'out.json');
  fs.writeFileSync(a, JSON.stringify(arch));
  fs.writeFileSync(d, JSON.stringify(gd));
  const r = spawnSync(process.execPath, [TOOL, a, d, '-o', o], { encoding: 'utf8' });
  return { r, json: fs.existsSync(o) ? JSON.parse(fs.readFileSync(o, 'utf8')) : null };
}

const node = (n) => ({ path: n.path, id: n.id || n.path, label: n.label || 'x', kind: 'structural' });
const graphDiff = (o = {}) => ({
  tool: 'diff-graphs',
  repo: 'acme/widget',
  base: { sha: 'a'.repeat(40) }, head: { sha: 'b'.repeat(40) },
  nodes: { added: (o.added || []).map(node), removed: (o.removed || []).map(node), kept: 0 },
  edges: { added: [], removed: [], kept: 0 },
  files: {
    changed: (o.changed || []).map((f) => (typeof f === 'string' ? { path: f, status: 'modified' } : f)),
    renamed: o.renamed || [],
    commits_between: o.commits ?? 2,
    truncated: o.truncated ?? false,
    complete: o.complete ?? !(o.truncated ?? false),
    source: 'gh api …',
  },
});

// ── 1. the basic projection ─────────────────────────────────────────────────
{
  const arch = {
    repo: { owner: 'acme', name: 'widget' },
    nodes: [
      { id: 'api', label: 'API', lane: 'api', kind: 'service', files: ['api/main.py', 'api/db.py'] },
      { id: 'web', label: 'Web', lane: 'client', kind: 'client', files: ['web/app.ts'] },
      { id: 'user', label: 'User', lane: 'actors', kind: 'actor', files: [] },
    ],
    flows: [{ id: 'f1', title: 'Ask', steps: [{ n: 1, from: 'user', to: 'web', files: ['web/app.ts'] }, { n: 2, from: 'web', to: 'api', files: ['api/main.py'] }] }],
  };
  const { r, json } = project(arch, graphDiff({
    added: [{ path: 'api/main.py', id: 'api_main_new' }],
    changed: ['api/main.py', 'web/app.ts'],
  }));
  check('the tool runs', () => assert.equal(r.status, 0, r.stderr));
  check('churn lands on the component that cites the file', () => {
    const api = json.components.find((c) => c.id === 'api');
    assert.equal(api.churn, 1);
    assert.deepEqual(api.added, ['api/main.py']);
    assert.deepEqual(api.changed, ['api/main.py']);
  });
  check('a component nothing touched stays unchanged', () => {
    assert.equal(json.components.find((c) => c.id === 'user').status, 'unchanged');
    assert.equal(json.components.find((c) => c.id === 'user').churn, 0);
  });
  check('symbol counts are carried for the heat channel', () => {
    assert.equal(json.components.find((c) => c.id === 'api').symbols_added, 1);
  });
  check('the summary counts components and files, not graph nodes', () => {
    assert.equal(json.summary.components, 3);
    assert.equal(json.summary.components_changed, 2);
    assert.equal(json.summary.files_touched, 2);
  });
  check('a step whose own files moved is named', () => {
    assert.equal(json.flows[0].steps_touched.length, 2);
    assert.deepEqual(json.flows[0].steps_touched.map((s) => s.n), [1, 2]);
  });
}

// ── 2. FLOW CHURN IS A UNION, NOT A SUM ─────────────────────────────────────
// One busy component reached by three flows must not make all three look busy.
{
  const arch = {
    repo: { owner: 'acme', name: 'widget' },
    nodes: [
      { id: 'core', label: 'Core', files: ['core/a.py', 'core/b.py', 'core/c.py', 'core/d.py'] },
      { id: 'edge', label: 'Edge', files: ['edge/e.py'] },
      { id: 'user', label: 'User', files: [] },
    ],
    flows: [
      { id: 'f1', title: 'One', steps: [{ n: 1, from: 'user', to: 'core' }] },
      { id: 'f2', title: 'Two', steps: [{ n: 1, from: 'user', to: 'core' }, { n: 2, from: 'core', to: 'edge' }] },
    ],
  };
  const { json } = project(arch, graphDiff({ changed: ['core/a.py', 'core/b.py', 'core/c.py', 'core/d.py', 'edge/e.py'] }));
  const f1 = json.flows.find((f) => f.id === 'f1');
  const f2 = json.flows.find((f) => f.id === 'f2');
  check('a flow reaching one component reports that component\'s files', () =>
    assert.equal(f1.churn, 4));
  check('a flow reaching two reports their UNION', () => assert.equal(f2.churn, 5));
  check('shared files are not double-counted across components', () => {
    // core and edge share nothing, so the union is exactly 4 + 1.
    assert.equal(f2.churn, f1.churn + 1);
  });
}
{
  // ...and when two components cite the SAME file, the union counts it once.
  const arch = {
    repo: { owner: 'acme', name: 'widget' },
    nodes: [
      { id: 'a', label: 'A', files: ['shared/util.py'] },
      { id: 'b', label: 'B', files: ['shared/util.py'] },
    ],
    flows: [{ id: 'f1', title: 'Both', steps: [{ n: 1, from: 'a', to: 'b' }] }],
  };
  const { json } = project(arch, graphDiff({ changed: ['shared/util.py'] }));
  check('one file cited by two components is one file of flow churn', () =>
    assert.equal(json.flows[0].churn, 1));
}

// ── 3. directory entries and primary_path ───────────────────────────────────
{
  const arch = {
    repo: { owner: 'acme', name: 'widget' },
    nodes: [
      { id: 'models', label: 'Models', files: ['src/models/'] },
      { id: 'svc', label: 'Service', primary_path: 'src/service', files: ['src/service/main.py'] },
    ],
    flows: [],
  };
  const { json } = project(arch, graphDiff({
    changed: ['src/models/user.py', 'src/models/deep/nested.py', 'src/service/main.py', 'src/service/helper.py'],
  }));
  check('a directory entry in files[] covers what is under it', () => {
    const m = json.components.find((c) => c.id === 'models');
    assert.equal(m.churn, 2, JSON.stringify(m.changed));
  });
  check('primary_path absorbs a file the curator never cited', () => {
    const s = json.components.find((c) => c.id === 'svc');
    assert.equal(s.churn, 2);
    assert.deepEqual(s.within_primary_path, ['src/service/helper.py']);
  });
  check('and that file is not silently promoted to a cited one', () => {
    const s = json.components.find((c) => c.id === 'svc');
    assert.equal(s.files_cited, 1);
  });
  check('everything is attributed, so nothing is left over', () =>
    assert.deepEqual(json.unattributed.files, []));
}

// ── 4. unattributed work is a finding, not a leftover ───────────────────────
{
  const arch = {
    repo: { owner: 'acme', name: 'widget' },
    nodes: [{ id: 'api', label: 'API', files: ['api/main.py'] }],
    flows: [],
  };
  const { json } = project(arch, graphDiff({ changed: ['api/main.py', 'scripts/deploy.sh', 'infra/main.tf'] }));
  check('a changed file no component claims is reported', () => {
    assert.deepEqual(json.unattributed.files, ['infra/main.tf', 'scripts/deploy.sh']);
    assert.equal(json.summary.files_unattributed, 2);
  });
  check('the map blind spot does not inflate any component', () =>
    assert.equal(json.components.find((c) => c.id === 'api').churn, 1));
}

// ── 5. component status ─────────────────────────────────────────────────────
{
  const arch = {
    repo: { owner: 'acme', name: 'widget' },
    nodes: [
      { id: 'gone', label: 'Gone', files: ['old/a.py', 'old/b.py'] },
      { id: 'fresh', label: 'Fresh', files: ['new/a.py'] },
      { id: 'partly', label: 'Partly', files: ['mix/a.py', 'mix/b.py'] },
      { id: 'still', label: 'Still', files: ['same/a.py'] },
    ],
    flows: [],
  };
  const { json } = project(arch, graphDiff({
    removed: [{ path: 'old/a.py' }, { path: 'old/b.py' }],
    changed: [
      { path: 'old/a.py', status: 'removed' }, { path: 'old/b.py', status: 'removed' },
      { path: 'new/a.py', status: 'added' },
      { path: 'mix/a.py', status: 'modified' },
    ],
  }));
  const by = (id) => json.components.find((c) => c.id === id);
  check('a component whose every cited file was deleted reads as gone', () => assert.equal(by('gone').status, 'gone'));
  check('a component whose every cited file is new reads as new', () => assert.equal(by('fresh').status, 'new'));
  check('a partly-touched component reads as changed, not gone', () => assert.equal(by('partly').status, 'changed'));
  check('an untouched component reads as unchanged', () => assert.equal(by('still').status, 'unchanged'));
  check('the summary counts gone and new components', () => {
    assert.equal(json.summary.components_gone, 1);
    assert.equal(json.summary.components_new, 1);
  });
}

// ── 6. file-level rename evidence stays advisory ────────────────────────────
{
  const arch = {
    repo: { owner: 'acme', name: 'widget' },
    nodes: [
      { id: 'legacy', label: 'Legacy', files: ['legacy/old.py'] },
      { id: 'modern', label: 'Modern', primary_path: 'modern', files: [] },
    ],
    flows: [],
  };
  const gd = graphDiff({
    changed: [{ path: 'modern/new.py', status: 'renamed', additions: 2, deletions: 1, changes: 3 }],
    renamed: [{
      from: 'legacy/old.py', to: 'modern/new.py', status: 'renamed',
      additions: 2, deletions: 1, changes: 3,
    }],
    truncated: true,
  });
  const { r, json } = project(arch, gd);
  check('a file rename survives projection even with zero graph-node churn', () => {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(json.summary.symbols_added, 0);
    assert.equal(json.summary.symbols_removed, 0);
    assert.equal(json.summary.files_renamed, 1);
    assert.equal(json.file_evidence.renamed.length, 1);
  });
  check('old and new file endpoints are attributed independently with provenance', () => {
    const rename = json.file_evidence.renamed[0];
    assert.deepEqual(rename.from_components, [{ id: 'legacy', via: 'cited' }]);
    assert.deepEqual(rename.to_components, [{ id: 'modern', via: 'within' }]);
  });
  check('rename metadata alone does not inflate churn or create a head-map blind spot', () => {
    assert.equal(json.components.find((c) => c.id === 'legacy').churn, 0);
    assert.equal(json.components.find((c) => c.id === 'modern').churn, 1);
    assert.deepEqual(json.unattributed.files, []);
  });
  check('compare truncation and completeness survive projection', () => {
    assert.equal(json.file_evidence.truncated, true);
    assert.equal(json.file_evidence.complete, false);
    assert.equal(json.file_evidence.commits_between, 2);
  });

  const withoutRename = structuredClone(gd);
  withoutRename.files.renamed = [];
  const plain = project(arch, withoutRename).json;
  check('deleting advisory rename pairs leaves component churn and flows unchanged', () => {
    assert.deepEqual(json.components, plain.components);
    assert.deepEqual(json.flows, plain.flows);
    assert.equal(json.summary.files_touched, plain.summary.files_touched);
  });
}
{
  // The normal invocation uses the head map. Its old file is absent, but graph
  // removals still put that historical path in `touched` independently of the
  // compare metadata. A known rename source is not a current-map blind spot.
  const arch = {
    repo: { owner: 'acme', name: 'widget' },
    nodes: [{ id: 'modern', label: 'Modern', files: ['modern/new.py'] }],
    flows: [],
  };
  const gd = graphDiff({
    removed: [{ path: 'legacy/old.py', id: 'old_symbol' }],
    changed: [{ path: 'modern/new.py', status: 'renamed' }],
    renamed: [{ from: 'legacy/old.py', to: 'modern/new.py', status: 'renamed' }],
  });
  const { json } = project(arch, gd);
  check('an unmatched structural removal at a known old path is historical, not unattributed', () => {
    assert.deepEqual(json.file_evidence.historical_sources, ['legacy/old.py']);
    assert.equal(json.summary.files_historical_rename_sources, 1);
    assert.deepEqual(json.unattributed.files, []);
  });
  check('without the rename pair the same removal remains an honest map blind spot', () => {
    const plain = structuredClone(gd);
    plain.files.renamed = [];
    const projected = project(arch, plain).json;
    assert.deepEqual(projected.file_evidence.historical_sources, []);
    assert.deepEqual(projected.unattributed.files, ['legacy/old.py']);
  });
}
{
  const arch = {
    repo: { owner: 'acme', name: 'widget' },
    nodes: [{ id: 'pkg', label: 'Package', files: ['pkg/'] }],
    flows: [],
  };
  const { json } = project(arch, graphDiff({
    changed: [{ path: 'pkg/new.py', status: 'renamed' }],
    renamed: [{ from: 'pkg/old.py', to: 'pkg/new.py', status: 'renamed' }],
  }));
  check('a rename within one component names that component once at each endpoint', () => {
    const rename = json.file_evidence.renamed[0];
    assert.deepEqual(rename.from_components, [{ id: 'pkg', via: 'cited' }]);
    assert.deepEqual(rename.to_components, [{ id: 'pkg', via: 'cited' }]);
  });
}
{
  const arch = {
    repo: { owner: 'acme', name: 'widget' },
    nodes: [{ id: 'modern', label: 'Modern', files: ['modern/new.py'] }],
    flows: [],
  };
  const { json } = project(arch, graphDiff({
    changed: [{ path: 'modern/new.py', status: 'renamed' }],
    renamed: [{ from: null, to: 'modern/new.py', status: 'renamed' }],
  }));
  check('an incomplete upstream rename stays explicit and never guesses a source component', () => {
    assert.equal(json.file_evidence.renamed[0].from, null);
    assert.deepEqual(json.file_evidence.renamed[0].from_components, []);
    assert.deepEqual(json.file_evidence.renamed[0].to_components, [{ id: 'modern', via: 'cited' }]);
  });
}
{
  const arch = {
    repo: { owner: 'acme', name: 'widget' },
    nodes: [{ id: 'a', label: 'A', files: [] }], flows: [],
  };
  const legacy = graphDiff();
  delete legacy.files.complete;
  const { json } = project(arch, legacy);
  check('a pre-wave successful diff derives completeness from truncated=false', () => {
    assert.equal(legacy.files.truncated, false);
    assert.equal(json.file_evidence.complete, true);
  });
}

// ── 7. refusals ─────────────────────────────────────────────────────────────
{
  const arch = { repo: { owner: 'acme', name: 'widget' }, nodes: [{ id: 'a', label: 'A', files: [] }], flows: [] };
  const other = graphDiff(); other.repo = 'other/thing';
  const r1 = project(arch, other).r;
  check('a map and a diff for different repos is refused', () => {
    assert.equal(r1.status, 1);
    assert.match(r1.stderr, /the map is for acme\/widget but the diff is for other\/thing/);
  });

  const notADiff = project(arch, { tool: 'meter', nodes: {} }).r;
  check('a file that is not a diff-graphs output is refused by name', () => {
    assert.equal(notADiff.status, 1);
    assert.match(notADiff.stderr, /not a diff-graphs output/);
  });
}

// ── 8. an offline diff says its projection is partial ───────────────────────
{
  const arch = { repo: { owner: 'acme', name: 'widget' }, nodes: [{ id: 'a', label: 'A', files: ['a.py'] }], flows: [] };
  const gd = graphDiff({ added: [{ path: 'a.py' }] });
  gd.files = { changed: [], commits_between: null, source: 'skipped (--offline)' };
  const { json } = project(arch, gd);
  check('an offline diff still projects the structural delta', () =>
    assert.equal(json.components[0].churn, 1));
  check('but says in-place edits are missing', () =>
    assert.match(json.unattributed.note, /in-place edits are missing/));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`project-diff: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL  ${f}`);
process.exit(failures.length ? 1 : 0);
