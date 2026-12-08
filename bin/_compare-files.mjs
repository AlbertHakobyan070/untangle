/**
 * Normalise the file lane of GitHub's compare JSON.
 *
 * `status: "renamed"` is GitHub's file-level classification. The JSON response
 * also carries `previous_filename`, but no numeric similarity score. Preserve
 * the pair as evidence; never turn it into symbol identity or invent a score
 * from line counts (additions/deletions measure churn, not rename similarity).
 */
// GitHub already returns Git paths, not host filesystem paths. Preserve them
// byte-for-byte: a backslash is legal in a Git filename and is not a Windows
// separator here.
const repoPath = (value) => typeof value === 'string' ? value : null;

export const isValidCompareFile = (file) => file !== null
  && typeof file === 'object'
  && typeof file.filename === 'string'
  && file.filename.length > 0
  && typeof file.status === 'string'
  && file.status.length > 0;

export function normaliseCompareFiles(input) {
  const present = Array.isArray(input);
  const files = present ? input : [];
  const validFiles = files.filter(isValidCompareFile);
  const valid = present && validFiles.length === files.length;
  const changed = validFiles.map((file) => {
    const status = file.status;
    const path = file.filename;
    const previousPath = repoPath(file?.previous_filename);
    const row = {
      path,
      status,
      additions: file?.additions ?? null,
      deletions: file?.deletions ?? null,
      changes: file?.changes ?? null,
    };
    if (status === 'renamed') row.rename = { previous_path: previousPath };
    else if (previousPath !== null) row.previous_path = previousPath;
    return row;
  });

  const renamed = changed
    .filter((file) => file.status === 'renamed')
    .map((file) => ({
      from: file.rename?.previous_path ?? null,
      to: file.path,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      changes: file.changes,
    }));

  // GitHub caps the comparison file list at 300. Exactly 300 may happen to be
  // complete, but it cannot be proven from this response, so stay conservative.
  const truncated = present ? files.length >= 300 : null;
  return { changed, renamed, truncated, complete: valid && !truncated };
}
