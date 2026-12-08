#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const skill = fs.readFileSync(path.join(ROOT, 'skills', 'gb-run', 'SKILL.md'), 'utf8');
const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'skills', 'gb-run', 'examples', 'aiq-architecture.json'), 'utf8'));
let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.message}`); }
}

check('frontmatter names gb-run', () => assert.match(skill, /^name: gb-run$/m));
check('frontmatter retains a version', () => assert.match(skill, /^version: \d+\.\d+\.\d+$/m));
check('command is renamed', () => assert.match(skill, /^\/gb-run <repo>$/m));
check('old product name is absent', () => assert.doesNotMatch(skill, /github-lego/i));
check('focus zoom and edit mode are documented', () => {
  assert.match(skill, /focus-stage wheel zoom/);
  assert.match(skill, /\*\*Edit mode\*\*/);
});
check('component staging is documented', () => assert.match(skill, /Stage neighbourhood/));
check('worked example carries source snippets', () => assert.ok(Object.keys(example.snippets || {}).length > 0));
check('worked example carries intel tones', () => assert.ok(example.edges.some((edge) => edge.tone)));

console.log(`skill: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL  ${failure}`);
process.exit(failures.length ? 1 : 0);
