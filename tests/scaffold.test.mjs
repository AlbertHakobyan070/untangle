#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildScaffold,
  normalizeIdentityKey,
  normalizePrimaryPath,
  parseCli,
  stablePathId,
  writeJsonAtomic,
} from '../bin/scaffold-lego.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SCAFFOLD = path.join(ROOT, 'bin', 'scaffold-lego.mjs');
const RENDER = path.join(ROOT, 'bin', 'render-lego.mjs');
const FIXED_TIME = '2026-08-02T00:00:00.000Z';

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.message}`); }
}

function recon({ packages = [], codeFiles = [], entryPoints = [], manifests = [], infra = {}, graph = null, sha = 'a'.repeat(40) } = {}) {
  return {
    schema_version: '1.0',
    repo: { owner: 'acme', name: 'widget', url: 'https://github.com/acme/widget', sha, private: false },
    source: { path: 'A:/cache/widget', file_count: codeFiles.length },
    languages: { ranked: [{ lang: 'typescript', pct: 100 }] },
    monorepo: { is_monorepo: packages.length > 1, packages },
    code_files: codeFiles,
    entry_points: entryPoints,
    manifests,
    infra: { compose_services: [], ci: [], ...infra },
    docs: { systems: [], pages: [], openapi: [], page_count: 0 },
    graph: graph || { ok: false, nodes: 0, edges: 0, communities_count: 0 },
  };
}

const build = (input, base = null) => buildScaffold(input, { base, generatedAt: FIXED_TIME });
const byPath = (draft) => new Map(draft.nodes.filter((n) => n.primary_path).map((n) => [n.primary_path, n]));
const byIdentity = (draft) => new Map(draft.nodes.flatMap((n) => {
  if (n.primary_path) return [[`path:${n.primary_path}`, n]];
  if (n.identity_key) return [[`key:${n.identity_key}`, n]];
  return [];
}));

check('CLI parses one base and output without treating values as positional', () => {
  const cli = parseCli(['recon.json', '--base', 'old.json', '-o', 'new.json']);
  assert.equal(cli.inPath, 'recon.json');
  assert.equal(cli.basePath, 'old.json');
  assert.equal(cli.outPath, 'new.json');
  assert.throws(() => parseCli(['recon.json', '--base']), /base.*value/i);
  assert.throws(() => parseCli(['recon.json', '--base', 'a', '--base', 'b']), /base.*once/i);
  assert.throws(() => parseCli(['recon.json', '--unknown']), /unknown option/i);
});

check('primary paths normalize Windows separators but reject absolute and escaping paths', () => {
  assert.equal(normalizePrimaryPath('./apps\\api\\'), 'apps/api');
  assert.equal(normalizePrimaryPath('ops/compose.yml#service:redis'), 'ops/compose.yml#service:redis');
  assert.equal(normalizePrimaryPath('@builtin/ci'), '@builtin/ci');
  assert.equal(normalizePrimaryPath('src/foo#bar.ts'), 'src/foo#bar.ts');
  assert.throws(() => normalizePrimaryPath('../apps/api'), /escape|dot segment/i);
  assert.throws(() => normalizePrimaryPath('C:\\repo\\api'), /repository-relative/i);
  assert.throws(() => normalizePrimaryPath('/repo/api'), /repository-relative/i);
});

check('generated identity keys are canonical and separate from real paths', () => {
  assert.equal(normalizeIdentityKey('builtin:ci'), 'builtin:ci');
  assert.equal(
    normalizeIdentityKey('compose-service:ops%2Fcompose.yml:core-api'),
    'compose-service:ops%2Fcompose.yml:core-api',
  );
  assert.throws(() => normalizeIdentityKey('compose-service:ops/compose.yml:core-api'), /canonical/i);
  assert.throws(() => normalizeIdentityKey('path:apps/api'), /unsupported/i);
});

check('path IDs are deterministic, schema-safe, case-sensitive, and bounded', () => {
  const used = new Set();
  const reserved = new Set();
  const lower = stablePathId('apps/api', used, reserved);
  const upper = stablePathId('Apps/API', used, reserved);
  const long = stablePathId(`packages/${'component-'.repeat(20)}one`, used, reserved);
  assert.match(lower, /^[a-z0-9][a-z0-9-]*$/);
  assert.notEqual(lower, upper);
  assert.ok(long.length <= 75);
  assert.equal(lower, stablePathId('apps/api', new Set(), new Set()));
});

check('monorepo collisions and long common prefixes never drop components', () => {
  const paths = [
    'apps/foo-bar',
    'apps/foo_bar',
    `packages/${'same-prefix-'.repeat(8)}one`,
    `packages/${'same-prefix-'.repeat(8)}two`,
    'packages/Հաշիվ',
    'packages/հաշիվ',
  ];
  const packages = paths.map((p, i) => ({ path: p, name: `label-${i}` }));
  const first = build(recon({ packages })).draft;
  const reversed = build(recon({ packages: [...packages].reverse().map((p) => ({ ...p, name: `changed-${p.name}` })) })).draft;
  const a = byPath(first);
  const b = byPath(reversed);
  assert.equal(first.nodes.length, paths.length);
  assert.equal(new Set(first.nodes.map((n) => n.id)).size, paths.length);
  for (const p of paths) assert.equal(a.get(p).id, b.get(p).id);
});

check('single-package IDs use complete paths so basename collisions survive', () => {
  const input = recon({
    codeFiles: ['src/acme/api/route.py', 'src/acme/data/model.py', 'api.py'],
    entryPoints: [{ file: 'api.py', kind: 'main' }],
  });
  const draft = build(input).draft;
  const paths = byPath(draft);
  assert.ok(paths.has('src/acme/api'));
  assert.ok(paths.has('api.py'));
  assert.notEqual(paths.get('src/acme/api').id, paths.get('api.py').id);
});

check('exact base paths reuse IDs only while fresh evidence and prose are recomputed', () => {
  const initialInput = recon({ packages: [
    { path: 'apps/api', name: '@acme/api' },
    { path: 'packages/shared', name: '@acme/shared' },
  ], sha: '1'.repeat(40) });
  const initial = build(initialInput).draft;
  const api = initial.nodes.find((n) => n.primary_path === 'apps/api');
  api.id = 'curated-api-id';
  api.label = 'Curated API prose';
  initial.summary = 'Curated summary that must not be copied by identity-only base reuse.';
  initial.flows = [{ id: 'curated-flow', title: 'Old flow', steps: [{ n: 1, from: api.id, to: api.id }] }];
  initial.snippets = { 'apps/api/index.ts': 'stale' };

  const headInput = recon({ packages: [
    { path: 'apps/api', name: '@acme/api-renamed' },
    { path: 'apps/new-worker', name: '@acme/new-worker' },
  ], sha: '2'.repeat(40) });
  const result = build(headInput, initial);
  const headApi = result.draft.nodes.find((n) => n.primary_path === 'apps/api');
  assert.equal(headApi.id, 'curated-api-id');
  assert.equal(headApi.label, '@acme/api-renamed');
  assert.match(result.draft.summary, /^TODO:/);
  assert.equal(result.draft.flows[0].id, 'todo-flow-1');
  assert.equal(result.draft.snippets, undefined);
  assert.equal(result.draft.repo.sha, '2'.repeat(40));
  assert.equal(result.stats.reused, 1);
  assert.equal(result.stats.minted, 1);
});

check('a monorepo survivor keeps package identity when the package count drops to one', () => {
  const before = recon({ packages: [
    { path: 'apps/api', name: '@acme/api' },
    { path: 'apps/web', name: '@acme/web' },
  ] });
  const anchoredBase = build(before).draft;
  anchoredBase.nodes.find((n) => n.primary_path === 'apps/api').id = 'api-survivor';
  const after = recon({
    packages: [{ path: 'apps/api', name: '@acme/api' }],
    codeFiles: ['apps/api/src/index.ts'],
  });
  const anchoredHead = build(after, anchoredBase).draft;
  assert.equal(byPath(anchoredHead).get('apps/api').id, 'api-survivor');
  assert.equal(byPath(anchoredHead).has('apps/api/src'), false);

  const legacyBase = structuredClone(anchoredBase);
  const legacyApi = legacyBase.nodes.find((n) => n.primary_path === 'apps/api');
  delete legacyApi.primary_path;
  legacyApi.files = ['apps/api/'];
  legacyApi.id = 'legacy-api-survivor';
  const legacyHead = build(after, legacyBase);
  assert.equal(byPath(legacyHead.draft).get('apps/api').id, 'legacy-api-survivor');
  assert.equal(legacyHead.stats.legacy_reused, 1);
});

check('removed base IDs remain reserved and cannot be recycled by a new path', () => {
  const newPath = 'apps/new-api';
  const wouldBeId = stablePathId(newPath, new Set(), new Set());
  const base = {
    schema_version: '1.0', repo: { owner: 'acme', name: 'widget', sha: '1'.repeat(40) },
    nodes: [{ id: wouldBeId, label: 'Removed', lane: 'api', kind: 'service', primary_path: 'apps/removed' }],
  };
  const head = build(recon({ packages: [
    { path: newPath, name: 'new-api' }, { path: 'apps/other', name: 'other' },
  ] }), base).draft;
  assert.notEqual(byPath(head).get(newPath).id, wouldBeId);
});

check('legacy bases reuse only one exact normalized files path', () => {
  const input = recon({ packages: [
    { path: 'apps/api', name: 'api' }, { path: 'apps/web', name: 'web' },
  ] });
  const base = build(input).draft;
  const api = base.nodes.find((n) => n.primary_path === 'apps/api');
  delete api.primary_path;
  api.files = ['./apps\\api\\'];
  api.id = 'legacy-api';
  const result = build(input, base);
  assert.equal(byPath(result.draft).get('apps/api').id, 'legacy-api');
  assert.equal(result.stats.legacy_reused, 1);

  base.nodes.push({ ...api, id: 'legacy-api-two' });
  assert.throws(() => build(input, base), /ambiguous.*legacy-api.*legacy-api-two/i);

  const mixed = build(input).draft;
  mixed.nodes.push({
    id: 'legacy-shadow', label: 'Legacy shadow', lane: 'api', kind: 'service', files: ['apps/api/'],
  });
  assert.throws(() => build(input, mixed), /ambiguous.*legacy-shadow/i);
});

check('invalid, duplicate, and cross-repository base identities fail explicitly', () => {
  const input = recon({ packages: [
    { path: 'apps/api', name: 'api' }, { path: 'apps/web', name: 'web' },
  ] });
  const base = build(input).draft;
  const duplicateId = structuredClone(base);
  duplicateId.nodes[1].id = duplicateId.nodes[0].id;
  assert.throws(() => build(input, duplicateId), /duplicate node id/i);
  const duplicatePath = structuredClone(base);
  duplicatePath.nodes[1].primary_path = duplicatePath.nodes[0].primary_path;
  assert.throws(() => build(input, duplicatePath), /duplicate primary_path/i);
  const nonCanonicalPath = structuredClone(base);
  nonCanonicalPath.nodes[0].primary_path = './apps/api/';
  assert.throws(() => build(input, nonCanonicalPath), /non-canonical primary_path/i);
  const bothAnchors = structuredClone(base);
  bothAnchors.nodes[0].identity_key = 'builtin:ci';
  assert.throws(() => build(input, bothAnchors), /both primary_path and identity_key/i);
  const invalidIdentity = structuredClone(base);
  delete invalidIdentity.nodes[0].primary_path;
  invalidIdentity.nodes[0].identity_key = 'builtin:CI';
  assert.throws(() => build(input, invalidIdentity), /invalid identity_key/i);
  const otherRepo = structuredClone(base);
  otherRepo.repo.name = 'other';
  assert.throws(() => build(input, otherRepo), /does not match/i);
});

check('manifest edges use final IDs reused from the base', () => {
  const input = recon({
    packages: [
      { path: 'apps/api', name: '@acme/api' },
      { path: 'packages/shared', name: '@acme/shared' },
    ],
    manifests: [{ file: 'apps/api/package.json', dependencies: ['@acme/shared'], dev_dependencies: [] }],
  });
  const base = build(input).draft;
  base.nodes.find((n) => n.primary_path === 'apps/api').id = 'api-kept';
  base.nodes.find((n) => n.primary_path === 'packages/shared').id = 'shared-kept';
  const head = build(input, base).draft;
  assert.ok(head.edges.some((edge) => edge.from === 'api-kept' && edge.to === 'shared-kept'));
});

check('graph-derived edges use collision-safe IDs reused from the base', () => {
  const graphDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-run-graph-'));
  try {
    const graphPath = path.join(graphDir, 'graph.json');
    const graphData = {
      nodes: [
        { id: 'under', source_file: 'C:\\repo\\apps\\foo_bar\\src\\under.ts' },
        { id: 'dash', source_file: 'C:\\repo\\apps\\foo-bar\\src\\dash.ts' },
      ],
      links: [{ source: { id: 'under' }, target: { id: 'dash' }, relation: 'calls' }],
    };
    const graphText = JSON.stringify(graphData);
    fs.writeFileSync(graphPath, graphText);
    const input = recon({
      packages: [
        { path: 'apps/foo_bar', name: 'under' },
        { path: 'apps/foo-bar', name: 'dash' },
      ],
      graph: {
        ok: true,
        graph_json_path: graphPath,
        graph_json_bytes: Buffer.byteLength(graphText),
        nodes: 2,
        edges: 1,
        communities_count: 2,
      },
    });
    const base = build(input).draft;
    base.nodes.find((n) => n.primary_path === 'apps/foo_bar').id = 'under-kept';
    base.nodes.find((n) => n.primary_path === 'apps/foo-bar').id = 'dash-kept';
    const head = build(input, base).draft;
    assert.ok(head.edges.some((edge) => edge.from === 'under-kept'
      && edge.to === 'dash-kept' && edge.kind === 'calls'));
  } finally {
    fs.rmSync(graphDir, { recursive: true, force: true });
  }
});

check('compose aliases use slug-equivalent package names without duplicate boxes', () => {
  const input = recon({
    packages: [
      { path: 'apps/core_api', name: '@acme/core_api' },
      { path: 'apps/web', name: '@acme/web' },
    ],
    infra: {
      compose_services: [{ service: 'core-api', compose: 'compose.yml' }],
    },
  });
  const draft = build(input).draft;
  assert.equal(draft.nodes.filter((n) => /core[-_]api/i.test(n.label)).length, 1);
  assert.equal(draft.nodes.some((n) => n.identity_key?.startsWith('compose-service:')), false);
});

check('compose services are source-qualified and cannot collide with each other or CI', () => {
  const input = recon({
    packages: [{ path: '@builtin/ci', name: 'real-ci-path' }, { path: 'apps/api', name: 'api' }],
    infra: {
      compose_services: [
        { service: 'redis', compose: 'compose.yml' },
        { service: 'redis', compose: 'ops/compose.yml' },
      ],
      ci: [{ name: 'build', file: '.github/workflows/build.yml' }],
    },
  });
  const draft = build(input).draft;
  assert.equal(draft.nodes.filter((n) => n.label === 'redis').length, 2);
  assert.ok(draft.nodes.some((n) => n.id === 'ci' && n.label === 'CI'));
  assert.ok(draft.nodes.some((n) => n.primary_path === '@builtin/ci'));
  assert.ok(draft.nodes.some((n) => n.identity_key === 'builtin:ci'));
  assert.equal(new Set(draft.nodes.map((n) => n.id)).size, draft.nodes.length);
  const rerun = build(input, draft).draft;
  for (const [anchor, node] of byIdentity(draft)) assert.equal(byIdentity(rerun).get(anchor).id, node.id);
  const third = build(input, rerun).draft;
  for (const [anchor, node] of byIdentity(rerun)) assert.equal(byIdentity(third).get(anchor).id, node.id);
  assert.equal([...byIdentity(draft).keys()].filter((key) => key.startsWith('key:compose-service:')).length, 2);
});

check('fallback repo identity is stable through repeated base generations', () => {
  const input = recon();
  const first = build(input).draft;
  const second = build(input, first).draft;
  const third = build(input, second).draft;
  assert.equal(first.nodes[0].identity_key, 'builtin:repo');
  assert.equal(first.nodes[0].id, second.nodes[0].id);
  assert.equal(second.nodes[0].id, third.nodes[0].id);
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-run-scaffold-'));
try {
  check('CLI refuses malformed flags and never overwrites its read-only base', () => {
    const input = recon({ packages: [
      { path: 'apps/api', name: 'api' }, { path: 'apps/web', name: 'web' },
    ] });
    const reconPath = path.join(tmp, 'recon.json');
    const basePath = path.join(tmp, 'base.json');
    fs.writeFileSync(reconPath, JSON.stringify(input));
    fs.writeFileSync(basePath, JSON.stringify(build(input).draft));
    const before = fs.readFileSync(basePath, 'utf8');
    const overwrite = spawnSync(process.execPath, [SCAFFOLD, reconPath, '--base', basePath, '-o', basePath], { encoding: 'utf8' });
    assert.equal(overwrite.status, 2);
    assert.match(overwrite.stderr, /read-only base/i);
    assert.equal(fs.readFileSync(basePath, 'utf8'), before);
    const duplicate = spawnSync(process.execPath, [SCAFFOLD, reconPath, '--base', basePath, '--base', basePath], { encoding: 'utf8' });
    assert.equal(duplicate.status, 2);
    assert.match(duplicate.stderr, /base.*once/i);

    if (process.platform === 'win32') {
      const baseCaseAlias = path.join(tmp, 'BASE.JSON');
      const caseBase = spawnSync(process.execPath,
        [SCAFFOLD, reconPath, '--base', basePath, '-o', baseCaseAlias], { encoding: 'utf8' });
      assert.equal(caseBase.status, 2);
      assert.match(caseBase.stderr, /read-only base/i);
      const reconCaseAlias = path.join(tmp, 'RECON.JSON');
      const caseRecon = spawnSync(process.execPath,
        [SCAFFOLD, reconPath, '-o', reconCaseAlias], { encoding: 'utf8' });
      assert.equal(caseRecon.status, 2);
      assert.match(caseRecon.stderr, /recon input/i);
    }

    const hardlinkPath = path.join(tmp, 'base-hardlink.json');
    fs.linkSync(basePath, hardlinkPath);
    const hardlink = spawnSync(process.execPath,
      [SCAFFOLD, reconPath, '--base', basePath, '-o', hardlinkPath], { encoding: 'utf8' });
    assert.equal(hardlink.status, 2);
    assert.match(hardlink.stderr, /read-only base/i);
    assert.equal(fs.readFileSync(basePath, 'utf8'), before);
  });

  check('CLI base run writes fresh provenance and reports reuse', () => {
    const input = recon({ packages: [
      { path: 'apps/api', name: 'api' }, { path: 'apps/web', name: 'web' },
    ], sha: '3'.repeat(40) });
    const reconPath = path.join(tmp, 'head-recon.json');
    const basePath = path.join(tmp, 'head-base.json');
    const outPath = path.join(tmp, 'head.json');
    fs.writeFileSync(reconPath, JSON.stringify(input));
    fs.writeFileSync(basePath, JSON.stringify(build(input).draft));
    fs.writeFileSync(outPath, 'existing output that must be atomically replaced');
    const result = spawnSync(process.execPath, [SCAFFOLD, reconPath, '--base', basePath, '-o', outPath], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /base identity reuse/i);
    assert.equal(JSON.parse(fs.readFileSync(outPath, 'utf8')).repo.sha, '3'.repeat(40));
    assert.equal(fs.readdirSync(tmp).some((name) => name.startsWith('.head.json.') && name.endsWith('.tmp')), false);
  });

  check('atomic JSON write preserves an existing file when serialization fails', () => {
    const outPath = path.join(tmp, 'atomic-failure.json');
    fs.writeFileSync(outPath, 'keep me');
    assert.throws(() => writeJsonAtomic(outPath, { unsupported: 1n }), /BigInt/i);
    assert.equal(fs.readFileSync(outPath, 'utf8'), 'keep me');
    assert.equal(fs.readdirSync(tmp).some((name) => name.startsWith('.atomic-failure.json.') && name.endsWith('.tmp')), false);
  });

  check('renderer rejects duplicate ids instead of silently rewiring nodes', () => {
    const architecture = {
      schema_version: '1.0', repo: { name: 'widget' },
      lanes: [{ id: 'api', title: 'API' }],
      nodes: [
        { id: 'same', label: 'One', lane: 'api', kind: 'service' },
        { id: 'same', label: 'Two', lane: 'api', kind: 'service' },
      ], edges: [], flows: [],
    };
    const input = path.join(tmp, 'duplicate.json');
    const output = path.join(tmp, 'duplicate.html');
    fs.writeFileSync(input, JSON.stringify(architecture));
    const result = spawnSync(process.execPath, [RENDER, input, '-o', output], { encoding: 'utf8' });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /duplicate node id/i);
    assert.equal(fs.existsSync(output), false);
  });

  check('renderer rejects invalid IDs and non-canonical duplicate path identities', () => {
    const architecture = {
      schema_version: '1.0', repo: { name: 'widget' },
      lanes: [{ id: 'api', title: 'API' }],
      nodes: [
        { id: 'Bad_ID', label: 'One', lane: 'api', kind: 'service', primary_path: 'apps/api' },
        { id: 'two', label: 'Two', lane: 'api', kind: 'service', primary_path: './apps/api/' },
      ], edges: [], flows: [],
    };
    const input = path.join(tmp, 'bad-paths.json');
    const output = path.join(tmp, 'bad-paths.html');
    fs.writeFileSync(input, JSON.stringify(architecture));
    const result = spawnSync(process.execPath, [RENDER, input, '-o', output], { encoding: 'utf8' });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /invalid id/i);
    assert.match(result.stderr, /non-canonical primary_path/i);
    assert.match(result.stderr, /duplicate node primary_path/i);
    assert.equal(fs.existsSync(output), false);
  });

  check('renderer rejects conflicting and duplicate generated identities', () => {
    const architecture = {
      schema_version: '1.0', repo: { name: 'widget' },
      lanes: [{ id: 'api', title: 'API' }],
      nodes: [
        { id: 'one', label: 'One', lane: 'api', kind: 'service', primary_path: 'ci', identity_key: 'builtin:ci' },
        { id: 'two', label: 'Two', lane: 'api', kind: 'service', identity_key: 'builtin:ci' },
        { id: 'three', label: 'Three', lane: 'api', kind: 'service', identity_key: 'builtin:ci' },
      ], edges: [], flows: [],
    };
    const input = path.join(tmp, 'bad-identities.json');
    const output = path.join(tmp, 'bad-identities.html');
    fs.writeFileSync(input, JSON.stringify(architecture));
    const result = spawnSync(process.execPath, [RENDER, input, '-o', output], { encoding: 'utf8' });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /both primary_path and identity_key/i);
    assert.match(result.stderr, /duplicate node identity_key/i);
    assert.equal(fs.existsSync(output), false);
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`scaffold: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL  ${failure}`);
process.exit(failures.length ? 1 : 0);
