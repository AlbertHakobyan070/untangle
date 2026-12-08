#!/usr/bin/env node
/**
 * The flow-data contract.
 *
 * A run of swadhinbiswas/opengrammar produced an architecture.json whose flows
 * used `label`/`description` and whose steps used `evidence` and carried no `n`
 * at all. Every layer accepted it. The page that came out looked like a
 * rendering regression and was reported as one — but the code was byte-identical
 * to the run it was being compared against. Two things had gone wrong quietly:
 *
 *   1. the flow list renders `f.title`, so every flow showed as a nameless row
 *      reading only "7 steps";
 *   2. the staged flow keys each draggable joint on `s.n`, so a whole flow's
 *      joints collapsed into focusPortOv["undefined"] — moving ONE joint
 *      re-routed every other wire on the stage.
 *
 * Neither symptom points at the JSON, which is why both halves are pinned here:
 * render-lego must refuse the data, and the stage must refuse to draw editing
 * controls it cannot tell apart.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { templateSource, buildModule, grabFn } from './_extract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const render = path.resolve(HERE, '../bin/render-lego.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-lego-flow-contract-'));

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.message}`); }
}

// ── fixtures ────────────────────────────────────────────────────────────────
/** A minimal map that is valid in every respect, as the baseline to break. */
function goodMap() {
  return {
    schema_version: '1.0',
    repo: { owner: 'acme', name: 'widget' },
    lanes: [{ id: 'client', title: 'Client' }, { id: 'api', title: 'Services' }],
    nodes: [
      { id: 'web', label: 'Web app', lane: 'client', kind: 'client', files: ['web/main.ts'] },
      { id: 'svc', label: 'Widget API', lane: 'api', kind: 'service', files: ['api/main.py'] },
    ],
    edges: [{ from: 'web', to: 'svc', kind: 'http' }],
    flows: [{
      id: 'place-order',
      title: 'Place an order',
      summary: 'The browser posts an order and the API writes it.',
      steps: [
        { n: 1, from: 'web', to: 'svc', title: 'Submit the order', detail: 'POST /orders with the cart.', kind: 'http', files: ['web/main.ts'] },
        { n: 2, from: 'svc', to: 'web', title: 'Return the receipt', detail: 'Responds with the order id.', kind: 'http', files: ['api/main.py'] },
      ],
    }],
  };
}

let caseNo = 0;
/** Render a map and report how the CLI answered. */
function renderMap(map) {
  const dir = path.join(tmp, 'case' + (++caseNo));
  fs.mkdirSync(dir, { recursive: true });
  const inPath = path.join(dir, 'architecture.json');
  const outPath = path.join(dir, 'architecture.html');
  fs.writeFileSync(inPath, JSON.stringify(map));
  const r = spawnSync(process.execPath, [render, inPath, '-o', outPath], { encoding: 'utf8' });
  return { status: r.status, stderr: r.stderr || '', wrote: fs.existsSync(outPath) };
}
/** Break the baseline map with `mutate`, and return the rejection. */
function reject(mutate) {
  const map = goodMap();
  mutate(map, map.flows[0], map.flows[0].steps[0]);
  return renderMap(map);
}

// ── the baseline must render, or every rejection below proves nothing ────────
const ok = renderMap(goodMap());
check('a well-formed map still renders', () => assert.equal(ok.status, 0, ok.stderr));
check('a well-formed map writes its page', () => assert.equal(ok.wrote, true));

// ── the exact shape that shipped broken ─────────────────────────────────────
const noN = reject((m, f) => f.steps.forEach((s) => { delete s.n; }));
check('steps with no n are rejected', () => assert.equal(noN.status, 3, noN.stderr));
check('steps with no n name the field', () => assert.match(noN.stderr, /no integer n/));
check('a rejected map writes no page', () => assert.equal(noN.wrote, false));

const dupN = reject((m, f) => { f.steps[1].n = 1; });
check('repeated step numbers are rejected', () => assert.equal(dupN.status, 3, dupN.stderr));
check('repeated step numbers are named', () => assert.match(dupN.stderr, /repeats step number 1/));

const noTitle = reject((m, f) => { delete f.title; });
check('a flow with no title is rejected', () => assert.equal(noTitle.status, 3, noTitle.stderr));
check('a flow with no title explains the symptom', () => assert.match(noTitle.stderr, /nameless row/));

const blankTitle = reject((m, f) => { f.title = '   '; });
check('a blank flow title is rejected', () => assert.equal(blankTitle.status, 3, blankTitle.stderr));

