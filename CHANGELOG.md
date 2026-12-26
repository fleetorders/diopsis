# diopsis

## Unreleased

### Patch Changes

- An update no longer fails when the layout audit measures a width no baseline covers: that
  width writes nothing, and the update now reads it as intended. A width whose comparison
  matched keeps the layout audit's evidence screenshot, so a finding reported in report mode
  shows the picture it is about.
- Run artifacts no longer carry what the masks exist to keep out: Playwright's
  `error-context.md` — an aria snapshot of the whole page, masked regions included as plain
  text — is removed when the run ends, before a CI job can upload it. A layout-only width in
  report mode can no longer fail a run whose comparisons all passed: a story that hides its
  contents at the breakpoint is recorded as unmeasured at that width instead. Masked
  identifiers reach no finding: the mask regions are resolved by Playwright's own selector
  engine, so `css=`-prefixed and shadow-crossing selectors mark their elements where the
  page's CSS engine would have rejected the string.
- The layout audit's judgements follow what paints: an element inside a positioned wrapper
  the wrapper's own frame does not place is no longer clipped against that frame (its
  overlap outside is found), a container laid out right-to-left reports content hidden past
  its right edge (which no scroll extent sees), a control's own overflowing label counts as
  the text its container cuts off, a viewport-fixed element is never blamed for sideways
  scrolling, and a page whose root or body clips horizontal overflow reports no sideways
  scroll. A shard that reruns empty — narrowed by a filter, or with nothing affected —
  clears the previous run's artifacts instead of shipping them as its own, and the shard
  cleanup refuses to delete a snapshot directory configured to overlap the copies.
- The layout audit sees the pages it was missing: content inside open shadow roots, sideways
  scrolling from an unbreakable word or a right-to-left row, and elements past a container's
  left or top edge (which the scroll extents cannot see) are all measured now, and nested
  Storybook render roots are walked once instead of measured over themselves. The layout
  evidence screenshot wears the masks the compared captures wear, so a region configured to
  be hidden never reaches the report or CI artifacts. A capture both audits flag keeps both
  on its record — an accessibility failure no longer hides the layout findings of the same
  run. Findings are counted before the report's display cap, and an audit that judged only
  part of the page (capped candidates, or a walk that stopped at its limit) says so instead
  of reading as clean. Embedded layout screenshots resolve in the report again. `merge`
  refuses a shard summary naming an artifact outside its own directory, and moving a width
  from `viewports` to `layout.widths` lets `prune` clean up its now-obsolete baseline. The
  pushed-commit audit no longer clobbers the caller's Git index when a push runs from a
  linked worktree with Git environment names exported.
- The layout audit keeps improving at the edges it was added for: an audit whose coverage was
  capped or truncated says so in the terminal and the report even when it found nothing, a
  plain container wider than the viewport is named as the sideways scroll itself, content
  clipped at a container's left or top edge is a cut-off finding, slotted content is judged
  where its slot renders it (hidden by a transparent wrapper, marked intended by one), a
  viewport-fixed element paints outside its ancestors' overflow, and the evidence screenshot
  follows the capture's framing — a component capture is evidenced by the component.
- Sharded runs carry their before-images inside their own directories, so shards merge
  wherever they were downloaded; `merge` also refuses an artifact reached through a symlink
  leading outside its shard. The pushed-commit audit refuses tracked names that collide
  case-insensitively, rather than writing one through the other.
- The layout audit judges what actually paints: a positioned element is cut only by the
  boxes on its containing-block chain (so a popover escapes an `overflow: hidden` wrapper it
  was wrongly clipped against), a wrapped inline control is judged per line instead of by
  its bounding hull, the text of a `display: contents` element and of a slot's assigned
  content is measured under the ancestry it renders under, and a sideways scroll is
  reported even when no measured element reaches past the edge. Left- and top-edge clipping
  is derived from the walk itself, so it has no separate scan to fall behind, and an element
  inside a masked region is never named by its selector in a finding.
- A shard's baselines are copied only when both ends resolve inside their directories, and a
  rerun of the same shard rebuilds them rather than shipping the earlier run's screenshots;
  shards from before baselines travelled inside them now merge, with their before-image left
  out and a warning, instead of being refused whole. The pushed-commit audit verifies every
  materialised path's bytes against the tip it audits and refuses to write through a
  symlinked path component, under whatever spelling the filesystem folds.
- A capture that fails in an update without writing its baseline — a story with no baseline
  that times out, say — is recorded as failed instead of new, so a merged run fails the way the
  update itself did instead of passing it.
- With the accessibility audit on, the audited capture always loads fresh. A project whose
  widths are configured widest first had that capture audited on a page resized from the
  narrowest width, not on the one a load at its own width shows.

## 0.4.0

### Minor Changes

