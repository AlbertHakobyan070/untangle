#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const rendererPath = path.join(ROOT, 'bin', 'render-understanding.mjs');
const templatePath = path.join(ROOT, 'templates', 'understanding-app.html');
const inputPath = path.join(ROOT, 'skills', 'understand-open-source', 'examples', 'aiq-understanding.json');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-lego-understanding-'));
const outputPath = path.join(tmp, 'report.html');
let passed = 0;
const failures = [];

function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.message}`); }
}

const renderer = fs.readFileSync(rendererPath, 'utf8');
const template = fs.readFileSync(templatePath, 'utf8');
const run = spawnSync(process.execPath, [rendererPath, inputPath, '-o', outputPath], { encoding: 'utf8' });

check('renderer exits successfully', () => assert.equal(run.status, 0, run.stderr));
check('renderer reports the output path', () => assert.match(run.stdout, /report\.html/));
check('renderer no longer embeds a whole HTML document', () => assert.doesNotMatch(renderer, /<!doctype html>/i));
check('template is ASCII-only', () => assert.equal([...template].filter((c) => c.charCodeAt(0) > 127).length, 0));
check('template has no NUL bytes', () => assert.equal(Buffer.from(template).filter((b) => b === 0).length, 0));
check('template has each required token once', () => {
  for (const token of ['__TITLE__', '__REPORT__', '__STORE__']) {
    assert.equal(template.split(token).length - 1, 1, token);
  }
});

const scriptMatch = template.match(/<script>\n"use strict";\n([\s\S]*?)\n<\/script>/);
check('template contains the expected script block', () => assert.ok(scriptMatch));
check('theme script parses', () => new vm.Script(scriptMatch[1]));

if (run.status === 0) {
  const html = fs.readFileSync(outputPath, 'utf8');
  check('rendered page is self-contained', () => {
    assert.doesNotMatch(html, /<(?:link|script)[^>]+(?:src|href)=["']https?:/i);
  });
  check('rendered page has no unresolved token', () => assert.doesNotMatch(html, /__[A-Z][A-Z0-9_]*__/));
  check('all populated report sections are present', () => {
    for (let i = 1; i <= 7; i++) assert.match(html, new RegExp(`<h2>${i} \\/`));
    assert.doesNotMatch(html, /<h2>8 \/ Vault cross-references/);
  });
  check('real source excerpts stay escaped', () => assert.match(html, /&lt;|&gt;/));
  check('theme editor is rendered', () => {
    for (const id of ['t-theme', 'thememodal', 'presets', 'shapes', 'gradtoggle', 'vars', 'cp-wheel']) {
      assert.match(html, new RegExp(`id="${id}"`), id);
    }
  });
  check('requested dark themes ship in the report', () => {
    for (const name of ['Dracula', 'Material Mint', 'Midnight Sorbet']) assert.ok(html.includes(`'${name}'`), name);
  });
  check('generated script parses after token replacement', () => {
    const m = html.match(/<script>\n"use strict";\n([\s\S]*?)\n<\/script>/);
    assert.ok(m);
    new vm.Script(m[1]);
  });
  check('every getElementById literal exists', () => {
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    const used = [...html.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
    for (const id of used) assert.ok(ids.has(id), id);
  });
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`understanding: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL  ${failure}`);
process.exit(failures.length ? 1 : 0);
