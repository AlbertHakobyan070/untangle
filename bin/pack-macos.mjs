#!/usr/bin/env node
/**
 * pack-macos - derive the macOS skill bundle from the Windows source of truth.
 *
 *   node bin/pack-macos.mjs                    # write macos/, report what changed
 *   node bin/pack-macos.mjs --check            # exit 1 if macos/ is stale
 *   node bin/pack-macos.mjs --engine-root '$HOME/repo-lego'
 *
 * Why this exists rather than a hand-maintained fork.
 *
 * Section 7 of the handoff already describes a macOS fork of these skills, and
 * section 7 also says what happened to it: "if you change templates/lego-app.html
 * again, re-copy it and re-zip". Nobody did, so the zips on the Desktop are a
 * week and several waves stale, and nothing anywhere says so. A fork that must
 * be remembered is a fork that is wrong.
 *
 * So the Windows bundle under skills/ stays the only place anyone edits, and
 * this derives the macOS one from it. The engine itself needs no fork: bin/ and
 * templates/ are platform-neutral once repo-recon's runs root is configurable,
 * and every Windows workaround in them is already gated on process.platform.
 * Only the skill PROSE carries Windows paths, because it tells an agent what to
 * type, and an agent on a Mac typing A:/Hermes/repo-lego fails on step 1.
 *
 * Two things keep this honest, both borrowed from the SaaS build.mjs:
 *
 *   1. Every rewrite rule must fire at least once. A rule that stops matching
 *      means SKILL.md was reworded and the macOS text is now a lie, and that is
 *      the exact failure this script exists to prevent. It is a hard error, not
 *      a warning.
 *   2. The emitted bundle is scanned for Windows-isms afterwards. A ban nobody
 *      checks is a ban that survives exactly one edit.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');
const OUT = path.join(SRC, 'macos');

const args = process.argv.slice(2);
const CHECK = args.includes('--check');
if (args.includes('-h') || args.includes('--help')) {
  console.log('usage: node pack-macos.mjs [--check] [--engine-root <path>]');
  process.exit(0);
}
/**
 * Settings are recorded in the bundle, so `--check` with no flags compares
 * against what the bundle was actually built with rather than against the
 * defaults. Without this, packing for a branch would make every later --check
 * report the README as stale. An explicit flag still wins, which is what makes
 * `--check --engine-root <other>` register as drift.
 */
const PACKED = path.join(OUT, 'packed.json');
let prior = {};
try { prior = JSON.parse(fs.readFileSync(PACKED, 'utf8')); } catch { /* first run */ }

const flag = (name, key, fallback) => {
  const i = args.indexOf(name);
  if (i >= 0 && args[i + 1]) return args[i + 1];
  return prior[key] || fallback;
};

/**
 * Where the engine lands on the Mac. This is the clone directory, so it is a
 * genuine choice rather than a discovered fact - the README tells the reader to
 * clone here, and every command in the bundle is written against it.
 */
const ENGINE_ROOT = flag('--engine-root', 'engine_root', '$HOME/repo-lego');
/** Matches the macOS convention section 7 already established for the fork. */
const RUNS_ROOT = '$HOME/repo-lego-runs';
/**
 * The branch the setup instructions check out. `main` in the mirror trails the
 * agent/* branches by a long way, so a plain clone lands on a tree that has
 * none of this - the README has to say which ref to be on, and stop saying it
 * once the work is merged.
 */
const CLONE_REF = flag('--branch', 'clone_ref', 'main');

const SKILLS = ['gb-run', 'understand-open-source'];

/**
 * Dropped from the macOS bundle. Not "dead weight" - actively wrong there:
 * every one of these tells the reader to run mklink, set an npm prefix of
 * A:\nodejs, or check a junction. Neither SKILL.md links to any of them by
 * path (verified), so dropping them leaves no dangling reference. The Mac
 * quirks live in cross-host-quirks.md and mac-fetch-and-graph-quirks.md, which
 * are kept.
 */
const DROP = new Set([
  'references/opensrc-junction.md',
  'references/windows-toolchain-quirks.md',
  'scripts/check-deps.sh',
  'scripts/check-windows-quirks.sh',
  'scripts/windows-fetch-and-graph.sh',
]);

