# Exit codes and `summary.json`

What a CI step or a bot reads after a run.

`diopsis run` exits `0` when every capture matched its baseline and `1` otherwise — a changed
capture, a missing baseline, a story that failed to render, or nothing to capture at all. That
single code is the whole CI contract; everything richer is in `summary.json`.

## `summary.json`

Written beside the report on every run. This is the contract to build against — a PR bot, a
dashboard, or an agent wiring Diopsis into something else reads this, not the terminal.

```json
{
  "diopsis": 1,
  "createdAt": "2026-08-06T20:22:16.947Z",
  "platform": "darwin",
  "arch": "arm64",
  "mode": "run",
  "snapshotDir": "__screenshots__",
  "totals": {
    "stories": 7, "captures": 13,
    "unchanged": 8, "changed": 5, "new": 0, "renderFailed": 0, "failed": 0
  },
  "changedStories": ["card--default", "card--long", "card--wide-only"],
  "captures": [
    {
      "storyId": "card--default",
      "storyTitle": "Card",
      "storyName": "Default",
      "width": 320,
      "status": "changed",
      "snapshotPath": "card--default/320w-darwin-arm64.png",
      "diffPixels": 2684,
      "diffRatio": 0.03,
      "error": "Error: expect(page).toHaveScreenshot(expected) failed\n\n  2684 pixels ...",
      "timing": { "load": 212, "settle": 164, "shot": 41, "compare": 388, "retake": 640 },
      "artifacts": {
        "actual": "test-results/diopsis-card--default-320-chromium/card--default/320w-darwin-arm64-actual.png",
        "diff": "test-results/diopsis-card--default-320-chromium/card--default/320w-darwin-arm64-diff.png",
        "expected": "../__screenshots__/card--default/320w-darwin-arm64.png"
      }
    },
    {
      "storyId": "nondeterminism--animation",
      "storyTitle": "Nondeterminism",
      "storyName": "Animation",
      "width": 320,
      "status": "unchanged",
      "snapshotPath": "nondeterminism--animation/320w-darwin-arm64.png",
      "timing": { "load": 98, "settle": 151, "shot": 37, "compare": 0 },
      "artifacts": {
        "expected": "../__screenshots__/nondeterminism--animation/320w-darwin-arm64.png"
      }
    }
  ]
}
```

| Field | Type | Notes |
|---|---|---|
| `diopsis` | `1` | Format version. Bumped only on a breaking change to this shape |
| `createdAt` | ISO-8601 string | When the run started |
| `platform` / `arch` | string | The `process.platform` and `process.arch` that produced the run — the same pair in every `snapshotPath` |
| `mode` | `"run"` \| `"update"` | Whether baselines were verified or regenerated |
| `unreadable` | `true` | Present only when some results could not be read: those captures are missing from this file, and the run failed |
| `snapshotDir` | string | The configured baseline directory, as written |
| `totals` | object | Counts per status, plus `captures` and the distinct `stories` behind them; a run with the layout audit on adds `layoutFindings` |
| `changedStories` | string[] | Story ids with at least one capture needing review, sorted. Usually all a bot needs |
| `captures` | object[] | **Every capture the run shot**, in plan order — not only the interesting ones. A full run shoots every capture it planned; a change-aware run (`--changed`) shoots the affected ones and lists the rest under `carried` |
| `carried` | object[] | Change-aware runs only: the planned captures the run did not shoot, each `{ storyId, width, mode?, state? }`; their baselines stand. `totals.carried` counts them |
| `affected` | object | Change-aware runs only: what the affected set was decided against, `{ base, mergeBase, changedFiles, full? }`; `full` names the reason the run had to shoot the whole matrix |

Per capture: `status` is one of `unchanged`, `changed`, `new`, `render-failed`, `failed`.
In an update, `new` and `changed` say what was done to the baseline: written for the first time,
or rewritten with different pixels. They need no review, so `changedStories` leaves them out.
`diffPixels` and `diffRatio` appear only when the comparator reported them. A changed capture
also carries `regions` — up to 20 boxes `{ x, y, width, height, pixels }` in image pixels,
largest first, with `regionsDropped` counting any beyond that — and `size`, the dimensions of
its render. `error` appears only when something failed, and `artifacts` holds whichever of `expected`, `actual`, `diff` and `shot` exist, as
paths **relative to `outputDir`** so a run stays portable when the directory is moved or
downloaded from CI. A capture the layout audit measured carries
`layout: { findings: [...], total, counts, candidateCap?, walkTruncated? }` — present when
it found nothing, too, so a measured-clean width is told apart from a width nothing
measured. `findings` is capped for reading while `total` and `counts` cover everything
detected, and `candidateCap` or `walkTruncated` mark an audit that judged only part of the
page; `shot` is that audit's evidence screenshot, taken only of a capture with findings,
masked like any other capture, and never adoptable as a baseline.

`timing` says where a photographed capture's time went, in whole milliseconds: `load` from
clearing the previous story to the parsed document, `settle` for the waits after it, `shot`
for the interaction state, clip and screenshot, and `compare` for the pixel comparison, which is
`0` when the screenshot's bytes equalled the baseline's. A capture photographed from the load
of a narrower width (`shareLoads`) loaded nothing: its `load` is `0`, and `settle` covers the
resize and the waits after it. `discarded` is the time spent on such a shared load when it
did not show the baseline, before the fresh load the other phases then describe. `retake` is
the time spent on fresh loads of a capture that differed, and `audit` the accessibility audit.
Those three appear only when they happened. A capture whose story never finished loading has no
`timing`; one that failed after that — in the shot, a retake or an audit — keeps the phases
measured before the failure, and a phase that failed reads `0`.

Two things are deliberate. `captures` lists every capture the run shot rather than only the changed
ones, so a consumer can diff one run's coverage against another's; for a change-aware run that
means reading `captures` and `carried` together. And `status` is not Playwright's
pass/fail: "a baseline did not exist yet" and "this looks different" both present as a failing
test and call for opposite responses, so they are separate states here.

