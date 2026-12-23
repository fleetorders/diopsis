import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  ACCEPTED_A11Y_FILENAME,
  acceptedFor,
  markViolations,
  readAcceptedA11y,
  type AcceptedAccessibility,
  type RawA11yViolation,
} from './accessibility.ts';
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
   */
  private artifactsFor(
    snapshotPath: string,
    attachments: TestResult['attachments'],
  ): CaptureArtifacts {
    const artifacts = artifactsOf(attachments, this.options.outputDir);
    if (!artifacts.expected) {
      const baseline = path.join(this.options.snapshotDirAbs, snapshotPath);
      if (existsSync(baseline)) {
        artifacts.expected = displayPath(this.options.outputDir, baseline);
      }
    }
    return artifacts;
  }

  async onBegin(_config: FullConfig): Promise<void> {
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
    // capture would read as unchanged.
    if (this.options.mode === 'update' && result.status === 'passed' && !writtenOf(result)) {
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
    // record stands when the accessibility audit failed the test after the comparison; any
    // other result, a retake that failed before its comparison included, is read from the
    // test itself.
    const recorded = differencesOf(result);
    const differs = recorded !== undefined && !recorded.matched && !recorded.retakeFailed;
    const baseline = baselineOf(result);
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
    const artifacts = this.artifactsFor(
      planned.snapshotPath,
      verdict.status === 'unchanged' || (recorded && !differs) ? [] : result.attachments,
    );
    const timing = timingOf(result);
    const audited = a11yViolationsOf(result);
    const marked = audited
      ? markViolations(audited, acceptedFor(this.acceptedA11y, planned.storyId, planned.mode))
      : undefined;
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
      '',
    ];

    const listedFrom = lines.length;
    for (const capture of ordered) {
      const newFindings = capture.accessibility?.new ?? 0;
      // A capture that neither needs review nor carries new findings prints nothing; an
      // audited capture in 'report' mode still prints its findings even when its pixels
      // matched, because the findings are the review.
      if (capture.status === 'unchanged' && !capture.unstable && newFindings === 0) continue;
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