/**
 * Prose that cannot be fixed by rewriting a path, because the paragraph itself
 * is about a Windows mechanism. Applied before the path rules, so the `find`
 * text is still what SKILL.md literally contains.
 */
const PROSE = [
  {
    file: 'gb-run/SKILL.md',
    why: 'the junction blocker is gated on process.platform and never fires here',
    find: '- **The opensrc cache is hardcoded to `%USERPROFILE%\\.opensrc`** and ignores `OPENSRC_CACHE_DIR` and `HOME`. A directory junction redirects it to `A:\\opensrc-cache\\`. What lands there is the **entire fetched repo**, so an unredirected cache fills the system drive \u2014 quietly, and in proportion to the repo. On Windows `repo-recon` now **exits 4** when the junction is missing *or* wrong (the old check only warned, and only when the path already existed \u2014 so a machine that never had the junction got no warning at all). `--allow-c-cache` overrides it deliberately.',
    replace: '- **The opensrc cache is hardcoded to `~/.opensrc`** and ignores `OPENSRC_CACHE_DIR` and `HOME`. What lands there is the **entire fetched repo**, so it grows in proportion to everything you analyse and nothing prunes it. There is no junction to install on macOS and no second drive to redirect to, so `repo-recon`\'s exit-4 blocker is Windows-only and never fires here \u2014 which also means nothing is watching the size for you. Check `du -sh ~/.opensrc` occasionally.',
  },
  {
    file: 'gb-run/SKILL.md',
    why: 'the paragraph under the fill-labels command still described the proxy the command no longer calls',
    find: 'That calls the local FreeLLMAPI proxy on `:3001` and ingests the names. It is **optional** — if the proxy is down, use `--backend hermes`, which writes a batched prompt file you fill in yourself, and the pipeline carries on either way. Run it before Step 3 so the community names are meaningful when you read the graph.',
    replace: 'That writes a batched prompt file naming every unlabelled community, for you to fill in; the names are then ingested. It is **optional** — the pipeline carries on with generic `Community N` labels either way. Run it before Step 3 so the community names are meaningful when you read the graph. (The Windows host has a second backend that calls a local proxy and does this unattended. There is no proxy here, so the naming is yours.)',
  },
  {
    file: 'understand-open-source/SKILL.md',
    why: 'same paragraph, shorter form',
    find: 'This calls the local FreeLLMAPI proxy on `:3001`, then ingests the names with `graphify label --label-lang en`. It is **optional**: with the proxy down, `--backend hermes` writes a batched prompt file for you to fill instead, and the pipeline works either way. Run it right after Step 1 — named communities make Step 3 far more useful, and the risk table then honestly reports `unlabeled_communities: 0`.',
    replace: 'This writes a batched prompt file naming every unlabelled community, for you to fill in; the names are then ingested with `graphify label --label-lang en`. It is **optional**: the pipeline works either way. Run it right after Step 1 — named communities make Step 3 far more useful, and the risk table then honestly reports `unlabeled_communities: 0`.',
  },
  {
    file: 'understand-open-source/SKILL.md',
    why: 'same bullet, shorter form',
    find: '- **The opensrc cache is hardcoded to `%USERPROFILE%\\.opensrc`** and ignores `OPENSRC_CACHE_DIR`/`HOME`. A junction redirects it to `A:\\opensrc-cache\\`; if it breaks, C: silently fills. `repo-recon` warns \u2014 don\'t ignore it.',
    replace: '- **The opensrc cache is hardcoded to `~/.opensrc`** and ignores `OPENSRC_CACHE_DIR`/`HOME`. It holds every repo you fetch, in full, and nothing prunes it. The Windows junction check does not apply here, so watch `du -sh ~/.opensrc` yourself.',
  },
];

/**
 * Literal path rewrites, longest first so that a specific rule wins over the
 * general one it is a prefix of.
 */
