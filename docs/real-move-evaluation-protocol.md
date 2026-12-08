# Real-move development and blinded-evaluation protocol

Status: WP15A implementation candidate  
Contract: `untangle.real-move-corpus/v1alpha1`  
Classification: `internal_only`

This protocol governs a source-free development corpus and the shape of a future
blinded evaluation. It does not define a matcher, threshold, production entity
identity, renderer fact, or customer-facing performance claim. The committed
WP15A artifacts contain only explicit synthetic data.

## 1. Artifact and identity boundary

The contract has three committed semantic artifacts and optional verification
receipts:

1. `development.v1alpha1.json` contains repositories, exact comparisons,
   corpus-local observations, proposed assertions, mappings, evidence basis,
   discovery/bias fields, and the three independent completeness axes.
2. `review-manifest.v1alpha1.json` binds that content, every case, endpoints,
   base/head objects, assertion/evidence digests, reviewer decisions, declared
   independence, conflicts, and final adjudication. It never contains
   `corpus_id`.
3. `corpus-descriptor.v1alpha1.json` is exactly the acyclic descriptor plus its
   own ID. It contains no timestamps or workflow fields.
4. `verification-receipts/*.json` are offline-verifiable records. A real case
   refers to a receipt by digest; the CLI loads JSON receipts from that sibling
   directory and never follows a path from hostile input.

The four normative IDs use RFC 8785 canonical JSON, UTF-8 domain separation, and
SHA-256 exactly as specified by WP15. Inputs must contain only Unicode scalar
values; lone UTF-16 surrogates are rejected before canonicalization:

| ID | Domain | Preimage |
|---|---|---|
| `observation_id` | `untangle:real-move-observation:v1alpha1\n` | exact schema/repository/commit/path/blob/declaration object |
| `content_id` | `untangle:real-move-content:v1alpha1\n` | complete semantic development content |
| `review_manifest_id` | `untangle:real-move-review-manifest:v1alpha1\n` | complete semantic review manifest |
| `corpus_id` | `untangle:real-move-corpus:v1alpha1\n` | exact descriptor named by WP15 |

Only root timestamps, display aliases, and workflow comments are operational and
excluded from content/review identity. The validator rejects those names below
the document root, preventing semantic data from being smuggled into an excluded
field. Content also excludes its own ID and later review/corpus IDs; review
excludes only its own ID and root operational fields. The descriptor ID preimage
is exactly `{schema_version, content_id, review_manifest_id,
semantic_policy_versions, classification}`.

WP15 does not pin domains for supporting evidence, proposed-assertion, decision,
or receipt digests. This alpha implementation therefore uses
`sha256(JCS(tagged/versioned object))`, rendered in `sha256:<hex>` form. These are
supporting digests, not additional semantic IDs. Specifically:

- assertion-basis digest: its version-tagged immutable descriptor;
- proposed-assertion digest: `{proposed_assertion, mappings}`;
- receipt digest: the complete version/kind-tagged receipt excluding its own
  digest, verification timestamp, and root workflow comment;
- reviewer decision-record digests: opaque, source-free digests supplied by the
  future review system and required to be distinct.

These alpha-local mechanics require independent WP15A review before any real
collection. They make no C01/C02 production compatibility promise.

## 2. Source-free observation and relation rules

An observation is local to one exact comparison endpoint. Its ID includes a
1-based inclusive declaration locator and declaration digest. Its separate
identity-evidence descriptor contains only language, canonical case-sensitive
repository path, qualified name, and symbol kind; a line number is never identity
evidence.

All mappings are chronological: every source observation is on the exact base
commit and every target observation is on the exact head commit. Re-signing a
head-to-base case does not make it eligible or valid.

A present signature stores only normalizer ID/version and a digest of the
normalized signature. An unavailable signature stores a bounded reason and no
normalizer or digest. Raw/normalized signature values, source, snippets,
docstrings, analyzer-native fields, checkout paths, secrets, and arbitrary
annotations are forbidden.

Because `signature_changed` is a required boolean while an unavailable signature
cannot be compared truthfully, v1alpha1 applies the conservative rule:

- mappings may use only endpoints whose signatures are present;
- unavailable-signature endpoints may appear only in unresolved cases with no
  mappings; and
