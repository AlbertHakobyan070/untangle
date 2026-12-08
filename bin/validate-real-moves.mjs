#!/usr/bin/env node
/**
 * Validate the network-free WP15A real-move development-corpus contract.
 *
 * This is intentionally dependency-free. JSON Schema owns the portable shape;
 * this module owns cross-document references, canonical IDs, source-free safety,
 * adjudication semantics, stage rules, and the finite RM001-RM020 invariants.
 * It never fetches a repository and never evaluates a matcher.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const CONTRACT_VERSION = 'untangle.real-move-corpus/v1alpha1';
export const DOMAINS = Object.freeze({
  observation: 'untangle:real-move-observation:v1alpha1\n',
  content: 'untangle:real-move-content:v1alpha1\n',
  review: 'untangle:real-move-review-manifest:v1alpha1\n',
  corpus: 'untangle:real-move-corpus:v1alpha1\n',
});

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const HEX_OBJECT = Object.freeze({ sha1: /^[a-f0-9]{40}$/, sha256: /^[a-f0-9]{64}$/ });
const STAGES = new Set(['contract_fixture', 'pilot', 'development']);
const ADJUDICATIONS = new Set(['confirmed', 'rejected', 'ambiguous', 'disputed', 'pending']);
const RELATIONS = new Set(['rename', 'move', 'move_and_edit', 'split', 'merge']);
const CONTROLS = new Set(['delete_add', 'same_name_unrelated', 'rewritten_file_rename', 'generated_copy', 'other_not_same']);
const CHANNELS = new Set(['maintainer_statement', 'declaration_change', 'file_rename_evidence']);
const BASIS_KINDS = new Set(['immutable_maintainer_statement', 'double_reviewed_diff', 'single_reviewer_hypothesis']);
const SIGNATURE_REASONS = new Set(['parser_unsupported', 'ambiguous_declaration', 'signature_not_representable']);
const BIDI_OR_CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const SOURCE_KEYS = new Set([
  'raw', 'raw_source', 'source', 'source_text', 'snippet', 'body', 'docstring',
  'comment', 'rationale', 'default_literal', 'normalized_signature',
  'signature_text', 'analyzer_id', 'analyzer_native_id', 'checkout_path',
]);
const SECRET_KEYS = /(?:^|_)(?:secret|token|password|api_key|private_key|credential)(?:$|_)/i;
const METRIC_KEYS = new Set([
  'precision', 'recall', 'confidence', 'confidence_threshold', 'threshold',
  'score', 'matcher_metric', 'matcher_metrics', 'renderer_claim',
  'performance_claim',
]);
const OPERATIONAL_KEYS = new Set([
  'created_at', 'updated_at', 'display_alias', 'display_aliases',
  'workflow_comment', 'workflow_comments',
]);

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_RECEIPTS = 1024;
const MAX_RECEIPT_BYTES = 4 * 1024 * 1024;
const MAX_RECEIPT_TOTAL_BYTES = 64 * 1024 * 1024;
const SCHEMA = JSON.parse(fs.readFileSync(new URL('../schema/real-move-corpus.v1alpha1.schema.json', import.meta.url), 'utf8'));
const DLP_ANNOTATION_VALUE = /(?:\b(?:password|passwd|api[_ -]?key|private[_ -]?key|access[_ -]?token|bearer)\b\s*[:=]|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[opusr]_[A-Za-z0-9_]{12,}|(?:^|\s)(?:\/(?:Users|home|tmp|var|private|etc)\/|[A-Za-z]:[\\/])|\b(?:raw_source|source_text|snippet|docstring|default_literal)\b\s*[:=])/i;

const CONTENT_EXCLUDED = new Set([
  'content_id', 'created_at', 'updated_at', 'display_alias', 'display_aliases',
  'workflow_comment', 'workflow_comments', 'review_manifest_id',
  'review_manifest_ids', 'corpus_id',
]);
const REVIEW_EXCLUDED = new Set([
  'review_manifest_id', 'created_at', 'updated_at', 'display_alias',
  'display_aliases', 'workflow_comment', 'workflow_comments',
]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const asArray = (value) => Array.isArray(value) ? value : [];
const own = (value, key) => isObject(value) && Object.hasOwn(value, key);

function isUnicodeScalarString(value) {
  if (typeof value !== 'string') return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function assertCanonicalString(value) {
  if (!isUnicodeScalarString(value)) throw new TypeError('JCS rejects lone UTF-16 surrogates');
}

/** RFC 8785 / JCS serialization for JSON-parsed values. */
export function canonicalize(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') {
    assertCanonicalString(value);
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('JCS rejects non-finite numbers');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => {
      assertCanonicalString(key);
      return `${JSON.stringify(key)}:${canonicalize(value[key])}`;
    }).join(',')}}`;
  }
  throw new TypeError(`JCS cannot serialize ${typeof value}`);
}

function jsonEqual(left, right) {
  try { return canonicalize(left) === canonicalize(right); }
  catch { return false; }
}

function resolveSchemaRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  return ref.slice(2).split('/').reduce((value, segment) => value?.[segment.replace(/~1/g, '/').replace(/~0/g, '~')], SCHEMA);
}

function schemaTypeMatches(value, type) {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return isObject(value);
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === type;
}

/** Complete dependency-free evaluator for the JSON-Schema keywords used by this contract. */
function schemaViolations(value, schema, where, violations = []) {
  if (!isObject(schema)) return violations;
  if (schema.$ref) {
    const target = resolveSchemaRef(schema.$ref);
    if (!target) violations.push({ keyword: '$ref', where, message: `has unresolved schema reference ${schema.$ref}` });
    else schemaViolations(value, target, where, violations);
    return violations;
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((candidate) => schemaViolations(value, candidate, where, []).length === 0).length;
    if (matches !== 1) violations.push({ keyword: 'oneOf', where, message: 'does not match exactly one schema branch' });
    return violations;
  }
  if (own(schema, 'const') && !jsonEqual(value, schema.const)) violations.push({ keyword: 'const', where, message: 'does not equal the required constant' });
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => jsonEqual(value, candidate))) violations.push({ keyword: 'enum', where, message: 'is outside the allowed values' });
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => schemaTypeMatches(value, type))) {
      violations.push({ keyword: 'type', where, message: `must have type ${types.join('|')}` });
      return violations;
    }
  }
  if (isObject(value)) {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) violations.push({ keyword: 'required', where: `${where}.${key}`, message: 'is required' });
    if (schema.additionalProperties === false) {
      const allowed = new Set(Object.keys(schema.properties || {}));
      for (const key of Object.keys(value)) if (!allowed.has(key)) violations.push({ keyword: 'additionalProperties', where: `${where}.${key}`, message: 'is not allowed by the schema' });
    }
    for (const [key, childSchema] of Object.entries(schema.properties || {})) {
      if (Object.hasOwn(value, key)) schemaViolations(value[key], childSchema, `${where}.${key}`, violations);
    }
  }
  if (Array.isArray(value)) {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) violations.push({ keyword: 'minItems', where, message: `must contain at least ${schema.minItems} items` });
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) violations.push({ keyword: 'maxItems', where, message: `must contain at most ${schema.maxItems} items` });
    if (schema.uniqueItems === true) {
      const keys = value.map((entry) => canonicalize(entry));
      if (new Set(keys).size !== keys.length) violations.push({ keyword: 'uniqueItems', where, message: 'must not contain duplicate items' });
    }
    for (let index = 0; index < value.length; index++) {
      const childSchema = schema.prefixItems?.[index] || schema.items;
      if (childSchema) schemaViolations(value[index], childSchema, `${where}[${index}]`, violations);
    }
  }
  if (typeof value === 'string') {
    const length = [...value].length;
    if (Number.isInteger(schema.minLength) && length < schema.minLength) violations.push({ keyword: 'minLength', where, message: `must contain at least ${schema.minLength} characters` });
    if (Number.isInteger(schema.maxLength) && length > schema.maxLength) violations.push({ keyword: 'maxLength', where, message: `must contain at most ${schema.maxLength} characters` });
    if (typeof schema.pattern === 'string' && !(new RegExp(schema.pattern, 'u')).test(value)) violations.push({ keyword: 'pattern', where, message: 'does not match the schema pattern' });
    if (schema.format === 'date-time' && (!Number.isFinite(Date.parse(value)) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value))) violations.push({ keyword: 'format', where, message: 'is not an RFC 3339 date-time' });
    if (schema.format === 'uri') {
      try { new URL(value); } catch { violations.push({ keyword: 'format', where, message: 'is not an absolute URI' }); }
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) violations.push({ keyword: 'minimum', where, message: `must be at least ${schema.minimum}` });
    if (typeof schema.maximum === 'number' && value > schema.maximum) violations.push({ keyword: 'maximum', where, message: `must be at most ${schema.maximum}` });
  }
  return violations;
}

export const digestCanonical = (value) => `sha256:${createHash('sha256').update(canonicalize(value), 'utf8').digest('hex')}`;
const domainDigest = (domain, value) => `sha256:${createHash('sha256').update(domain, 'utf8').update(canonicalize(value), 'utf8').digest('hex')}`;

function stripKeys(value, excluded) {
  if (Array.isArray(value)) return value.map((item) => stripKeys(item, excluded));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value)
    .filter((key) => !excluded.has(key))
    .map((key) => [key, stripKeys(value[key], excluded)]));
}

export function observationPreimage(observation) {
  return {
    schema_version: observation?.schema_version ?? CONTRACT_VERSION,
    repository_id: observation?.repository_id,
    commit_object: observation?.commit_object,
    path: observation?.path,
    blob_object: observation?.blob_object,
    declaration: observation?.declaration,
  };
}

export const computeObservationId = (observation) => domainDigest(DOMAINS.observation, observationPreimage(observation));
export const computeContentId = (content) => domainDigest(DOMAINS.content, stripKeys(content, CONTENT_EXCLUDED));
export const computeReviewManifestId = (manifest) => domainDigest(DOMAINS.review, stripKeys(manifest, REVIEW_EXCLUDED));
export const computeCorpusId = (descriptor) => domainDigest(DOMAINS.corpus, {
  schema_version: descriptor?.schema_version,
  content_id: descriptor?.content_id,
  review_manifest_id: descriptor?.review_manifest_id,
  semantic_policy_versions: descriptor?.semantic_policy_versions,
  classification: descriptor?.classification,
});
export const computeReceiptDigest = (receipt) => digestCanonical(stripKeys(receipt, new Set([
  'receipt_digest', 'verified_at', 'workflow_comment', 'workflow_comments',
])));

export function proposedAssertionDigest(caseRecord) {
  return digestCanonical({ proposed_assertion: caseRecord?.proposed_assertion, mappings: caseRecord?.mappings });
}

function signatureComparable(signature) {
  if (!isObject(signature)) return null;
  if (signature.status !== 'present') return { status: signature.status };
  return {
    status: signature.status,
    normalizer_id: signature.normalizer_id,
    normalizer_version: signature.normalizer_version,
    normalized_signature_sha256: signature.normalized_signature_sha256,
  };
}

export function deriveTransformations(source, target) {
  return {
    path_changed: source?.path !== target?.path,
    name_changed: source?.identity_evidence_descriptor?.qualified_name !== target?.identity_evidence_descriptor?.qualified_name,
    signature_changed: canonicalize(signatureComparable(source?.signature)) !== canonicalize(signatureComparable(target?.signature)),
    declaration_changed: source?.declaration?.sha256 !== target?.declaration?.sha256,
  };
}

/** Fixture symmetry helper only; this does not mint a production C02 mapping. */
export function invertCase(caseRecord) {
  const copy = structuredClone(caseRecord);
  [copy.sources, copy.targets] = [copy.targets, copy.sources];
  copy.mappings = asArray(copy.mappings).map((mapping) => ({
    ...mapping,
    source_observation_id: mapping.target_observation_id,
    target_observation_id: mapping.source_observation_id,
  }));
  copy.reviewed_choice_set = asArray(copy.reviewed_choice_set).map((choice) => ({
    ...choice,
    source_observation_id: choice.target_observation_id,
    target_observation_id: choice.source_observation_id,
  }));
  const basis = copy.evidence?.assertion_basis;
  const descriptor = basis?.descriptor;
  if (isObject(descriptor)) {
    [descriptor.base_commit_object, descriptor.head_commit_object] = [descriptor.head_commit_object, descriptor.base_commit_object];
    [descriptor.source_observation_ids, descriptor.target_observation_ids] = [descriptor.target_observation_ids, descriptor.source_observation_ids];
    basis.descriptor_digest = digestCanonical(descriptor);
  }
  if (copy.proposed_assertion?.kind === 'relation') {
    if (copy.proposed_assertion.relation.kind === 'split') copy.proposed_assertion.relation.kind = 'merge';
    else if (copy.proposed_assertion.relation.kind === 'merge') copy.proposed_assertion.relation.kind = 'split';
  }
  return copy;
}

function stableHistogram(values) {
  const counts = new Map();
  for (const value of values) counts.set(String(value), (counts.get(String(value)) || 0) + 1);
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([value, count]) => ({ value, count }));
}

function stageEligibility(content, reviewByCase, observationsById, repositoriesById, receipts = [], eligibleCaseIds = null, validReceiptDigests = null) {
  const cases = asArray(content?.cases);
  const comparisons = asArray(content?.comparisons);
  const positive = [];
  const controls = [];
  const unresolvedOrNary = [];
  const positiveLanguages = new Set();
  const positiveChannels = new Set();
  const positiveFamilies = new Map();
  const retainedRealComparisons = comparisons.filter((comparison) => repositoriesById.get(comparison?.repository_id)?.provenance_kind === 'real');
  const retainedRealFamilies = new Set(retainedRealComparisons
    .map((comparison) => repositoriesById.get(comparison?.repository_id)?.repository_family_id)
    .filter(Boolean));
  let licenseEligible = 0;
  let reviewEligible = 0;
  let signatureEligible = 0;

  for (const item of cases) {
    const review = reviewByCase.get(item.case_id);
    const observations = [...asArray(item.sources), ...asArray(item.targets)].map((id) => observationsById.get(id)).filter(Boolean);
    const comparison = comparisons.find((entry) => entry.comparison_id === item.comparison_id);
    const repository = repositoriesById.get(comparison?.repository_id);
    const provenanceOk = item.provenance_kind === 'real'
      && repository?.provenance_kind === 'real'
      && repository?.visibility === 'public'
      && (eligibleCaseIds === null || eligibleCaseIds.has(item.case_id));
    const boundLicenses = comparison && repository ? licensesForComparison(repository, comparison) : { base: [], head: [] };
    const licenseOk = boundLicenses.base.length === 1 && boundLicenses.head.length === 1
      && boundLicenses.base[0].state === 'reviewed' && boundLicenses.head[0].state === 'reviewed';
    const reviewOk = asArray(review?.reviewers).length === 2
      && new Set(asArray(review?.reviewers).map((entry) => entry.reviewer_id)).size === 2
      && asArray(review?.reviewers).every((entry) => entry.conflict_declared === false);
    const signatureOk = observations.length > 0 && observations.every((entry) => entry.signature?.status === 'present');
    if (provenanceOk && licenseOk) licenseEligible++;
    if (provenanceOk && reviewOk) reviewEligible++;
    if (provenanceOk && signatureOk) signatureEligible++;
    const relation = review?.final_adjudication?.relation?.kind;
    const crossFile = asArray(item.mappings).every((mapping) => {
      const source = observationsById.get(mapping.source_observation_id);
      const target = observationsById.get(mapping.target_observation_id);
      return source && target && source.path !== target.path;
    });
    const eligiblePositive = provenanceOk
      && review?.final_adjudication?.status === 'confirmed'
      && ['move', 'move_and_edit'].includes(relation)
      && asArray(item.sources).length === 1 && asArray(item.targets).length === 1
      && crossFile && licenseOk && reviewOk && signatureOk
      && item.evidence?.assertion_basis?.kind !== 'single_reviewer_hypothesis';
    if (eligiblePositive) {
      positive.push(item);
      const family = repository?.repository_family_id;
      positiveFamilies.set(family, (positiveFamilies.get(family) || 0) + 1);
      for (const observation of observations) positiveLanguages.add(observation.identity_evidence_descriptor?.language);
      positiveChannels.add(item.discovery?.channel);
    }
    if (provenanceOk && review?.final_adjudication?.status === 'rejected'
        && licenseOk && reviewOk && signatureOk && comparison?.label_coverage?.status === 'complete'
        && item.evidence?.assertion_basis?.kind !== 'single_reviewer_hypothesis') controls.push(item);
    if (provenanceOk && licenseOk && reviewOk && signatureOk
        && item.evidence?.assertion_basis?.kind !== 'single_reviewer_hypothesis'
        && (['ambiguous', 'disputed'].includes(review?.final_adjudication?.status)
          || ['split', 'merge'].includes(relation))) unresolvedOrNary.push(item);
  }

  const realComparisons = new Set(retainedRealComparisons.map((item) => item.comparison_id));
  const positiveComparisons = new Set(positive.map((item) => item.comparison_id));
  const retainedRealComparisonIds = new Set(retainedRealComparisons.map((comparison) => comparison.comparison_id));
  const stageReceipts = receipts.filter((receipt) => receipt?.provenance_kind === 'real'
    && retainedRealComparisonIds.has(receipt?.comparison_id)
    && (validReceiptDigests === null || validReceiptDigests.has(receipt?.receipt_digest)));
  const aggregateFetchedObjectBytes = stageReceipts.reduce((sum, receipt) => sum
    + (receipt.resources?.fetched_pack_bytes || 0) + (receipt.resources?.fetched_object_bytes || 0), 0);
  const aggregateWallTimeSeconds = stageReceipts.reduce((sum, receipt) => sum + (receipt.resources?.wall_time_seconds || 0), 0);
  const stage = content?.collection_stage;
  const quota = {
    applicable: stage !== 'contract_fixture',
    met: false,
    eligible_positive_count: positive.length,
    eligible_control_count: controls.length,
    unresolved_or_nary_count: unresolvedOrNary.length,
    comparison_count: stage === 'development' ? positiveComparisons.size : realComparisons.size,
    family_count: stage === 'pilot' ? retainedRealFamilies.size : positiveFamilies.size,
    language_count: [...positiveLanguages].filter(Boolean).length,
    discovery_channel_count: [...positiveChannels].filter(Boolean).length,
    non_file_rename_positive_count: positive.filter((item) => item.discovery?.whole_file_rename === false).length,
    aggregate_fetched_object_bytes: aggregateFetchedObjectBytes,
    aggregate_wall_time_seconds: aggregateWallTimeSeconds,
  };
  if (stage === 'pilot') {
    quota.met = positive.length <= 5 && realComparisons.size <= 8 && retainedRealFamilies.size <= 4
      && aggregateFetchedObjectBytes <= 500 * 1024 * 1024 && aggregateWallTimeSeconds <= 120 * 60;
  } else if (stage === 'development') {
    const concentrationOk = positive.length > 0 && [...positiveFamilies.values()].every((count) => count / positive.length <= 0.25);
    quota.met = positive.length >= 20 && positiveComparisons.size >= 8 && positiveFamilies.size >= 5
      && quota.language_count >= 2 && quota.discovery_channel_count >= 3
      && quota.non_file_rename_positive_count >= 10 && controls.length >= 10
      && unresolvedOrNary.length >= 5 && concentrationOk;
  }
  return { quota, licenseEligible, reviewEligible, signatureEligible };
}

export function buildReport(content, review, receipts = [], eligibleCaseIds = null, validReceiptDigests = null) {
  const reviewByCase = new Map(asArray(review?.cases).map((entry) => [entry.case_id, entry]));
  const observationsById = new Map(asArray(content?.observations).map((entry) => [entry.observation_id, entry]));
  const repositoriesById = new Map(asArray(content?.repositories).map((entry) => [entry.repository_id, entry]));
  const eligibility = stageEligibility(content, reviewByCase, observationsById, repositoriesById, receipts, eligibleCaseIds, validReceiptDigests);
  const adjudications = asArray(review?.cases).map((entry) => entry.final_adjudication?.status).filter(Boolean);
  const relationKinds = asArray(review?.cases).map((entry) => entry.final_adjudication?.relation?.kind).filter(Boolean);
  const controlKinds = asArray(review?.cases).map((entry) => entry.final_adjudication?.control?.kind).filter(Boolean);
  const languages = asArray(content?.observations).map((entry) => entry.identity_evidence_descriptor?.language).filter(Boolean);
  const comparisonById = new Map(asArray(content?.comparisons).map((entry) => [entry.comparison_id, entry]));
  const families = asArray(content?.cases).map((entry) => {
    const comparison = comparisonById.get(entry.comparison_id);
    return repositoriesById.get(comparison?.repository_id)?.repository_family_id;
  }).filter(Boolean);
  const completeness = asArray(content?.comparisons);
  return {
    schema_version: 'untangle.real-move-validation-report/v1alpha1',
    valid: true,
    stage: content?.collection_stage,
    counts: {
      repositories: asArray(content?.repositories).length,
      repository_families: new Set(asArray(content?.repositories).map((entry) => entry.repository_family_id)).size,
      comparisons: asArray(content?.comparisons).length,
      observations: asArray(content?.observations).length,
      cases: asArray(content?.cases).length,
      cases_by_comparison: stableHistogram(asArray(content?.cases).map((entry) => entry.comparison_id)),
      provenance: stableHistogram(asArray(content?.cases).map((entry) => entry.provenance_kind)),
      adjudication: stableHistogram(adjudications),
      relations: stableHistogram(relationKinds),
      controls: stableHistogram(controlKinds),
      languages: stableHistogram(languages),
      families: stableHistogram(families),
      discovery_channels: stableHistogram(asArray(content?.cases).map((entry) => entry.discovery?.channel).filter(Boolean)),
      assertion_bases: stableHistogram(asArray(content?.cases).map((entry) => entry.evidence?.assertion_basis?.kind).filter(Boolean)),
    },
    eligibility: {
      license_eligible_cases: eligibility.licenseEligible,
      review_eligible_cases: eligibility.reviewEligible,
      signature_eligible_cases: eligibility.signatureEligible,
      stage_quota: eligibility.quota,
    },
    completeness: {
      forge_complete_comparisons: completeness.filter((entry) => entry.forge?.forge_compare_complete === true).length,
      local_changed_set_complete_comparisons: completeness.filter((entry) => entry.local_changed_set?.local_changed_set_complete === true).length,
      label_complete_comparisons: completeness.filter((entry) => entry.label_coverage?.status === 'complete').length,
    },
  };
}

function errorCollector() {
  const errors = [];
  const seen = new Set();
  return {
    fail(invariant, message) {
      const key = `${invariant}\u0000${message}`;
      if (!seen.has(key)) { seen.add(key); errors.push({ invariant, message }); }
    },
    errors,
  };
}

function keysOnly(value, allowed, where, fail, invariant = 'RM019') {
  if (!isObject(value)) return;
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail(invariant, `${where} has unknown field ${key}`);
}

function safeText(value, where, fail, invariant = 'RM004', max = 512) {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) {
    fail(invariant, `${where} must be a bounded non-empty string`); return false;
  }
  if (!isUnicodeScalarString(value)) {
    fail(invariant, `${where} contains a lone UTF-16 surrogate`); return false;
  }
  if (value !== value.normalize('NFC')) fail(invariant, `${where} is not NFC`);
  if (BIDI_OR_CONTROL.test(value)) fail(invariant, `${where} contains control or bidi characters`);
  return true;
}

function scanStringSafety(value, fail, where = '$') {
  if (typeof value === 'string') {
    if (!isUnicodeScalarString(value)) fail('RM004', `${where} contains a lone UTF-16 surrogate`);
    else {
      if (value !== value.normalize('NFC')) fail('RM004', `${where} is not NFC`);
      if (BIDI_OR_CONTROL.test(value)) fail('RM004', `${where} contains control or bidi characters`);
      if ([...value].length > 4096) fail('RM004', `${where} exceeds the global semantic-string bound`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => scanStringSafety(entry, fail, `${where}[${index}]`));
    return;
  }
  if (!isObject(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (!isUnicodeScalarString(key)) fail('RM004', `${where} has a key containing a lone UTF-16 surrogate`);
    else if (key !== key.normalize('NFC') || BIDI_OR_CONTROL.test(key)) fail('RM004', `${where} has a non-canonical key`);
    scanStringSafety(entry, fail, `${where}.${key}`);
  }
}

function validateOperationalAnnotations(document, where, fail) {
  for (const key of ['display_alias', 'workflow_comment']) {
    if (!own(document, key)) continue;
    const value = document[key];
    if (typeof value === 'string' && DLP_ANNOTATION_VALUE.test(value)) fail('RM019', `${where}.${key} contains source-, secret-, or checkout-shaped content`);
  }
}

function safePath(value, where, fail) {
  if (!safeText(value, where, fail, 'RM004', 512)) return false;
  if (value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)
      || value.endsWith('/') || value.includes('//')) fail('RM004', `${where} is not a canonical repository path`);
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) fail('RM004', `${where} escapes or aliases the repository`);
  return true;
}

function validateDigest(value, where, fail, invariant = 'RM002') {
  if (!DIGEST_RE.test(value || '')) fail(invariant, `${where} is not sha256:<64 lowercase hex>`);
}

function validateObjectId(value, where, fail, invariant = 'RM003') {
  keysOnly(value, new Set(['algorithm', 'value']), where, fail);
  if (!isObject(value) || !HEX_OBJECT[value.algorithm]?.test(value.value || '')) fail(invariant, `${where} has an invalid object algorithm/value`);
}

function validateGithubUrl(value, where, fail, { comparison } = {}) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parsed.username || parsed.password
        || parsed.search || parsed.hash || parsed.port) fail('RM005', `${where} is outside the immutable HTTPS GitHub allowlist`);
    if (comparison && !parsed.pathname.includes('/compare/')) fail('RM005', `${where} is not a comparison URL`);
  } catch {
    fail('RM005', `${where} is not a valid URL`);
  }
}

function indexUnique(items, key, where, fail) {
  const result = new Map();
  for (const item of items) {
    const value = item?.[key];
    if (typeof value !== 'string' || !value) fail('RM020', `${where} has a missing ${key}`);
    else if (result.has(value)) fail('RM020', `${where} duplicates ${key} ${value}`);
    else result.set(value, item);
  }
  return result;
}

function scanForbidden(value, fail, where = '$', parent = null) {
  if (Array.isArray(value)) return value.forEach((entry, index) => scanForbidden(entry, fail, `${where}[${index}]`, parent));
  if (!isObject(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (METRIC_KEYS.has(lower)) fail('RM018', `${where}.${key} is a prohibited matcher/renderer metric or claim`);
    if (SECRET_KEYS.test(lower) && !(lower === 'credential_helpers' && entry === false)) fail('RM019', `${where}.${key} is secret-shaped`);
    if (SOURCE_KEYS.has(lower)) fail('RM019', `${where}.${key} is source/analyzer/checkout-shaped`);
    if (OPERATIONAL_KEYS.has(lower) && parent !== null) fail('RM017', `${where}.${key} hides an excluded field below the document root`);
    scanForbidden(entry, fail, `${where}.${key}`, key);
  }
}

function validatePolicies(policies, fail, where = 'semantic_policy_versions') {
  keysOnly(policies, new Set([
    'corpus_policy', 'review_policy', 'path_policy', 'signature_policy',
    'relation_policy', 'completeness_policy', 'eligibility_enumerator',
  ]), where, fail);
  for (const key of ['corpus_policy', 'review_policy', 'path_policy', 'signature_policy', 'relation_policy', 'completeness_policy', 'eligibility_enumerator']) {
    safeText(policies?.[key], `${where}.${key}`, fail, 'RM001', 128);
  }
}

function validateLicense(record, where, objectAlgorithm, fail) {
  keysOnly(record, new Set(['commit_object', 'state', 'spdx_expression', 'license_file_path', 'blob_object', 'review_record_digest']), where, fail);
  if (own(record, 'commit_object')) {
    validateObjectId(record?.commit_object, `${where}.commit_object`, fail, 'RM006');
    if (record?.commit_object?.algorithm !== objectAlgorithm) fail('RM006', `${where}.commit_object algorithm differs from the comparison`);
  }
  if (!['detected', 'reviewed', 'unknown'].includes(record?.state)) fail('RM006', `${where}.state is invalid`);
  if (record?.state === 'unknown') {
    if (record.spdx_expression !== null || record.license_file_path !== null || record.blob_object !== null) fail('RM006', `${where} unknown state carries affirmative license evidence`);
  } else {
    safeText(record?.spdx_expression, `${where}.spdx_expression`, fail, 'RM006', 128);
    safePath(record?.license_file_path, `${where}.license_file_path`, fail);
    validateObjectId(record?.blob_object, `${where}.blob_object`, fail, 'RM006');
    if (record?.blob_object?.algorithm !== objectAlgorithm) fail('RM006', `${where} blob algorithm differs from the comparison`);
    validateDigest(record?.review_record_digest, `${where}.review_record_digest`, fail, 'RM006');
  }
  if (record?.state === 'reviewed') validateDigest(record?.review_record_digest, `${where}.review_record_digest`, fail, 'RM006');
}

function licenseRecords(repository) {
  const licenses = repository?.licenses;
  return [licenses?.base, licenses?.head, ...asArray(licenses?.additional_refs)].filter(isObject);
}

function licensesForComparison(repository, comparison) {
  const records = licenseRecords(repository);
  const find = (commit) => records.filter((record) => jsonEqual(record.commit_object, commit));
  return { base: find(comparison?.base?.commit_object), head: find(comparison?.head?.commit_object) };
}

function validateSignature(signature, where, fail) {
  keysOnly(signature, new Set(['status', 'normalizer_id', 'normalizer_version', 'normalized_signature_sha256', 'ineligible_reason']), where, fail, 'RM008');
  if (signature?.status === 'present') {
    safeText(signature.normalizer_id, `${where}.normalizer_id`, fail, 'RM008', 128);
    safeText(signature.normalizer_version, `${where}.normalizer_version`, fail, 'RM008', 128);
    validateDigest(signature.normalized_signature_sha256, `${where}.normalized_signature_sha256`, fail, 'RM008');
    if (own(signature, 'ineligible_reason')) fail('RM008', `${where} present signature carries an ineligible reason`);
  } else if (signature?.status === 'unavailable') {
    if (!SIGNATURE_REASONS.has(signature.ineligible_reason)) fail('RM008', `${where} unavailable signature needs a bounded reason`);
    for (const key of ['normalizer_id', 'normalizer_version', 'normalized_signature_sha256']) if (own(signature, key)) fail('RM008', `${where} unavailable signature carries ${key}`);
  } else fail('RM008', `${where}.status is invalid`);
}

function validateObservation(observation, where, comparisonsById, repositoriesById, fail) {
  keysOnly(observation, new Set([
    'schema_version', 'observation_id', 'comparison_id', 'side', 'repository_id',
    'commit_object', 'path', 'blob_object', 'declaration',
    'identity_evidence_descriptor', 'signature',
  ]), where, fail);
  if (observation?.schema_version !== CONTRACT_VERSION) fail('RM001', `${where}.schema_version is not exact`);
  if (!['base', 'head'].includes(observation?.side)) fail('RM007', `${where}.side is invalid`);
  safePath(observation?.path, `${where}.path`, fail);
  validateObjectId(observation?.commit_object, `${where}.commit_object`, fail);
  validateObjectId(observation?.blob_object, `${where}.blob_object`, fail);
  keysOnly(observation?.declaration, new Set(['start_line', 'end_line', 'sha256']), `${where}.declaration`, fail, 'RM007');
  if (!Number.isInteger(observation?.declaration?.start_line) || observation.declaration.start_line < 1
      || !Number.isInteger(observation?.declaration?.end_line) || observation.declaration.end_line < observation.declaration.start_line) fail('RM007', `${where}.declaration is not a 1-based inclusive range`);
  validateDigest(observation?.declaration?.sha256, `${where}.declaration.sha256`, fail, 'RM007');
  keysOnly(observation?.identity_evidence_descriptor, new Set(['language', 'path', 'qualified_name', 'symbol_kind']), `${where}.identity_evidence_descriptor`, fail, 'RM007');
  safeText(observation?.identity_evidence_descriptor?.language, `${where}.identity_evidence_descriptor.language`, fail, 'RM007', 64);
  safePath(observation?.identity_evidence_descriptor?.path, `${where}.identity_evidence_descriptor.path`, fail);
  safeText(observation?.identity_evidence_descriptor?.qualified_name, `${where}.identity_evidence_descriptor.qualified_name`, fail, 'RM007', 256);
  safeText(observation?.identity_evidence_descriptor?.symbol_kind, `${where}.identity_evidence_descriptor.symbol_kind`, fail, 'RM007', 64);
  if (observation?.identity_evidence_descriptor?.path !== observation?.path) fail('RM007', `${where} locator and identity-evidence paths differ`);
  validateSignature(observation?.signature, `${where}.signature`, fail);

  const comparison = comparisonsById.get(observation?.comparison_id);
  if (!comparison) fail('RM020', `${where} references unknown comparison ${observation?.comparison_id}`);
  if (!repositoriesById.has(observation?.repository_id)) fail('RM020', `${where} references unknown repository ${observation?.repository_id}`);
  if (comparison && comparison.repository_id !== observation.repository_id) fail('RM003', `${where} crosses repositories`);
  const endpoint = comparison?.[observation?.side];
  if (endpoint && !jsonEqual(endpoint.commit_object, observation.commit_object)) fail('RM003', `${where}.commit_object is not its comparison endpoint`);
  if (comparison && observation?.blob_object?.algorithm !== comparison.base?.commit_object?.algorithm) fail('RM003', `${where}.blob_object algorithm differs from its comparison`);
  if (observation?.observation_id !== computeObservationId(observation)) fail('RM002', `${where}.observation_id does not match its exact preimage`);
}

function validateMapping(mapping, where, caseRecord, observationsById, fail) {
  keysOnly(mapping, new Set(['source_observation_id', 'target_observation_id', 'transformations']), where, fail, 'RM010');
  if (!asArray(caseRecord.sources).includes(mapping?.source_observation_id)
      || !asArray(caseRecord.targets).includes(mapping?.target_observation_id)) fail('RM010', `${where} is outside the case endpoint sets`);
  keysOnly(mapping?.transformations, new Set(['path_changed', 'name_changed', 'signature_changed', 'declaration_changed']), `${where}.transformations`, fail, 'RM010');
  for (const key of ['path_changed', 'name_changed', 'signature_changed', 'declaration_changed']) if (typeof mapping?.transformations?.[key] !== 'boolean') fail('RM010', `${where}.transformations.${key} is not boolean`);
  const source = observationsById.get(mapping?.source_observation_id);
  const target = observationsById.get(mapping?.target_observation_id);
  if (!source || !target) fail('RM020', `${where} references an unknown observation`);
  else {
    if (source.signature?.status !== 'present' || target.signature?.status !== 'present') fail('RM008', `${where} maps an endpoint whose signature is unavailable`);
    if (!jsonEqual(mapping.transformations, deriveTransformations(source, target))) fail('RM010', `${where}.transformations do not match the endpoint evidence`);
  }
}

function validateAssertionBasis(item, where, caseRecord, comparison, fail) {
  keysOnly(item, new Set(['kind', 'descriptor', 'descriptor_digest']), where, fail, 'RM011');
  if (!BASIS_KINDS.has(item?.kind)) fail('RM011', `${where}.kind is invalid`);
  const descriptor = item?.descriptor;
  keysOnly(descriptor, new Set([
    'descriptor_version', 'repository_id', 'comparison_id', 'base_commit_object',
    'head_commit_object', 'source_observation_ids', 'target_observation_ids',
    'evidence_locator', 'assertion_scope',
  ]), `${where}.descriptor`, fail, 'RM011');
  if (descriptor?.descriptor_version !== 'untangle.real-move-assertion-basis/v1alpha1'
      || descriptor?.assertion_scope !== 'endpoint_pair') fail('RM011', `${where}.descriptor policy is not immutable v1alpha1`);
  if (descriptor?.repository_id !== comparison?.repository_id || descriptor?.comparison_id !== caseRecord?.comparison_id
      || !jsonEqual(descriptor?.base_commit_object, comparison?.base?.commit_object)
      || !jsonEqual(descriptor?.head_commit_object, comparison?.head?.commit_object)
      || !jsonEqual(descriptor?.source_observation_ids, caseRecord?.sources)
      || !jsonEqual(descriptor?.target_observation_ids, caseRecord?.targets)) fail('RM011', `${where}.descriptor is not bound to the exact endpoints`);
  keysOnly(descriptor?.evidence_locator, new Set(['kind', 'digest']), `${where}.descriptor.evidence_locator`, fail, 'RM011');
  if (!['synthetic_diff_digest', 'commit_message_digest', 'metadata_response_digest'].includes(descriptor?.evidence_locator?.kind)) fail('RM011', `${where} has a mutable-only evidence locator`);
  validateDigest(descriptor?.evidence_locator?.digest, `${where}.descriptor.evidence_locator.digest`, fail, 'RM011');
  if (item?.descriptor_digest !== digestCanonical(descriptor)) fail('RM011', `${where}.descriptor_digest does not bind the descriptor`);
}

function validateCase(caseRecord, where, comparisonsById, observationsById, fail) {
  keysOnly(caseRecord, new Set([
    'case_id', 'comparison_id', 'provenance_kind', 'sources', 'targets', 'mappings',
    'reviewed_choice_set', 'proposed_assertion', 'evidence', 'discovery',
    'verification_receipt_digest',
  ]), where, fail);
  safeText(caseRecord?.case_id, `${where}.case_id`, fail, 'RM004', 256);
  safeText(caseRecord?.comparison_id, `${where}.comparison_id`, fail, 'RM004', 256);
  if (!['synthetic', 'real'].includes(caseRecord?.provenance_kind)) fail('RM015', `${where}.provenance_kind is invalid`);
  const sourceIds = asArray(caseRecord?.sources);
  const targetIds = asArray(caseRecord?.targets);
  if (!sourceIds.length || !targetIds.length || new Set(sourceIds).size !== sourceIds.length || new Set(targetIds).size !== targetIds.length) fail('RM010', `${where} has empty or duplicate endpoint sets`);
  for (const id of [...sourceIds, ...targetIds]) if (!observationsById.has(id)) fail('RM020', `${where} references unknown observation ${id}`);
  const comparison = comparisonsById.get(caseRecord?.comparison_id);
  if (!comparison) fail('RM020', `${where} references unknown comparison ${caseRecord?.comparison_id}`);
  for (const id of [...sourceIds, ...targetIds]) if (observationsById.get(id)?.comparison_id !== caseRecord.comparison_id) fail('RM010', `${where} endpoint ${id} belongs to another comparison`);
  for (const id of sourceIds) if (observationsById.get(id)?.side !== 'base') fail('RM010', `${where} source ${id} is not on the base endpoint`);
  for (const id of targetIds) if (observationsById.get(id)?.side !== 'head') fail('RM010', `${where} target ${id} is not on the head endpoint`);

  for (const [index, mapping] of asArray(caseRecord?.mappings).entries()) validateMapping(mapping, `${where}.mappings[${index}]`, caseRecord, observationsById, fail);
  const mappingPairs = asArray(caseRecord?.mappings).map((entry) => `${entry.source_observation_id}\u0000${entry.target_observation_id}`);
  if (new Set(mappingPairs).size !== mappingPairs.length) fail('RM010', `${where} duplicates a mapping pair`);
  const choiceSet = asArray(caseRecord?.reviewed_choice_set);
  for (const [index, choice] of choiceSet.entries()) {
    const choiceWhere = `${where}.reviewed_choice_set[${index}]`;
    keysOnly(choice, new Set(['source_observation_id', 'target_observation_id']), choiceWhere, fail, 'RM010');
    if (!sourceIds.includes(choice?.source_observation_id) || !targetIds.includes(choice?.target_observation_id)) fail('RM010', `${choiceWhere} is outside the endpoint sets`);
  }
  if (!choiceSet.length || new Set(choiceSet.map((entry) => `${entry.source_observation_id}\u0000${entry.target_observation_id}`)).size !== choiceSet.length) fail('RM010', `${where} has no unique reviewed choice set`);

  keysOnly(caseRecord?.proposed_assertion, new Set(['kind', 'relation', 'control']), `${where}.proposed_assertion`, fail, 'RM009');
  const proposedKind = caseRecord?.proposed_assertion?.kind;
  if (!['relation', 'control', 'unresolved'].includes(proposedKind)) fail('RM009', `${where}.proposed_assertion.kind is invalid`);
  if (proposedKind === 'relation') {
    keysOnly(caseRecord.proposed_assertion.relation, new Set(['kind']), `${where}.proposed_assertion.relation`, fail, 'RM009');
    if (!RELATIONS.has(caseRecord.proposed_assertion.relation?.kind) || own(caseRecord.proposed_assertion, 'control')) fail('RM009', `${where} relation assertion is not exclusive`);
  } else if (proposedKind === 'control') {
    keysOnly(caseRecord.proposed_assertion.control, new Set(['kind']), `${where}.proposed_assertion.control`, fail, 'RM009');
    if (!CONTROLS.has(caseRecord.proposed_assertion.control?.kind) || own(caseRecord.proposed_assertion, 'relation')) fail('RM009', `${where} control assertion is not exclusive`);
  } else if (own(caseRecord?.proposed_assertion, 'relation') || own(caseRecord?.proposed_assertion, 'control')) fail('RM009', `${where} unresolved assertion forces a relation/control`);

  keysOnly(caseRecord?.evidence, new Set(['assertion_basis']), `${where}.evidence`, fail, 'RM011');
  validateAssertionBasis(caseRecord?.evidence?.assertion_basis, `${where}.evidence.assertion_basis`, caseRecord, comparison, fail);
  keysOnly(caseRecord?.discovery, new Set(['channel', 'bias_tags', 'whole_file_rename']), `${where}.discovery`, fail, 'RM014');
  if (!CHANNELS.has(caseRecord?.discovery?.channel) || !Array.isArray(caseRecord?.discovery?.bias_tags)
      || !caseRecord.discovery.bias_tags.length || caseRecord.discovery.bias_tags.some((tag) => !safeText(tag, `${where}.discovery.bias_tags`, fail, 'RM014', 64))
      || typeof caseRecord?.discovery?.whole_file_rename !== 'boolean') fail('RM014', `${where}.discovery is incomplete`);
}

function validateRelationSemantics(caseRecord, final, observationsById, fail, where) {
  const sources = asArray(caseRecord.sources);
  const targets = asArray(caseRecord.targets);
  const mappings = asArray(final?.mappings);
  const kind = final?.relation?.kind;
  if (!jsonEqual(mappings, caseRecord?.mappings)) fail('RM012', `${where}.mappings do not bind the content case`);
  if (['rename', 'move', 'move_and_edit'].includes(kind)) {
    if (sources.length !== 1 || targets.length !== 1 || mappings.length !== 1) fail('RM010', `${where} ${kind} is not 1:1`);
  } else if (kind === 'split') {
    if (sources.length !== 1 || targets.length < 2 || mappings.length !== targets.length
        || mappings.some((mapping) => mapping.source_observation_id !== sources[0])
        || new Set(mappings.map((mapping) => mapping.target_observation_id)).size !== targets.length) fail('RM010', `${where} split does not cover 1:N endpoints exactly`);
  } else if (kind === 'merge') {
    if (sources.length < 2 || targets.length !== 1 || mappings.length !== sources.length
        || mappings.some((mapping) => mapping.target_observation_id !== targets[0])
        || new Set(mappings.map((mapping) => mapping.source_observation_id)).size !== sources.length) fail('RM010', `${where} merge does not cover N:1 endpoints exactly`);
  }
  if (mappings.length === 1) {
    const t = mappings[0].transformations;
    if (kind === 'rename' && !(t?.path_changed === false && t?.name_changed === true)) fail('RM010', `${where} rename truth table is false`);
    if (kind === 'move' && !(t?.path_changed === true && t?.name_changed === false && t?.signature_changed === false && t?.declaration_changed === false)) fail('RM010', `${where} move truth table is false`);
    if (kind === 'move_and_edit' && !(t?.path_changed === true && (t?.name_changed || t?.signature_changed || t?.declaration_changed))) fail('RM010', `${where} move_and_edit truth table is false`);
  }
  for (const mapping of mappings) {
    const source = observationsById.get(mapping.source_observation_id);
    const target = observationsById.get(mapping.target_observation_id);
    if (source && target && !jsonEqual(mapping.transformations, deriveTransformations(source, target))) fail('RM010', `${where} transformation flags are not symmetric endpoint comparisons`);
  }
}

function validateReviewCase(reviewCase, where, contentCase, comparison, observationsById, fail) {
  keysOnly(reviewCase, new Set([
    'case_id', 'comparison_id', 'content_id', 'source_observation_ids',
    'target_observation_ids', 'base_commit_object', 'head_commit_object',
    'proposed_assertion_digest', 'evidence_basis_digests', 'final_adjudication',
    'reviewers', 'independence',
  ]), where, fail);
  safeText(reviewCase?.case_id, `${where}.case_id`, fail, 'RM004', 256);
  safeText(reviewCase?.comparison_id, `${where}.comparison_id`, fail, 'RM004', 256);
  if (!contentCase || !comparison) {
    fail('RM020', `${where} references a missing content case or comparison`);
    return;
  }
  if (reviewCase?.comparison_id !== contentCase.comparison_id
      || !jsonEqual(reviewCase?.source_observation_ids, contentCase?.sources)
      || !jsonEqual(reviewCase?.target_observation_ids, contentCase?.targets)
      || !jsonEqual(reviewCase?.base_commit_object, comparison?.base?.commit_object)
      || !jsonEqual(reviewCase?.head_commit_object, comparison?.head?.commit_object)
      || reviewCase?.proposed_assertion_digest !== proposedAssertionDigest(contentCase)
      || !jsonEqual(reviewCase?.evidence_basis_digests, [contentCase?.evidence?.assertion_basis?.descriptor_digest])) fail('RM012', `${where} does not bind the content/evidence/endpoints/base/head`);
  const final = reviewCase?.final_adjudication;
  keysOnly(final, new Set(['status', 'relation', 'control', 'mappings', 'reviewed_choice_set']), `${where}.final_adjudication`, fail, 'RM009');
  if (!ADJUDICATIONS.has(final?.status)) fail('RM009', `${where}.final_adjudication.status is invalid`);
  if (final?.status === 'confirmed') {
    keysOnly(final?.relation, new Set(['kind']), `${where}.final_adjudication.relation`, fail, 'RM009');
    if (!RELATIONS.has(final?.relation?.kind) || own(final, 'control')) fail('RM009', `${where} confirmed adjudication is not relation-only`);
    validateRelationSemantics(contentCase, final, observationsById, fail, `${where}.final_adjudication`);
  } else if (final?.status === 'rejected') {
    keysOnly(final?.control, new Set(['kind']), `${where}.final_adjudication.control`, fail, 'RM009');
    if (!CONTROLS.has(final?.control?.kind) || own(final, 'relation')) fail('RM009', `${where} rejected adjudication is not control-only`);
    if (!jsonEqual(final?.mappings, contentCase?.mappings)) fail('RM012', `${where} rejected mappings do not bind content`);
  } else {
    if (own(final || {}, 'relation') || own(final || {}, 'control')) fail('RM009', `${where} unresolved adjudication forces relation/control truth`);
    if (asArray(contentCase?.mappings).length !== 0 || asArray(final?.mappings).length !== 0) fail('RM012', `${where} unresolved adjudication must have empty content and final mappings`);
    else if (!jsonEqual(final?.mappings, contentCase?.mappings)) fail('RM012', `${where} unresolved mappings do not bind content`);
  }
  if (!jsonEqual(final?.reviewed_choice_set, contentCase?.reviewed_choice_set)) fail('RM012', `${where}.final_adjudication does not bind the reviewed choice set`);

  const reviewers = asArray(reviewCase?.reviewers);
  if (reviewers.length !== 2 || new Set(reviewers.map((entry) => entry.reviewer_id)).size !== 2
      || new Set(reviewers.map((entry) => entry.decision_record_id)).size !== 2) fail('RM012', `${where} does not have two distinct reviewers and decisions`);
  for (const [index, reviewer] of reviewers.entries()) {
    const reviewerWhere = `${where}.reviewers[${index}]`;
    keysOnly(reviewer, new Set([
      'reviewer_id', 'decision_record_id', 'verdict', 'conflict_declared',
      'evidence_basis_digest', 'base_commit_object', 'head_commit_object',
      'source_observation_ids', 'target_observation_ids',
    ]), reviewerWhere, fail, 'RM012');
    safeText(reviewer?.reviewer_id, `${reviewerWhere}.reviewer_id`, fail, 'RM012', 128);
    validateDigest(reviewer?.decision_record_id, `${reviewerWhere}.decision_record_id`, fail, 'RM012');
    if (!['confirm', 'reject', 'ambiguous', 'pending'].includes(reviewer?.verdict)
        || typeof reviewer?.conflict_declared !== 'boolean'
        || reviewer?.evidence_basis_digest !== contentCase?.evidence?.assertion_basis?.descriptor_digest
        || !jsonEqual(reviewer?.base_commit_object, comparison?.base?.commit_object)
        || !jsonEqual(reviewer?.head_commit_object, comparison?.head?.commit_object)
        || !jsonEqual(reviewer?.source_observation_ids, contentCase?.sources)
        || !jsonEqual(reviewer?.target_observation_ids, contentCase?.targets)) fail('RM012', `${reviewerWhere} does not bind its decision record`);
  }
  const verdicts = reviewers.map((entry) => entry.verdict);
  const conflicts = reviewers.some((entry) => entry.conflict_declared);
  if (final?.status === 'confirmed' && (!verdicts.every((value) => value === 'confirm') || conflicts)) fail('RM012', `${where} confirmed status conflicts with reviewer verdicts`);
  if (final?.status === 'rejected' && (!verdicts.every((value) => value === 'reject') || conflicts)) fail('RM012', `${where} rejected status conflicts with reviewer verdicts`);
  if (final?.status === 'ambiguous' && (!verdicts.every((value) => value === 'ambiguous') || conflicts)) fail('RM012', `${where} ambiguous status conflicts with reviewer verdicts`);
  if (final?.status === 'pending' && (!verdicts.every((value) => value === 'pending') || conflicts)) fail('RM012', `${where} pending status conflicts with reviewer verdicts`);
  if (final?.status === 'disputed' && new Set(verdicts).size === 1 && !conflicts) fail('RM012', `${where} disputed status has no disagreement/conflict`);
  keysOnly(reviewCase?.independence, new Set(['reviewer_ids_distinct', 'decision_records_distinct', 'conflicts_declared']), `${where}.independence`, fail, 'RM012');
  if (reviewCase?.independence?.reviewer_ids_distinct !== true
      || reviewCase?.independence?.decision_records_distinct !== true
      || reviewCase?.independence?.conflicts_declared !== true) fail('RM012', `${where}.independence is not explicit`);
}

function objectIdKey(value) {
  return isObject(value) ? `${value.algorithm}:${value.value}` : '<invalid>';
}

function validateReceipt(receipt, where, comparisonsById, observationsById, repositoriesById, fail) {
  keysOnly(receipt, new Set([
    'schema_version', 'document_kind', 'receipt_digest', 'classification',
    'provenance_kind', 'repository_id', 'comparison_id', 'network_used', 'git',
    'allowed_transports', 'bare_store', 'resources', 'command', 'objects',
    'spans', 'verified_at', 'workflow_comment',
  ]), where, fail, 'RM016');
  if (receipt?.schema_version !== CONTRACT_VERSION || receipt?.document_kind !== 'verification_receipt'
      || receipt?.classification !== 'internal_only' || !['synthetic', 'real'].includes(receipt?.provenance_kind)) fail('RM016', `${where} envelope is invalid`);
  if (receipt?.receipt_digest !== computeReceiptDigest(receipt)) fail('RM016', `${where}.receipt_digest does not bind the canonical receipt`);
  if (typeof receipt?.network_used !== 'boolean') fail('RM016', `${where}.network_used must be boolean`);
  if (receipt?.provenance_kind === 'synthetic' && receipt?.network_used !== false) fail('RM016', `${where} synthetic receipt claims network use`);
  if (!Array.isArray(receipt?.allowed_transports) || !jsonEqual(receipt.allowed_transports, ['https://github.com'])) fail('RM016', `${where}.allowed_transports is not the single GitHub HTTPS origin`);
  keysOnly(receipt?.git, new Set(['version', 'config']), `${where}.git`, fail, 'RM016');
  safeText(receipt?.git?.version, `${where}.git.version`, fail, 'RM016', 128);
  keysOnly(receipt?.git?.config, new Set(['hooks', 'filters', 'lfs', 'submodules', 'credential_helpers', 'file_protocol']), `${where}.git.config`, fail, 'RM016');
  for (const key of ['hooks', 'filters', 'lfs', 'submodules', 'credential_helpers', 'file_protocol']) if (receipt?.git?.config?.[key] !== false) fail('RM016', `${where}.git.config.${key} is not disabled`);
  keysOnly(receipt?.bare_store, new Set(['identity_digest', 'disk_bytes']), `${where}.bare_store`, fail, 'RM016');
  validateDigest(receipt?.bare_store?.identity_digest, `${where}.bare_store.identity_digest`, fail, 'RM016');
  keysOnly(receipt?.resources, new Set(['fetched_pack_bytes', 'fetched_object_bytes', 'wall_time_seconds', 'command_timeout_seconds', 'disk_limit_bytes']), `${where}.resources`, fail, 'RM016');
  const numbers = ['fetched_pack_bytes', 'fetched_object_bytes', 'wall_time_seconds', 'command_timeout_seconds', 'disk_limit_bytes'];
  for (const key of numbers) if (!Number.isInteger(receipt?.resources?.[key]) || receipt.resources[key] < 0) fail('RM016', `${where}.resources.${key} is invalid`);
  if (receipt?.resources?.command_timeout_seconds > 900 || receipt?.resources?.disk_limit_bytes > 157_286_400
      || receipt?.bare_store?.disk_bytes > receipt?.resources?.disk_limit_bytes) fail('RM016', `${where} exceeds per-command/store resource limits`);
  if (receipt?.provenance_kind === 'synthetic' && (receipt?.resources?.fetched_pack_bytes !== 0 || receipt?.resources?.fetched_object_bytes !== 0 || receipt?.bare_store?.disk_bytes !== 0)) fail('RM016', `${where} synthetic receipt contains fetched/stored bytes`);
  keysOnly(receipt?.command, new Set(['argv_digest', 'limits_digest', 'exit_code', 'exit_state']), `${where}.command`, fail, 'RM016');
  validateDigest(receipt?.command?.argv_digest, `${where}.command.argv_digest`, fail, 'RM016');
  validateDigest(receipt?.command?.limits_digest, `${where}.command.limits_digest`, fail, 'RM016');
  if (!Number.isInteger(receipt?.command?.exit_code) || receipt?.command?.exit_code !== 0 || receipt?.command?.exit_state !== 'verified') fail('RM016', `${where}.command did not verify cleanly`);
  const comparison = comparisonsById.get(receipt?.comparison_id);
  if (!comparison || comparison.repository_id !== receipt?.repository_id) fail('RM020', `${where} references an unknown comparison/repository`);
  const repository = repositoriesById.get(receipt?.repository_id);
  if (!repository || repository?.provenance_kind !== receipt?.provenance_kind) fail('RM015', `${where} provenance does not match its repository`);
  if (receipt?.provenance_kind === 'real' && repository?.visibility !== 'public') fail('RM015', `${where} real receipt does not bind a public repository`);
  keysOnly(receipt?.objects, new Set(['base', 'head', 'blobs']), `${where}.objects`, fail, 'RM016');
  for (const side of ['base', 'head']) {
    keysOnly(receipt?.objects?.[side], new Set(['commit_object', 'tree_object']), `${where}.objects.${side}`, fail, 'RM016');
    if (comparison && !jsonEqual(receipt?.objects?.[side], comparison?.[side])) fail('RM016', `${where}.objects.${side} does not bind the comparison`);
  }
  const receiptBlobs = asArray(receipt?.objects?.blobs);
  for (const [index, blob] of receiptBlobs.entries()) {
    validateObjectId(blob, `${where}.objects.blobs[${index}]`, fail, 'RM016');
    if (comparison && blob?.algorithm !== comparison?.base?.commit_object?.algorithm) fail('RM016', `${where}.objects.blobs[${index}] uses a different object algorithm`);
  }
  if (!receiptBlobs.length || new Set(receiptBlobs.map(objectIdKey)).size !== receiptBlobs.length) fail('RM016', `${where}.objects.blobs must be non-empty and unique`);
  const receiptBlobKeys = new Set(receiptBlobs.map(objectIdKey));
  const spanObservationIds = [];
  for (const [index, span] of asArray(receipt?.spans).entries()) {
    const spanWhere = `${where}.spans[${index}]`;
    keysOnly(span, new Set(['observation_id', 'path', 'blob_object', 'declaration', 'verified']), spanWhere, fail, 'RM016');
    const observation = observationsById.get(span?.observation_id);
    spanObservationIds.push(span?.observation_id);
    if (!observation || span?.verified !== true || span?.path !== observation?.path
        || !jsonEqual(span?.blob_object, observation?.blob_object)
        || !jsonEqual(span?.declaration, observation?.declaration)) fail('RM016', `${spanWhere} does not verify an exact observation span`);
    if (observation && (observation.comparison_id !== receipt?.comparison_id || observation.repository_id !== receipt?.repository_id)) fail('RM016', `${spanWhere} is outside the receipt comparison/repository`);
    if (!receiptBlobKeys.has(objectIdKey(span?.blob_object))) fail('RM016', `${spanWhere}.blob_object is absent from the receipt object set`);
  }
  if (!spanObservationIds.length || new Set(spanObservationIds).size !== spanObservationIds.length) fail('RM016', `${where}.spans must be non-empty and unique by observation`);
}

function validateCaseProvenance(caseRecord, comparison, repository, receipt, observationsById, validReceiptDigests, fail) {
  let eligible = true;
  const reject = (invariant, message) => { eligible = false; fail(invariant, message); };
  const where = caseRecord?.case_id || '<missing-case-id>';
  const locatorKind = caseRecord?.evidence?.assertion_basis?.descriptor?.evidence_locator?.kind;
  if (!comparison || !repository || caseRecord?.provenance_kind !== repository?.provenance_kind) reject('RM015', `${where} provenance does not match its comparison repository`);
  if (caseRecord?.provenance_kind === 'synthetic') {
    if (locatorKind !== 'synthetic_diff_digest') reject('RM015', `${where} synthetic case uses non-synthetic evidence`);
    return eligible;
  }
  if (caseRecord?.provenance_kind !== 'real') return false;
  if (repository?.visibility !== 'public') reject('RM015', `${where} real case does not bind a public repository`);
  if (locatorKind === 'synthetic_diff_digest') reject('RM011', `${where} real case uses synthetic evidence`);
  if (!receipt || !validReceiptDigests.has(receipt?.receipt_digest)) reject('RM016', `${where} does not bind a schema-valid successful receipt`);
  if (receipt && (receipt.provenance_kind !== 'real' || receipt.repository_id !== comparison?.repository_id
      || receipt.comparison_id !== caseRecord?.comparison_id)) reject('RM016', `${where} receipt provenance/repository/comparison binding is invalid`);
  const spanIds = new Set(asArray(receipt?.spans).map((span) => span.observation_id));
  const blobIds = new Set(asArray(receipt?.objects?.blobs).map(objectIdKey));
  for (const observationId of [...asArray(caseRecord?.sources), ...asArray(caseRecord?.targets)]) {
    const observation = observationsById.get(observationId);
    if (!observation || !spanIds.has(observationId)) reject('RM016', `${where} receipt omits endpoint span ${observationId}`);
    if (!observation || !blobIds.has(objectIdKey(observation.blob_object))) reject('RM016', `${where} receipt omits endpoint blob ${observationId}`);
  }
  return eligible;
}

export function validateArtifacts(content, review, descriptor, options = {}) {
  const { fail, errors } = errorCollector();
  const receipts = asArray(options.receipts);
  let unsafeString = false;
  for (const [name, document] of [['content', content], ['review', review], ['descriptor', descriptor], ...receipts.map((receipt, index) => [`receipts[${index}]`, receipt])]) {
    scanStringSafety(document, (invariant, message) => { unsafeString = true; fail(invariant, message); }, name);
  }
  if (unsafeString) {
    errors.sort((a, b) => a.invariant.localeCompare(b.invariant) || a.message.localeCompare(b.message));
    return {
      ok: false,
      errors,
      report: { schema_version: 'untangle.real-move-validation-report/v1alpha1', valid: false, stage: null },
    };
  }
  const schemaDocuments = [
    ['content', content, SCHEMA.$defs.developmentContent],
    ['review', review, SCHEMA.$defs.reviewManifest],
    ['descriptor', descriptor, SCHEMA.$defs.corpusDescriptor],
  ];
  const documentSchemaValid = new Map();
  const receiptSchemaValid = [];
  let fatalShape = false;
  for (const [name, document, documentSchema] of schemaDocuments) {
    const violations = schemaViolations(document, documentSchema, name);
    documentSchemaValid.set(name, violations.length === 0);
    if (violations.some((entry) => ['type', 'required'].includes(entry.keyword))) fatalShape = true;
    for (const violation of violations) fail('RM001', `schema ${violation.where} ${violation.message}`);
  }
  for (const [index, receipt] of receipts.entries()) {
    const violations = schemaViolations(receipt, SCHEMA.$defs.verificationReceipt, `receipts[${index}]`);
    receiptSchemaValid[index] = violations.length === 0;
    for (const violation of violations) fail('RM001', `schema ${violation.where} ${violation.message}`);
  }
  if (!Array.isArray(options.receipts) && options.receipts !== undefined) {
    fatalShape = true;
    fail('RM001', 'receipts option must be an array');
  }
  if (fatalShape) {
    errors.sort((a, b) => a.invariant.localeCompare(b.invariant) || a.message.localeCompare(b.message));
    return {
      ok: false,
      errors,
      report: {
        schema_version: 'untangle.real-move-validation-report/v1alpha1',
        valid: false,
        stage: typeof content?.collection_stage === 'string' ? content.collection_stage : null,
      },
    };
  }
  for (const [name, document, kind] of [
    ['content', content, 'development_content'],
    ['review', review, 'review_manifest'],
  ]) {
    if (!isObject(document)) fail('RM001', `${name} document is not an object`);
    if (document?.schema_version !== CONTRACT_VERSION || document?.document_kind !== kind) fail('RM001', `${name} schema/document kind is not exact`);
  }
  keysOnly(content, new Set([
    'schema_version', 'document_kind', 'content_id', 'corpus_kind',
    'collection_stage', 'classification', 'semantic_policy_versions',
    'repositories', 'comparisons', 'observations', 'cases', 'created_at',
    'display_alias', 'workflow_comment',
  ]), 'content', fail);
  keysOnly(review, new Set([
    'schema_version', 'document_kind', 'review_manifest_id', 'content_id',
    'classification', 'review_policy_version', 'cases', 'created_at',
    'display_alias', 'workflow_comment',
  ]), 'review', fail);
  keysOnly(descriptor, new Set([
    'schema_version', 'corpus_id', 'content_id',
    'review_manifest_id', 'semantic_policy_versions', 'classification',
  ]), 'descriptor', fail);
  if (!isObject(descriptor) || descriptor?.schema_version !== CONTRACT_VERSION) fail('RM001', 'descriptor schema is not exact');

  if (content?.corpus_kind !== 'development' || !STAGES.has(content?.collection_stage)
      || content?.classification !== 'internal_only' || review?.classification !== 'internal_only'
      || descriptor?.classification !== 'internal_only') fail('RM001', 'development/stage/internal_only envelope is invalid');
  if ((options.stage || content?.collection_stage) !== content?.collection_stage) fail('RM015', `requested stage ${options.stage} does not match ${content?.collection_stage}`);
  validatePolicies(content?.semantic_policy_versions, fail);
  validatePolicies(descriptor?.semantic_policy_versions, fail, 'descriptor.semantic_policy_versions');
  if (!jsonEqual(content?.semantic_policy_versions, descriptor?.semantic_policy_versions)) fail('RM020', 'descriptor policy versions do not bind content policy versions');
  if (review?.review_policy_version !== content?.semantic_policy_versions?.review_policy) fail('RM012', 'review policy does not bind content policy');

  scanForbidden(content, fail, 'content');
  scanForbidden(review, fail, 'review');
  scanForbidden(descriptor, fail, 'descriptor');
  for (const [index, receipt] of receipts.entries()) scanForbidden(receipt, fail, `receipts[${index}]`);
  validateOperationalAnnotations(content, 'content', fail);
  validateOperationalAnnotations(review, 'review', fail);
  for (const [index, receipt] of receipts.entries()) validateOperationalAnnotations(receipt, `receipts[${index}]`, fail);
  for (const document of [content, review]) {
    for (const key of OPERATIONAL_KEYS) if (own(document, key) && typeof document[key] !== 'string') fail('RM017', `${key} must be a root scalar operational annotation`);
  }

  const repositories = asArray(content?.repositories);
  const comparisons = asArray(content?.comparisons);
  const observations = asArray(content?.observations);
  const cases = asArray(content?.cases);
  const reviewCases = asArray(review?.cases);
  const repositoriesById = indexUnique(repositories, 'repository_id', 'repositories', fail);
  const comparisonsById = indexUnique(comparisons, 'comparison_id', 'comparisons', fail);
  const observationsById = indexUnique(observations, 'observation_id', 'observations', fail);
  const casesById = indexUnique(cases, 'case_id', 'cases', fail);
  const reviewCasesById = indexUnique(reviewCases, 'case_id', 'review cases', fail);
  for (const [index, repository] of repositories.entries()) {
    const where = `repositories[${index}]`;
    keysOnly(repository, new Set(['repository_id', 'repository_family_id', 'provenance_kind', 'canonical_url', 'visibility', 'licenses']), where, fail);
    safeText(repository?.repository_id, `${where}.repository_id`, fail, 'RM003', 256);
    safeText(repository?.repository_family_id, `${where}.repository_family_id`, fail, 'RM014', 256);
    if (!['synthetic', 'real'].includes(repository?.provenance_kind) || !['public', 'unknown'].includes(repository?.visibility)) fail('RM015', `${where} provenance/visibility is invalid`);
    if (repository?.provenance_kind === 'synthetic' && (!repository.repository_id.startsWith('synthetic:') || !repository.repository_family_id.startsWith('synthetic:'))) fail('RM015', `${where} synthetic namespace is not explicit`);
    if (repository?.provenance_kind === 'real' && (repository.repository_id.startsWith('synthetic:') || repository.repository_family_id.startsWith('synthetic:'))) fail('RM015', `${where} real provenance uses the synthetic namespace`);
    validateGithubUrl(repository?.canonical_url, `${where}.canonical_url`, fail);
    keysOnly(repository?.licenses, new Set(['base', 'head', 'additional_refs']), `${where}.licenses`, fail, 'RM006');
    if (own(repository?.licenses, 'additional_refs') && !Array.isArray(repository.licenses.additional_refs)) fail('RM006', `${where}.licenses.additional_refs must be an array`);
    if (repository?.provenance_kind === 'real') {
      const records = licenseRecords(repository);
      const repositoryComparisons = comparisons.filter((comparison) => comparison.repository_id === repository.repository_id);
      const expectedCommits = new Set(repositoryComparisons.flatMap((comparison) => [comparison.base?.commit_object, comparison.head?.commit_object]).map(objectIdKey));
      for (const [recordIndex, record] of records.entries()) {
        if (!own(record, 'commit_object')) fail('RM006', `${where}.licenses record ${recordIndex} is not bound to an exact commit object`);
        validateLicense(record, `${where}.licenses record ${recordIndex}`, record?.commit_object?.algorithm, fail);
        if (!expectedCommits.has(objectIdKey(record?.commit_object))) fail('RM006', `${where}.licenses record ${recordIndex} does not belong to a retained comparison endpoint`);
      }
      const recordCommits = records.map((record) => objectIdKey(record.commit_object));
      if (new Set(recordCommits).size !== recordCommits.length) fail('RM006', `${where}.licenses contains duplicate commit-object bindings`);
      for (const expected of expectedCommits) if (!recordCommits.includes(expected)) fail('RM006', `${where}.licenses omits comparison endpoint ${expected}`);
    }
  }

  for (const [index, comparison] of comparisons.entries()) {
    const where = `comparisons[${index}]`;
    keysOnly(comparison, new Set([
      'comparison_id', 'repository_id', 'base', 'head', 'comparison_mode',
      'ancestry', 'forge', 'local_changed_set', 'label_coverage',
      'eligibility_enumerator', 'closed_world_evidence',
    ]), where, fail);
    safeText(comparison?.comparison_id, `${where}.comparison_id`, fail, 'RM004', 256);
    safeText(comparison?.repository_id, `${where}.repository_id`, fail, 'RM004', 256);
    if (!repositoriesById.has(comparison?.repository_id)) fail('RM020', `${where} references unknown repository`);
    if (comparison?.comparison_mode !== 'tree_to_tree' || !['base_ancestor_of_head', 'not_ancestor', 'unknown'].includes(comparison?.ancestry)) fail('RM003', `${where} lacks explicit tree-to-tree/ancestry semantics`);
    for (const side of ['base', 'head']) {
      keysOnly(comparison?.[side], new Set(['commit_object', 'tree_object']), `${where}.${side}`, fail, 'RM003');
      validateObjectId(comparison?.[side]?.commit_object, `${where}.${side}.commit_object`, fail);
      validateObjectId(comparison?.[side]?.tree_object, `${where}.${side}.tree_object`, fail);
    }
    const algorithms = [comparison?.base?.commit_object?.algorithm, comparison?.base?.tree_object?.algorithm, comparison?.head?.commit_object?.algorithm, comparison?.head?.tree_object?.algorithm];
    if (new Set(algorithms).size !== 1) fail('RM003', `${where} mixes object algorithms`);
    if (comparison?.base?.commit_object?.value === comparison?.head?.commit_object?.value
        || comparison?.base?.tree_object?.value === comparison?.head?.tree_object?.value) fail('RM003', `${where} does not describe distinct base/head objects`);
    const repository = repositoriesById.get(comparison?.repository_id);
    if (repository?.provenance_kind === 'real') {
      const bound = licensesForComparison(repository, comparison);
      if (bound.base.length !== 1 || bound.head.length !== 1) fail('RM006', `${where} does not have exactly one license record bound to each endpoint commit`);
    } else {
      validateLicense(repository?.licenses?.base, `repository ${repository?.repository_id}.licenses.base`, algorithms[0], fail);
      validateLicense(repository?.licenses?.head, `repository ${repository?.repository_id}.licenses.head`, algorithms[0], fail);
    }

    keysOnly(comparison?.forge, new Set(['comparison_url', 'status', 'forge_compare_complete']), `${where}.forge`, fail, 'RM013');
    validateGithubUrl(comparison?.forge?.comparison_url, `${where}.forge.comparison_url`, fail, { comparison: true });
    if (!['complete', 'partial', 'unavailable'].includes(comparison?.forge?.status)
        || typeof comparison?.forge?.forge_compare_complete !== 'boolean'
        || (comparison.forge.status === 'complete') !== comparison.forge.forge_compare_complete) fail('RM013', `${where}.forge completeness is inconsistent`);
    keysOnly(comparison?.local_changed_set, new Set(['manifest_digest', 'local_changed_set_complete']), `${where}.local_changed_set`, fail, 'RM013');
    if (typeof comparison?.local_changed_set?.local_changed_set_complete !== 'boolean') fail('RM013', `${where}.local_changed_set completeness is absent`);
    if (comparison?.local_changed_set?.local_changed_set_complete) validateDigest(comparison.local_changed_set.manifest_digest, `${where}.local_changed_set.manifest_digest`, fail, 'RM013');
    else if (comparison?.local_changed_set?.manifest_digest !== null) validateDigest(comparison?.local_changed_set?.manifest_digest, `${where}.local_changed_set.manifest_digest`, fail, 'RM013');
    keysOnly(comparison?.label_coverage, new Set(['status', 'omissions', 'reasons']), `${where}.label_coverage`, fail, 'RM013');
    if (!['complete', 'partial'].includes(comparison?.label_coverage?.status)
        || !Array.isArray(comparison?.label_coverage?.omissions) || !Array.isArray(comparison?.label_coverage?.reasons)
        || (comparison.label_coverage.status === 'complete' && (comparison.label_coverage.omissions.length || comparison.label_coverage.reasons.length))) fail('RM013', `${where}.label_coverage is inconsistent`);
    if (comparison?.closed_world_evidence === true && !(comparison?.forge?.forge_compare_complete
        && comparison?.local_changed_set?.local_changed_set_complete && comparison?.label_coverage?.status === 'complete'
        && repository?.provenance_kind === 'real')) fail('RM013', `${where} promotes incomplete/synthetic evidence to closed-world truth`);
    if (typeof comparison?.closed_world_evidence !== 'boolean') fail('RM013', `${where}.closed_world_evidence must be explicit`);
    keysOnly(comparison?.eligibility_enumerator, new Set(['enumerator_id', 'version', 'base_source_set_digest', 'head_target_set_digest', 'base_count', 'head_count']), `${where}.eligibility_enumerator`, fail, 'RM014');
    safeText(comparison?.eligibility_enumerator?.enumerator_id, `${where}.eligibility_enumerator.enumerator_id`, fail, 'RM014', 128);
    safeText(comparison?.eligibility_enumerator?.version, `${where}.eligibility_enumerator.version`, fail, 'RM014', 128);
    const enumeratorPolicy = `${comparison?.eligibility_enumerator?.enumerator_id}/v${comparison?.eligibility_enumerator?.version}`;
    if (enumeratorPolicy !== content?.semantic_policy_versions?.eligibility_enumerator) fail('RM014', `${where}.eligibility_enumerator ${enumeratorPolicy} does not bind the top-level policy`);
    validateDigest(comparison?.eligibility_enumerator?.base_source_set_digest, `${where}.eligibility_enumerator.base_source_set_digest`, fail, 'RM014');
    validateDigest(comparison?.eligibility_enumerator?.head_target_set_digest, `${where}.eligibility_enumerator.head_target_set_digest`, fail, 'RM014');
    if (!Number.isInteger(comparison?.eligibility_enumerator?.base_count) || comparison.eligibility_enumerator.base_count < 0
        || !Number.isInteger(comparison?.eligibility_enumerator?.head_count) || comparison.eligibility_enumerator.head_count < 0) fail('RM014', `${where}.eligibility_enumerator counts are invalid`);
  }

  for (const [index, observation] of observations.entries()) validateObservation(observation, `observations[${index}]`, comparisonsById, repositoriesById, fail);
  const retainedObservationCounts = new Map();
  for (const observation of observations) {
    if (!retainedObservationCounts.has(observation.comparison_id)) retainedObservationCounts.set(observation.comparison_id, { base: 0, head: 0 });
    if (observation.side === 'base' || observation.side === 'head') retainedObservationCounts.get(observation.comparison_id)[observation.side]++;
  }
  for (const [index, comparison] of comparisons.entries()) {
    const { base: retainedBaseCount = 0, head: retainedHeadCount = 0 } = retainedObservationCounts.get(comparison.comparison_id) || {};
    if (comparison?.eligibility_enumerator?.base_count < retainedBaseCount) fail('RM014', `comparisons[${index}].eligibility_enumerator.base_count is below the retained base observation count`);
    if (comparison?.eligibility_enumerator?.head_count < retainedHeadCount) fail('RM014', `comparisons[${index}].eligibility_enumerator.head_count is below the retained head observation count`);
  }
  const semanticallyValidCaseIds = new Set();
  for (const [index, caseRecord] of cases.entries()) {
    const before = errors.length;
    validateCase(caseRecord, `cases[${index}]`, comparisonsById, observationsById, fail);
    if (errors.length === before) semanticallyValidCaseIds.add(caseRecord.case_id);
  }

  if (content?.collection_stage === 'contract_fixture') {
    if (cases.some((entry) => entry.provenance_kind !== 'synthetic') || repositories.some((entry) => entry.provenance_kind !== 'synthetic')) fail('RM015', 'contract_fixture contains real provenance');
  }
  const receiptByDigest = indexUnique(receipts, 'receipt_digest', 'receipts', fail);
  const receiptDigestCounts = new Map();
  for (const receipt of receipts) receiptDigestCounts.set(receipt?.receipt_digest, (receiptDigestCounts.get(receipt?.receipt_digest) || 0) + 1);
  const validReceiptDigests = new Set();
  for (const [index, receipt] of receipts.entries()) {
    const before = errors.length;
    validateReceipt(receipt, `receipts[${index}]`, comparisonsById, observationsById, repositoriesById, fail);
    if (receiptSchemaValid[index] && errors.length === before && receiptDigestCounts.get(receipt?.receipt_digest) === 1) validReceiptDigests.add(receipt.receipt_digest);
  }
  const provenanceEligibleCaseIds = new Set();
  for (const caseRecord of cases) {
    if (caseRecord.provenance_kind === 'synthetic' && own(caseRecord, 'verification_receipt_digest')) fail('RM015', `${caseRecord.case_id} synthetic case claims a real receipt`);
    if (caseRecord.provenance_kind === 'real') {
      if (!DIGEST_RE.test(caseRecord.verification_receipt_digest || '') || !receiptByDigest.has(caseRecord.verification_receipt_digest)) fail('RM015', `${caseRecord.case_id} real case has no content-addressed receipt`);
      else if (receiptByDigest.get(caseRecord.verification_receipt_digest)?.provenance_kind !== 'real') fail('RM015', `${caseRecord.case_id} real case points to a synthetic receipt`);
    }
    const comparison = comparisonsById.get(caseRecord?.comparison_id);
    const repository = repositoriesById.get(comparison?.repository_id);
    const receipt = receiptByDigest.get(caseRecord?.verification_receipt_digest);
    if (validateCaseProvenance(caseRecord, comparison, repository, receipt, observationsById, validReceiptDigests, fail)
        && caseRecord.provenance_kind === 'real') provenanceEligibleCaseIds.add(caseRecord.case_id);
  }
  const referencedRealReceiptDigests = new Set(cases
    .filter((caseRecord) => caseRecord.provenance_kind === 'real')
    .map((caseRecord) => caseRecord.verification_receipt_digest));
  for (const receipt of receipts) {
    if (receipt?.provenance_kind === 'real' && !referencedRealReceiptDigests.has(receipt?.receipt_digest)) {
      fail('RM016', `real receipt ${receipt?.receipt_digest || '<missing-digest>'} is not referenced by a retained real case`);
    }
  }

  const semanticallyValidReviewCaseIds = new Set();
  for (const [index, reviewCase] of reviewCases.entries()) {
    const before = errors.length;
    validateReviewCase(reviewCase, `review.cases[${index}]`, casesById.get(reviewCase?.case_id), comparisonsById.get(reviewCase?.comparison_id), observationsById, fail);
    if (reviewCase?.content_id !== content?.content_id) fail('RM012', `review.cases[${index}].content_id does not bind content`);
    if (errors.length === before) semanticallyValidReviewCaseIds.add(reviewCase.case_id);
  }
  const decisionRecordOwners = new Map();
  for (const reviewCase of reviewCases) {
    for (const reviewer of asArray(reviewCase?.reviewers)) {
      const decisionId = reviewer?.decision_record_id;
      if (typeof decisionId !== 'string') continue;
      if (decisionRecordOwners.has(decisionId)) {
        const firstOwner = decisionRecordOwners.get(decisionId);
        fail('RM012', `decision_record_id ${decisionId} is reused across cases ${firstOwner} and ${reviewCase.case_id}`);
        semanticallyValidReviewCaseIds.delete(firstOwner);
        semanticallyValidReviewCaseIds.delete(reviewCase.case_id);
      } else decisionRecordOwners.set(decisionId, reviewCase.case_id);
    }
  }
  if (casesById.size !== reviewCasesById.size || [...casesById.keys()].some((id) => !reviewCasesById.has(id))) fail('RM020', 'review manifest case cross-reference is incomplete');

  for (const caseId of [...provenanceEligibleCaseIds]) {
    if (!semanticallyValidCaseIds.has(caseId) || !semanticallyValidReviewCaseIds.has(caseId)) provenanceEligibleCaseIds.delete(caseId);
  }
  if (!documentSchemaValid.get('content') || !documentSchemaValid.get('review')) provenanceEligibleCaseIds.clear();
  const eligibility = stageEligibility(content, reviewCasesById, observationsById, repositoriesById, receipts, provenanceEligibleCaseIds, validReceiptDigests);
  if (content?.collection_stage === 'pilot') {
    if (!eligibility.quota.met) fail('RM014', 'pilot exceeds a hard resource/cardinality stop');
  }
  if (content?.collection_stage === 'development' && !eligibility.quota.met) fail('RM014', 'development quota semantics are not met');

  if (content?.content_id !== computeContentId(content)) fail('RM002', 'content_id does not match the complete semantic content preimage');
  if (review?.content_id !== content?.content_id) fail('RM020', 'review content_id does not resolve to content');
  if (review?.review_manifest_id !== computeReviewManifestId(review)) fail('RM002', 'review_manifest_id does not match the complete semantic review preimage');
  if (own(review || {}, 'corpus_id')) fail('RM002', 'review manifest creates a corpus-ID cycle');
  if (descriptor?.content_id !== content?.content_id || descriptor?.review_manifest_id !== review?.review_manifest_id) fail('RM020', 'corpus descriptor cross-references are incomplete');
  if (descriptor?.corpus_id !== computeCorpusId(descriptor)) fail('RM002', 'corpus_id does not match the exact descriptor preimage');

  errors.sort((a, b) => a.invariant.localeCompare(b.invariant) || a.message.localeCompare(b.message));
  const report = buildReport(content, review, receipts, provenanceEligibleCaseIds, validReceiptDigests);
  report.valid = errors.length === 0;
  return { ok: errors.length === 0, errors, report };
}

function readJson(file, maxBytes = MAX_INPUT_BYTES) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error(`INPUT_LIMIT ${path.basename(file)} is not a regular file`);
    if (stat.size > maxBytes) throw new Error(`INPUT_LIMIT ${path.basename(file)} exceeds ${maxBytes} bytes`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  catch (error) {
    if (error.message.startsWith('INPUT_')) throw error;
    throw new Error(`INPUT_JSON ${path.basename(file)}: ${error.message}`);
  }
}

function loadReceipts(developmentFile) {
  const dir = path.join(path.dirname(developmentFile), 'verification-receipts');
  if (!fs.existsSync(dir)) return [];
  const names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  if (names.length > MAX_RECEIPTS) throw new Error(`INPUT_LIMIT verification-receipts contains more than ${MAX_RECEIPTS} JSON files`);
  let totalBytes = 0;
  return names.map((name) => {
    const file = path.join(dir, name);
    const size = fs.statSync(file).size;
    totalBytes += size;
    if (totalBytes > MAX_RECEIPT_TOTAL_BYTES) throw new Error(`INPUT_LIMIT verification-receipts exceeds ${MAX_RECEIPT_TOTAL_BYTES} bytes`);
    return readJson(file, MAX_RECEIPT_BYTES);
  });
}

function usage() {
  return [
    'usage: node bin/validate-real-moves.mjs <development.json> <review-manifest.json> <corpus-descriptor.json> [--stage contract_fixture|pilot|development] [--report-json]',
    '',
    'Validates local JSON and sibling verification-receipts/*.json without network access.',
  ].join('\n');
}

export function runCli(argv = process.argv.slice(2)) {
  if (argv.includes('-h') || argv.includes('--help')) { console.log(usage()); return 0; }
  const positional = argv.filter((arg, index) => !arg.startsWith('-') && argv[index - 1] !== '--stage');
  if (positional.length !== 3) { console.error(`INPUT_USAGE ${usage()}`); return 2; }
  const stageIndex = argv.indexOf('--stage');
  const stage = stageIndex >= 0 ? argv[stageIndex + 1] : undefined;
  const known = new Set([...positional, '--stage', '--report-json', stage].filter(Boolean));
  const unknown = argv.filter((arg) => !known.has(arg));
  if (unknown.length || (stageIndex >= 0 && stage === undefined) || (stage !== undefined && !STAGES.has(stage))) { console.error(`INPUT_USAGE invalid option/stage: ${unknown[0] || stage || '<missing>'}`); return 2; }
  try {
    const [developmentFile, reviewFile, descriptorFile] = positional;
    const result = validateArtifacts(readJson(developmentFile), readJson(reviewFile), readJson(descriptorFile), {
      stage,
      receipts: loadReceipts(developmentFile),
    });
    if (argv.includes('--report-json')) console.log(JSON.stringify(result.ok ? result.report : {
      schema_version: 'untangle.real-move-validation-errors/v1alpha1',
      valid: false,
      invariant_ids: [...new Set(result.errors.map((entry) => entry.invariant))],
    }, null, 2));
    if (!result.ok) {
      for (const error of result.errors) console.error(`${error.invariant} ${error.message}`);
      return 1;
    }
    if (!argv.includes('--report-json')) console.log(`real-move corpus valid: ${result.report.counts.cases} synthetic contract cases`);
    return 0;
  } catch (error) {
    console.error(error.message.startsWith('INPUT_') ? error.message : `INPUT_JSON ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) process.exit(runCli());