const RULES = [
  // Both SKILL.md files send the reader to the top-level examples/ directory,
  // which is a working-tree convenience and is not distributed. Each skill
  // already carries its own copy of the same worked example, and that copy is
  // what ships, so the Mac is pointed at the one it will actually have.
  { find: 'A:/Hermes/repo-lego/examples/aiq-architecture.json',
    replace: `${ENGINE_ROOT}/skills/gb-run/examples/aiq-architecture.json`,
    why: 'the worked map, as it ships inside the skill' },
  { find: 'A:/Hermes/repo-lego/examples/aiq-understanding.json',
    replace: `${ENGINE_ROOT}/skills/understand-open-source/examples/aiq-understanding.json`,
    why: 'the worked understanding report, as it ships inside the skill' },
  { find: 'A:/untangle-runs', replace: RUNS_ROOT,
    why: 'the vault Runs root does not exist on the Mac' },
  { find: 'A:/Hermes/repo-lego', replace: ENGINE_ROOT, why: 'engine root, forward slashes' },
  { find: 'A:\\opensrc-cache\\clones', replace: '~/.opensrc/clones', why: 'exact-ref clone cache' },
  { find: '--backend freellmapi', replace: '--backend hermes',
    why: 'the FreeLLMAPI proxy is a local Windows service; hermes mode has the agent label instead' },
];

/**
 * Hard failures: a path or mechanism that an agent would TYPE and that does not
 * exist on macOS. These are the ones that break a run on step 1.
 *
 * Deliberately NOT a blanket ban on /A:/ or /%USERPROFILE%/. Two kept files
 * mention Windows paths while describing the OTHER host, and both sentences are
 * true and useful to a Mac reader: mac-fetch-and-graph-quirks.md explains why
 * the two graphify installs expose different subcommands, and
 * cross-host-quirks.md explains that opensrc honours OPENSRC_CACHE_DIR here and
 * hardcodes %USERPROFILE%\\.opensrc there. Rewriting either would make the
 * document wrong. `HOME` is absent for the same reason - the skills correctly
 * say opensrc ignores it. Those are reported softly instead, because the cost
 * of being wrong is a confusing sentence rather than a failed command.
 */
const BANNED = [
  { pattern: /A:[\\/]Hermes[\\/]repo-lego/i, label: 'the Windows engine root' },
  { pattern: /A:[\\/]untangle-runs/i, label: 'the vault Runs root' },
  { pattern: /%LOCALAPPDATA%/i, label: '%LOCALAPPDATA%' },
  { pattern: /mklink/i, label: 'mklink' },
  { pattern: /freellmapi/i, label: 'the FreeLLMAPI backend' },
];

/** Soft: worth a human glance, never fatal. */
const NOTICE = { pattern: /A:[\\/]|%USERPROFILE%/, label: 'a Windows path' };

/**
 * The generated README documents what the port changed, so it names the Windows
 * values on purpose in its comparison table. Scanning it would be scanning the
 * explanation for the thing it explains.
 */
const UNSCANNED = new Set(['README.md']);

const TEXT = /\.(md|json|sh|html|txt|mjs|js)$/i;

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs, base, out);
    else out.push(path.relative(base, abs).replace(/\\/g, '/'));
  }
  return out;
}

const fired = new Map();
const note = (key) => fired.set(key, (fired.get(key) || 0) + 1);

/**
 * Two hosts, and they are not interchangeable. Hermes reads a profile directory
 * and accepts the full frontmatter; Claude Code reads ~/.claude/skills and its
 * skills carry `name` and `description` only, which is what every working skill
 * on this machine has. Emitting one and guessing would be a coin flip, so both
 * are emitted from the same rewritten prose and only the wrapper differs.
 */
const HOSTS = [
  { dir: 'hermes', label: 'Hermes profile', frontmatter: null },
  { dir: 'claude-code', label: 'Claude Code', frontmatter: minimalFrontmatter },
];

/**
 * Reduce the frontmatter to the two keys Claude Code uses. `version`, `author`,
 * `license`, `platforms` and the whole `metadata.hermes` block address a host
 * that is not there. Both files put name and description on single lines, which
 * is why this can be exact rather than a YAML parser.
 */