const selfLoop = reject((m, f, s) => { s.to = s.from; });
check('a self-loop step is rejected', () => assert.equal(selfLoop.status, 3, selfLoop.stderr));
check('a self-loop step says why it cannot be drawn', () => assert.match(selfLoop.stderr, /to itself/));

// ── the aliases an authoring agent actually reached for ─────────────────────
const flowLabel = reject((m, f) => { f.label = f.title; delete f.title; });
check('flow.label is rejected', () => assert.equal(flowLabel.status, 3, flowLabel.stderr));
check('flow.label points at title', () => assert.match(flowLabel.stderr, /uses "label" — the field is "title"/));

const flowDesc = reject((m, f) => { f.description = f.summary; delete f.summary; });
check('flow.description is rejected', () => assert.equal(flowDesc.status, 3, flowDesc.stderr));
check('flow.description points at summary', () => assert.match(flowDesc.stderr, /uses "description" — the field is "summary"/));

const stepEvidence = reject((m, f, s) => { s.evidence = s.files; delete s.files; });
check('step.evidence is rejected', () => assert.equal(stepEvidence.status, 3, stepEvidence.stderr));
check('step.evidence points at files', () => assert.match(stepEvidence.stderr, /uses "evidence" — the field is "files"/));

// ── the rest of the contract ────────────────────────────────────────────────
const dupLane = reject((m) => { m.lanes.push({ id: 'client', title: 'Client again' }); });
check('a duplicate lane id is rejected', () => assert.equal(dupLane.status, 3, dupLane.stderr));

const noFrom = reject((m, f, s) => { delete s.from; });
check('a step with no from is rejected', () => assert.equal(noFrom.status, 3, noFrom.stderr));

const unknownNode = reject((m, f, s) => { s.to = 'nope'; });
check('a step naming an unknown node is rejected', () => assert.equal(unknownNode.status, 3, unknownNode.stderr));

const noSteps = reject((m, f) => { f.steps = []; });
check('a flow with no steps is rejected', () => assert.equal(noSteps.status, 3, noSteps.stderr));

// ── and the stage's own refusal to draw joints it cannot tell apart ─────────
const src = templateSource();
const { jointKeyProblem } = buildModule(['jointKeyProblem'], { src });

// buildFocus touches the DOM, so it cannot be run here — but the guard is only
// worth anything if it is actually consulted, and consulted BEFORE the ranking
// and routing work. Testing jointKeyProblem alone would still pass with the
// call site deleted, which is precisely the mutation this pins.
const buildFocusSrc = grabFn(src, 'buildFocus');
check('buildFocus consults the joint guard', () => assert.match(buildFocusSrc, /jointKeyProblem\(/));
check('buildFocus bails out on the guard', () =>
  assert.match(buildFocusSrc, /jointKeyProblem\(f\);\s*\n\s*if\s*\(\s*\w+\s*\)\s*\{\s*showFocusEmpty\(\w+\);\s*return;/));
check('the guard runs before the flow is ranked', () =>
  assert.ok(buildFocusSrc.indexOf('jointKeyProblem(') < buildFocusSrc.indexOf('focusRanks('),
    'jointKeyProblem must be checked before focusRanks'));

check('a properly numbered flow stages', () =>
  assert.equal(jointKeyProblem({ steps: [{ n: 1, from: 'a', to: 'b' }, { n: 2, from: 'b', to: 'c' }] }), null));

const missing = jointKeyProblem({ steps: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }] });
check('unnumbered steps stop the stage', () => assert.ok(missing));
check('unnumbered steps say the joints would move together', () =>
  assert.match(missing, /2 of its 2 steps have no step number/));

const repeated = jointKeyProblem({ steps: [{ n: 1, from: 'a', to: 'b' }, { n: 1, from: 'b', to: 'c' }] });
check('repeated step numbers stop the stage', () => assert.ok(repeated));
check('repeated step numbers name the collision', () => assert.match(repeated, /step number 1 is used more than once/));

// A self-step is dropped before routing, so it must not be counted against the
// numbering — otherwise a map that render-lego passed could still fail here.
check('self-steps are not counted by the stage guard', () =>
  assert.equal(jointKeyProblem({ steps: [{ n: 1, from: 'a', to: 'b' }, { from: 'x', to: 'x' }] }), null));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`flow-contract: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL  ${failure}`);
process.exit(failures.length ? 1 : 0);
