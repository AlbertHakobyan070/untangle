#!/usr/bin/env node
/** WP15A contract, golden-ID, CLI, report, and RM001-RM020 mutation suite. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CONTRACT_VERSION,
  canonicalize,
  computeObservationId,
  computeContentId,
  computeReviewManifestId,
  computeCorpusId,
  computeReceiptDigest,
  digestCanonical,
  proposedAssertionDigest,
  invertCase,
  buildReport,
  validateArtifacts,
} from '../bin/validate-real-moves.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FIXTURES = path.join(HERE, 'fixtures', 'real-moves');
const TOOL = path.join(ROOT, 'bin', 'validate-real-moves.mjs');
const SCHEMA_FILE = path.join(ROOT, 'schema', 'real-move-corpus.v1alpha1.schema.json');
const FILES = {
  content: path.join(FIXTURES, 'development.v1alpha1.json'),
  review: path.join(FIXTURES, 'review-manifest.v1alpha1.json'),
  descriptor: path.join(FIXTURES, 'corpus-descriptor.v1alpha1.json'),
  receipt: path.join(FIXTURES, 'verification-receipts', 'synthetic.v1alpha1.json'),
};
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const pristine = () => ({
  content: read(FILES.content),
  review: read(FILES.review),
  descriptor: read(FILES.descriptor),
  receipts: [read(FILES.receipt)],
});
const clone = (value) => structuredClone(value);

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.stack || error.message}`); }
}

function rewriteStrings(value, replacements) {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      if (typeof value[index] === 'string' && replacements.has(value[index])) value[index] = replacements.get(value[index]);
      else rewriteStrings(value[index], replacements);
    }
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (typeof value[key] === 'string' && replacements.has(value[key])) value[key] = replacements.get(value[key]);
      else rewriteStrings(value[key], replacements);
    }
  }
}

/** Re-sign all canonical/support digests after a semantic mutant. */
function relink(bundle) {
  const observationIds = new Map();
  for (const observation of bundle.content.observations) {
    const old = observation.observation_id;
    const next = computeObservationId(observation);
    observation.observation_id = next;
    observationIds.set(old, next);
  }
  for (const document of [bundle.content, bundle.review, ...bundle.receipts]) rewriteStrings(document, observationIds);

  const receiptDigests = new Map();
  for (const receipt of bundle.receipts) {
    const old = receipt.receipt_digest;
    const next = computeReceiptDigest(receipt);
    receipt.receipt_digest = next;
    receiptDigests.set(old, next);
  }
  rewriteStrings(bundle.content, receiptDigests);

  const basisDigests = new Map();
  for (const item of bundle.content.cases) {
    const basis = item.evidence.assertion_basis;
    const old = basis.descriptor_digest;
    const next = digestCanonical(basis.descriptor);
    basis.descriptor_digest = next;
    basisDigests.set(old, next);
  }
  rewriteStrings(bundle.review, basisDigests);

  const reviewByCase = new Map(bundle.review.cases.map((item) => [item.case_id, item]));
  for (const item of bundle.content.cases) {
    const reviewCase = reviewByCase.get(item.case_id);
    if (reviewCase) reviewCase.proposed_assertion_digest = proposedAssertionDigest(item);
  }

  const oldContent = bundle.content.content_id;
  bundle.content.content_id = computeContentId(bundle.content);
  rewriteStrings(bundle.review, new Map([[oldContent, bundle.content.content_id]]));
  rewriteStrings(bundle.descriptor, new Map([[oldContent, bundle.content.content_id]]));

  const oldReview = bundle.review.review_manifest_id;
  bundle.review.review_manifest_id = computeReviewManifestId(bundle.review);
  rewriteStrings(bundle.descriptor, new Map([[oldReview, bundle.review.review_manifest_id]]));
  bundle.descriptor.corpus_id = computeCorpusId(bundle.descriptor);
  for (const receipt of bundle.receipts) receipt.receipt_digest = computeReceiptDigest(receipt);
  return bundle;
}

const validate = (bundle, stage = 'contract_fixture') => validateArtifacts(
  bundle.content, bundle.review, bundle.descriptor, { stage, receipts: bundle.receipts },
);
const invariantIds = (result) => new Set(result.errors.map((entry) => entry.invariant));