function minimalFrontmatter(md, which) {
  const m = md.match(/^---\r?\n([\s\S]*?\r?\n)---\r?\n/);
  if (!m) fail(`${which}: no frontmatter block to reduce`);
  const name = m[1].match(/^name:[ \t]*(.+)$/m);
  const desc = m[1].match(/^description:[ \t]*(.+)$/m);
  if (!name || !desc) fail(`${which}: frontmatter has no single-line name and description`);
  return `---\nname: ${name[1].trim()}\ndescription: ${desc[1].trim()}\n---\n${md.slice(m[0].length)}`;
}

function fail(msg) { console.error(`FATAL: ${msg}`); process.exit(2); }

/** Build every file the bundle should contain, in memory, before writing any. */
const bundle = new Map();
const dropped = [];

for (const skill of SKILLS) {
  const root = path.join(SRC, 'skills', skill);
  if (!fs.existsSync(root)) fail(`no source skill at ${root}`);

  for (const rel of walk(root)) {
    if (DROP.has(rel)) { dropped.push(`${skill}/${rel}`); continue; }
    const abs = path.join(root, rel);
    if (!TEXT.test(rel)) {
      const raw = fs.readFileSync(abs);
      for (const h of HOSTS) bundle.set(`${h.dir}/skills/${skill}/${rel}`, raw);
      continue;
    }

    let body = fs.readFileSync(abs, 'utf8');
    for (const p of PROSE) {
      if (p.file !== `${skill}/${rel}`) continue;
      if (!body.includes(p.find)) continue;
      body = body.split(p.find).join(p.replace);
      note(`prose:${p.file}:${p.why}`);
    }
    for (const r of RULES) {
      if (!body.includes(r.find)) continue;
      body = body.split(r.find).join(r.replace);
      note(`rule:${r.find}`);
    }
    for (const h of HOSTS) {
      const isSkillFile = rel === 'SKILL.md';
      const text = isSkillFile && h.frontmatter ? h.frontmatter(body, `${h.dir}/${skill}`) : body;
      bundle.set(`${h.dir}/skills/${skill}/${rel}`, Buffer.from(text, 'utf8'));
    }
  }
}

/* Every rule and every prose block must have fired somewhere. */
const dead = [
  ...RULES.filter((r) => !fired.has(`rule:${r.find}`)).map((r) => `rule  ${r.find}  (${r.why})`),
  ...PROSE.filter((p) => !fired.has(`prose:${p.file}:${p.why}`)).map((p) => `prose ${p.file}  (${p.why})`),
];
if (dead.length) {
  console.error('FATAL: these rewrites matched nothing, so the source has changed under them:');
  for (const d of dead) console.error(`   ${d}`);
  console.error('\nRe-read the source file and update the rule. Emitting the bundle without it');
  console.error('would ship macOS instructions that still describe Windows.');
  process.exit(3);
}

bundle.set('hermes/install.sh', Buffer.from(hermesInstaller(), 'utf8'));
bundle.set('claude-code/install.sh', Buffer.from(claudeCodeInstaller(), 'utf8'));
bundle.set('README.md', Buffer.from(readme(), 'utf8'));
// No timestamp: the bundle has to be byte-stable or --check can never pass.
bundle.set('packed.json', Buffer.from(`${JSON.stringify({
  engine_root: ENGINE_ROOT,
  runs_root: RUNS_ROOT,
  clone_ref: CLONE_REF,
  generated_by: 'bin/pack-macos.mjs',
  source: 'skills/',
}, null, 2)}\n`, 'utf8'));

/* Nothing Windows-shaped may survive. Checked on the bytes that will be written. */
const violations = [];
const notices = [];
for (const [rel, buf] of bundle) {
  if (!TEXT.test(rel) || UNSCANNED.has(rel)) continue;
  const lines = buf.toString('utf8').split('\n');
  lines.forEach((line, i) => {
    for (const b of BANNED) {
      if (b.pattern.test(line)) violations.push(`${rel}:${i + 1}  still contains ${b.label}`);
    }
    if (!violations.length && NOTICE.pattern.test(line)) notices.push(`${rel}:${i + 1}`);
  });
}
if (violations.length) {
  console.error('FATAL: the macOS bundle still carries Windows-only content:');
  for (const v of violations) console.error(`   ${v}`);
  console.error('\nAdd a rewrite rule for it, or add the file to DROP if it is Windows-only.');
  process.exit(4);
}

