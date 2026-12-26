import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path, { dirname } from 'node:path';

import {
  ACCEPTED_A11Y_FILENAME,
  acceptedFor,
  markViolations,
  readAcceptedA11y,
  type AcceptedAccessibility,
  type RawA11yViolation,
} from './accessibility.ts';
import type { LayoutFinding } from './layout.ts';
import { LAYOUT_PATH_SEGMENT } from './matrix.ts';
import type {
  FullConfig,
  FullResult,
  Reporter,
  TestCase,
  TestResult,
} from '@playwright/test/reporter';

import { decodePng, pngSize } from './png.ts';
import { findRegions } from './regions.ts';
import { renderReport } from './report/html.ts';
import {
  changedStoriesOf,
  classify,
  indexPlanByTitle,
  NOT_RUN,
  TIMING_KEYS,
  totalsFor,
  type CaptureArtifacts,
  type CaptureLayout,
  type CaptureResult,
  type CaptureStatus,
  type CaptureTiming,
  type CarriedCapture,
  type RunSummary,
} from './report/summary.ts';
import type { PlannedCapture, RunPlan } from './runner/generate.ts';
import { displayPath } from './paths.ts';

export interface DiopsisReporterOptions {
  /** Absolute path of the run plan written by the generator. */
  planPath: string;
  /** Absolute path of the directory the report and summary are written to. */
  outputDir: string;
  /** Configured snapshot directory, as written — for display. */
  snapshotDir: string;
  /** Absolute snapshot directory, for locating baselines. */
  snapshotDirAbs: string;
  mode: 'run' | 'update';
  /** The shard this run captures, when it was started with `--shard`; kept in the summary. */
  shard?: { index: number; total: number };
  /** Where `accept` reads this run from, when not the output directory — a shard's own. */
  acceptFrom?: string;
  /**
   * Retries the run was generated with. Region computation starts only on the attempt that
   * can decide a capture — the one no retry can replace — so a superseded attempt's diff is
   * never decoded.
   */
  retries: number;
  platform: string;
  arch: string;
  /** Fixed timestamp, so a report is reproducible when the run is. */
  createdAt: string;
  /** Change-aware runs: what the affected set was decided against. */
  affected?: RunSummary['affected'];
  /** Change-aware runs: the planned captures not shot, carried from their baselines. */
  carried?: CarriedCapture[];
}

/**
 * Sort the comparator's three images.
 *
 * Classification is by file path, not attachment name: the `-expected`/`-actual`/`-diff`
 * suffix is part of the filename Playwright writes, and the attachment names do not
 * distinguish them — reading the name collapses all three onto one entry.
 */
export function artifactsOf(
  attachments: readonly { name: string; path?: string; contentType: string }[],
  outputDir: string,
): CaptureArtifacts {
  const artifacts: CaptureArtifacts = {};
  for (const attachment of attachments) {
    if (!attachment.path || attachment.contentType !== 'image/png') continue;
    const relative = displayPath(outputDir, attachment.path);
    const base = path.basename(attachment.path);
    if (base.endsWith('-expected.png')) artifacts.expected = relative;
    else if (base.endsWith('-diff.png')) artifacts.diff = relative;
    // The layout audit's evidence shot has its own slot: it must never read as a render
    // the comparison produced, or `accept` would offer it as a baseline.
    else if (attachment.name === `${LAYOUT_PATH_SEGMENT}-shot`) artifacts.shot = relative;
    else artifacts.actual = relative;
  }
  return artifacts;
}

/** Playwright colours its error messages; a JSON file and an HTML report want neither. */
const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * Regions kept per capture: enough to navigate and to crop a tile to, few enough that a
 * heavily changed capture still reads as a handful of places rather than a texture.
 */
const MAX_REGIONS = 20;

export function stripAnsi(value: string): string {
  return value.replace(ANSI, '');
}

export function errorTextOf(result: Pick<TestResult, 'status' | 'errors'>): string {
  // A stack begins with the message it belongs to; printing both repeated every error.
  const parts = result.errors.map((error) =>
    error.stack && error.message && error.stack.includes(error.message)
      ? error.stack
      : `${error.message ?? ''}\n${error.stack ?? ''}`,
  );
  if (result.status === 'timedOut') parts.push('Test timed out.');
  // Stack frames name this machine's paths and Diopsis's internals; neither helps a reader
  // decide what happened to their story, and both would be pasted into reviews.
  return stripAnsi(parts.join('\n'))
    .split('\n')
    .filter((line) => !/^\s+at /.test(line))
    .join('\n');
}

