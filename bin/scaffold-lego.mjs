#!/usr/bin/env node
/**
 * scaffold-lego — draft an architecture.json from a recon.json.
 *
 * The agent should NOT start from a blank page: that is what made runs drift.
 * This derives everything mechanically derivable — lanes, component nodes, and
 * real package-level edges aggregated from the code graph — and leaves clearly
 * marked TODOs for the parts that need judgement (descriptions and flows).
 *
 * Usage: node scaffold-lego.mjs <recon.json> [--base architecture.json] [-o architecture.draft.json]
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const id = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'n';
const digest = (s) => createHash('sha256').update(String(s)).digest('hex');

function parseCli(argv) {
  if (!argv.length || argv.includes('-h') || argv.includes('--help')) return { help: true };
  const values = { '-o': null, '--base': null };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (Object.hasOwn(values, arg)) {
      if (values[arg] !== null) throw new Error(`${arg} may only be provided once`);
      const value = argv[++i];
      if (value == null || value.startsWith('-')) throw new Error(`${arg} requires a value`);
      values[arg] = value;
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1)
    throw new Error(positional.length ? `unexpected argument ${positional[1]}` : 'missing <recon.json>');
  return { help: false, inPath: positional[0], outPath: values['-o'], basePath: values['--base'] };
}

function normalizePrimaryPath(value) {
  if (typeof value !== 'string') throw new Error(`primary_path must be a string: ${value}`);
  let raw = value.replace(/\\/g, '/');
  raw = raw.replace(/^\.\/+/, '').replace(/\/+/g, '/').replace(/\/+$/, '');
  if (!raw || raw.startsWith('/') || /^[A-Za-z]:\//.test(raw))
    throw new Error(`primary_path must be repository-relative: ${value}`);
  if (raw.split('/').some((part) => part === '..' || part === '.'))
    throw new Error(`primary_path may not escape or contain dot segments: ${value}`);
  return raw;
}

function normalizeIdentityKey(value) {
  if (typeof value !== 'string') throw new Error(`identity_key must be a string: ${value}`);
  if (/^builtin:[a-z0-9-]+$/.test(value)) return value;

  const match = /^compose-service:([^:]+):([^:]+)$/.exec(value);
  if (!match) throw new Error(`unsupported identity_key ${value}`);
  let composePath;
  let service;
  try {
    composePath = decodeURIComponent(match[1]);
    service = decodeURIComponent(match[2]);
  } catch {
    throw new Error(`identity_key is not canonically encoded: ${value}`);
  }
  if (normalizePrimaryPath(composePath) !== composePath || !service || service.trim() !== service
      || encodeURIComponent(composePath) !== match[1] || encodeURIComponent(service) !== match[2])
    throw new Error(`identity_key is not canonical: ${value}`);
  return value;
}

function composeIdentityKey(rawComposePath, rawService) {
  const composePath = normalizePrimaryPath(rawComposePath);
  if (typeof rawService !== 'string' || !rawService || rawService.trim() !== rawService)
    throw new Error(`compose service must be a non-empty canonical string: ${rawService}`);
  return normalizeIdentityKey(`compose-service:${encodeURIComponent(composePath)}:${encodeURIComponent(rawService)}`);
}

function stablePathId(primaryPath, usedIds = new Set(), reservedIds = new Set()) {
  const anchor = normalizePrimaryPath(primaryPath);
  const prefix = id(anchor).slice(0, 64) || 'component';
  const hash = digest(anchor);
  for (let n = 10; n <= hash.length; n += 2) {
    const candidate = `${prefix}-${hash.slice(0, n)}`;
    if (!usedIds.has(candidate) && !reservedIds.has(candidate)) return candidate;
  }
  throw new Error(`could not allocate a unique component id for ${anchor}`);
}

function stableIdentityId(identityKey, usedIds = new Set(), reservedIds = new Set(), preferredId = null) {
  const anchor = normalizeIdentityKey(identityKey);
  const prefix = id(preferredId || anchor).slice(0, 64) || 'component';
  if (preferredId && !usedIds.has(prefix) && !reservedIds.has(prefix)) return prefix;
  const hash = digest(`key:${anchor}`);
  for (let n = 10; n <= hash.length; n += 2) {
    const candidate = `${prefix}-${hash.slice(0, n)}`;
    if (!usedIds.has(candidate) && !reservedIds.has(candidate)) return candidate;
  }
  throw new Error(`could not allocate a unique component id for identity_key ${anchor}`);
}

function prepareBase(base, recon) {
  const reservedIds = new Set();
  const explicit = new Map();
  const legacy = new Map();
  if (!base) return { reservedIds, explicit, legacy, baseNodesWithoutAnchor: 0, legacyNodes: 0 };
  if (!base.repo || typeof base.repo.name !== 'string' || !base.repo.name
      || !Array.isArray(base.nodes) || !base.nodes.length)
    throw new Error('--base must point to an architecture map with repo and nodes');
  if (base.repo.name && recon.repo?.name
      && base.repo.name.toLowerCase() !== String(recon.repo.name).toLowerCase())
    throw new Error(`base repo ${base.repo.name} does not match recon repo ${recon.repo.name}`);
  if (base.repo.owner && recon.repo?.owner
      && base.repo.owner.toLowerCase() !== String(recon.repo.owner).toLowerCase())
    throw new Error(`base owner ${base.repo.owner} does not match recon owner ${recon.repo.owner}`);

  let baseNodesWithoutAnchor = 0;
  let legacyNodes = 0;
  for (const node of base.nodes) {
    if (!ID_PATTERN.test(String(node?.id || '')))
      throw new Error(`base node has an invalid id: ${node?.id ?? '<missing>'}`);
    if (reservedIds.has(node.id)) throw new Error(`base contains duplicate node id ${node.id}`);
    reservedIds.add(node.id);
    if (node.primary_path != null && node.identity_key != null)
      throw new Error(`base node ${node.id} may not define both primary_path and identity_key`);
    if (node.primary_path != null) {
      const anchor = normalizePrimaryPath(node.primary_path);
      if (anchor !== node.primary_path)
        throw new Error(`base node ${node.id} has a non-canonical primary_path ${node.primary_path}`);
      const key = `path:${anchor}`;
      if (explicit.has(key)) throw new Error(`base contains duplicate primary_path ${anchor}`);
      explicit.set(key, node);
      continue;
    }
    if (node.identity_key != null) {
      let identityKey;
      try { identityKey = normalizeIdentityKey(node.identity_key); }
      catch (error) { throw new Error(`base node ${node.id} has an invalid identity_key: ${error.message}`); }
      if (identityKey !== node.identity_key)
        throw new Error(`base node ${node.id} has a non-canonical identity_key ${node.identity_key}`);
      const key = `key:${identityKey}`;
      if (explicit.has(key)) throw new Error(`base contains duplicate identity_key ${identityKey}`);
      explicit.set(key, node);
      continue;
    }
    legacyNodes++;
    if (Array.isArray(node.files) && node.files.length === 1 && typeof node.files[0] === 'string') {
      try {
        const withoutRange = node.files[0].replace(/#L\d+(?:-L?\d+)?$/i, '');
        const anchor = normalizePrimaryPath(withoutRange);
        const key = `path:${anchor}`;
        if (!legacy.has(key)) legacy.set(key, []);
        legacy.get(key).push(node);
        continue;
      } catch { /* not an identity-safe legacy path */ }
    }
    baseNodesWithoutAnchor++;
  }
  return { reservedIds, explicit, legacy, baseNodesWithoutAnchor, legacyNodes };
}