function realPilot() {
  const bundle = pristine();
  const oldRepositoryId = bundle.content.repositories[0].repository_id;
  const realRepositoryId = 'github:untangle-fixtures/real-move-pilot';
  rewriteStrings(bundle, new Map([[oldRepositoryId, realRepositoryId]]));
  const repository = bundle.content.repositories[0];
  const comparison = bundle.content.comparisons[0];
  repository.repository_id = realRepositoryId;
  repository.repository_family_id = 'family:untangle-fixtures/real-move-pilot';
  repository.provenance_kind = 'real';
  repository.canonical_url = 'https://github.com/untangle-fixtures/real-move-pilot';
  repository.licenses.base.commit_object = clone(comparison.base.commit_object);
  repository.licenses.head.commit_object = clone(comparison.head.commit_object);
  bundle.content.collection_stage = 'pilot';
  bundle.content.cases = [bundle.content.cases[0]];
  bundle.review.cases = [bundle.review.cases[0]];
  const caseRecord = bundle.content.cases[0];
  caseRecord.provenance_kind = 'real';
  caseRecord.verification_receipt_digest = bundle.receipts[0].receipt_digest;
  caseRecord.evidence.assertion_basis.descriptor.evidence_locator.kind = 'commit_message_digest';
  bundle.receipts[0].provenance_kind = 'real';
  bundle.receipts[0].network_used = true;
  return relink(bundle);
}

function ambiguousRealPilot() {
  const bundle = realPilot();
  const caseRecord = bundle.content.cases[0];
  caseRecord.mappings = [];
  caseRecord.proposed_assertion = { kind: 'unresolved' };
  const reviewCase = bundle.review.cases[0];
  reviewCase.final_adjudication.status = 'ambiguous';
  delete reviewCase.final_adjudication.relation;
  reviewCase.final_adjudication.mappings = [];
  for (const reviewer of reviewCase.reviewers) reviewer.verdict = 'ambiguous';
  return relink(bundle);
}

// ── Parse, schema envelope, pristine fixture, and exact ID goldens ──────────
const schema = read(SCHEMA_FILE);
const base = pristine();
const clean = validate(base);

check('Draft 2020-12 schema and every artifact parse', () => {
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.$id, 'https://untangle.invalid/schema/real-move-corpus.v1alpha1.schema.json');
  assert.equal(schema.oneOf.length, 4);
  assert.equal(schema.$defs.developmentContent.additionalProperties, false);
  assert.equal(schema.$defs.reviewManifest.additionalProperties, false);
  assert.equal(schema.$defs.corpusDescriptor.additionalProperties, false);
  assert.equal(schema.$defs.verificationReceipt.additionalProperties, false);
  for (const value of Object.values(base)) assert.ok(value);
});
check('the pristine synthetic contract fixture validates', () => assert.deepEqual(clean.errors, []));
check('all declared canonical IDs recompute exactly', () => {
  for (const observation of base.content.observations) assert.equal(computeObservationId(observation), observation.observation_id);
  assert.equal(computeContentId(base.content), base.content.content_id);
  assert.equal(computeReviewManifestId(base.review), base.review.review_manifest_id);
  assert.equal(computeCorpusId(base.descriptor), base.descriptor.corpus_id);
  assert.equal(computeReceiptDigest(base.receipts[0]), base.receipts[0].receipt_digest);
});
check('golden observation IDs pin the domain and exact preimage', () => assert.deepEqual(
  base.content.observations.map((item) => item.observation_id),
  [
    'sha256:ecd64c97d21652c7325c6beb4ecd4ad89540dd3a1bd23d9e1cdda723b034fa30',
    'sha256:ec826c755033a23bde145725ba0561e8c83fd5ce9048b2126f471168b8bfeb69',
    'sha256:bef4308c2b37799c7242e882029a032d35da6c13f653418a832d214c4a4f65eb',
    'sha256:249898df4c540898cdb4727a91843e625dc919fd1322d93fe49ff6af00cd0029',
  ],
));
check('golden content-review-corpus chain is pinned', () => assert.deepEqual(
  [base.content.content_id, base.review.review_manifest_id, base.descriptor.corpus_id],
  [
    'sha256:1f9aed8ca6a61030c7887602fb262b5ce8e380ba5ad671155f6a359327482951',
    'sha256:6ec3a4dd227f41d85ddd933334657af8b8c671521ad1e0a9b706460c7986d6c7',
    'sha256:21b28122c0b74a547c860a55ba1125f8fe41670217c06df989d43baaffb68be8',
  ],
));
check('JCS sorts keys and serializes JSON values deterministically', () => {
  assert.equal(canonicalize({ z: 0.002, a: [true, null, 'é'] }), '{"a":[true,null,"é"],"z":0.002}');
  assert.equal(canonicalize({ b: 1, a: 2 }), canonicalize({ a: 2, b: 1 }));
});
check('JCS rejects lone UTF-16 surrogates in values and keys', () => {
  assert.throws(() => canonicalize('\ud800'), /lone UTF-16 surrogate/);
  assert.throws(() => canonicalize({ ['bad\udfff']: true }), /lone UTF-16 surrogate/);
});
check('the executable schema rejects ID-consistent empty required collections', () => {
  const changed = pristine();
  changed.content.repositories = [];
  changed.content.comparisons = [];
  changed.content.observations = [];
  changed.content.cases = [];
  changed.review.cases = [];
  changed.receipts = [];
  relink(changed);
  const result = validate(changed);
  assert.equal(result.ok, false);
  assert.ok(invariantIds(result).has('RM001'), JSON.stringify(result.errors));
});
check('the executable schema rejects nested adjudication fields', () => {
  const changed = pristine();
  changed.review.cases[0].final_adjudication.relation.unreviewed_note = 'not semantic';
  relink(changed);
  const result = validate(changed);
  assert.equal(result.ok, false);
  assert.ok(invariantIds(result).has('RM001'));
  assert.ok(invariantIds(result).has('RM009'));
});
check('wrong structural types return stable schema errors rather than throwing', () => {
  const changed = pristine();
  changed.content.cases = {};
  const result = validate(changed);
  assert.equal(result.ok, false);
  assert.ok(invariantIds(result).has('RM001'));
});
check('schema array maxima are executable', () => {
  const changed = pristine();
  changed.content.cases[0].discovery.bias_tags = Array.from({ length: 65 }, (_, index) => `tag-${index}`);
  relink(changed);
  const result = validate(changed);
  assert.equal(result.ok, false);
  assert.ok(invariantIds(result).has('RM001'));
});
check('semantic strings reject bidi IDs and lone-surrogate symbol text without crashes', () => {
  for (const mutate of [
    (bundle) => { bundle.content.cases[0].case_id = 'case-\u202e001'; bundle.review.cases[0].case_id = 'case-\u202e001'; },
    (bundle) => { bundle.content.observations[0].identity_evidence_descriptor.symbol_kind = 'bad\ud800kind'; },
  ]) {
    const changed = pristine();
    mutate(changed);
    const result = validate(changed);
    assert.equal(result.ok, false);
    assert.ok(invariantIds(result).has('RM004'), JSON.stringify(result.errors));
  }
});
check('root annotations reject source, secret, and absolute-checkout shaped values', () => {
  for (const value of [['pass', 'word=do-not-store'].join(''), 'raw_source: const x = 1', '/Users/private/checkout/file.ts']) {
    const changed = pristine();
    changed.content.workflow_comment = value;
    const result = validate(changed);
    assert.equal(result.ok, false);
    assert.ok(invariantIds(result).has('RM019'), JSON.stringify(result.errors));
  }
});