/* Compare against what is on disk. --check reports; the default writes. */
const onDisk = fs.existsSync(OUT) ? new Set(walk(OUT)) : new Set();
const changed = [], added = [], stale = [];
for (const [rel, buf] of bundle) {
  const abs = path.join(OUT, rel);
  onDisk.delete(rel);
  if (!fs.existsSync(abs)) { added.push(rel); continue; }
  if (!fs.readFileSync(abs).equals(buf)) changed.push(rel);
}
for (const rel of onDisk) stale.push(rel);

if (CHECK) {
  const drift = added.length + changed.length + stale.length;
  for (const r of added) console.error(`   missing  ${r}`);
  for (const r of changed) console.error(`   stale    ${r}`);
  for (const r of stale) console.error(`   orphan   ${r}`);
  if (drift) {
    console.error(`\nmacos/ is ${drift} file(s) out of date. Run: node bin/pack-macos.mjs`);
    process.exit(1);
  }
  console.error(`macos/ is up to date (${bundle.size} files).`);
  process.exit(0);
}

for (const [rel, buf] of bundle) {
  const abs = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buf);
}
for (const rel of stale) {
  fs.rmSync(path.join(OUT, rel), { force: true });
}

console.error(`macos/ written: ${bundle.size} files (${added.length} new, ${changed.length} updated, ${stale.length} removed)`);
console.error(`  engine root in the prose: ${ENGINE_ROOT}`);
console.error(`  runs root in the prose:   ${RUNS_ROOT}`);
console.error(`  dropped as Windows-only:  ${dropped.length} file(s)`);
for (const d of dropped) console.error(`     ${d}`);
if (notices.length) {
  console.error(`\n${notices.length} surviving A: mention(s), left alone - check they describe the`);
  console.error('Windows host rather than instruct the reader:');
  for (const n of notices) console.error(`     ${n}`);
}

function claudeCodeInstaller() {
  return `#!/usr/bin/env bash
# Install the gb-run and understand-open-source skills for Claude Code on macOS.
# GENERATED by bin/pack-macos.mjs - edit skills/ and re-run that instead.
#
# Claude Code reads ~/.claude/skills/<name>/SKILL.md. There are no profiles and
# no junction quirks here, so this is plain cp with a backup.
#
#   bash install.sh
#
# CLAUDE_SKILLS_DIR overrides the destination.
set -uo pipefail
HERE="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
DEST="\${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}"

if ! mkdir -p "$DEST"; then
  echo "FAILED: cannot create $DEST" >&2
  exit 1
fi

STAMP=$(date +%Y-%m-%dT%H-%M-%S)
installed=0
failed=0

for s in ${SKILLS.join(' ')}; do
  src="$HERE/skills/$s"
  dst="$DEST/$s"
  if [ ! -d "$src" ]; then
    echo "  FAILED missing source: $src" >&2
    failed=$((failed+1))
    continue
  fi
  # Back up outside the destination: a half-replaced skill whose SKILL.md is
  # missing is worse than no skill at all.
  if [ -d "$dst" ] && [ -n "$(ls -A "$dst" 2>/dev/null)" ]; then
    bk="$HERE/backups/$s-$STAMP"
    if ! mkdir -p "$bk" || ! cp -R "$dst/." "$bk/"; then
      echo "  FAILED to back up $s; installation skipped" >&2
      failed=$((failed+1))
      continue
    fi
    echo "  backed up $s -> $bk/"
  fi
  if mkdir -p "$dst" && cp -R "$src/." "$dst/"; then
    echo "  installed $s -> $dst"
    installed=$((installed+1))
  else
    echo "  FAILED to install $s" >&2
    failed=$((failed+1))
  fi
done

echo
echo "$installed skill(s) installed into $DEST."
if [ "$failed" -ne 0 ]; then echo "$failed skill(s) failed." >&2; fi
echo "Engine (shared, not copied): ${ENGINE_ROOT}/bin"
echo "Verify: node \\"${ENGINE_ROOT}/tests/run.mjs\\""
echo "Then start a new Claude Code session so it picks the skills up."

[ "$failed" -eq 0 ]
`;
}