function buildScaffold(R, { base = null, generatedAt = new Date().toISOString() } = {}) {
  if (!R || typeof R !== 'object' || !R.repo || !R.source || !R.languages) {
    const detail = Array.isArray(R?.nodes)
      ? 'input looks like an architecture map, not a recon bundle'
      : 'input is not a complete recon bundle (repo, source and languages are required)';
    throw new Error(detail);
  }
  const baseIndex = prepareBase(base, R);

// Every path-backed component receives its final id before graph edges are
// aggregated. This prevents a lossy slug collision from dropping a node and
// quietly turning a real cross-component relation into a self-edge.
const LANES = [
  { id: 'actors', title: 'Actors' },
  { id: 'client', title: 'Client surfaces' },
  { id: 'api', title: 'Services / modules' },
  { id: 'async', title: 'Async / workers' },
  { id: 'data', title: 'Data stores' },
  { id: 'shared', title: 'Shared packages' },
  { id: 'external', title: 'External / infra' },
];

const nodes = [];
const usedIds = new Set();
const currentAnchors = new Set();
const matchedBaseIds = new Set();
const stats = {
  reused: 0,
  legacy_reused: 0,
  minted: 0,
  base_nodes_without_anchor: baseIndex.baseNodesWithoutAnchor,
  legacy_base_nodes: baseIndex.legacyNodes,
};

function baseNodeFor(anchorKey) {
  const exact = baseIndex.explicit.get(anchorKey);
  const candidates = baseIndex.legacy.get(anchorKey) || [];
  if (exact && candidates.length)
    throw new Error(`base identity ${anchorKey} is ambiguous across node ids: ${[exact, ...candidates].map((n) => n.id).join(', ')}`);
  if (candidates.length > 1)
    throw new Error(`base identity ${anchorKey} is ambiguous across node ids: ${candidates.map((n) => n.id).join(', ')}`);
  if (exact) return { node: exact, legacy: false };
  return candidates.length === 1 ? { node: candidates[0], legacy: true } : null;
}

function reuseOrMint(anchorKey, mint) {
  const match = baseNodeFor(anchorKey);
  let nodeId;
  if (match) {
    nodeId = match.node.id;
    if (matchedBaseIds.has(nodeId) || usedIds.has(nodeId))
      throw new Error(`base node id ${nodeId} matched more than one current component`);
    matchedBaseIds.add(nodeId);
    stats.reused++;
    if (match.legacy) stats.legacy_reused++;
  } else {
    nodeId = mint();
    stats.minted++;
  }
  usedIds.add(nodeId);
  return nodeId;
}

function addPathNode(node, rawPrimaryPath) {
  const primaryPath = normalizePrimaryPath(rawPrimaryPath);
  const anchorKey = `path:${primaryPath}`;
  if (currentAnchors.has(anchorKey))
    throw new Error(`scaffold discovered duplicate primary_path ${primaryPath}`);
  currentAnchors.add(anchorKey);
  const nodeId = reuseOrMint(anchorKey,
    () => stablePathId(primaryPath, usedIds, baseIndex.reservedIds));
  const result = { ...node, id: nodeId, primary_path: primaryPath };
  nodes.push(result);
  return result;
}

function addIdentityNode(node, rawIdentityKey, { preferredId = null } = {}) {
  const identityKey = normalizeIdentityKey(rawIdentityKey);
  const anchorKey = `key:${identityKey}`;
  if (currentAnchors.has(anchorKey))
    throw new Error(`scaffold discovered duplicate identity_key ${identityKey}`);
  currentAnchors.add(anchorKey);
  const nodeId = reuseOrMint(anchorKey,
    () => stableIdentityId(identityKey, usedIds, baseIndex.reservedIds, preferredId));
  const result = { ...node, id: nodeId, identity_key: identityKey };
  nodes.push(result);
  return result;
}

// --- units of deployment: monorepo packages, else the repo itself ----------
const pkgs = R.monorepo?.packages || [];
const pkgOf = new Map();               // repo-relative path prefix -> node id
const pkgAliases = new Set();          // names a compose service might duplicate
// Classify on the package's own directory name, never the full path: under a
// monorepo every path starts with "apps/", which otherwise matches /app/.
const CLIENT = /^(web|ui|frontend|site|client|mobile|dashboard|admin-ui)$/i;
const WORKER = /(worker|jobs?|queue|cron|scheduler|consumer)/i;
const SHARED = /^(shared|common|types|schemas?|db|database|models?|utils?|lib|config)$/i;
const INFRA = /^(infra|infrastructure|deploy|terraform|cdk|charts?|ops|devops)$/i;

// If a monorepo shrinks to one package, keep treating the surviving exact base
// path as that package. Falling back to source-module discovery here would turn
// the unchanged package into a removed component plus unrelated new nodes.
const usePackageUnits = pkgs.length > 1 || pkgs.some((p) => {
  const pkgPath = normalizePrimaryPath(p.path);
  return Boolean(baseNodeFor(`path:${pkgPath}`));
});

if (usePackageUnits) {
  for (const p of pkgs) {
    const pkgPath = normalizePrimaryPath(p.path);
    const short = p.name || pkgPath;
    const base = pkgPath.split('/').pop();
    const lane = INFRA.test(base) ? 'external'
      : WORKER.test(base) ? 'async'
      : CLIENT.test(base) ? 'client'
      : SHARED.test(base) ? 'shared'
      : 'api';
    const kind = lane === 'client' ? 'client' : lane === 'async' ? 'worker'
      : lane === 'shared' ? 'shared' : lane === 'external' ? 'external' : 'service';
    const component = addPathNode({
      label: short, sublabel: `TODO: one line on what it does`, lane, kind,
      files: [pkgPath + '/'], description: 'TODO: what this package owns and why it exists',
    }, pkgPath);
    pkgOf.set(pkgPath, component.id);
    pkgAliases.add(id(base));
    pkgAliases.add(id(short.replace(/^@[^/]+\//, '')));
  }
} else {
  // Single-package repo: the useful units are the source modules, not the repo.
  // Find the deepest source root that actually holds the code, then take its
  // immediate subdirectories plus its top-level code files as components.
  const CODE = /\.(ts|tsx|js|jsx|mjs|py|go|rs|rb|java|kt|cs|php|swift|scala|ex|c|cc|cpp)$/i;
  // code_files is the un-capped list; file_tree_sample is depth-limited and
  // would hide nested modules such as src/<pkg>/graph/.
  // Tests are excluded: in a flat repo every *_test file would otherwise
  // become its own component box and bury the actual architecture.
  const IS_TEST = /(^|\/)(tests?|__tests__|spec|testdata)\/|(_test|\.test|\.spec)\.\w+$|(^|\/)test_[\w]+\.\w+$/i;
  const codeFiles = (R.code_files || R.file_tree_sample || [])
    .filter((f) => CODE.test(f) && !IS_TEST.test(f));

  // Only treat a directory as THE source root if it actually holds most of the
  // code. Go repos in particular are flat with a small internal/ helper dir —
  // descending into it would map 3 helpers and miss the entire library.
  const roots = ['src', 'lib', 'app', 'pkg', 'internal'];
  let root = roots.find((r) => {
    const n = codeFiles.filter((f) => f.startsWith(r + '/')).length;
    return n > 0 && n >= codeFiles.length * 0.5;
  }) || '';
  // Descend through a single-child package dir (src/argus/...) to the real root.
  for (let i = 0; i < 2; i++) {
    const kids = new Set(codeFiles.filter((f) => f.startsWith(root ? root + '/' : ''))
      .map((f) => f.slice(root ? root.length + 1 : 0).split('/')[0])
      .filter((s) => s && !CODE.test(s)));
    const direct = codeFiles.filter((f) => (root ? f.startsWith(root + '/') : true)
      && f.slice(root ? root.length + 1 : 0).indexOf('/') === -1).length;
    if (kids.size === 1 && direct === 0) root = root ? `${root}/${[...kids][0]}` : [...kids][0];
    else break;
  }

  const prefix = root ? root + '/' : '';
  const inRoot = codeFiles.filter((f) => f.startsWith(prefix));
  const unitSet = new Map();             // unit path -> {isDir, files}
  for (const f of inRoot) {
    const rest = f.slice(prefix.length);
    const seg = rest.split('/')[0];
    if (!seg) continue;
    const p = prefix + seg;
    if (!unitSet.has(p)) unitSet.set(p, { isDir: rest.includes('/'), n: 0 });
    unitSet.get(p).n++;
  }
  // Notable entry scripts living outside the source root (app.py, main.py …)
  for (const e of (R.entry_points || [])) {
    if (e.kind.startsWith('script') || e.kind === 'container entry') continue;
    if (e.file.startsWith(prefix)) continue;
    if (!unitSet.has(e.file)) unitSet.set(e.file, { isDir: false, n: 1, entry: e.kind });
  }

  const DATA_U = /^(db|database|store|storage|models?|schema|index|cache|vector|embeddings?|migrations?)$/i;
  const SHARED_U = /^(utils?|common|shared|config|types|constants|prompts|helpers|core)$/i;
  const CLIENT_U = /^(web|webui|ui|frontend|site|client|views?|templates|landing|app)$/i;
  const ASYNC_U = /(worker|queue|jobs?|tasks?|scheduler|cron|consumer|pipeline)/i;
  const EXT_U = /^(tests?|eval|bench|scripts?|infra|deploy|docs)$/i;

  const ranked = [...unitSet.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 24);
  for (const [p, meta] of ranked) {
    // Entry scripts live OUTSIDE the source root, so slicing the prefix off
    // them mangles the name (app.py -> "py"). Fall back to the basename.
    const rel = p.startsWith(prefix) ? p.slice(prefix.length) : p.split('/').pop();
    const base = rel.replace(/\.\w+$/, '') || rel;
    if (/^(__init__|__main__|index|mod)$/i.test(base)) continue;   // package plumbing, not a component
    const lane = EXT_U.test(base) ? 'external'
      : DATA_U.test(base) ? 'data'
      : CLIENT_U.test(base) ? 'client'
      : ASYNC_U.test(base) ? 'async'
      : SHARED_U.test(base) ? 'shared'
      : 'api';
    const kind = { external: 'external', data: 'data', client: 'client', async: 'worker', shared: 'shared' }[lane] || 'service';
    const component = addPathNode({
      label: base, sublabel: meta.entry || (meta.isDir ? `${meta.n} files` : 'module'),
      lane, kind, files: [meta.isDir ? p + '/' : p], description: 'TODO: what this owns and why it exists',
    }, p);
    pkgOf.set(p, component.id);
  }
  if (!nodes.length) addIdentityNode({
    label: R.repo?.name || 'repo', sublabel: 'TODO', lane: 'api', kind: 'service',
    files: ['/'], description: 'TODO',
  }, 'builtin:repo', { preferredId: 'repo' });
}

// --- entry points worth showing as their own boxes -------------------------
for (const e of (R.entry_points || []).filter((x) => /main|entry|next\.js|go command|rust|django/i.test(x.kind)).slice(0, 8)) {
  // Already covered by a unit box — either inside one, or the unit IS this file.
  const owner = [...pkgOf.keys()].find((p) => p === e.file || e.file.startsWith(p + '/'));
  if (owner) continue;
  addPathNode({
    label: e.file.split('/').pop(), sublabel: e.kind, lane: 'api', kind: 'service',
    files: [e.file], description: 'TODO',
  }, e.file);
}

// --- data stores + external services from compose ---------------------------
const DATA = /(postgres|mysql|maria|mongo|redis|elastic|opensearch|clickhouse|cassandra|neo4j|qdrant|chroma|minio|s3|rabbit|kafka|nats)/i;
for (const s of (R.infra?.compose_services || [])) {
  // A compose service usually IS one of the packages (service "core-api" runs
  // package "apps/core-api") — don't emit a second box for it.
  if (pkgAliases.has(id(s.service))) continue;
  const isData = DATA.test(s.service);
  addIdentityNode({
    label: s.service, sublabel: isData ? 'backing service' : 'compose service',
    lane: isData ? 'data' : 'external', kind: isData ? 'data' : 'external', files: [s.compose],
  }, composeIdentityKey(s.compose, s.service));
}
if ((R.infra?.ci || []).length) {
  addIdentityNode({
    label: 'CI', sublabel: R.infra.ci.map((c) => c.name).slice(0, 2).join(' · '),
    lane: 'external', kind: 'external', files: R.infra.ci.map((c) => c.file),
  }, 'builtin:ci', { preferredId: 'ci' });
}

// --- real edges: aggregate the code graph up to package level --------------
const edges = [];
const pairs = new Map();
const kinds = new Map();      // "a|b" -> { relationKind: count }
const gPath = R.graph?.graph_json_path;
if (gPath && fs.existsSync(gPath) && (R.graph?.graph_json_bytes || 0) < 300e6) {
  try {
    const g = JSON.parse(fs.readFileSync(gPath, 'utf8'));
    const nodeIdx = new Map((g.nodes || []).map((n) => [n.id, n]));
    // Units are whatever we boxed above — workspace packages OR source modules.
    const units = [...pkgOf.keys()].sort((a, b) => b.length - a.length);
    // graphify records absolute paths; find the repo-root prefix to strip.
    const roots = new Set();
    for (const n of (g.nodes || []).slice(0, 400)) {
      const sf = (n.source_file || '').replace(/\\/g, '/');
      for (const u of units) { const i = sf.indexOf('/' + u); if (i > 0) roots.add(sf.slice(0, i + 1)); }
    }
    const owner = (abs) => {
      let s = (abs || '').replace(/\\/g, '/');
      for (const r of roots) if (s.startsWith(r)) { s = s.slice(r.length); break; }
      // longest unit prefix wins; a unit may be a directory or a single file
      for (const u of units) if (s === u || s.startsWith(u + '/')) return pkgOf.get(u);
      return null;
    };
    // graphify's relation vocabulary -> the taxonomy the renderer draws with
    // (each kind gets its own line style + glyph in the legend).
    const REL_MAP = {
      imports: 'imports', imports_from: 'imports', re_exports: 'imports',
      calls: 'calls', method: 'calls',
      implements: 'implements', extends: 'extends',
      references: 'uses', contains: 'uses',
    };
    for (const l of (g.links || [])) {
      const a = owner(nodeIdx.get(l.source?.id ?? l.source)?.source_file);
      const b = owner(nodeIdx.get(l.target?.id ?? l.target)?.source_file);
      if (!a || !b || a === b) continue;
      const k = `${a}|${b}`;
      pairs.set(k, (pairs.get(k) || 0) + 1);
      const kind = REL_MAP[l.relation] || 'uses';
      if (!kinds.has(k)) kinds.set(k, {});
      const tally = kinds.get(k);
      tally[kind] = (tally[kind] || 0) + 1;
    }
  } catch { /* graph is optional — the scaffold is still useful without it */ }
}

// Workspace imports resolve to a package NAME ("@scope/shared"), not to a file
// inside it, so the code graph alone under-reports cross-package edges. The
// manifests carry the rest of the truth.
const byPkgName = new Map();
for (const p of pkgs) if (p.name) byPkgName.set(p.name, pkgOf.get(normalizePrimaryPath(p.path)));
for (const m of (R.manifests || [])) {
  const fromDir = m.file.split('/').slice(0, -1).join('/');
  const from = pkgOf.get(fromDir);
  if (!from) continue;
  for (const dep of [...(m.dependencies || []), ...(m.dev_dependencies || [])]) {
    const to = byPkgName.get(dep);
    if (!to || to === from) continue;
    const k = `${from}|${to}`;
    pairs.set(k, Math.max(pairs.get(k) || 0, 1));
    if (!kinds.has(k)) kinds.set(k, {});
    const tally = kinds.get(k);
    tally.imports = (tally.imports || 0) + 1;   // a manifest dependency IS an import
  }
}

for (const [k, weight] of [...pairs.entries()].sort((x, y) => y[1] - x[1]).slice(0, 60)) {
  const [from, to] = k.split('|');
  if (!usedIds.has(from) || !usedIds.has(to)) continue;
  const tally = kinds.get(k) || {};
  const kind = Object.entries(tally).sort((a, b) => b[1] - a[1])[0]?.[0] || 'uses';
  // A store on either end is data access however the AST labelled it.
  const dataEnd = nodes.find((n) => n.id === to && n.kind === 'data');
  edges.push({ from, to, kind: dataEnd ? 'db' : kind, weight });
}

const draft = {
  schema_version: '1.0',
  generator: 'scaffold-lego 1.1.0 (DRAFT — needs an agent pass)',
  generated_at: generatedAt,
  repo: {
    owner: R.repo?.owner, name: R.repo?.name, url: R.repo?.url,
    sha: R.repo?.sha, private: R.repo?.private, description: R.repo?.description,
  },
  summary: 'TODO: 2-3 sentences on what this system is and the one structural decision that shapes it.',
  lanes: LANES,
  nodes,
  edges,
  flows: [{
    id: 'todo-flow-1',
    title: 'TODO: name a real user-visible flow',
    summary: 'TODO: one line',
    steps: [{ n: 1, from: nodes[0]?.id, to: nodes[1]?.id || nodes[0]?.id, title: 'TODO', detail: 'TODO: what actually happens, with the data that passes', files: [] }],
  }],
  docs: {
    systems: (R.docs?.systems || []).map((s) => ({ type: s.type, config: s.config, note: s.site_name || s.project || '' })),
    key_pages: (R.docs?.pages || []).slice(0, 8).map((p) => ({ path: p.path, title: p.title, summary: 'TODO: what this page contributes' })),
    api: (R.docs?.openapi || []).map((a) => ({ file: a.file, paths: a.paths })),
  },
  risks: [{ area: 'TODO', risk: 'TODO: something that would bite the next contributor', evidence: [] }],
  evidence: {
    pipeline: 'repo-recon → scaffold-lego → agent curation → render-lego',
    graph_nodes: R.graph?.nodes, graph_edges: R.graph?.edges, graph_communities: R.graph?.communities_count,
    files_in_repo: R.source?.file_count,
    languages: (R.languages?.ranked || []).slice(0, 4).map((l) => `${l.lang} ${l.pct}%`).join(', '),
    monorepo_packages: pkgs.length,
    docs_pages_scanned: R.docs?.page_count,
    source_files_read: ['TODO: list the files you actually read'],
  },
};

const todos = JSON.stringify(draft).match(/TODO/g)?.length || 0;
return { draft, stats: { ...stats, nodes: nodes.length, edges: edges.length, todos } };
}

function usage(message) {
  if (message) console.error(`error: ${message}`);
  console.error('usage: node scaffold-lego.mjs <recon.json> [--base architecture.json] [-o architecture.draft.json]');
}

function readJson(file, role) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw new Error(`could not read ${role} ${file}: ${error.message}`); }
}

function sameFile(left, right) {
  const key = (value) => {
    let resolved = path.resolve(value);
    try { resolved = fs.realpathSync.native(resolved); } catch { /* destination may not exist yet */ }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  if (key(left) === key(right)) return true;
  try {
    // Windows file indexes are 64-bit. Number-valued stats can round distinct
    // files to the same inode above MAX_SAFE_INTEGER and cause a false overwrite
    // refusal, so preserve the identifiers as bigint values.
    const a = fs.statSync(left, { bigint: true });
    const b = fs.statSync(right, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino;
  } catch { return false; }
}

function writeJsonAtomic(destination, value) {
  const resolved = path.resolve(destination);
  const directory = path.dirname(resolved);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.${path.basename(resolved)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temporary, resolved);
  } catch (error) {
    try {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    } catch (cleanupError) {
      error.message += `; could not remove temporary file ${temporary}: ${cleanupError.message}`;
    }
    throw error;
  }
}

function main(argv = process.argv.slice(2)) {
  try {
    const cli = parseCli(argv);
    if (cli.help) { usage(); return 0; }
    const inPath = path.resolve(cli.inPath);
    const outPath = path.resolve(cli.outPath || path.join(path.dirname(inPath), 'architecture.draft.json'));
    const basePath = cli.basePath ? path.resolve(cli.basePath) : null;
    if (sameFile(inPath, outPath)) throw new Error(`refusing to write the scaffold over its recon input (${cli.inPath})`);
    if (basePath && sameFile(basePath, outPath))
      throw new Error(`refusing to write the scaffold over its read-only base (${cli.basePath})`);
    if (basePath && sameFile(basePath, inPath))
      throw new Error('--base and <recon.json> must be different files');

    const recon = readJson(inPath, 'recon bundle');
    const base = basePath ? readJson(basePath, 'base architecture') : null;
    const result = buildScaffold(recon, { base });
    writeJsonAtomic(outPath, result.draft);
    if (base && result.stats.legacy_base_nodes)
      console.error(`[scaffold] warning: ${result.stats.legacy_base_nodes} base node(s) lack an identity anchor; only exact, unambiguous single-file or single-directory paths can reuse an id`);
    console.error(`[scaffold] ${result.stats.nodes} nodes · ${result.stats.edges} graph-derived edges · ${result.stats.todos} TODOs for the agent to fill`);
    if (base)
      console.error(`[scaffold] base identity reuse: ${result.stats.reused} reused · ${result.stats.minted} minted`);
    console.log(outPath.replace(/\\/g, '/'));
    return 0;
  } catch (error) {
    usage(error.message);
    return 2;
  }
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) process.exitCode = main();

export {
  ID_PATTERN,
  buildScaffold,
  normalizeIdentityKey,
  normalizePrimaryPath,
  parseCli,
  stablePathId,
  writeJsonAtomic,
};