// ── RM017 metamorphic identity propagation and symmetry goldens ────────────
check('root timestamp/display/workflow changes do not change content identity', () => {
  const changed = clone(base.content);
  changed.created_at = '2030-01-01T00:00:00Z';
  changed.display_alias = 'different display only';
  changed.workflow_comment = 'different workflow only';
  assert.equal(computeContentId(changed), base.content.content_id);
});
check('root timestamp/display/workflow changes do not change review identity', () => {
  const changed = clone(base.review);
  changed.created_at = '2030-01-01T00:00:00Z';
  changed.display_alias = 'different display only';
  changed.workflow_comment = 'different workflow only';
  assert.equal(computeReviewManifestId(changed), base.review.review_manifest_id);
});
check('semantic endpoint content changes content and observation/corpus propagation', () => {
  const changed = pristine();
  changed.content.observations[0].path = 'src/legacy/renamed-tool.ts';
  changed.content.observations[0].identity_evidence_descriptor.path = 'src/legacy/renamed-tool.ts';
  changed.content.cases[0].mappings[0].transformations.path_changed = true;
  changed.content.cases[0].reviewed_choice_set[0].source_observation_id = changed.content.observations[0].observation_id;
  changed.receipts[0].spans[0].path = 'src/legacy/renamed-tool.ts';
  const oldObservation = base.content.observations[0].observation_id;
  const oldCorpus = base.descriptor.corpus_id;
  relink(changed);
  assert.notEqual(changed.content.observations[0].observation_id, oldObservation);
  assert.notEqual(changed.content.content_id, base.content.content_id);
  assert.notEqual(changed.descriptor.corpus_id, oldCorpus);
});
check('a declaration line change changes observation ID but lines never enter identity evidence', () => {
  const observation = clone(base.content.observations[0]);
  observation.declaration.start_line++;
  observation.declaration.end_line++;
  assert.notEqual(computeObservationId(observation), base.content.observations[0].observation_id);
  assert.deepEqual(Object.keys(observation.identity_evidence_descriptor).sort(), ['language', 'path', 'qualified_name', 'symbol_kind']);
});
check('a review verdict changes review and corpus IDs', () => {
  const changed = pristine();
  changed.review.cases[2].reviewers[0].verdict = 'pending';
  changed.review.cases[2].reviewers[1].verdict = 'pending';
  changed.review.cases[2].final_adjudication.status = 'pending';
  relink(changed);
  assert.notEqual(changed.review.review_manifest_id, base.review.review_manifest_id);
  assert.notEqual(changed.descriptor.corpus_id, base.descriptor.corpus_id);
});
check('case inversion is symmetric and split/merge-aware without changing booleans', () => {
  const item = clone(base.content.cases[0]);
  assert.deepEqual(invertCase(invertCase(item)), item);
  const split = clone(item);
  split.proposed_assertion.relation.kind = 'split';
  assert.equal(invertCase(split).proposed_assertion.relation.kind, 'merge');
  assert.deepEqual(invertCase(split).mappings[0].transformations, split.mappings[0].transformations);
});
check('one inversion swaps choice and complete evidence bindings for every relation shape', () => {
  for (const kind of ['rename', 'move', 'move_and_edit', 'split', 'merge']) {
    const item = clone(base.content.cases[0]);
    item.proposed_assertion.relation.kind = kind;
    const inverted = invertCase(item);
    assert.deepEqual(inverted.reviewed_choice_set, item.reviewed_choice_set.map((choice) => ({
      source_observation_id: choice.target_observation_id,
      target_observation_id: choice.source_observation_id,
    })));
    const descriptor = inverted.evidence.assertion_basis.descriptor;
    assert.deepEqual(descriptor.source_observation_ids, item.targets);
    assert.deepEqual(descriptor.target_observation_ids, item.sources);
    assert.deepEqual(descriptor.base_commit_object, item.evidence.assertion_basis.descriptor.head_commit_object);
    assert.deepEqual(descriptor.head_commit_object, item.evidence.assertion_basis.descriptor.base_commit_object);
    assert.equal(inverted.evidence.assertion_basis.descriptor_digest, digestCanonical(descriptor));
    assert.deepEqual(invertCase(inverted), item);
  }
});
check('fully re-signed head-to-base mappings are rejected', () => {
  const changed = pristine();
  const item = changed.content.cases[0];
  [item.sources, item.targets] = [item.targets, item.sources];
  item.mappings = item.mappings.map((mapping) => ({ ...mapping, source_observation_id: mapping.target_observation_id, target_observation_id: mapping.source_observation_id }));
  item.reviewed_choice_set = item.reviewed_choice_set.map((choice) => ({ source_observation_id: choice.target_observation_id, target_observation_id: choice.source_observation_id }));
  [item.evidence.assertion_basis.descriptor.source_observation_ids, item.evidence.assertion_basis.descriptor.target_observation_ids]
    = [item.evidence.assertion_basis.descriptor.target_observation_ids, item.evidence.assertion_basis.descriptor.source_observation_ids];
  const reviewCase = changed.review.cases[0];
  [reviewCase.source_observation_ids, reviewCase.target_observation_ids] = [reviewCase.target_observation_ids, reviewCase.source_observation_ids];
  reviewCase.final_adjudication.mappings = clone(item.mappings);
  reviewCase.final_adjudication.reviewed_choice_set = clone(item.reviewed_choice_set);
  for (const reviewer of reviewCase.reviewers) [reviewer.source_observation_ids, reviewer.target_observation_ids] = [reviewer.target_observation_ids, reviewer.source_observation_ids];
  relink(changed);
  const result = validate(changed);
  assert.equal(result.ok, false);
  assert.ok(invariantIds(result).has('RM010'), JSON.stringify(result.errors));
});

