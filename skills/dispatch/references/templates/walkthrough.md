# Walkthrough story

`report render` builds the walkthrough page, one HTML file, from the records, the delivered diff and a story that you write to `<session>/<plan stem>.story.json`. The toolkit adds status, proof labels, code and diffs itself, so write only the story. `report render` returns `story.problems`, each with the part to fix; `worktree deliver` and `report complete` refuse `story-required` until there is none.

## Story

The reader has not seen the task, the repository or this session, and decides from the page whether to trust the change. Write plain language about observable behaviour, and explain each term that the reader cannot know.

```json
{
  "title": "You can ask for another review at any time",
  "outcome": "A finished review no longer blocks a second look.",
  "why": {
    "text": "A late doubt had no way back into review.",
    "detail": { "label": "How it showed", "text": "The request was refused." }
  },
  "diagram": [
    { "name": "Before", "steps": ["Review ends", "- A request is refused"] },
    {
      "name": "After",
      "steps": ["Review ends", ["Old result stays", "+ A new round starts"]]
    }
  ],
  "ideas": [
    {
      "title": "An extra round is allowed",
      "before": "The request was refused once the review had passed.",
      "after": "The request starts one more round.",
      "code": [
        { "path": "src/rounds.ts", "lines": "12-20", "note": "The new rule" }
      ],
      "proof": [{ "refs": ["A1.1"] }]
    }
  ],
  "risks": [
    {
      "text": "Rounds can be requested without end.",
      "effect": "Review cost grows with each request."
    }
  ],
  "undo": { "text": "A revert is enough; no stored data changes." },
  "checks": [
    {
      "title": "Ask twice",
      "why": "The second request must start a round.",
      "run": "npm test"
    }
  ]
}
```

| Part | Answers for the reader |
| --- | --- |
| `title`, `outcome` | What can I now do or expect? One sentence each. |
| `why` | What problem made the change necessary? |
| `diagram` (optional, in the story and in an idea) | How did the steps go before and how do they go now, where does the change fit, or what happens in each case? |
| `ideas` | What changed, which lines show it and what proves it? |
| `risks` | What could still go wrong, and who feels it (`effect`)? |
| `undo` | What else must I know to take the change back? |
| `checks` | What can I try to see it work? |

- Shape: at least one idea and one risk, 1 to 3 checks. A check takes `run` (a command), `path` (a file to read) or neither. Unknown keys are refused.
- Ideas: the first three show in full, each later one as a title that expands.
- Diagram: add one only where it explains faster than the text, and never repeat one. It takes 1 to 4 rows `{name, steps}`, `name` optional; a row takes 1 to 5 steps in order; a step is one short label or a list of 1 to 3 labels side by side. Start a label with `+ ` when it is new or changed, and with `- ` when it is the problem or removed.
- Word target: at most 500 visible words, split on whitespace; `detail.text`, `updates` and the folded part of an idea do not count. `report render` reports an excess, and nothing refuses it.
- Detail: `why`, an idea, a risk, `undo` and a check take `detail: {label, text}`. Use it to explain a visible point, never as the only sign of a problem.
- Undo: point at no list, command or number of commits: a squash changes them, and the page adds its own revert command.
- IDs: name no requirement, decision, criterion, task, finding, claim, issue or concern ID outside `refs`, `ref` and delivered file paths. Say what the thing is instead.
- Citations: every idea cites at least one file of the delivered diff. `lines` is `"n"` or `"n-m"` on the new side: at most 25 diff lines inside one hunk, removed lines included, with at least one changed line. `note` says what to look for.
- Proof: `refs` are claim IDs of the verification, else criterion IDs; a `missing` criterion proves nothing. The page prints each cited record and its screenshot, so cite the claims that show the idea best. Add `text`, which replaces the recorded words, only where a record is unclear.

## After a follow-up

First make every part describe the work as it now stands, because a new reader never saw the first version. Then add to `"updates": ["…"]` one line for each follow-up, oldest first: what changed and why, in your own words, never as a chat quote, and at most 40 words. Call it an update, because "follow-up" and "reopened" mean nothing to the reader. Name no commit: the page adds them.

## Field notes

- `code[].side`: `"old"` reads `lines` on the removed side; the default is `"new"`.
- `gaps`: `[{ "ref": "SC3", "text": "…" }]` rewords an unproved claim or missing criterion. The page lists it either way.
- A delivered diff with no file (no-op): an idea needs no citation, so give `code` as `[]`.
- A binary, generated, withheld or empty file has no shown diff: cite its `path` without `lines`.