/** The spec records baseline existence as an annotation; Playwright's wording is not ours. */
function baselineOf(result: TestResult): 'present' | 'missing' | undefined {
  const description = result.annotations.find((a) => a.type === 'diopsis-baseline')?.description;
  return description === 'present' || description === 'missing' ? description : undefined;
}

/** What an update did to the baseline, recorded the same way; a run writes no such record. */
function writtenOf(result: TestResult): 'new' | 'changed' | 'unchanged' | undefined {
  const description = result.annotations.find((a) => a.type === 'diopsis-written')?.description;
  return description === 'new' || description === 'changed' || description === 'unchanged'
    ? description
    : undefined;
}

/**
 * The audit's findings, recorded the same way — an annotation carrying JSON, present only
 * on the capture the plan marked as the audit's slot. An unreadable payload is a result
 * from a run this reporter did not generate, not a verdict: it reads as unaudited.
 */
function a11yViolationsOf(result: TestResult): RawA11yViolation[] | undefined {
  const description = result.annotations.find((a) => a.type === 'diopsis-a11y')?.description;
  if (!description) return undefined;
  try {
    const parsed: unknown = JSON.parse(description);
    return Array.isArray(parsed) ? (parsed as RawA11yViolation[]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The layout audit's record for one width, recorded the same way as the accessibility
 * audit's. Present only on a capture the run measured, findings or not; an unreadable
 * payload reads as unmeasured, never as clean. A payload from before the audit carried its
 * own totals — a bare findings array — still reads, with the list's length as its total.
 */
function layoutOf(result: TestResult): CaptureLayout | undefined {
  const description = result.annotations.find((a) => a.type === 'diopsis-layout')?.description;
  if (!description) return undefined;
  try {
    const parsed: unknown = JSON.parse(description);
    if (Array.isArray(parsed)) {
      return { findings: parsed as LayoutFinding[], total: parsed.length };
    }
    if (parsed === null || typeof parsed !== 'object') return undefined;
    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.findings)) return undefined;
    const analysis = record as {
      findings: LayoutFinding[];
      total?: unknown;
      counts?: unknown;
      candidateCap?: unknown;
      walkTruncated?: unknown;
      measureFailed?: unknown;
    };
    return {
      findings: analysis.findings,
      ...(typeof analysis.total === 'number' ? { total: analysis.total } : {}),
      ...(isCounts(analysis.counts) ? { counts: analysis.counts } : {}),
      ...(analysis.candidateCap === true ? { candidateCap: true } : {}),
      ...(analysis.walkTruncated === true ? { walkTruncated: true } : {}),
      ...(analysis.measureFailed === true ? { measureFailed: true } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * What the spec recorded when a capture differed: the comparator's message for each load
 * that differed, in order, whether a later load matched, and whether the last retake failed
 * before it could be compared. A capture that differs is
 * recorded rather than failed (docs/decisions.md, D-051), so this — not the test's status — is
 * where its verdict lives. An unreadable payload is a result this reporter did not generate.
 */
export function differencesOf(
  result: Pick<TestResult, 'annotations'>,
): { differences: string[]; matched: boolean; retakeFailed: boolean } | undefined {
  const description = result.annotations.find((a) => a.type === 'diopsis-compare')?.description;
  if (!description) return undefined;
  try {
    const parsed = JSON.parse(description) as {
      differences?: unknown;
      matched?: unknown;
      retakeFailed?: unknown;
    };
    const differences = Array.isArray(parsed.differences)
      ? parsed.differences.filter((item): item is string => typeof item === 'string')
      : [];
    if (differences.length === 0) return undefined;
    return {
      differences,
      matched: parsed.matched === true,
      retakeFailed: parsed.retakeFailed === true,
    };
  } catch {
    return undefined;
  }
}

/** Whether a parsed `counts` has the analysis shape: kind names mapped to numbers. */
function isCounts(value: unknown): value is CaptureLayout['counts'] {
  if (value === null || typeof value !== 'object') return false;
  return Object.values(value).every((count) => typeof count === 'number');
}

/** Where a capture's time went, as the spec measured it; whole milliseconds per phase. */
export function timingOf(result: Pick<TestResult, 'annotations'>): CaptureTiming | undefined {
  const description = result.annotations.find((a) => a.type === 'diopsis-timing')?.description;
  if (!description) return undefined;
  try {
    const parsed = JSON.parse(description) as Record<string, unknown>;
    const timing: CaptureTiming = { load: 0, settle: 0, shot: 0, compare: 0 };
    for (const key of TIMING_KEYS) {
      const value = parsed[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        timing[key] = Math.round(value);
      }
    }
    return timing;
  } catch {
    return undefined;
  }
}

/** The comparator's message as a reader sees it: no colour, no stack frames. */
function differenceText(message: string): string {
  return errorTextOf({ status: 'failed', errors: [{ message }] });
}

/** The line a failed retake adds to its own error: why the capture was being retaken. */
function earlierDifference(diffPixels: number | undefined): string {
  return diffPixels === undefined
    ? 'An earlier load differed from the baseline.'
    : `An earlier load differed from the baseline by ${diffPixels} px.`;
}

/** A capture the run never reached still has to appear in the summary, as not-run. */
function notRunCapture(planned: PlannedCapture): CaptureResult {
  return {
    storyId: planned.storyId,
    storyTitle: planned.storyTitle,
    storyName: planned.storyName,
    width: planned.width,
    status: 'failed',
    ...(planned.mode ? { mode: planned.mode } : {}),
    ...(planned.state ? { state: planned.state.name } : {}),
    snapshotPath: planned.snapshotPath,
    ...(planned.compare ? { tolerance: planned.compare } : {}),
    error: NOT_RUN,
    artifacts: {},
  };
}

/**
 * Playwright reporter that owns the review surface.
 *
 * A reporter is the smallest stable extension point that sees every result, which is what
 * lets Diopsis delegate the runner and still own the part that is differentiated
 * (docs/decisions.md, D-045).
 */
/** Whether `target` is `root` itself or below it, both already resolved to real paths. */
function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** A path resolved to its real self when it exists, left lexical when it does not yet. */
function realpathish(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Remove every `error-context.md` Playwright wrote under the run's `test-results`: the
 * file is an aria snapshot of the whole page as Playwright saw it — every text on it,
 * including the text of the regions the run masks specifically to keep them out of review
 * — and it is written for a workflow Diopsis does not have, pasting an error into an
 * assistant. The self-contained report is the review surface, so the file never outlives
 * the run that produced it.
 */
function removeErrorContexts(outputDir: string): void {
  const visit = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // Nothing there: nothing to remove.
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name === 'error-context.md') rmSync(full, { force: true });
    }
  };
  visit(path.join(outputDir, 'test-results'));
}

/**
 * Create `dir` under `root`, one step at a time, refusing the moment an existing step is
 * not a real directory: `mkdir -p` through a symlinked step would go on creating below the
 * link, outside the tree the run owns. Returns whether `dir` exists as a real directory
 * inside `root`.
 */
function ensureDirInside(root: string, dir: string): boolean {
  const relative = path.relative(root, dir);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  let current = root;
  for (const step of relative.split(path.sep)) {
    current = path.join(current, step);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      // Not there yet: ours to create.
    }
    if (stat) {
      if (!stat.isDirectory()) return false;
    } else {
      try {
        mkdirSync(current);
      } catch {
        return false;
      }
    }
  }
  return true;
}

/**
 * Copy a baseline into the shard it travels with, verifying both ends resolve where they
 * claim before any bytes move. `copyFileSync` follows symlinks: a baseline planted as a
 * link out of the snapshot directory would carry bytes the run never wrote into the shard —
 * where the merge's containment check, seeing them already inside, would vouch for them —
 * and a `baselines/` step in the output directory replaced by a link would write them
 * somewhere the review never named. A copy that cannot be verified is refused: the shard
 * keeps no before-image rather than one it cannot vouch for, and the report says so where
 * the image would be.
 */
function copyShardBaseline(
  baseline: string,
  destination: string,
  snapshotRoot: string,
  outputRoot: string,
): boolean {
  try {
    if (!inside(realpathSync(snapshotRoot), realpathSync(baseline))) return false;
    if (!ensureDirInside(outputRoot, dirname(destination))) return false;
    // The final path may not be a link either: an existing symlink would have the copy
    // written through it. Anything else there is a previous copy this run owns and replaces.
    let existing;
    try {
      existing = lstatSync(destination);
    } catch {
      // Absent: the copy's to make.
    }
    if (existing?.isSymbolicLink()) return false;
    copyFileSync(baseline, destination);
    return true;
  } catch {
    return false;
  }
}

/**
 * Clear the baseline copies a shard keeps inside its output directory. They are rebuilt by
 * the run that owns them: an earlier run of the same shard — one narrowed to fewer stories
 * — would otherwise leave its copies behind, and uploading the shard would ship screenshots
 * the run never took. The one thing this deletion must never take is the configured
 * baselines themselves: a snapshot directory overlapping the copy directory — inside it, or
 * around it — is sent apart with a warning rather than cleared. Every path that empties a
 * shard goes through here, the two that never reach the reporter included.
 */
export function clearShardCopies(outputDir: string, snapshotDirAbs: string): void {
  const copies = path.join(outputDir, 'baselines');
  const resolvedCopies = realpathish(copies);
  const resolvedSnapshots = realpathish(snapshotDirAbs);
  if (inside(resolvedCopies, resolvedSnapshots) || inside(resolvedSnapshots, resolvedCopies)) {
    process.stderr.write(
      'warning: the snapshot directory overlaps the shard baseline copies — not clearing ' +
        'them; configure snapshotDir and outputDir apart.\n',
    );
    return;
  }
  rmSync(copies, { recursive: true, force: true });
}

export default class DiopsisReporter implements Reporter {
  private readonly options: DiopsisReporterOptions;
  private readonly results = new Map<string, CaptureResult>();
  /** Set when a result arrived without the records it is judged by, so the run cannot be trusted. */
  private unreadable = false;
  /**
   * First attempt per capture, keyed by title. A retry re-takes the capture from a fresh
   * page — flake that survives stabilization lives between page loads — so what the first
   * attempt saw is what the flake guard reports.
   */
  private readonly firstAttempts = new Map<
    string,
    { status: CaptureStatus; diffPixels?: number }
  >();
  /**
   * Captures whose first attempt found no baseline. The retry would compare against the
   * baseline that attempt wrote and pass, so the first classification is latched.
   */
  private readonly latchedNew = new Set<string>();
  /** Region passes in flight; onEnd awaits every one before writing the summary. */
  private readonly regionWork: Promise<void>[] = [];
  private plan: RunPlan | undefined;
  private planByTitle: Map<string, PlannedCapture> | undefined;
  /**
   * Accepted accessibility findings, read once beside the baselines they belong to. New is
   * decided against this same file the spec read, so a run's verdict and its summary agree
   * even when the file changed between the two reads — it cannot, mid-run.
   */
  private acceptedA11y: AcceptedAccessibility = {};

  constructor(options: DiopsisReporterOptions) {
    this.options = options;
  }

  printsToStdio(): boolean {
    return true;
  }

  /**
   * The baseline is located from the snapshot path rather than read off an attachment.
   * Playwright's "expected" attachment points at the baseline file itself, whose name carries
   * no `-expected` suffix to sort it by — and the baseline is exactly what the report's
   * before-image should be anyway.
   *
   * A shard's before-image must also travel with the shard: the merge that embeds it runs on
   * another machine, where the snapshot directory the relative path climbs up to may not
   * exist — and `merge` refuses an artifact that resolves outside the shard's own directory,
   * which every path to the snapshot directory does. So a shard run copies the baseline under
   * `baselines/` inside its output directory and names that, keeping the shard self-contained
   * and the directory check intact.
   */
  private artifactsFor(
    snapshotPath: string,
    attachments: TestResult['attachments'],
  ): CaptureArtifacts {
    const artifacts = artifactsOf(attachments, this.options.outputDir);
    if (!artifacts.expected) {
      const baseline = path.join(this.options.snapshotDirAbs, snapshotPath);
      if (existsSync(baseline)) {
        if (this.options.shard) {
          const copy = path.join(this.options.outputDir, 'baselines', snapshotPath);
          if (copyShardBaseline(baseline, copy, this.options.snapshotDirAbs, this.options.outputDir)) {
            artifacts.expected = displayPath(this.options.outputDir, copy);
          }
        } else {
          artifacts.expected = displayPath(this.options.outputDir, baseline);
        }
      }
    }
    return artifacts;
  }

  async onBegin(_config: FullConfig): Promise<void> {
    // The baseline copies go first, through the door every shard clears them by.
    if (this.options.shard) clearShardCopies(this.options.outputDir, this.options.snapshotDirAbs);
    this.plan = JSON.parse(await readFile(this.options.planPath, 'utf8')) as RunPlan;
    // Built once here: re-indexing per test was the reporter's own quadratic on large suites.
    this.planByTitle = indexPlanByTitle(this.plan.captures);
    this.acceptedA11y = await readAcceptedA11y(
      path.join(this.options.snapshotDirAbs, ACCEPTED_A11Y_FILENAME),
    );
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const planned = this.planByTitle?.get(test.title);
    if (!planned) return;

    // Playwright before 1.52 gives a result no annotations of its own, and a capture that
    // differed passed its test with the difference recorded only there: unread, it would pass.
    if (!Array.isArray(result.annotations)) {
      this.unreadable = true;
      return;
    }

    // An update passes whatever it writes: without the spec's record of what that was, the
    // capture would read as unchanged. A layout-only capture writes nothing — it compares
    // no baseline — so it carries no such record in an update any more than in a run.
    if (
      this.options.mode === 'update' &&
      result.status === 'passed' &&
      !planned.layoutOnly &&
      !writtenOf(result)
    ) {
      this.unreadable = true;
      return;
    }

    // An interrupted or skipped test compared nothing at all; recording it as a plain
    // failure with no text is how an aborted run looks like a small, clean one.
    if (result.status === 'interrupted' || result.status === 'skipped') {
      this.results.set(planned.title, notRunCapture(planned));
      return;
    }

    // A capture that differed passed its test with the differences recorded; the last load
    // decides it, and an earlier load that differed is what makes a match unstable. The
    // record stands when an audit failed the test after the comparison; any other result, a
    // retake that failed before its comparison included, is read from the test itself.
    const recorded = differencesOf(result);
    const differs = recorded !== undefined && !recorded.matched && !recorded.retakeFailed;
    // A layout-only capture compares nothing, so no baseline state can make it new.
    const baseline = planned.layoutOnly ? undefined : baselineOf(result);
    const differed = (message: string): ReturnType<typeof classify> =>
      classify({ passed: false, errorText: differenceText(message), baseline });
    const lastDifference = recorded?.differences[recorded.differences.length - 1] ?? '';
    const errorText = (differs ? differenceText(lastDifference) : errorTextOf(result)).trim();
    const verdict = differs
      ? classify({ passed: false, errorText, baseline })
      : classify({
          passed: result.status === 'passed',
          errorText,
          timedOut: result.status === 'timedOut',
          baseline,
          written: writtenOf(result),
          update: this.options.mode === 'update',
        });
    // The load that differed first, when this result's own loads disagreed and the capture
    // matched in the end.
    const firstLoad =
      recorded?.matched && verdict.status === 'unchanged'
        ? differed(recorded.differences[0] ?? '')
        : undefined;

    // The error a retake failed with leads; that the load before it differed comes after.
    const errorLines = recorded?.retakeFailed
      ? [...errorText.split('\n').slice(0, 3), earlierDifference(differed(lastDifference).diffPixels)]
      : errorText.split('\n').slice(0, 4);

    // A capture whose last load matched, or failed before its comparison, shows its baseline
    // alone: the images on disk are an earlier load's, which that load never rewrote, and
    // accept would copy them over the baseline.
    // The layout audit's evidence shot is none of those images: the audit runs once the
    // comparison matched, on the page the load that matched left. It is the one artifact a
    // layout finding has to show, and 'report' mode places every finding on a capture that
    // reads as unchanged.
    const evidence = result.attachments.filter(
      (attachment) => attachment.name === `${LAYOUT_PATH_SEGMENT}-shot`,
    );
    const artifacts = this.artifactsFor(
      planned.snapshotPath,
      verdict.status === 'unchanged' || (recorded && !differs) ? evidence : result.attachments,
    );
    const timing = timingOf(result);
    const audited = a11yViolationsOf(result);
    const marked = audited
      ? markViolations(audited, acceptedFor(this.acceptedA11y, planned.storyId, planned.mode))
      : undefined;
    const layout = layoutOf(result);
    const capture: CaptureResult = {
      storyId: planned.storyId,
      storyTitle: planned.storyTitle,
      storyName: planned.storyName,
      width: planned.width,
      status: verdict.status,
      ...(planned.mode ? { mode: planned.mode } : {}),
      ...(planned.state ? { state: planned.state.name } : {}),
      snapshotPath: planned.snapshotPath,
      ...(planned.compare ? { tolerance: planned.compare } : {}),
      ...(verdict.diffPixels === undefined ? {} : { diffPixels: verdict.diffPixels }),
      ...(verdict.diffRatio === undefined ? {} : { diffRatio: verdict.diffRatio }),
      ...(verdict.status === 'unchanged' || !errorText
        ? {}
        : { error: errorLines.join('\n') }),
      // Kept even when the audit found nothing: an audited-and-clean story and one the run
      // never audited are different facts, and accept needs them told apart.
      ...(marked
        ? { accessibility: { violations: marked.violations, new: marked.newCount } }
        : {}),
      // The layout record follows the same rule per width: measured-clean is a fact.
      ...(layout !== undefined ? { layout } : {}),
      ...(timing ? { timing } : {}),
      artifacts,
    };

    const first = this.firstAttempts.get(planned.title);
    if (!first) {
      // The first load this capture had: within this result when its own loads disagreed.
      const opening = firstLoad ?? verdict;
      this.firstAttempts.set(planned.title, {
        status: opening.status,
        ...(opening.diffPixels === undefined ? {} : { diffPixels: opening.diffPixels }),
      });
      if (verdict.status === 'new') this.latchedNew.add(planned.title);
      if (firstLoad) {
        capture.unstable = true;
        capture.unstableStatus = firstLoad.status;
        if (firstLoad.diffPixels !== undefined) capture.unstableDiffPixels = firstLoad.diffPixels;
      }
    } else if (this.latchedNew.has(planned.title)) {
      // The retry of a new capture compared against the baseline the first attempt wrote;
      // whatever it says, the capture is new.
      return;
    } else if (verdict.status === 'unchanged') {
      // Differed on one load of the story, matched on the next: not a change, and not a
      // quietly green pass either — the run reports what the load that differed showed.
      capture.unstable = true;
      capture.unstableStatus = first.status;
      if (first.diffPixels !== undefined) capture.unstableDiffPixels = first.diffPixels;
    }
    // A capture that fails every attempt keeps its final attempt's classification: the last
    // load of the story is the one the run just looked at.
    this.results.set(planned.title, capture);

    // Where the capture changed is asked for after the run, so the work starts now, off
    // this callback's critical path, and fills the result in as captures continue — but
    // only on the attempt that decides the capture: while a retry can still replace this
    // result, its diff is not the one the report will show. A passed result is never
    // retried, so a difference it recorded is final.
    const final = result.status === 'passed' || (result.retry ?? 0) >= this.options.retries;
    if (verdict.status === 'changed' && artifacts.diff && final) {
      const actual = artifacts.actual
        ? path.resolve(this.options.outputDir, artifacts.actual)
        : undefined;
      this.regionWork.push(
        this.locateRegions(capture, path.resolve(this.options.outputDir, artifacts.diff), actual),
      );
    }
  }

  /**
   * Decode a changed capture's diff and record where it changed, plus the pixel size of
   * the actual render. The pass closes over the result object rather than looking it up
   * by title, so a retried capture's earlier pass can only ever touch an orphaned result.
   * Anything unreadable — a missing file, a format the decoder rejects — leaves the
   * capture without regions: the run's verdicts never depended on this pass.
   */
  private async locateRegions(capture: CaptureResult, diffPath: string, actualPath?: string): Promise<void> {
    try {
      const [diff, actual] = await Promise.all([
        readFile(diffPath),
        actualPath ? readFile(actualPath) : undefined,
      ]);
      // The diff is what the boxes are drawn over, so its decoded dimensions are the
      // coordinates regions live in; the actual render is the same size whenever a
      // diff exists, and is what `size` documents.
      const image = decodePng(diff);
      const { regions, dropped } = findRegions(image.rgba, image.width, image.height, {
        max: MAX_REGIONS,
      });
      capture.size = actual ? pngSize(actual) : { width: image.width, height: image.height };
      if (regions.length > 0) capture.regions = regions;
      if (dropped > 0) capture.regionsDropped = dropped;
    } catch {
      // A diff that cannot be decoded is not a verdict about the capture.
    }
  }

  async onEnd(runResult: FullResult): Promise<{ status?: FullResult['status'] } | undefined> {
    // Every region pass must land before the summary freezes the results it mutates.
    await Promise.all(this.regionWork);
    // Before anything reads or uploads this run's artifacts: Playwright's error contexts
    // carry the whole page as text, masks and all, and are not part of the review.
    removeErrorContexts(this.options.outputDir);
    const interrupted = runResult.status === 'interrupted';
    // Report in plan order, so the list is stable between runs rather than finish-order.
    // A capture the run never reached is still listed: an interrupted run must not
    // present itself as a smaller run that simply passed.
    const ordered = (this.plan?.captures ?? [])
      .map((capture) =>
        this.results.get(capture.title) ?? (interrupted ? notRunCapture(capture) : undefined),
      )
      .filter((capture): capture is CaptureResult => capture !== undefined);

    const summary: RunSummary = {
      diopsis: 1,
      createdAt: this.options.createdAt,
      platform: this.options.platform,
      arch: this.options.arch,
      mode: this.options.mode,
      ...(this.options.shard ? { shard: this.options.shard } : {}),
      ...(this.options.acceptFrom ? { acceptFrom: this.options.acceptFrom } : {}),
      ...(interrupted ? { interrupted: true } : {}),
      ...(this.unreadable ? { unreadable: true } : {}),
      snapshotDir: this.options.snapshotDir,
      totals: {
        ...totalsFor(ordered),
        ...(this.options.carried ? { carried: this.options.carried.length } : {}),
      },
      changedStories: changedStoriesOf(ordered, this.options.mode),
      captures: ordered,
      ...(this.options.affected ? { affected: this.options.affected } : {}),
      ...(this.options.carried ? { carried: this.options.carried } : {}),
    };

    // A capture that differs passed its test (docs/decisions.md, D-051), so the run's verdict
    // is the reporter's to give, and it is settled before anything can fail: a run with
    // anything to review fails, as does one whose results could not be read or written.
    const failing =
      this.unreadable ||
      (summary.mode === 'run' && runResult.status === 'passed' && summary.changedStories.length > 0);
    if (this.unreadable) {
      process.stderr.write(
        'Some test results reached the reporter without the annotations Diopsis judges them by, ' +
          'so those captures are missing from the report. Diopsis needs @playwright/test 1.52 or later.\n',
      );
    }

    const summaryPath = path.join(this.options.outputDir, 'summary.json');
    const reportPath = path.join(this.options.outputDir, 'report.html');
    try {
      await mkdir(this.options.outputDir, { recursive: true });
      await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
      await writeFile(reportPath, await renderReport(summary, this.options.outputDir), 'utf8');
    } catch (error) {
      process.stderr.write(
        `Could not write the report: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return { status: 'failed' };
    }

    const { totals } = summary;
    // Relative to where the command was run: an absolute path is noise to a reader and
    // machine-specific to anyone the output is pasted to.
    const show = (target: string): string =>
      displayPath(process.cwd(), target);

    const counts = [
      `${totals.unchanged} unchanged`,
      ...(totals.changed ? [`${totals.changed} changed`] : []),
      ...(totals.new ? [`${totals.new} new`] : []),
      ...(totals.renderFailed ? [`${totals.renderFailed} failed to render`] : []),
      ...(totals.failed ? [`${totals.failed} failed`] : []),
    ];

    // New findings are the actionable share of the audit's output, so the line reports
    // them alone; a run whose findings are all accepted stays quiet.
    const a11yStories = new Set(
      ordered
        .filter((capture) => (capture.accessibility?.new ?? 0) > 0)
        .map((capture) => capture.storyId),
    );
    // The layout audit has no accepted set: every finding is new, so its line counts
    // findings, and only when there are any.
    const layoutStories = new Set(
      ordered
        .filter((capture) => (capture.layout?.findings.length ?? 0) > 0)
        .map((capture) => capture.storyId),
    );

    // The run header already ends in a blank line; opening with another printed two.
    const lines = [
      ...(totals.notRun > 0
        ? [`  run interrupted — ${totals.notRun} captures did not run`]
        : []),
      `  ${counts.join(' · ')}`,
      ...(totals.unstable > 0
        ? [`  ${totals.unstable} unstable — differed on one load, matched on the next`]
        : []),
      ...(a11yStories.size > 0
        ? [
            `  a11y      ${totals.a11yNew} new ${totals.a11yNew === 1 ? 'finding' : 'findings'} ` +
              `in ${a11yStories.size} ${a11yStories.size === 1 ? 'story' : 'stories'}`,
          ]
        : []),
      ...(layoutStories.size > 0
        ? [
            `  layout    ${totals.layoutFindings} ${totals.layoutFindings === 1 ? 'finding' : 'findings'} ` +
              `in ${layoutStories.size} ${layoutStories.size === 1 ? 'story' : 'stories'}`,
          ]
        : []),
      '',
    ];

    const listedFrom = lines.length;
    for (const capture of ordered) {
      const newFindings = capture.accessibility?.new ?? 0;
      const layoutCount = capture.layout?.total ?? capture.layout?.findings.length ?? 0;
      // A capture that neither needs review nor carries findings prints nothing; an
      // audited capture in 'report' mode still prints its findings even when its pixels
      // matched, because the findings are the review. Incomplete coverage prints the same
      // way: an audit that judged only part of the page must not read as a completed clean
      // one — the finding it never reached is indistinguishable from one it never had —
      // and a width the audit could not measure at all is the same fact.
      const layoutIncomplete =
        capture.layout?.candidateCap === true ||
        capture.layout?.walkTruncated === true ||
        capture.layout?.measureFailed === true;
      if (
        capture.status === 'unchanged' &&
        !capture.unstable &&
        newFindings === 0 &&
        layoutCount === 0 &&
        !layoutIncomplete
      ) {
        continue;
      }
      // A first update is all new baselines, and the count has already said so.
      const counted = summary.mode === 'update' && capture.status === 'new';
      if ((capture.status !== 'unchanged' && !counted) || capture.unstable) {
        // A pinned locale, not the machine's: the same run must print the same figures on
        // every machine it is pasted from.
        const detail = capture.unstable
          ? capture.unstableDiffPixels === undefined
            ? (capture.unstableStatus ?? 'unstable')
            : `${capture.unstableDiffPixels.toLocaleString('en-US')} px differ`
          : capture.diffPixels === undefined
            ? capture.status
            : `${capture.diffPixels.toLocaleString('en-US')} px differ`;
        const mark = capture.unstable ? '?' : capture.status === 'changed' ? '~' : '+';
        lines.push(
          `  ${mark} ${capture.storyId} @${capture.width}` +
            `${capture.mode ? ` [${capture.mode}]` : ''}` +
            `${capture.state ? ` {${capture.state}}` : ''}  ${detail}`,
        );
        if (capture.status === 'render-failed' || capture.status === 'failed') {
          for (const line of (capture.error ?? '').split('\n').slice(0, 2)) {
            if (line.trim()) lines.push(`      ${line.trim()}`);
          }
        }
      }
      // One line per rule with new findings, named the way the accepted-findings file
      // names the story, so the line a reader acts on and the key accept writes agree.
      if (newFindings > 0) {
        for (const violation of capture.accessibility?.violations ?? []) {
          const fresh = violation.targets.filter((target) => target.new).length;
          if (fresh > 0) {
            lines.push(
              `  ! ${capture.storyId}${capture.mode ? `[@${capture.mode}]` : ''}  ` +
                `${violation.id} (${fresh})`,
            );
          }
        }
      }
      // The layout audit's line carries the width, because the same story can be broken at
      // one width and clean at another — that difference is the finding. The kinds and the
      // count come from the analysis's own totals, so a page with more findings than the
      // display list holds still counts — and says — all of them; a capped or truncated
      // audit says that too, findings or none.
      if ((layoutCount > 0 || layoutIncomplete) && capture.layout) {
        const layout = capture.layout;
        const kinds =
          layout.counts ??
          layout.findings.reduce<Record<string, number>>((byKind, finding) => {
            byKind[finding.kind] = (byKind[finding.kind] ?? 0) + 1;
            return byKind;
          }, {});
        const parts = [
          Object.entries(kinds)
            .map(([kind, n]) => `${kind} ×${n ?? 0}`)
            .join(', '),
          ...(layoutCount > layout.findings.length
            ? [`+${layoutCount - layout.findings.length} more`]
            : []),
          ...(layout.candidateCap ? ['overlap coverage capped'] : []),
          ...(layout.walkTruncated ? ['walk stopped at its limit'] : []),
          ...(layout.measureFailed ? ['measurement failed at this width'] : []),
        ].filter(Boolean);
        lines.push(
          `  ! ${capture.storyId}${capture.mode ? `[@${capture.mode}]` : ''} @${capture.width}  ${parts.join('; ')}`,
        );
      }
    }

    if (lines.length > listedFrom) lines.push('');
    lines.push(`  report   ${show(reportPath)}`, `  summary  ${show(summaryPath)}`);

    if (summary.changedStories.length > 0 && summary.mode === 'run') {
      // A shard's captures are a slice of the review; the whole review — and the accept —
      // begins once the shards are merged, so that is what a shard run points at.
      lines.push(
        '',
        this.options.shard
          ? '  Merge the shards for one review:  npx diopsis merge'
          : '  Accept as the new baseline:  npx diopsis accept',
      );
    }
    lines.push('');
    process.stdout.write(lines.join('\n'));

    return failing ? { status: 'failed' } : undefined;
  }
}