function hermesInstaller() {
  return `#!/usr/bin/env bash
# Install the gb-run and understand-open-source skills into a Hermes profile on
# macOS. GENERATED by bin/pack-macos.mjs - edit skills/ and re-run that instead.
#
# The Windows installer next to it needs bash for mkdir and node for cp, because
# the Hermes profile directory there sits behind a junction that fails cp with a
# spurious EEXIST. None of that applies here, so this is plain cp.
#
#   bash install.sh                 # into every profile found
#   bash install.sh coding-app      # or name them
#
# HERMES_HOME or GB_RUN_PROFILES_DIR override where profiles are looked for.
set -uo pipefail
HERE="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"

# ~/.hermes/profiles is what hermes_cli resolves to in a standard install
# (hermes_cli/profiles.py -> get_default_hermes_root, and completion.py hardcodes
# "$HOME/.hermes/profiles"). HERMES_HOME wins when the install is non-standard.
PROFILES="\${GB_RUN_PROFILES_DIR:-\${HERMES_HOME:-$HOME/.hermes}/profiles}"

if [ ! -d "$PROFILES" ]; then
  echo "FAILED: no Hermes profiles directory at $PROFILES" >&2
  echo "  If Hermes is installed somewhere else, set one of these and re-run:" >&2
  echo "    HERMES_HOME=/path/to/hermes bash install.sh" >&2
  echo "    GB_RUN_PROFILES_DIR=/path/to/profiles bash install.sh" >&2
  echo "  Do not guess - 'hermes profile list' will tell you." >&2
  exit 1
fi

TARGETS=("$@")
if [ \${#TARGETS[@]} -eq 0 ]; then
  while IFS= read -r d; do TARGETS+=("$(basename "$d")"); done \\
    < <(find "$PROFILES" -mindepth 1 -maxdepth 1 -type d)
fi
if [ \${#TARGETS[@]} -eq 0 ]; then
  echo "FAILED: $PROFILES exists but contains no profiles." >&2
  exit 1
fi

STAMP=$(date +%Y-%m-%dT%H-%M-%S)
installed=0
failed=0

for prof in "\${TARGETS[@]}"; do
  dest="$PROFILES/$prof/skills"
  if [ ! -d "$dest" ]; then
    echo "  skipped $prof - no skills directory at $dest" >&2
    continue
  fi
  for s in ${SKILLS.join(' ')}; do
    src="$HERE/skills/$s"
    dst="$dest/$s"
    if [ ! -d "$src" ]; then
      echo "  FAILED missing source: $src" >&2
      failed=$((failed+1))
      continue
    fi
    # Back up outside the profile, never inside it: a half-replaced bundle whose
    # SKILL.md is missing is worse than no bundle at all.
    if [ -d "$dst" ] && [ -n "$(ls -A "$dst" 2>/dev/null)" ]; then
      bk="$HERE/backups/$prof/$s-$STAMP"
      if ! mkdir -p "$bk" || ! cp -R "$dst/." "$bk/"; then
        echo "  FAILED to back up $prof/$s; installation skipped" >&2
        failed=$((failed+1))
        continue
      fi
      echo "  backed up $prof/$s -> $bk/"
    fi
    if mkdir -p "$dst" && cp -R "$src/." "$dst/"; then
      echo "  installed $prof/$s"
      installed=$((installed+1))
    else
      echo "  FAILED to install $prof/$s" >&2
      failed=$((failed+1))
    fi
  done
done

echo
echo "$installed skill bundle(s) installed."
if [ "$failed" -ne 0 ]; then echo "$failed skill bundle(s) failed." >&2; fi
echo "Engine (shared, not copied): ${ENGINE_ROOT}/bin"
echo "Verify: node \\"${ENGINE_ROOT}/tests/run.mjs\\""

[ "$failed" -eq 0 ]
`;
}

