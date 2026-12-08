#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const installer = path.resolve(HERE, '../install.sh');
const faultHook = path.join(HERE, 'fixtures/copyfiles-faults.cjs');
const slash = value => value.replaceAll('\\', '/');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-run-installer-'));
const profiles = path.join(tmp, 'profiles');
const backups = path.join(tmp, 'backups');

function resolveBash() {
  if (process.env.GB_RUN_TEST_BASH) return process.env.GB_RUN_TEST_BASH;
  if (process.platform !== 'win32') return 'bash';
  const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
  if (git.status === 0) {
    const candidate = path.resolve(git.stdout.trim(), '../../..', 'bin/bash.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Git Bash not found; set GB_RUN_TEST_BASH to its bash executable');
}
const bash = resolveBash();

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.message}`); }
}

const partialDst = path.join(profiles, 'partial', 'skills', 'gb-run');
fs.mkdirSync(partialDst, { recursive: true });
fs.writeFileSync(path.join(partialDst, 'orphan.txt'), 'preserve me');

const {
  COPYFILES_TEST_FAIL_UNLINK: _ambientUnlinkFault,
  COPYFILES_TEST_FAIL_WRITE: _ambientWriteFault,
  NODE_OPTIONS: _ambientNodeOptions,
  ...cleanEnv
} = process.env;
const baseEnv = {
  ...cleanEnv,
  GB_RUN_PROFILES_DIR: slash(profiles),
  GB_RUN_BACKUPS_DIR: slash(backups)
};

const missingProfile = spawnSync(bash, [slash(installer), 'missing'], {
  encoding: 'utf8',
  env: baseEnv
});
check('missing profile makes the installer fail', () => assert.equal(missingProfile.status, 1));
check('missing profile is diagnosed', () => assert.match(missingProfile.stderr, /FAILED missing — no skills directory/));
check('missing profile is not counted as installed', () => assert.match(missingProfile.stdout, /0 skill bundle\(s\) installed\./));

const missingSourceRoot = path.join(tmp, 'missing-source-root');
const missingSourceInstaller = path.join(missingSourceRoot, 'install.sh');
fs.mkdirSync(missingSourceRoot);
fs.copyFileSync(installer, missingSourceInstaller);
fs.mkdirSync(path.join(profiles, 'missing-source', 'skills'), { recursive: true });
const missingSource = spawnSync(bash, [slash(missingSourceInstaller), 'missing-source'], {
  encoding: 'utf8',
  env: baseEnv
});
check('missing source makes the installer fail', () => assert.equal(missingSource.status, 1));
check('missing source is diagnosed', () => assert.match(missingSource.stderr, /FAILED missing source:/));
check('missing source is not counted as installed', () => assert.match(missingSource.stdout, /0 skill bundle\(s\) installed\./));
const partial = spawnSync(bash, [slash(installer), 'partial'], {
  encoding: 'utf8',
  env: baseEnv
});
check('installer succeeds for a partial target', () => assert.equal(partial.status, 0, partial.stderr));
check('partial target is reported as backed up', () => assert.match(partial.stdout, /backed up partial\/gb-run/));
check('partial target is reported as installed', () => assert.match(partial.stdout, /installed partial\/gb-run/));

const partialBackups = fs.existsSync(path.join(backups, 'partial'))
  ? fs.readdirSync(path.join(backups, 'partial'))
  : [];
check('partial target creates one backup', () => assert.equal(partialBackups.length, 1));
if (partialBackups.length === 1) {
  check('partial target file is preserved in its backup', () => {
    const saved = path.join(backups, 'partial', partialBackups[0], 'orphan.txt');
    assert.equal(fs.readFileSync(saved, 'utf8'), 'preserve me');
  });
}
check('successful mirror prunes the partial target file', () => assert.equal(fs.existsSync(path.join(partialDst, 'orphan.txt')), false));

const partialAgain = spawnSync(bash, [slash(installer), 'partial'], {
  encoding: 'utf8',
  env: baseEnv
});
check('immediate repeat install succeeds', () => assert.equal(partialAgain.status, 0, partialAgain.stderr));
const repeatedBackups = fs.readdirSync(path.join(backups, 'partial'));
check('immediate repeat install keeps a distinct backup', () => assert.equal(repeatedBackups.length, 2));

fs.mkdirSync(path.join(profiles, 'failing', 'skills'), { recursive: true });
const failedInstall = spawnSync(bash, [slash(installer), 'failing'], {
  encoding: 'utf8',
  env: {
    ...baseEnv,
    COPYFILES_TEST_FAIL_WRITE: 'SKILL.md',
    NODE_OPTIONS: `--require "${slash(faultHook)}"`
  }
});
check('copy failure makes the installer fail', () => assert.equal(failedInstall.status, 1));
check('copy failure is reported', () => assert.match(failedInstall.stderr, /FAILED to install failing\/gb-run/));
check('failed copy is not reported as installed', () => assert.doesNotMatch(failedInstall.stdout, /installed failing\/gb-run/));
check('failed copy is not included in the success count', () => assert.match(failedInstall.stdout, /0 skill bundle\(s\) installed\./));

const backupFailingDst = path.join(profiles, 'backup-failing', 'skills', 'gb-run');
fs.mkdirSync(backupFailingDst, { recursive: true });
fs.writeFileSync(path.join(backupFailingDst, 'orphan.txt'), 'do not change');
const failedBackup = spawnSync(bash, [slash(installer), 'backup-failing'], {
  encoding: 'utf8',
  env: {
    ...baseEnv,
    COPYFILES_TEST_FAIL_WRITE: 'orphan.txt',
    NODE_OPTIONS: `--require "${slash(faultHook)}"`
  }
});
check('backup copy failure makes the installer fail', () => assert.equal(failedBackup.status, 1));
check('backup copy failure is reported', () => assert.match(failedBackup.stderr, /FAILED to back up backup-failing\/gb-run; installation skipped/));
check('backup failure is not reported as installed', () => assert.doesNotMatch(failedBackup.stdout, /installed backup-failing\/gb-run/));
check('backup failure leaves the target untouched', () => {
  assert.equal(fs.readFileSync(path.join(backupFailingDst, 'orphan.txt'), 'utf8'), 'do not change');
  assert.equal(fs.existsSync(path.join(backupFailingDst, 'SKILL.md')), false);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`installer: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL  ${failure}`);
process.exit(failures.length ? 1 : 0);
