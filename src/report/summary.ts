import type { CompareOptions } from '../config.ts';
import type { MarkedA11yViolation } from '../accessibility.ts';
import type { LayoutFinding } from '../layout.ts';
import type { Region } from '../regions.ts';
import type { PlannedCapture } from '../runner/generate.ts';

/**
 * Outcome of one capture.
 *
 * These are the states a reviewer filters by (docs/decisions.md, D-048); they are deliberately not
 * Playwright's pass/fail, because "a baseline did not exist yet" and "this looks different"
 * both present as a failing test and need entirely different responses. `removed` is the
 * diff report's own: the branch deleted this baseline, so there is a "was" and no "is".
 */
export type CaptureStatus =
  | 'unchanged'
  | 'changed'
  | 'new'
  | 'removed'
  | 'render-failed'
  | 'failed';

export interface CaptureArtifacts {
  /** Paths relative to the summary file. */
  expected?: string;
  actual?: string;
  diff?: string;
  /** The layout audit's evidence screenshot, present only on a capture it flagged. */
  shot?: string;
}

/**
 * The layout audit's record for one capture: the findings capped for the review's list, and
 * the facts that keep the cap honest. `total` and `counts` are absent in summaries older
 * than the audit's own totals; they fall back to the list itself.
 */
export interface CaptureLayout {
  /** The findings, sorted and capped for reading. */
  findings: LayoutFinding[];
  /** Findings detected before the display cap — the number a count reports. */
  total?: number;
  /** Findings of each kind among all detected. */
  counts?: Partial<Record<LayoutFinding['kind'], number>>;
  /** The overlap candidates were capped: pairs past the cap were never judged. */
  candidateCap?: true;
  /** The walk stopped at its element limit: what it never reached was never judged. */
  walkTruncated?: true;
  /**
   * The width could not be measured — the story would not render there. An unmeasured
   * width, never a clean one.
   */
  measureFailed?: true;
}

/**
 * Where one capture's time went, in whole milliseconds. `load` runs from clearing the previous
 * story to the parsed document, `settle` covers the waits after it, `shot` the state, clip and
 * screenshot, and `compare` the pixel comparison — zero when the screenshot's bytes equalled the
 * baseline's. A capture taken from a load it shares with a narrower width loaded nothing: its
 * `load` is zero and `settle` covers the resize. `discarded` is a shared load that did not show
 * the baseline, before the fresh load the other phases then describe; `retake` is every fresh
 * load a capture that differed was given, and `audit` the accessibility audit. Those three are
 * present only when they happened.
 */
export interface CaptureTiming {
  load: number;
  settle: number;
  shot: number;
  compare: number;
  discarded?: number;
  retake?: number;
  audit?: number;
}

export const TIMING_KEYS = ['load', 'settle', 'shot', 'compare', 'discarded', 'retake', 'audit'] as const;

export interface CaptureResult {
  storyId: string;
  storyTitle: string;
  storyName: string;
  width: number;
  status: CaptureStatus;
  /** The configured mode this capture ran under; absent for the base capture. */
  mode?: string;
  /** The interaction state this capture was taken in; absent for the plain capture. */
  state?: string;
  /** Baseline location, relative to the configured snapshot directory. */
  snapshotPath: string;
  /** Tolerance overrides in effect for this capture; present only when its story set them. */
  tolerance?: Partial<CompareOptions>;
  /** Differing pixel count, when the comparator reported one. */
  diffPixels?: number;
  /** Differing pixels as a share of the image. */
  diffRatio?: number;
  /** Pixel size of the actual render, from its PNG header. */
  size?: { width: number; height: number };
  /**
   * Where the capture changed: rectangles of differing pixels in the diff image, largest
   * first. Present only when the diff image existed and could be decoded.
   */
  regions?: Region[];
  /** Regions that existed but fell past the cap; present only when some were dropped. */
  regionsDropped?: number;
  /** Why a capture failed, when it did. */
  error?: string;
  /**
   * Present when an earlier attempt of this capture differed and a later one matched: the
   * capture is unchanged — flake between page loads, not a change — and the run says so
   * rather than reporting either a change or a quietly green pass.
   */
  unstable?: true;
  /** What the run classified the load that differed, i.e. the first attempt. */
  unstableStatus?: CaptureStatus;
  /** Differing pixels the load that differed reported, when it reported a count. */
  unstableDiffPixels?: number;
  /**
   * The accessibility audit's findings for this capture's story and mode, present only on
   * the capture the run audited — including when it found nothing, so `accept` can tell an
   * audited-and-clean story from one the run never audited.
   */
  accessibility?: { violations: MarkedA11yViolation[]; new: number };
  /**
   * The layout audit's record at this capture's width, present only on a capture the run
   * measured — including when it found nothing, so a measured-clean width is told apart
   * from a width nothing measured (docs/decisions.md, D-054).
   */
  layout?: CaptureLayout;
  /**
   * Where the capture's time went; present on every capture whose story finished loading,
   * photographed or not (docs/summary-json.md).
   */
  timing?: CaptureTiming;
  artifacts: CaptureArtifacts;
}