- ae90bb4: Runs cost less CPU, which matters most on small machines and CI runners. The browser keeps the
  Storybook build for the whole run instead of fetching it for every capture, and a screenshot
  whose bytes equal its baseline's is unchanged without the pixel comparison. A changed capture
  is retaken in the same browser instead of restarting it; the run still fails on it. Because
  the Diopsis reporter now decides that failure, `run` refuses a Playwright `--reporter` passed
  after `--`, which would replace it. Diopsis now needs `@playwright/test` 1.52 or later, the first
  version that hands a reporter each result's own annotations; `run` refuses an older one.
  
  The default worker count is now one per CPU the run may use, within its memory, read from
  container limits rather than the host's CPU count; the run header and `doctor` say how many
  and why. A `workers` percentage is taken of those CPUs too.
  
  `summary.json` gives every photographed capture a `timing` field: where its time went, phase
  by phase.
- 5cfb0c0: The widths of a story now share one page load. The story loads at its narrowest width and the
  page is resized for each wider capture. On Storybooks of public component libraries, verifying
  an unchanged build at two or three widths took about a quarter less CPU: more where stories
  render quickly, less where they spend their time waiting. A capture taken from a shared load
  counts only when no pixel of it differs from its baseline by more than `compare.threshold`: the
  allowance for a number of differing pixels never applies to it, and anything else is loaded
  fresh and compared as before. One kind of change can pass unseen: one that shows only when a
  story loads at the wider width and that a resize does not bring out. `shareLoads: false` loads
  every capture fresh, for where that matters. In `summary.json`, a capture taken from a shared
  load has `timing.load` `0`, and `timing.discarded` is the time of a shared load that was not
  used.

### Patch Changes

- 901bf59: A `diopsis:active` capture now presses an element outside the visible part of the page; it used to
  photograph it unpressed. Baselines of such captures show as changed once and need accepting.
- cf5a995: A story that throws while Diopsis is already waiting for it is reported with its own error.
  It used to hold the capture until `stabilize.settleTimeout` and report that timeout instead.
- 94685a3: Bumped the dev-only `launch-editor` transitive dependency to 2.14.2 to clear
  its high audit advisories (GHSA-587h-7wmj-h5pm, GHSA-698v-4r3x-3vcv,
  GHSA-r825-w8mm-5pxw). The package is pulled only through `@changesets/cli`,
  so published installs are unaffected; this keeps development installs clean.
- 7bd59c4: Bumped the dev-only `shell-quote` transitive dependency to 1.12.0 to clear a
  critical audit advisory (GHSA-pqg4-j6r4-53mv). The package has no runtime
  dependencies, so the advisory never reached published installs; this keeps
  development installs clean.
- 501399e: `diopsis update` says what it wrote. It used to count every baseline as unchanged; now new
  baselines and rewritten ones are counted apart, and each rewritten one is listed.
  
  `summary.json` carries `unreadable: true` when some results could not be read, instead of
  looking like a smaller run. An update whose results lack the record of what was written now
  fails rather than counting those captures as unchanged.

## 0.3.1

### Patch Changes

- bf5f1ec: Public repository shape: the README is shorter with the configuration, command and summary.json reference under docs/, the design record moves to docs/decisions.md, and `init` formats its estimated weight the same way every other surface does.
- 3276a27: Accepting a merged sharded run now works: `accept --from .diopsis/merged` adopts the images
  kept in the shard directories beside it, and a single shard's report offers accept commands
  for that shard's own directory. The capture wait no longer photographs a story before a
  one-off timer scheduled late in the network quiet has fired. `run --changed` and `trace` now
  work for a project in a subdirectory of its repository, and `trace` reports the run's own
  output as ignored, the same way a run treats it. `init --force` keeps every value of the
  config it rewrites, and refuses to replace a config it cannot load. `accept` refuses an
  `accessibility.json` that is not valid JSON instead of rewriting it. `merge` refuses a
  malformed shard summary with a message instead of crashing, `--shard` rejects more than 1024
  shards, an oxipng batch that hangs is stopped after five minutes, and the report links an
  accessibility rule's help only when its address is a web address.

  The diff report no longer offers to accept reviewed captures, says when the filters alone
  empty the view, and names each capture's interaction state. `doctor` names the ignore rule,
  file and line, that hides the baselines.

## 0.3.0

Upgrading from 0.2: a config's `viewports` must now name a `default` set — write `default: []`
to keep capturing only tagged stories — and the supported Node floor is 18.11. Everything else
is additive.

### Minor Changes

- e79296e: The report copies one `accept` command for exactly the stories you ticked reviewed, warning
  when a story still has unticked changed captures; side-by-side panes scroll and zoom together.
- 238eafd: Accessibility findings beside the pixels: `accessibility: 'report'` or `'fail'` audits each
  story's render with the project's own `axe-core` (an optional peer dependency), records
  accepted findings in an `accessibility.json` beside the baselines that `diopsis accept`
  adopts, and adds an Accessibility filter and per-capture findings list to the report. A
  `diopsis:a11y=off` tag opts a story out.
- fe601ea: Captures wait for a story's play function to finish, and a play function that throws makes the
  capture `render-failed` with its own error message; render failures now show the story's
  error without stack frames.
- 2eaa3ce: `diopsis run --changed [base]` captures only the stories the changed files can reach through the
  build's module graph (`storybook build --stats-json`) and carries the rest; anything it cannot
  prove harmless runs everything. `diopsis trace <file>` shows the chain from a file to its stories.
