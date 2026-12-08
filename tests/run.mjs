#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUITES = [
  'template.test.mjs',
  'animation.test.mjs',
  'highlighter.test.mjs',
  'focus-geometry.test.mjs',
  'flow-contract.test.mjs',
  'map-routing.test.mjs',
  'copyfiles.test.mjs',
  'installer.test.mjs',
  'scaffold.test.mjs',
  'repo-recon-ref.test.mjs',
  'diff-graphs.test.mjs',
  'wl-fingerprint.test.mjs',
  'project-diff.test.mjs',
  'real-moves.test.mjs',
  'understanding.test.mjs',
  'pipeline-tools.test.mjs',
  'skill.test.mjs'
];
let failed = 0;
for (const suite of SUITES) {
  const result = spawnSync(process.execPath, [path.join(HERE, suite)], { stdio: 'inherit' });
  if (result.status !== 0) failed++;
}
console.log(failed ? `\n${failed} of ${SUITES.length} suites FAILED` : `\nall ${SUITES.length} suites passed`);
process.exit(failed ? 1 : 0);
