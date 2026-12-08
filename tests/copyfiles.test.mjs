#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tool = path.resolve(HERE, '../bin/_copyfiles.mjs');
const faultHook = path.join(HERE, 'fixtures/copyfiles-faults.cjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-lego-copyfiles-'));
const src = path.join(tmp, 'src');
const dst = path.join(tmp, 'dst');
fs.mkdirSync(path.join(src, 'nested'), { recursive: true });
fs.mkdirSync(path.join(dst, 'nested', 'empty-after-prune'), { recursive: true });
fs.writeFileSync(path.join(src, 'keep.txt'), 'new');
fs.writeFileSync(path.join(src, 'nested', 'keep.txt'), 'nested');
fs.writeFileSync(path.join(dst, 'keep.txt'), 'old');
fs.writeFileSync(path.join(dst, 'stale.txt'), 'stale');
fs.writeFileSync(path.join(dst, 'nested', 'stale.txt'), 'stale');

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.message}`); }
}

const first = spawnSync(process.execPath, [tool, src, dst], { encoding: 'utf8' });
check('first mirror exits successfully', () => assert.equal(first.status, 0, first.stderr));
check('first mirror reports copied and pruned files', () => assert.match(first.stdout, /2 \(pruned 2\)/));
check('existing destination is overwritten', () => assert.equal(fs.readFileSync(path.join(dst, 'keep.txt'), 'utf8'), 'new'));
check('nested source file is copied', () => assert.equal(fs.readFileSync(path.join(dst, 'nested', 'keep.txt'), 'utf8'), 'nested'));
check('stale root file is removed', () => assert.equal(fs.existsSync(path.join(dst, 'stale.txt')), false));
check('stale nested file is removed', () => assert.equal(fs.existsSync(path.join(dst, 'nested', 'stale.txt')), false));
check('destination directory structure is preserved for the next install', () => assert.equal(fs.existsSync(path.join(dst, 'nested', 'empty-after-prune')), true));

const second = spawnSync(process.execPath, [tool, src, dst], { encoding: 'utf8' });
check('second mirror exits successfully', () => assert.equal(second.status, 0, second.stderr));
check('second mirror is idempotent', () => assert.equal(second.stdout.trim(), '2'));

const missingSrc = path.join(tmp, 'missing-src');
const missingDst = path.join(tmp, 'missing-dst');
fs.mkdirSync(path.join(missingSrc, 'nested'), { recursive: true });
fs.mkdirSync(missingDst);
fs.writeFileSync(path.join(missingSrc, 'root.txt'), 'root');
fs.writeFileSync(path.join(missingSrc, 'nested', 'child.txt'), 'child');
const missing = spawnSync(process.execPath, [tool, missingSrc, missingDst], { encoding: 'utf8' });
check('missing destination directory fails the mirror', () => assert.equal(missing.status, 1));
check('missing destination directory is diagnosed', () => assert.match(missing.stderr, /missing dir for .*child\.txt/));
check('directory preflight prevents a partial copy', () => assert.equal(fs.existsSync(path.join(missingDst, 'root.txt')), false));

const pruneSrc = path.join(tmp, 'prune-src');
const pruneDst = path.join(tmp, 'prune-dst');
fs.mkdirSync(pruneSrc);
fs.mkdirSync(pruneDst);
fs.writeFileSync(path.join(pruneSrc, 'keep.txt'), 'keep');
fs.writeFileSync(path.join(pruneDst, 'stale.txt'), 'stale');
const pruneFailure = spawnSync(
  process.execPath,
  ['--require', faultHook, tool, pruneSrc, pruneDst],
  {
    encoding: 'utf8',
    env: { ...process.env, COPYFILES_TEST_FAIL_UNLINK: 'stale.txt' }
  }
);
check('prune failure fails the mirror', () => assert.equal(pruneFailure.status, 1));
check('prune failure is diagnosed', () => assert.match(pruneFailure.stderr, /could not prune stale\.txt: injected unlink failure/));
check('failed prune does not print a success count', () => assert.equal(pruneFailure.stdout, ''));
check('failed prune leaves the unpruned file in place', () => assert.equal(fs.existsSync(path.join(pruneDst, 'stale.txt')), true));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`copyfiles: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL  ${failure}`);
process.exit(failures.length ? 1 : 0);