export interface RunTotals {
  stories: number;
  captures: number;
  unchanged: number;
  /** Unchanged captures that differed on an earlier attempt and matched on a retry. */
  unstable: number;
  changed: number;
  new: number;
  /** Baselines the branch deleted — a diff-report verdict; a run never produces it. */
  removed: number;
  renderFailed: number;
  failed: number;
  /** Captures the run never reached — an interrupted run, not a comparison verdict. */
  notRun: number;
  /**
   * Captures a change-aware run planned but did not shoot, carried from their baselines.
   * Present only in summaries such a run wrote; they are not a comparison verdict.
   */
  carried?: number;
  /**
   * New accessibility findings across the run — findings whose rule and target the
   * accepted-findings file does not list for their story. Present only in a run that
   * audited; in `'report'` mode it changes nothing but the report, in `'fail'` mode each
   * one failed its capture like a change.
   */
  a11yNew?: number;
  /**
   * Layout findings across the run. Present only in a run that measured; in `'report'`
   * mode it changes nothing but the report, in `'fail'` mode each finding failed its
   * capture like a change.
   */
  layoutFindings?: number;
}

/** A capture a change-aware run planned but did not shoot; its baseline stands as it was. */
export interface CarriedCapture {
  storyId: string;
  width: number;
  /** The configured mode the capture would have run under; absent for the base capture. */
  mode?: string;
  /** The interaction state the capture would have held; absent for the plain capture. */
  state?: string;
}

export interface RunSummary {
  /** Format version of this file. */
  diopsis: 1;
  createdAt: string;
  platform: string;
  arch: string;
  mode: 'run' | 'update' | 'diff';
  /** The shard a sharded run wrote this summary for; a plain or merged run has none. */
  shard?: { index: number; total: number };
  /** The ref a diff compared against, and the commit the two sides meet at; diff only. */
  base?: string;
  mergeBase?: string;
  /** Present (true) only when the Playwright run ended interrupted. */
  interrupted?: boolean;
  /**
   * Present (true) only when some results could not be read: those captures are missing from
   * this summary, and the run failed.
   */
  unreadable?: boolean;
  snapshotDir: string;
  /**
   * Directory `accept` should read this run from, when it does not sit in the output
   * directory a plain `accept` reads — a merged run, or one shard of a run. Every accept command the report
   * offers to copy carries it, so a copied command cannot adopt another run's pixels.
   */
  acceptFrom?: string;
  /**
   * A merged run: the shard directories it was merged from, relative to its own directory.
   * Its images stay in them, so `accept` contains each image by one of these.
   */
  shardDirs?: string[];
  totals: RunTotals;
  /** Story ids with at least one capture needing review. */
  changedStories: string[];
  /**
   * Every capture the run shot, in plan order — not only the interesting ones. A change-aware
   * run (docs/decisions.md, D-036) lists what it did not shoot under `carried`, and diffs
   * against this to know what a previous run covered.
   */
  captures: CaptureResult[];
  /**
   * Change-aware runs: what the affected set was decided against, and — when the run shot
   * the whole matrix anyway — the reason it had to.
   */
  affected?: { base: string; mergeBase: string; changedFiles: number; full?: string };
  /** Change-aware runs: the planned captures not shot, carried from their baselines. */
  carried?: CarriedCapture[];
}

/**
 * The statuses a reviewer has to look at, in one list: the commands ask it through
 * `needsReview`, and the report embeds it for its filters. A deleted baseline needs a
 * reviewer's eye as much as an added one; only the diff report produces that status, so a
 * run's counts are untouched by its presence here.
 */
export const REVIEWABLE_STATUSES: readonly CaptureStatus[] = [
  'changed',
  'new',
  'removed',
  'render-failed',
  'failed',
];

const REVIEWABLE: ReadonlySet<CaptureStatus> = new Set(REVIEWABLE_STATUSES);

/**
 * Whether a capture waits on a reviewer. An update has already written the baselines it calls
 * new or changed, so there only a capture that failed does.
 */
export function needsReview(status: CaptureStatus, mode: RunSummary['mode'] = 'run'): boolean {
  if (mode === 'update' && (status === 'new' || status === 'changed')) return false;
  return REVIEWABLE.has(status);
}

/**
 * Error text of a capture that never ran because the run was interrupted. Carried by the
 * error rather than a new status so every consumer of `failed` keeps working unchanged.
 */
export const NOT_RUN = 'Not run: the run was interrupted.';

/** `6798 pixels (ratio 0.03 of all image pixels) are different.` */
const PIXELS_PATTERN = /([\d,]+) pixels \(ratio ([\d.]+) of all image pixels\) are different/;

const MISSING_PATTERN = /A snapshot doesn't exist at .*, writing actual/;

