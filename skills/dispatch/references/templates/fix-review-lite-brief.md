# Fix-review-lite brief

## Objective

{{subject}} Check that each citation's source supports its sentence. For each claim of data production or consumption, find the code that writes or reads it. Search consumers for each qualifier, branch or field the diff deletes or narrows; report a consumer that relied on it as a broken consumer. Report only false citations, contradictions, broken consumers, unmet requirement acceptance (including an alternative fix that misses the fix bar) and unhandled mechanisms (an added mechanism that leaves a reachable state unhandled where Proportionality says handling earns its place). Read each claim as a finding under the grounding rules. Never rule on findings. Edit no file.

{{fixBar}}
{{proportionality}}
{{grounding}}

## Reading bound

Read only the inputs and the files they name, the listed citations and matches below, and consumer search hits; never read a withheld path, even as a search hit.

Run the consumer search from the repository root, replacing `<name>` with one argument quoted for your shell: `{{consumerSearch}}`. When the name starts and ends with a word character, add `-w` before `-e`.

## Reply

Reply inline within {{replyLimit}} UTF-8 bytes as `{kind, claim, citation}`. List any unread remainder as open items.

## Evidence

{{evidence}}

## Accepted findings

{{questions}}

## Inputs

- Repository root: `{{repositoryRoot}}`. Relative paths resolve against this root.
{{inputs}}

- Withheld paths. Do not read them:

{{withheld}}