// ── Reporter and offline CLI contract ──────────────────────────────────────
check('report contains required axes and synthetic data counts toward no real quota', () => {
  const report = clean.report;
  assert.equal(report.counts.cases, 3);
  assert.deepEqual(report.counts.adjudication, [
    { value: 'ambiguous', count: 1 },
    { value: 'confirmed', count: 1 },
    { value: 'rejected', count: 1 },
  ]);
  assert.equal(report.eligibility.stage_quota.applicable, false);
  assert.equal(report.eligibility.stage_quota.eligible_positive_count, 0);
  assert.equal(report.eligibility.stage_quota.eligible_control_count, 0);
  assert.equal(report.eligibility.stage_quota.unresolved_or_nary_count, 0);
  assert.equal(report.completeness.forge_complete_comparisons, 1);
  assert.equal(report.completeness.local_changed_set_complete_comparisons, 1);
  assert.equal(report.completeness.label_complete_comparisons, 1);
});
check('report emits no matcher metric or renderer claim', () => {
  assert.doesNotMatch(JSON.stringify(clean.report), /precision|recall|confidence|threshold|score|renderer/i);
});
check('a fully bound real pilot case validates and is eligible exactly once', () => {
  const bundle = realPilot();
  const result = validate(bundle, 'pilot');
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.report.eligibility.stage_quota.eligible_positive_count, 1);
  assert.equal(result.report.eligibility.stage_quota.family_count, 1);
});
check('every valid retained real receipt consumes pilot resources and real orphan receipts are rejected', () => {
  const bundle = realPilot();
  const orphan = clone(bundle.receipts[0]);
  orphan.resources.fetched_object_bytes = 600 * 1024 * 1024;
  orphan.receipt_digest = computeReceiptDigest(orphan);
  bundle.receipts.push(orphan);
  const result = validate(bundle, 'pilot');
  assert.equal(result.ok, false);
  assert.ok(invariantIds(result).has('RM014'), JSON.stringify(result.errors));
  assert.ok(invariantIds(result).has('RM016'), JSON.stringify(result.errors));
  assert.equal(result.report.eligibility.stage_quota.aggregate_fetched_object_bytes, 600 * 1024 * 1024);
});
check('unresolved quota rows require the same license/signature/review/receipt eligibility', () => {
  const eligible = ambiguousRealPilot();
  const eligibleResult = validate(eligible, 'pilot');
  assert.equal(eligibleResult.ok, true, JSON.stringify(eligibleResult.errors));
  assert.equal(eligibleResult.report.eligibility.stage_quota.unresolved_or_nary_count, 1);

  const ineligible = ambiguousRealPilot();
  for (const record of [ineligible.content.repositories[0].licenses.base, ineligible.content.repositories[0].licenses.head]) {
    record.state = 'unknown';
    record.spdx_expression = null;
    record.license_file_path = null;
    record.blob_object = null;
    record.review_record_digest = null;
  }
  relink(ineligible);
  const ineligibleResult = validate(ineligible, 'pilot');
  assert.equal(ineligibleResult.ok, true, JSON.stringify(ineligibleResult.errors));
  assert.equal(ineligibleResult.report.eligibility.stage_quota.unresolved_or_nary_count, 0);
});
check('unresolved final mappings cannot inject fake observation cross-references', () => {
  const fakeMapping = {
    source_observation_id: `sha256:${'a'.repeat(64)}`,
    target_observation_id: `sha256:${'b'.repeat(64)}`,
    transformations: { path_changed: true, name_changed: false, signature_changed: false, declaration_changed: false },
  };
  const finalOnly = pristine();
  finalOnly.review.cases[2].final_adjudication.mappings = [fakeMapping];
  relink(finalOnly);
  const finalResult = validate(finalOnly);
  assert.equal(finalResult.ok, false);
  assert.ok(invariantIds(finalResult).has('RM012'), JSON.stringify(finalResult.errors));

  const contentAndFinal = pristine();
  contentAndFinal.content.cases[2].mappings = [fakeMapping];
  contentAndFinal.review.cases[2].final_adjudication.mappings = [clone(fakeMapping)];
  relink(contentAndFinal);
  const crossReferenceResult = validate(contentAndFinal);
  assert.equal(crossReferenceResult.ok, false);
  assert.ok(invariantIds(crossReferenceResult).has('RM020'), JSON.stringify(crossReferenceResult.errors));
});
check('comparison enumerator id/version binds the top policy and counts cover retained endpoints', () => {
  const versionMismatch = pristine();
  versionMismatch.content.comparisons[0].eligibility_enumerator.version = '2';
  relink(versionMismatch);
  const versionResult = validate(versionMismatch);
  assert.equal(versionResult.ok, false);
  assert.ok(invariantIds(versionResult).has('RM014'), JSON.stringify(versionResult.errors));

  const undercount = pristine();
  undercount.content.comparisons[0].eligibility_enumerator.base_count = 1;
  relink(undercount);
  const countResult = validate(undercount);
  assert.equal(countResult.ok, false);
  assert.ok(invariantIds(countResult).has('RM014'), JSON.stringify(countResult.errors));
});
check('review decision-record IDs are unique across the entire corpus', () => {
  const bundle = pristine();
  bundle.review.cases[1].reviewers[0].decision_record_id = bundle.review.cases[0].reviewers[0].decision_record_id;
  relink(bundle);
  const result = validate(bundle);
  assert.equal(result.ok, false);
  assert.ok(invariantIds(result).has('RM012'), JSON.stringify(result.errors));
});
check('real provenance cannot be laundered through a synthetic repository or locator', () => {
  const repositoryLaunder = realPilot();
  repositoryLaunder.content.repositories[0].provenance_kind = 'synthetic';
  relink(repositoryLaunder);
  const repositoryResult = validate(repositoryLaunder, 'pilot');
  assert.equal(repositoryResult.ok, false);
  assert.ok(invariantIds(repositoryResult).has('RM015'));
  assert.equal(repositoryResult.report.eligibility.stage_quota.eligible_positive_count, 0);

  const evidenceLaunder = realPilot();
  evidenceLaunder.content.cases[0].evidence.assertion_basis.descriptor.evidence_locator.kind = 'synthetic_diff_digest';
  relink(evidenceLaunder);
  const evidenceResult = validate(evidenceLaunder, 'pilot');
  assert.equal(evidenceResult.ok, false);
  assert.ok(invariantIds(evidenceResult).has('RM011'));
  assert.equal(evidenceResult.report.eligibility.stage_quota.eligible_positive_count, 0);
});
check('schema-invalid or endpoint-incomplete real receipts never confer eligibility', () => {
  const mutants = [
    (bundle) => { bundle.receipts[0].network_used = 'true'; },
    (bundle) => { bundle.receipts[0].objects.blobs = []; bundle.receipts[0].spans = []; },
    (bundle) => {
      const omitted = bundle.content.cases[0].targets[0];
      const observation = bundle.content.observations.find((entry) => entry.observation_id === omitted);
      bundle.receipts[0].spans = bundle.receipts[0].spans.filter((entry) => entry.observation_id !== omitted);
      bundle.receipts[0].objects.blobs = bundle.receipts[0].objects.blobs.filter((entry) => canonicalize(entry) !== canonicalize(observation.blob_object));
    },
  ];
  for (const mutate of mutants) {
    const bundle = realPilot();
    mutate(bundle);
    relink(bundle);
    const result = validate(bundle, 'pilot');
    assert.equal(result.ok, false);
    assert.equal(result.report.eligibility.stage_quota.eligible_positive_count, 0, JSON.stringify(result.report));
  }
});
check('real license evidence binds every comparison endpoint and permits multiple repository ranges', () => {
  const bundle = realPilot();
  const repository = bundle.content.repositories[0];
  const second = clone(bundle.content.comparisons[0]);
  second.comparison_id = 'real-comparison-002';
  second.base.commit_object.value = '3'.repeat(64);
  second.base.tree_object.value = '4'.repeat(64);
  second.head.commit_object.value = '5'.repeat(64);
  second.head.tree_object.value = '6'.repeat(64);
  second.forge.comparison_url = `https://github.com/untangle-fixtures/real-move-pilot/compare/${second.base.commit_object.value}...${second.head.commit_object.value}`;
  const baseLicense = clone(repository.licenses.base);
  baseLicense.commit_object = clone(second.base.commit_object);
  baseLicense.blob_object.value = '7'.repeat(64);
  baseLicense.review_record_digest = `sha256:${'8'.repeat(64)}`;
  const headLicense = clone(repository.licenses.head);
  headLicense.commit_object = clone(second.head.commit_object);
  headLicense.blob_object.value = '9'.repeat(64);
  headLicense.review_record_digest = `sha256:${'a'.repeat(64)}`;
  repository.licenses.additional_refs = [baseLicense, headLicense];
  bundle.content.comparisons.push(second);
  relink(bundle);
  const accepted = validate(bundle, 'pilot');
  assert.equal(accepted.ok, true, JSON.stringify(accepted.errors));

  const reused = clone(bundle);
  delete reused.content.repositories[0].licenses.additional_refs;
  relink(reused);
  const rejected = validate(reused, 'pilot');
  assert.equal(rejected.ok, false);
  assert.ok(invariantIds(rejected).has('RM006'), JSON.stringify(rejected.errors));
});
check('pilot family cap uses every retained real family while synthetic unresolved rows count nowhere', () => {
  const repositories = Array.from({ length: 5 }, (_, index) => ({
    repository_id: `repo-${index}`,
    repository_family_id: `family-${index}`,
    provenance_kind: 'real',
    visibility: 'public',
    licenses: {},
  }));
  const comparisons = repositories.map((repository, index) => ({ comparison_id: `cmp-${index}`, repository_id: repository.repository_id }));
  const cases = comparisons.map((comparison, index) => ({ case_id: `case-${index}`, comparison_id: comparison.comparison_id, provenance_kind: 'real' }));
  cases.push({ case_id: 'synthetic-unresolved', comparison_id: 'cmp-0', provenance_kind: 'synthetic' });
  const report = buildReport(
    { collection_stage: 'pilot', repositories, comparisons, observations: [], cases },
    { cases: [{ case_id: 'synthetic-unresolved', final_adjudication: { status: 'ambiguous' } }] },
    [],
    new Set(cases.filter((entry) => entry.provenance_kind === 'real').map((entry) => entry.case_id)),
  );
  assert.equal(report.eligibility.stage_quota.family_count, 5);
  assert.equal(report.eligibility.stage_quota.unresolved_or_nary_count, 0);
  assert.equal(report.eligibility.stage_quota.met, false);
});
const run = (...args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: ROOT, encoding: 'utf8' });
check('CLI help is stable', () => {
  const result = run('--help');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /usage: node bin\/validate-real-moves\.mjs/);
});
check('CLI validates the fixture with default stage', () => {
  const result = run(FILES.content, FILES.review, FILES.descriptor);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /3 synthetic contract cases/);
});
check('CLI JSON report is parseable and metric-free', () => {
  const result = run(FILES.content, FILES.review, FILES.descriptor, '--stage', 'contract_fixture', '--report-json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.valid, true);
  assert.doesNotMatch(result.stdout, /precision|recall|confidence|threshold|score|renderer/i);
});
check('CLI refuses to promote the fixture to pilot', () => {
  const result = run(FILES.content, FILES.review, FILES.descriptor, '--stage', 'pilot');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^RM015 /m);
});
check('CLI malformed JSON failure is stable and does not echo input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'untangle-real-moves-'));
  const bad = path.join(dir, 'malformed.json');
  fs.writeFileSync(bad, '{"secret_marker":"DO_NOT_ECHO",');
  const result = run(bad, FILES.review, FILES.descriptor);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^INPUT_JSON /);
  assert.doesNotMatch(result.stderr, /DO_NOT_ECHO/);
});
check('CLI bounds hostile input files before parsing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'untangle-real-moves-limit-'));
  const huge = path.join(dir, 'huge.json');
  fs.writeFileSync(huge, '{}');
  fs.truncateSync(huge, 16 * 1024 * 1024 + 1);
  const result = run(huge, FILES.review, FILES.descriptor);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^INPUT_LIMIT huge\.json exceeds 16777216 bytes/m);
});
check('CLI reports missing content-case cross-references as RM errors, never INPUT_JSON', () => {
  const bundle = pristine();
  bundle.content.cases.shift();
  relink(bundle);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'untangle-real-moves-xref-'));
  const contentFile = path.join(dir, 'development.json');
  const reviewFile = path.join(dir, 'review.json');
  const descriptorFile = path.join(dir, 'descriptor.json');
  fs.writeFileSync(contentFile, JSON.stringify(bundle.content));
  fs.writeFileSync(reviewFile, JSON.stringify(bundle.review));
  fs.writeFileSync(descriptorFile, JSON.stringify(bundle.descriptor));
  const result = run(contentFile, reviewFile, descriptorFile, '--stage', 'contract_fixture');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^RM020 /m);
  assert.doesNotMatch(result.stderr, /^INPUT_JSON /m);
});
check('validator has no network or process-execution import', () => {
  const source = fs.readFileSync(TOOL, 'utf8');
  assert.doesNotMatch(source, /node:(?:http|https|net|tls|child_process)|\bfetch\s*\(/);
});
check('all fixture rows are explicitly synthetic and source-free', () => {
  assert.ok(base.content.repositories.every((item) => item.provenance_kind === 'synthetic' && item.repository_id.startsWith('synthetic:')));
  assert.ok(base.content.cases.every((item) => item.provenance_kind === 'synthetic' && !('verification_receipt_digest' in item)));
  const text = Object.values(FILES).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  assert.doesNotMatch(text, /raw_source|source_text|snippet|docstring|default_literal|\/Users\/|[A-Za-z]:\\/);
});

// ── Finite invariant mutant matrix: one named kill per RM001-RM020 ─────────
const mutations = [
  ['RM001', 'wrong-descriptor-schema-version', (bundle) => {
    bundle.descriptor.schema_version = 'untangle.real-move-corpus/v9';
    relink(bundle);
  }],
  ['RM002', 'corpus-id-domainless', (bundle) => {
    bundle.descriptor.corpus_id = digestCanonical({ not: 'the exact corpus preimage' });
  }],
  ['RM003', 'head-object-algorithm-mismatch', (bundle) => {
    bundle.content.comparisons[0].head.tree_object = { algorithm: 'sha1', value: 'd'.repeat(40) };
    bundle.receipts[0].objects.head.tree_object = { algorithm: 'sha1', value: 'd'.repeat(40) };
    relink(bundle);
  }],
  ['RM004', 'path-backslash', (bundle) => {
    bundle.content.observations[0].path = 'src\\legacy\\tool.ts';
    bundle.content.observations[0].identity_evidence_descriptor.path = 'src\\legacy\\tool.ts';
    bundle.receipts[0].spans[0].path = 'src\\legacy\\tool.ts';
    relink(bundle);
  }],
  ['RM005', 'repository-url-userinfo', (bundle) => {
    bundle.content.repositories[0].canonical_url = 'https://token@github.com/untangle-fixtures/synthetic-real-move';
    relink(bundle);
  }],
  ['RM006', 'unknown-license-carries-affirmative-evidence', (bundle) => {
    bundle.content.repositories[0].licenses.head.state = 'unknown';
    relink(bundle);
  }],
  ['RM007', 'line-smuggled-into-identity-evidence', (bundle) => {
    bundle.content.observations[0].identity_evidence_descriptor.start_line = 10;
    relink(bundle);
  }],
  ['RM008', 'unavailable-signature-retains-digest', (bundle) => {
    bundle.content.observations[0].signature.status = 'unavailable';
    bundle.content.observations[0].signature.ineligible_reason = 'parser_unsupported';
    relink(bundle);
  }],
  ['RM009', 'ambiguous-adjudication-retains-relation', (bundle) => {
    const item = bundle.review.cases[0];
    item.final_adjudication.status = 'ambiguous';
    item.reviewers[0].verdict = 'ambiguous';
    item.reviewers[1].verdict = 'ambiguous';
    relink(bundle);
  }],
  ['RM010', 'move-path-flag-false', (bundle) => {
    bundle.content.cases[0].mappings[0].transformations.path_changed = false;
    bundle.review.cases[0].final_adjudication.mappings[0].transformations.path_changed = false;
    relink(bundle);
  }],
  ['RM011', 'evidence-endpoint-binding-wrong', (bundle) => {
    const basis = bundle.content.cases[0].evidence.assertion_basis;
    basis.descriptor.target_observation_ids = [...basis.descriptor.source_observation_ids];
    relink(bundle);
  }],
  ['RM012', 'duplicate-reviewer', (bundle) => {
    bundle.review.cases[0].reviewers[1].reviewer_id = bundle.review.cases[0].reviewers[0].reviewer_id;
    relink(bundle);
  }],
  ['RM013', 'synthetic-claimed-closed-world', (bundle) => {
    bundle.content.comparisons[0].closed_world_evidence = true;
    relink(bundle);
  }],
  ['RM014', 'unknown-discovery-channel', (bundle) => {
    bundle.content.cases[0].discovery.channel = 'selected_after_reading_labels';
    relink(bundle);
  }],
  ['RM015', 'real-case-in-contract-fixture', (bundle) => {
    bundle.content.cases[0].provenance_kind = 'real';
    relink(bundle);
  }],
  ['RM016', 'receipt-span-not-verified', (bundle) => {
    bundle.receipts[0].spans[0].verified = false;
    relink(bundle);
  }],
  ['RM017', 'nested-operational-exclusion', (bundle) => {
    bundle.content.cases[0].display_alias = 'semantic data cannot hide here';
    relink(bundle);
  }],
  ['RM018', 'matcher-metric-injected', (bundle) => {
    bundle.content.precision = 1;
    relink(bundle);
  }],
  ['RM019', 'absolute-checkout-field', (bundle) => {
    bundle.content.observations[0].checkout_path = '/tmp/private-checkout';
    relink(bundle);
  }],
  ['RM020', 'duplicate-observation-id', (bundle) => {
    bundle.content.observations.push(clone(bundle.content.observations[0]));
    relink(bundle);
  }],
];

check('mutation matrix names every invariant exactly once', () => {
  assert.deepEqual(mutations.map(([id]) => id), Array.from({ length: 20 }, (_, index) => `RM${String(index + 1).padStart(3, '0')}`));
  assert.equal(new Set(mutations.map(([, name]) => name)).size, 20);
});
let killed = 0;
for (const [expected, name, mutate] of mutations) {
  const bundle = pristine();
  mutate(bundle);
  const result = validate(bundle);
  check(`${expected} kills ${name}`, () => {
    assert.equal(result.ok, false, `${name} survived`);
    assert.ok(invariantIds(result).has(expected), `${name}: got ${JSON.stringify(result.errors)}`);
    killed++;
  });
}
check('mutation matrix kill rate is 20/20 (100%)', () => assert.equal(killed, 20));

if (failures.length) {
  console.error(`${passed} passed, ${failures.length} failed`);
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log(`${passed} passed — RM001-RM020: ${killed}/20 killed (100%)`);