export interface ClassifyInput {
  passed: boolean;
  /** Concatenated error text from the Playwright result. */
  errorText: string;
  timedOut?: boolean;
  /** Baseline existence recorded by the generated spec, when the spec got that far. */
  baseline?: 'present' | 'missing';
  /** What an update did to the baseline, recorded by the generated spec; absent in a run. */
  written?: 'new' | 'changed' | 'unchanged';
  /** The run was an update, which passes a capture whatever it writes. */
  update?: boolean;
}

/** Turn a Playwright result into the state a reviewer actually cares about. */
export function classify(input: ClassifyInput): {
  status: CaptureStatus;
  diffPixels?: number;
  diffRatio?: number;
} {
  // An update passes whatever it writes, so only the spec's record says what that was.
  if (input.passed) return { status: input.written ?? 'unchanged' };

  // A timeout produced no screenshot at all, whatever the baseline state says.
  if (input.timedOut) return { status: 'failed' };

  // A story that would not render produced no screenshot either; it is not "new".
  if (input.errorText.includes('StoryRenderError')) return { status: 'render-failed' };

  // An update that did not pass and recorded no write wrote nothing: there is no new or
  // rewritten picture to report, so the capture is a failure like any other, whatever the
  // baseline state or the error says. Without this it read as new, and a merged run passed
  // where the update itself failed.
  if (input.update && input.written === undefined) return { status: 'failed' };

  // Baseline existence is recorded by the spec itself, so classification does not ride on
  // Playwright's wording — which differs between snapshot modes ("writing actual" or not).
  if (input.baseline === 'missing') return { status: 'new' };

  if (MISSING_PATTERN.test(input.errorText)) return { status: 'new' };

  // A new accessibility finding failed the capture after a comparison that passed; the
  // pixels did not change, but the story needs a review exactly like one that did, so it
  // lands in `changed` — the status whose response is accept.
  if (input.errorText.includes('New accessibility findings')) return { status: 'changed' };

  // A layout finding failed it the same way, and for the same reason: the response is a
  // look at the report, not a re-run.
  if (input.errorText.includes('New layout findings')) return { status: 'changed' };

  const pixels = PIXELS_PATTERN.exec(input.errorText);
  if (pixels) {
    return {
      status: 'changed',
      diffPixels: Number.parseInt((pixels[1] ?? '0').replace(/,/g, ''), 10),
      diffRatio: Number.parseFloat(pixels[2] ?? '0'),
    };
  }

  // A screenshot comparison that failed without a pixel count still changed something.
  if (input.errorText.includes('toHaveScreenshot')) return { status: 'changed' };

  return { status: 'failed' };
}

export function totalsFor(captures: CaptureResult[]): RunTotals {
  const totals: RunTotals = {
    stories: new Set(captures.map((c) => c.storyId)).size,
    captures: captures.length,
    unchanged: 0,
    unstable: 0,
    changed: 0,
    new: 0,
    removed: 0,
    renderFailed: 0,
    failed: 0,
    notRun: 0,
  };
  let a11yNew = 0;
  let audited = false;
  let layoutCount = 0;
  let measured = false;
  for (const capture of captures) {
    // Unstable captures are unchanged — the count sits beside it, not instead of it.
    if (capture.unstable) totals.unstable += 1;
    if (capture.status === 'unchanged') totals.unchanged += 1;
    else if (capture.status === 'changed') totals.changed += 1;
    else if (capture.status === 'new') totals.new += 1;
    else if (capture.status === 'removed') totals.removed += 1;
    else if (capture.status === 'render-failed') totals.renderFailed += 1;
    else if (capture.error === NOT_RUN) totals.notRun += 1;
    else totals.failed += 1;
    if (capture.accessibility) {
      audited = true;
      a11yNew += capture.accessibility.new;
    }
    if (capture.layout) {
      measured = true;
      // The detected total, not the capped list: a count that shrinks to fit its display
      // would read a partly-examined page as a cleaner one.
      layoutCount += capture.layout.total ?? capture.layout.findings.length;
    }
  }
  // Present only when the run audited: a zero on a run that never looked is not a clean
  // bill of health, it is the audit being off. The layout count follows the same rule.
  if (audited) totals.a11yNew = a11yNew;
  if (measured) totals.layoutFindings = layoutCount;
  return totals;
}

export function changedStoriesOf(
  captures: CaptureResult[],
  mode: RunSummary['mode'] = 'run',
): string[] {
  const ids = new Set<string>();
  for (const capture of captures) {
    // A capture that did not run needs a re-run, not a review; an interrupted run must
    // not advertise changes to accept from what it never compared.
    if (capture.error === NOT_RUN) continue;
    if (needsReview(capture.status, mode)) ids.add(capture.storyId);
  }
  return [...ids].sort();
}

/** Capture metadata keyed by the Playwright test title that produced it. */
export function indexPlanByTitle(captures: PlannedCapture[]): Map<string, PlannedCapture> {
  return new Map(captures.map((capture) => [capture.title, capture]));
}