- unavailable endpoints are never quota- or evaluation-eligible.

This avoids inventing a third truth value or silently changing the parent
contract. A later need for mappings over unavailable signatures is a contract
review, not a validator relaxation.

Relation, control, and adjudication remain orthogonal:

- `confirmed` has one relation and no control;
- `rejected` has one control and no relation;
- `ambiguous`, `disputed`, and `pending` have neither;
- reviewed choices are recorded separately from mappings, so ambiguity is not
  forced into a relation cardinality; and
- mappings are directed base to head, cover the applicable endpoints, carry the
  four exact transformation booleans, and obey the rename/move/move-and-edit/
  split/merge truth table.

Inversion swaps endpoints, mapping direction, reviewed choices, base/head
assertion-basis objects, and source/target evidence bindings; it then recomputes
the evidence descriptor digest. It changes split to merge and merge to split and
retains all four symmetric transformation booleans. It is a fixture property
only; it does not implement C02 reconciliation.

## 3. Evidence, review, and eligibility

An assertion basis is a version-tagged descriptor bound to repository,
comparison, exact base/head objects, source/target observations, and an immutable
digest locator. A mutable URL never stands alone. A single-reviewer hypothesis is
qualitative only.

License evidence for a real repository is commit-addressed. The legacy
`licenses.base` and `licenses.head` slots each carry `commit_object`; bounded
`licenses.additional_refs` records cover further retained ranges in the same
repository. Across those records, every comparison endpoint commit must resolve
exactly once and unrelated or duplicate ref bindings are rejected. Synthetic
contract fixtures may omit `commit_object` because they are never eligible.

This alpha fixture uses two complete decision records for every case, including
controls and unresolved shapes. Distinct pseudonymous reviewer IDs and decision
digests prove only **declared independence**; they do not prove organizational or
cognitive independence. Future collection must audit that fact outside the JSON
artifact. Verdict rules are deterministic:

- two non-conflicting `confirm` verdicts permit `confirmed`;
- two non-conflicting `reject` verdicts permit `rejected`;
- two non-conflicting `ambiguous` verdicts permit `ambiguous`;
- two `pending` verdicts remain `pending`; and
- any disagreement or declared conflict produces `disputed`.

Decision-record IDs are unique across the complete review manifest, not merely
between the two reviewers of one case. For `ambiguous`, `disputed`, and `pending`
adjudications, both the content mappings and final mappings must be empty;
reviewed choices retain the considered endpoint pairs without asserting truth.

Only real, confirmed, cross-file 1:1 `move` or `move_and_edit` cases with present
signatures, reviewed licenses at both refs, eligible immutable evidence, two
non-conflicting reviews, and a real successful receipt can count as positives.
Synthetic cases never count. Unknown licenses/signatures/endpoints are never
negative evidence. Rejected controls require complete label coverage before they
can count. Ambiguous, disputed, split, and merge rows count toward the
development unresolved/N-ary minimum only when the same relevant real
provenance, exact receipt, reviewed-license, present-signature, eligible-evidence,
and independent-review gates are satisfied.

Forge comparison completeness, local changed-set completeness, and label coverage
are stored and reported separately. `closed_world_evidence` can be true only for
real evidence when all three are complete. The contract fixture keeps it false
even though its synthetic axes exercise the complete shape.

## 4. Stage and resource gates

`contract_fixture` accepts only explicitly synthetic repositories/cases. Passing
it with `--stage pilot` or `--stage development` is an invariant failure, not an
under-quota success.

For a future `pilot`, the validator enforces the retained-state caps: at most five
eligible positives, eight comparison ranges, four retained real repository
families (including controls and unresolved rows, not only positives), 500 MiB aggregate
fetched pack/object bytes, 120 minutes aggregate receipt wall time, 15 minutes per
command, and 150 MiB per bare store. The protocol owner must stop collection at
the first limit hit. A final aggregate can prove that a cap was not exceeded but
cannot by itself prove chronological first-hit behavior; WP15B must retain an
ordered collection ledger in its handoff/review evidence. Ending below five is a
measured pilot yield, not a failure to be hidden.

