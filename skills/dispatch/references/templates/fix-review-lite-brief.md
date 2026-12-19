# Fix-review-lite brief

## Objective

{{subject}} Check each citation against its source, and each claim that data is written or read against the code. Search consumers for each qualifier, branch or field the diff deletes or narrows. Read each claim as a finding under the grounding rules. Never rule on findings. Work read-only: output only your reply; launch no subagents.

{{fixBar}}
{{proportionality}}{{altitude}}
{{grounding}}

## Reading bound

Read only the inputs and the files they name, the listed citations and matches, and consumer search hits. Run the search from the repository root, replacing `<name>` with one argument quoted for your shell: `{{consumerSearch}}`. Add `-w` before `-e` when the name starts and ends with a word character.

## Reply

Reply inline within {{replyLimit}} UTF-8 bytes as `{kind, claim, citation}`, with `kind` one of:

- `false citation`: its source does not support it.
- `contradiction`: two statements cannot both hold.
- `broken consumer`: it relied on what the diff deletes or narrows.
- `unmet acceptance`: a fix misses its requirement's acceptance or the fix bar.
- `unhandled mechanism`: an added mechanism leaves a reachable state unhandled that Proportionality says to handle.

List any unread remainder as open items.

## Evidence

{{evidence}}

## Accepted findings

{{questions}}

## Inputs

- Repository root: `{{repositoryRoot}}`. Relative paths resolve against this root.
{{inputs}}{{withheld}}