- 04bc2d9: The report shows where a capture changed: changed regions are outlined on the overlay, `n` and
  `N` step through them, overview tiles crop to the largest one, and `summary.json` records them.
- 6e106e6: `run` counts the stories it actually captures and says exactly why there is nothing to capture;
  terminal numbers and story order no longer depend on the machine's locale; `doctor --json`
  prints the audit as JSON; doctor checks ignore rules the way git applies them, fails when a CI
  file runs a different Playwright image than the config pins, and warns when the installed
  Playwright does not match that image; `init --force` keeps the replaced config's paths, widths
  and image.
- 9cae37d: `capture: 'component'` (or the `diopsis:component` story tag) photographs just the rendered
  component, padded by 8 px, instead of the whole canvas; `diopsis:page` opts a story back out.
- fe9139d: The report opens with an overview: a thumbnail of every capture that needs review, in review
  order, following the filter and search; click one to jump to it, press `o` to hide it.
- 28b5d0b: `diopsis diff [base]` renders the report for the baseline changes a branch makes — changed,
  added and removed baselines against `origin/main` or a ref you name — straight from git,
  without a browser run.
- 7324ed5: A capture that differs is taken again from a fresh load; if it then matches it is reported as
  unstable rather than changed and does not fail the run (`stabilize.retries`, default 1).
- 7aba569: Interaction states: `diopsis:hover=`, `diopsis:focus=` and `diopsis:active=` story tags capture
  the story again with an element hovered, keyboard-focused or held pressed, each with its own
  baseline and a state filter in the report.
- ef0da3f: Modes: name sets of Storybook globals (a dark theme, a right-to-left locale) in `modes`, and
  every story is also captured in each, with its own baselines, a mode filter in the report and
  `diopsis:modes=` tags to restrict a story.
- fd990a8: Captures no longer pay a fixed half-second network-idle window each: the runtime watches the
  page's requests and short pending timers instead, which made a benchmark verify run of 208 simple
  captures about a quarter faster while still waiting for a fetch that starts after a short delay.
- c94b415: Each Playwright worker now reuses one page for all its captures, clearing every kind of stored
  state between stories, which cut a benchmark verify run of 208 simple captures from about 25 s to about 17 s.
- d83aa57: The report can switch every capture to one comparison mode at once, from the toolbar or with
  Shift+1–4, while each capture's own buttons still change just that capture. A capture that
  cannot show the chosen mode keeps its own view.
- 7ff2b8a: Per-story tolerance: `diopsis:threshold=`, `diopsis:max-diff-ratio=` and
  `diopsis:max-diff-pixels=` tags, plus a `compare.maxDiffPixels` config option. Stories that
  compare more loosely than the config are counted by `run`, named by `doctor` and recorded in
  `summary.json`.
- 166b9a3: `compress: 'auto'` recompresses baselines losslessly with oxipng when it is installed, after
  `update` and `accept`, and verifies every file's pixels are unchanged before keeping it.
- e727d15: Commands refuse flags that are not theirs instead of ignoring them, so `accept --grep` no
  longer adopts the whole run; the config is validated on load with every problem reported at
  once; `viewports.default` is required (an empty array captures only tagged stories); `accept`
  takes several story ids, adopts only changed and new captures, and copies nothing from an
  incomplete run artifact; new captures are recognised without reading Playwright's message
  wording; `diopsis --version` and `diopsis help` work.
- 3f4e292: The report embeds each distinct image once and, past its size budget, loads the remaining
  images from the files beside it instead of leaving them out, so large runs keep every image.
- b21efbd: `diopsis run --shard <i>/<n>` splits a run across machines by story, `diopsis merge` combines the
  shards into one report and verdict, and `accept --from <dir>` accepts from the merged run.
- 925d999: `budget: { weight, captures }` makes doctor fail when the baseline set outgrows it; `diopsis
prune` lists and, with `--yes`, deletes and stages baselines no capture would write any more,
  pointing out orphans that look like renamed stories.

### Patch Changes

- bf9e36b: The supported Node floor is now stated as 18.11. The CLI's flag handling reads both the
  argument parser's token stream (Node 18.7) and its option defaults (Node 18.11), so 18.3
  never actually ran the compiled CLI; CI exercises the compiled CLI on Node 18 and 20 and
  runs the suite on Windows.
- 0121c32: The run summary no longer prints two blank lines after its header.
- e3c5421: The report filters without rebuilding the page, so drawn comparisons and chosen modes survive a
  search; captures left out of an oversized report say where their images are; small changes no
  longer read as 0.00%; the change bar and the story order use the same measure; images, the
  slider and review progress are labelled for assistive technology, and the up and down arrows
  scroll the page again.

## 0.2.0

### Minor Changes

- Refreshed the report's visual style and documented the report's review
  surface.

## 0.1.0

### Minor Changes

- Initial release: render your stories, compare every pixel against the
  committed baseline, and review what moved in a single self-contained report,
  with the Diopsis reporter as the run's only reporter.
