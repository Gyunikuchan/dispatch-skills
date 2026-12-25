# Walkthrough story

`report render` builds the walkthrough page, one HTML file, from the records, the delivered diff and a story that you write to `<session>/<plan stem>.story.json`. The toolkit adds status, proof labels, code and diffs itself, so write only the story. `report render` returns `story.problems`, each with the part to fix; `worktree deliver` and `report complete` refuse `story-required` until there is none.

## Story

The reader has not seen the task, the repository or this session, and decides from the page whether to trust the change. Write plain language about observable behaviour, and explain each term that the reader cannot know.

```json
{
  "title": "You can now ask for another review round at any time",
  "outcome": "A finished review no longer blocks a second look.",
  "why": {
    "text": "A late doubt had no way back into review.",
    "detail": { "label": "How it showed", "text": "The request was refused." }
  },
  "flow": {
    "before": ["Review ends", "A second request is refused"],
    "after": ["Review ends", "A second request starts a new round"]
  },
  "ideas": [
    {
      "title": "An extra round is allowed",
      "before": "The request was refused once the review had passed.",
      "after": "The request starts one more round.",
      "code": [
        { "path": "src/rounds.ts", "lines": "12-20", "note": "The new rule" }
      ],
      "proof": [
        { "refs": ["A1.1"], "text": "A request after a pass starts a round." }
      ]
    }
  ],
  "risks": [
    {
      "text": "Rounds can be requested without end.",
      "effect": "Review cost grows with each request."
    }
  ],
  "undo": { "text": "Revert the commit; no stored data changes." },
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
| `flow` (optional) | How did the steps go before, and how do they go now? |
| `ideas` | What changed, which lines show it and what proves it? |
| `risks` | What could still go wrong, and who feels it (`effect`)? |
| `undo` | How do I take the change back? |
| `checks` | What can I try to see it work? |

- Shape: at least one idea and one risk, and 1 to 3 checks. A check takes `run` (a command), `path` (a file to read) or neither. Unknown keys are refused.
- Ideas: the first three show in full. Each further one shows its title and expands to the rest.
- Word limit: 500 visible words, split on whitespace. `detail.text` and everything but the title of the fourth and later ideas do not count.
- Detail: any of `why`, an idea, a risk, `undo` and a check takes `detail: {label, text}`. Add it to explain a visible point further; never put the only sign of a problem there.
- IDs: name no requirement, decision, criterion, task, finding or claim ID outside `refs`, `ref` and the path of a delivered file. Say what the thing is instead.
- Citations: every idea cites at least one file of the delivered diff. `lines` is `"n"` or `"n-m"` on the new side: at most 25 diff lines inside one hunk, removed lines included, with at least one changed line. `note` says what to look for.
- Proof: each `refs` entry is a claim ID of the verification record, else a criterion ID. A `missing` criterion proves nothing. The toolkit labels the line by its weakest ref, so write what the proof shows and leave the grade to the label.

## Field notes

- `code[].side`: `"old"` reads `lines` on the removed side; the default is `"new"`.
- `gaps`: `[{ "ref": "SC3", "text": "…" }]` rewords an unproved claim or missing criterion in plain words. The page lists it either way.
- A delivered diff with no file (no-op): an idea needs no citation, so give `code` as `[]`.
- A binary, generated, withheld or empty file has no shown diff: cite its `path` without `lines`.