function readme() {
  return `# gb-run on macOS

GENERATED by \`bin/pack-macos.mjs\`. Do not edit anything here by hand - edit
\`skills/\` in the source tree and re-run the packer. \`node bin/pack-macos.mjs --check\`
fails if this directory has fallen behind, so a release can gate on it.

This is **only the skill prose**. The engine is not forked: \`bin/\` and
\`templates/\` in this same repository run on macOS unchanged, because every
Windows workaround in them is gated on \`process.platform\` and the one path that
was not configurable now is (\`REPO_LEGO_RUNS\`).

## Pick your host

\`\`\`
claude-code/    for Claude Code. Installs into ~/.claude/skills/
hermes/         for a Hermes profile. Installs into ~/.hermes/profiles/<p>/skills/
\`\`\`

Same rewritten prose in both; only the wrapper differs. Claude Code skills carry
\`name\` and \`description\` only, so the \`version\`, \`author\`, \`license\`,
\`platforms\` and \`metadata.hermes\` keys are stripped there - they address a host
that is not present. Install one, or both if you run both.

## What changed from the Windows bundle

| | Windows | here |
|---|---|---|
| engine root in commands | \`A:/Hermes/repo-lego\` | \`${ENGINE_ROOT}\` |
| default output root | the vault \`Runs/\` | \`${RUNS_ROOT}\` |
| \`fill-labels\` backend | \`freellmapi\` (local proxy on :3001) | \`hermes\` (the agent labels) |
| opensrc cache | junctioned to another drive, exit 4 if missing | \`~/.opensrc\`, unguarded |
| dropped files | - | the junction, toolchain and dep-check scripts, all Windows-only |

## Setup, on a clean machine

**1. Prerequisites.** Node 20 or newer, \`git\`, and the GitHub CLI signed in.

\`\`\`bash
brew install node gh
gh auth login
npm i -g @sentropic/graphify opensrc
\`\`\`

\`graphify\` must be **\`@sentropic/graphify\`** (scoped). The bare \`graphify\` on
npm is an unrelated 2015 jQuery library, and installing it is the single most
common setup failure.

**2. Clone the engine to the path the prose expects.**

\`\`\`bash
git clone https://github.com/AlbertHakobyan070/untangle.git ${ENGINE_ROOT}
\`\`\`
${CLONE_REF === 'main' ? '' : `
\`main\` in that repository trails the working branches, so check out the ref
this bundle was built from. Once it has been merged you can skip this step.

\`\`\`bash
git -C ${ENGINE_ROOT} checkout ${CLONE_REF}
\`\`\`
`}
If you clone somewhere else, re-run the packer with \`--engine-root\` so the
commands in the skills point at the real location.

**3. Check the toolchain actually resolves.** If Anaconda is installed it ships
a \`graphify\` stub that shadows the Homebrew binary and fails with
\`unknown command\`; \`skills/understand-open-source/references/cross-host-quirks.md\`
has the one-line fix and three other Mac-only traps worth reading first.

\`\`\`bash
node --version && gh auth status && graphify --version && opensrc --help >/dev/null
\`\`\`

**4. Install the skills and verify the engine.** Claude Code:

\`\`\`bash
bash ${ENGINE_ROOT}/macos/claude-code/install.sh
node ${ENGINE_ROOT}/tests/run.mjs
\`\`\`

Or, for a Hermes profile:

\`\`\`bash
bash ${ENGINE_ROOT}/macos/hermes/install.sh
\`\`\`

All 15 suites should pass. They are deterministic and hermetic; the
\`repo-recon refs\` suite builds its own local Git fixture.

## Where output lands

\`${RUNS_ROOT}/<owner>_<repo>/\`, overridable per run with \`--out\` and globally
with \`REPO_LEGO_RUNS\`. Each run directory holds \`recon.json\`, \`architecture.json\`
for the next agent and \`architecture.html\` for you.

**Rendered pages are snapshots and never update themselves.** After pulling
engine changes, re-render an old run from its own \`architecture.json\` rather
than expecting the page to have moved on:

\`\`\`bash
node ${ENGINE_ROOT}/bin/render-lego.mjs <run>/architecture.json -o <run>/architecture.html
\`\`\`

## The cache grows and nothing prunes it

\`opensrc\` writes every repository it fetches into \`~/.opensrc\`, in full, and
ignores \`OPENSRC_CACHE_DIR\`. On Windows that is guarded because it would fill
the system drive; here it is your home directory and nothing is watching it.
\`du -sh ~/.opensrc\`.
`;
}