Resource totals include every schema-valid real receipt attached to a retained
real comparison, not only receipts referenced by quota-eligible positives. Every
real receipt must also be referenced by at least one retained real case; an
orphan real receipt is an invariant failure. Thus incomplete eligibility cannot
hide fetch/time expenditure from the pilot stop.

`development` enforces the parent minima and concentration limit: 20 eligible
positives, 8 ranges, 5 families, 2 languages, 3 discovery channels, 10 positives
that are not whole-file rename discoveries, no family above 25%, 10 eligible hard
controls, and 5 ambiguous/disputed/split/merge shapes. WP15C requires its own
lease and reviewed resource budget.

Each real case requires a content-addressed successful receipt. CI validates
receipt envelope, digest, repository/comparison/object/span binding, disabled
hooks/filters/LFS/submodules/credential helpers/file protocol, Git/config data,
allowed HTTPS GitHub origin, byte/time/disk limits, and exit state without network
access. The committed synthetic receipt is shape evidence only and is deliberately
not referenced by a synthetic case.

Eligibility additionally requires the case, repository, and receipt to agree on
real provenance and the receipt to contain the exact span and blob object for
every case endpoint. A synthetic evidence locator, malformed receipt, missing
endpoint, or non-public real repository cannot contribute to any real quota.

Each comparison's enumerator identity is the exact string
`<enumerator_id>/v<version>` named by the top-level
`semantic_policy_versions.eligibility_enumerator`. The validator can prove that
declared base/head counts are non-negative and no smaller than the retained
observations on those sides. It cannot recompute the complete source/target set
digests or prove equality of the counts because the source-free corpus omits the
enumerated candidate manifests; WP15B acquisition evidence must retain and audit
those manifests.

## 5. Development use is not evaluation

All WP15 rows are readable development data. They may support category
conformance, deterministic failure analysis, and pairwise experiments. They
cannot estimate end-to-end recall, false-positive rate, or a deployment rule, and
no subset in the same readable JSON may be called a holdout.

A future evaluation packet must satisfy all of the following before labels open:

1. Evaluation repositories are disjoint by `repository_family_id`, including
   upstreams, forks, and mirrors—not merely different repository names.
2. An evaluator independent of curation and matcher implementation holds sealed
   labels. A committed digest may bind the sealed object but reveal no verdict.
3. The matcher artifact digest, features, eligibility-enumerator ID/version,
   compatibility policy, and decision rule are preregistered.
4. The sealed set is scored once. Failures, exclusions, incomplete ranges, and
   unavailable endpoints remain visible and use the preregistered treatment.
5. Opening labels burns the holdout. The rows become development data and a new
   unseen-family evaluation is required for another confirmatory test.

If genuine sealing or evaluator independence is unavailable, the exercise remains
development-only. A prospective unseen-family study is then required.

## 6. Offline commands and report boundary

From `gb-run-main/`:

```sh
node bin/validate-real-moves.mjs \
  tests/fixtures/real-moves/development.v1alpha1.json \
  tests/fixtures/real-moves/review-manifest.v1alpha1.json \
  tests/fixtures/real-moves/corpus-descriptor.v1alpha1.json \
  --stage contract_fixture --report-json
```

The report contains deterministic counts/histograms, derived eligibility counts,
and the three completeness counts. It contains no matcher metric, performance
rule, or renderer claim. RM001-RM020 mutations and metamorphic ID tests are the
contract evidence; they are not a benchmark.

The CLI executes the checked-in schema locally before semantic validation. Every
schema array is bounded; each primary artifact is limited to 16 MiB, each receipt
to 4 MiB, the sibling receipt directory to 1,024 JSON files and 64 MiB total.
Operational annotations are Unicode-normalized and scanned for source-, secret-,
and absolute-checkout-shaped values. These checks perform no network access.

## 7. Rollback and escalation

Rollback removes the schema, validator, synthetic fixtures/receipt, this protocol,
the real-move suite, and its single runner registration. It changes no production
data, active engine, generated bundle, mirror, or frozen baseline.

Stop and request a contract review if a real case needs raw source, a line or
analyzer-native production identity, a mapping with unavailable signature truth,
another closed-world completeness rule, a new supporting digest interpretation,
or a C01/C02 production identity claim.
