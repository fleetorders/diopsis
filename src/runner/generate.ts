import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ACCEPTED_A11Y_FILENAME } from '../accessibility.ts';
import type { CompareOptions, DiopsisConfig } from '../config.ts';
import type { LayoutMode } from '../layout.ts';
import { effectiveCompare, type Capture } from '../matrix.ts';

/** Absolute path of this package's compiled `dist` directory. */
export function distRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

export interface RunPlan {
  baseUrl: string;
  captures: PlannedCapture[];
  stabilize: DiopsisConfig['stabilize'];
  compare: DiopsisConfig['compare'];
  mask: string[];
  fullPage: boolean;
  /** `update` writes baselines; `run` compares against them. */
  mode: 'run' | 'update';
  /**
   * Fresh loads a capture that differs gets before it is reported changed — `stabilize.retries`
   * in a run, none in an update, whose comparison writes the baseline it would retake against.
   */
  retakes: number;
  /**
   * Whether a screenshot whose bytes equal its baseline's is taken as unchanged without the
   * pixel comparison. Off when baselines are recompressed: equal pixels, unequal bytes, and
   * every capture would pay for a screenshot that can never match.
   */
  compareBytes: boolean;
  /**
   * Whether the widths of one story share a page load (docs/decisions.md, D-053). Never in an
   * update: a baseline is written from a load of its own.
   */
  shareLoads: boolean;
  /**
   * Whether the accessibility audit runs on the captures marked as its slot, and whether a
   * new finding fails the capture. `'fail'` never survives into an update: a regeneration
   * writes baselines and passes by construction, so nothing in it can be failed.
   */
  accessibility: 'off' | 'report' | 'fail';
  /**
   * Whether the layout audit measures the captures marked for it, and whether a finding
   * fails the capture. Downgraded to `'report'` in an update for the same reason as the
   * accessibility mode above.
   */
  layout: LayoutMode;
  /** Absolute path of the tested project's axe-core entry, present when auditing. */
  axePath?: string;
  /** Absolute path of the accepted-findings file, present when auditing. */
  a11yAcceptedPath?: string;
}

export interface PlannedCapture extends Capture {
  /** Unique, stable Playwright test title. */
  title: string;
  /** `toHaveScreenshot` path segments; joined by Playwright into `{arg}`. */
  segments: string[];
  /** Absolute baseline path, checked before comparing so "new" is not a message guess. */
  baselinePath: string;
  /**
   * The globals this capture's mode resolves to, already looked up from the config so the
   * spec reads plain data and never the config itself. Absent for the base capture.
   */
  globals?: Record<string, string>;
}

export interface GenerateOptions {
  /** Root of the project being tested. */
  root: string;
  config: DiopsisConfig;
  captures: Capture[];
  baseUrl: string;
  /**
   * Absolute run-output directory, when it is not the configured one — a shard writes
   * under `shard-<i>-of-<n>` beside it, so shards downloaded into one directory land
   * beside each other instead of over each other.
   */
  outputDir?: string;
  /** Absolute path of the reporter module, if one is being attached. */
  reporterPath?: string;
  /** Options handed to the reporter. */
  reporterOptions?: Record<string, unknown>;
  /** `update` regenerates baselines and never retries; `run` (the default) retries per config. */
  mode?: 'run' | 'update';
  /** Absolute path of the tested project's axe-core, when the accessibility audit is on. */
  axePath?: string;
  /**
   * The worker count the run settled on (docs/decisions.md, D-052). Without it the config's
   * own setting is written as it stands, and an unset one is left to Playwright.
   */
  workers?: number;
}

export interface GeneratedProject {
  dir: string;
  configPath: string;
  planPath: string;
  cleanup(): Promise<void>;
}

export function planCaptures(
  captures: Capture[],
  snapshotDirAbs: string,
  compare?: CompareOptions,
  modes?: Record<string, Record<string, string>>,
): PlannedCapture[] {
  return captures.map((capture) => ({
    ...capture,
    // Resolved here, once, so the spec runs exactly the comparison the summary reports.
    ...(capture.compare && compare ? { compare: effectiveCompare(compare, capture.compare) } : {}),
    // The mode's globals are resolved the same way — the spec reads the plan, not the config.
    ...(capture.mode !== undefined && modes?.[capture.mode]
      ? { globals: modes[capture.mode] }
      : {}),
    baselinePath: path.join(snapshotDirAbs, capture.snapshotPath),
    title: `${capture.storyId} @${capture.width}` +
      `${capture.mode ? ` [${capture.mode}]` : ''}` +
      `${capture.state ? ` {${capture.state.name}}` : ''}` +
      `${capture.layoutOnly ? ' [layout]' : ''}`,
    segments: capture.snapshotPath.split('/'),
  }));
}

/**
 * The generated project lives under the tested project's `node_modules`, not the OS temp
 * directory, so that `@playwright/test` resolves by the ordinary upward lookup. Node's module
 * resolution skips ancestors already named `node_modules`, which puts the project's own
 * `node_modules` on the search path from here.
 */
export function projectDir(root: string): string {
  return path.join(root, 'node_modules', '.diopsis', 'project');
}

export async function generateProject(options: GenerateOptions): Promise<GeneratedProject> {
  const { root, config, baseUrl } = options;
  // Regenerating baselines never retries: the second attempt would compare against the
  // baseline the first attempt just wrote and pass.
  const retries = options.mode === 'update' ? 0 : config.stabilize.retries;
  const workers = options.workers ?? config.workers;
  const dir = projectDir(root);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });

  const snapshotDir = path.resolve(root, config.snapshotDir);
  const outputDir = options.outputDir ?? path.resolve(root, config.outputDir);
  const runtimeUrl = pathToFileURL(path.join(distRoot(), 'runtime', 'capture.js')).href;
  const accessibilityUrl = pathToFileURL(path.join(distRoot(), 'accessibility.js')).href;
  const layoutUrl = pathToFileURL(path.join(distRoot(), 'layout.js')).href;
  const pngUrl = pathToFileURL(path.join(distRoot(), 'png.js')).href;
  const compareUrl = pathToFileURL(path.join(distRoot(), 'compare.js')).href;
  const auditing = config.accessibility !== 'off';
  const plan: RunPlan = {
    baseUrl,
    captures: planCaptures(options.captures, snapshotDir, config.compare, config.modes),
    stabilize: config.stabilize,
    compare: config.compare,
    mask: config.mask,
    fullPage: config.fullPage,
    mode: options.mode ?? 'run',
    retakes: retries,
    compareBytes: config.compress !== 'auto',
    shareLoads: config.shareLoads && options.mode !== 'update',
    // An update writes baselines and passes by construction; failing it on findings there
    // would be a `'fail'` run nobody can accept anything from.
    accessibility:
      options.mode === 'update' && config.accessibility === 'fail'
        ? 'report'
        : config.accessibility,
    layout: options.mode === 'update' && config.layout.mode === 'fail' ? 'report' : config.layout.mode,
    ...(auditing && options.axePath ? { axePath: options.axePath } : {}),
    ...(auditing
      ? { a11yAcceptedPath: path.join(snapshotDir, ACCEPTED_A11Y_FILENAME) }
      : {}),
  };

  const planPath = path.join(dir, 'plan.json');
  await writeFile(planPath, JSON.stringify(plan, null, 2), 'utf8');

  // `type: module` so the generated `.js` files are ESM regardless of the host project.
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2), 'utf8');

  await writeFile(
    path.join(dir, 'diopsis.spec.js'),
    specSource(runtimeUrl, accessibilityUrl, layoutUrl, pngUrl, compareUrl),
    'utf8',
  );

  // The Diopsis reporter is the only reporter. Playwright's own would print a full failure
  // dump per capture — internals, and absolute paths — for what is, to a user, one line:
  // this story looks different, here is the report.
  const reporters: string[] = [];
  if (options.reporterPath) {
    reporters.push(
      `[${JSON.stringify(options.reporterPath)}, ${JSON.stringify(options.reporterOptions ?? {})}]`,
    );
  } else {
    reporters.push(`['dot']`);
  }

  const configSource = `// Generated by Diopsis. Rewritten on every run; edits are lost.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: ${JSON.stringify(dir)},
  outputDir: ${JSON.stringify(path.join(outputDir, 'test-results'))},
  fullyParallel: true,
  forbidOnly: false,
  retries: ${retries},
  ${workers === undefined ? '' : `workers: ${JSON.stringify(workers)},\n  `}timeout: ${config.timeout},
  reporter: [${reporters.join(', ')}],
  snapshotPathTemplate: ${JSON.stringify(path.join(snapshotDir, '{arg}{ext}'))},
  use: {
    baseURL: ${JSON.stringify(baseUrl)},
    deviceScaleFactor: 1,
    colorScheme: 'light',
    // Locale and timezone are pinned for the same reason the clock is frozen: they change
    // rendered text, and a machine-dependent default makes a baseline machine-dependent.
    locale: 'en-US',
    timezoneId: 'UTC',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], deviceScaleFactor: 1 } }],
});
`;

  const configPath = path.join(dir, 'playwright.config.js');
  await writeFile(configPath, configSource, 'utf8');

  return {
    dir,
    configPath,
    planPath,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function specSource(
  runtimeUrl: string,
  accessibilityUrl: string,
  layoutUrl: string,
  pngUrl: string,
  compareUrl: string,
): string {
  return `// Generated by Diopsis. Rewritten on every run; edits are lost.
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { devices, expect, test } from '@playwright/test';
import { applyState, auditAccessibility, componentClip, measureLayout, openStory, releaseState, resizeStory, shutterOptions, storyUrlFor } from ${JSON.stringify(runtimeUrl)};
import { a11yFailureOf } from ${JSON.stringify(accessibilityUrl)};
import { analyzeLayout, layoutFailureOf } from ${JSON.stringify(layoutUrl)};
import { samePixels } from ${JSON.stringify(pngUrl)};
import { sameWithin } from ${JSON.stringify(compareUrl)};

const plan = JSON.parse(readFileSync(new URL('./plan.json', import.meta.url), 'utf8'));

// The accessibility audit's two inputs, read once per run: the library the tested project
// installed, and the findings it has already accepted. Both live outside the generated
// project on purpose — the plan names where, the spec never decides.
const axeSource = plan.axePath ? readFileSync(plan.axePath, 'utf8') : null;
function readAccepted(file) {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    // Reading an unreadable file as empty would turn every accepted finding new again in
    // a 'fail' run, so the file is refused — named, with the remedy.
    throw new Error(file + ' is not valid JSON. Fix it or remove it, then re-run.');
  }
}
const acceptedA11y = plan.a11yAcceptedPath ? readAccepted(plan.a11yAcceptedPath) : {};

test.describe.configure({ mode: 'parallel' });

// One page per worker, reused for every capture that worker takes: a fresh browser context per
// capture cost a third of the run. openStory clears the previous story's storage before each
// navigation, so no capture can see another's state. The options mirror the project's \`use\`
// block, which worker-scoped fixtures do not receive.
const contextOptions = {
  ...devices['Desktop Chrome'],
  deviceScaleFactor: 1,
  colorScheme: 'light',
  locale: 'en-US',
  timezoneId: 'UTC',
};

const it = test.extend({
  storyPage: [async ({ browser }, use) => {
    const context = await browser.newContext(contextOptions);
    await use(await context.newPage());
    await context.close();
  }, { scope: 'worker' }],
  // A story that crashed the page must not take the rest of the worker's captures with it.
  page: async ({ storyPage, browser }, use) => {
    if (!storyPage.isClosed()) return use(storyPage);
    const context = await browser.newContext(contextOptions);
    await use(await context.newPage());
    await context.close();
  },
});

/**
 * One shot of the capture on the page as it stands: the state applied, the clip measured, the
 * screenshot taken and judged. Resolves true when it matched, or with the comparator's own
 * message when it did not; anything that is not a comparison verdict is thrown.
 *
 * A shared shot is the one a shared load gets (docs/decisions.md, D-053): one screenshot,
 * held against the baseline pixel by pixel, resolving true or false. It matches when no
 * pixel is over the capture's threshold. The comparator never runs on it, so the allowance
 * for a number of differing pixels is only ever spent on a fresh load, and a picture that is
 * discarded leaves nothing attached to the capture.
 */
async function shoot(page, capture, compare, baselineBytes, timing, framing, shared = false) {
  // The interaction state is held for the shutter — a pressed element stays pressed
  // through the comparison — and released however the shot ends: this page is reused for
  // the next load, which must not inherit a held mouse button. Focus and hover need no
  // cleanup of their own; the next navigation replaces the document they lived in.
  const started = performance.now();
  try {
    if (capture.state) await applyState(page, capture.state);

    // The framing is measured after the state, so a state that changes what is drawn
    // changes the clip, and left where the test reads it: the layout audit's evidence shot
    // wears the framing the capture actually selected.
    const clip = await framingOf(page, capture);
    framing.clip = clip;

    const options = {
      fullPage: clip ? true : plan.fullPage,
      ...(clip ? { clip } : {}),
      animations: plan.stabilize.disableAnimations ? 'disabled' : 'allow',
      caret: 'hide',
      scale: 'css',
      mask: plan.mask.map((selector) => page.locator(selector)),
      maskColor: '#ff00ff',
      threshold: compare.threshold,
      // Each limit is passed only when set; Playwright applies the stricter when both are.
      ...(compare.maxDiffPixelRatio === undefined ? {} : { maxDiffPixelRatio: compare.maxDiffPixelRatio }),
      ...(compare.maxDiffPixels === undefined ? {} : { maxDiffPixels: compare.maxDiffPixels }),
    };

    if (shared) {
      const bytes = await page.screenshot(shutterOptions(options));
      timing.shot += Math.round(performance.now() - started);
      if (bytes.equals(baselineBytes)) return true;
      // Unequal bytes can still be one picture: a recompressed baseline, one another browser
      // version encoded, or a render a few pixels off by less than the threshold counts.
      const decoding = performance.now();
      try {
        return sameWithin(bytes, baselineBytes, compare.threshold);
      } finally {
        timing.compare += Math.round(performance.now() - decoding);
      }
    }

    // Identical bytes are identical pixels, which every tolerance passes — the verdict the
    // comparator would reach on its first screenshot, without decoding either image.
    if (baselineBytes) {
      const bytes = await page.screenshot(shutterOptions(options));
      timing.shot += Math.round(performance.now() - started);
      if (bytes.equals(baselineBytes)) return true;
    } else {
      timing.shot += Math.round(performance.now() - started);
    }

    const comparing = performance.now();
    try {
      await expect(page).toHaveScreenshot(capture.segments, options);
      return true;
    } catch (error) {
      // A page that closed under the comparator crashed; that is not a verdict on pixels. An
      // update records nothing: its comparison writes the baseline, so one that throws failed.
      if (page.isClosed() || plan.mode === 'update') throw error;
      return error instanceof Error ? error.message : String(error);
    } finally {
      timing.compare += Math.round(performance.now() - comparing);
    }
  } finally {
    if (capture.state) await releaseState(page);
  }
}

// The load the last capture left on this worker's page, kept for the next width of the same
// story (docs/decisions.md, D-053). Module state is a worker's own: a new worker has none.
let loaded = null;

/**
 * The capture photographed from the load a narrower width of its story left on the page: the
 * page is resized, not loaded again. Resolves with the capture's timing when no pixel of the
 * picture is over the threshold against the baseline, and with nothing otherwise. A shared load that shows anything
 * else is no verdict: the capture is then loaded fresh and judged as every capture is.
 */
async function shareLoad(page, capture, compare, baselineBytes, framing) {
  const noted = test.info().annotations.length;
  try {
    const size = { width: capture.width, height: capture.height };
    const timing = { ...(await resizeStory(page, size, plan.stabilize)), shot: 0, compare: 0 };
    if (await shoot(page, capture, compare, baselineBytes, timing, framing, true)) return timing;
  } catch (error) {
    // A page that crashed has no fresh load to fall back to in this test.
    if (page.isClosed()) throw error;
  }
  // What the discarded attempt noted about itself is not true of the load that replaces it.
  test.info().annotations.length = noted;
  return undefined;
}

function declare(capture) {
  it(capture.title, async ({ page }) => {
    // Baseline existence decides "new" against "changed"; Playwright words a missing
    // snapshot differently per mode and version, while the filesystem does not. A
    // layout-only capture records none: its placeholder path never exists, and "missing"
    // would classify its findings as a new story rather than a layout to look at.
    const baseline = existsSync(capture.baselinePath) ? 'present' : 'missing';
    if (!capture.layoutOnly) {
      test.info().annotations.push({ type: 'diopsis-baseline', description: baseline });
    }

    const url = storyUrlFor(plan.baseUrl, capture.storyId, capture.globals);
    // The framing of the last shot, which is the page as it stands for the layout audit.
    const framing = {};

    // A layout-only capture in report mode cannot fail its run by failing to render: the
    // width is one only the audit measures — no baseline covers it — and a story that
    // hides its contents at the breakpoint hides them, while the widths that compare still
    // compared. The measurement that could not happen is recorded as exactly that, and
    // the capture passes. In 'fail' mode the width is judged like any other: a break
    // confined to a breakpoint no baseline covers is still a break.
    if (capture.layoutOnly && plan.layout === 'report') {
      // The page is loaded here, so whatever load the last capture left on it is spent:
      // no later capture may be photographed from what it held.
      loaded = null;
      try {
        await page.setViewportSize({ width: capture.width, height: capture.height });
        await openStory(page, storyUrlFor(plan.baseUrl, capture.storyId, capture.globals), plan.stabilize);
        await measureAndReport(page, capture, await framingOf(page, capture));
      } catch {
        if (!test.info().annotations.some((annotation) => annotation.type === 'diopsis-layout')) {
          test.info().annotations.push({
            type: 'diopsis-layout',
            description: JSON.stringify({ findings: [], total: 0, measureFailed: true }),
          });
        }
      }
      return;
    }

    // A story's tolerance tags were resolved against the configured comparison when the plan
    // was written; a capture without them runs the configured comparison as it is.
    const compare = capture.compare ?? plan.compare;

    // The baseline's bytes, when comparing them can decide the capture: a baseline exists, and
    // the set is not recompressed, which would make equal pixels unequal bytes.
    const baselineBytes = plan.compareBytes && baseline === 'present'
      ? readFileSync(capture.baselinePath)
      : undefined;

    // An update overwrites the baseline and passes either way, so what it replaced is held
    // here for the verdict.
    const replaced = plan.mode === 'update' && baseline === 'present'
      ? baselineBytes ?? readFileSync(capture.baselinePath)
      : undefined;

    // The page still holds the load of this story's narrower width: photograph that, resized,
    // before loading anything. Only a capture with a baseline to be equal to can share, never
    // an interaction state, and never a retry, which runs after the widths that followed it.
    // Nor a capture the accessibility audit reads while the audit is on: the audit judges the
    // page a load at that width shows, not one a resize left. The slot is the story's first
    // width as configured, which is not always its narrowest, so without this the audited
    // capture could be the one photographed from a resize. The load is taken here whatever
    // happens next, so nothing but the capture that ends on a load can hand it on.
    const held = loaded;
    loaded = null;
    let timing;
    let discarded;
    if (
      plan.shareLoads && held && held.page === page && held.url === url &&
      held.width < capture.width && baseline === 'present' && !capture.state &&
      !(capture.a11y && plan.accessibility !== 'off') && test.info().retry === 0
    ) {
      // The attempt runs on time of its own. The deadline moves out by one timeout while it
      // runs, so a slow attempt cannot end the test before the fresh load starts, and is then
      // set to the timeout plus what the attempt took: the load that judges the capture has
      // the whole timeout, as it would have had without sharing. No timeout stays none.
      const sharing = performance.now();
      const limit = test.info().timeout;
      if (limit > 0) test.setTimeout(limit * 2);
      timing = await shareLoad(page, capture, compare, baselineBytes ?? readFileSync(capture.baselinePath), framing);
      const spent = Math.round(performance.now() - sharing);
      if (limit > 0) test.setTimeout(limit + spent);
      if (!timing) discarded = spent;
    }
    const shared = timing !== undefined;
    if (!timing) {
      await page.setViewportSize({ width: capture.width, height: capture.height });
      timing = { ...(await openStory(page, url, plan.stabilize)), shot: 0, compare: 0 };
      if (discarded !== undefined) timing.discarded = discarded;
    }

    // A layout-only capture exists for the audit alone: it navigates and measures and never
    // compares, because no baseline lives at its width and none ever should (D-054). It is
    // plain-form — no state, no mode — so its framing is the capture's own scope, and a
    // finding fails it exactly as one on a compared width would: a break confined to a
    // breakpoint no baseline covers is still a break.
    if (capture.layoutOnly) {
      const layoutFailure = await measureAndReport(page, capture, await framingOf(page, capture));
      if (layoutFailure) throw new Error(layoutFailure);
      return;
    }

    // A capture that differs is recorded rather than failed, and retaken here from a fresh
    // load of the same page (docs/decisions.md, D-051): a failed test would cost the worker
    // its browser, and the retake a second one. A capture with no baseline is never retaken:
    // a fresh load could only match what the first one may just have written. The retakes
    // share the capture's timeout.
    const differences = [];
    // Photographed from here on: whatever fails after this point — the shot itself, a
    // retake's load, the audit — the capture still reports where its time went, and the
    // differences that triggered the retakes ride with it.
    let matched = shared ? true : undefined;
    let audited = false;
    let a11yFailure;
    try {
      if (!shared) {
        matched = await shoot(page, capture, compare, baselineBytes, timing, framing);
      }
      while (matched !== true) {
        differences.push(matched);
        if (baseline === 'missing' || differences.length > plan.retakes) break;
        const retaking = performance.now();
        // No verdict until this load has one: a retake that throws leaves it that way.
        matched = undefined;
        try {
          await openStory(page, url, plan.stabilize);
          // A retake's phases are counted whole, under retake, not mixed into the first load's.
          matched = await shoot(page, capture, compare, baselineBytes, { shot: 0, compare: 0 }, framing);
        } finally {
          timing.retake = (timing.retake ?? 0) + Math.round(performance.now() - retaking);
        }
      }
      // Pixels decide, not bytes: a recompressed baseline, or one another browser encoded,
      // is rewritten with different bytes and the same picture.
      if (plan.mode === 'update') {
        const wrote = replaced && readFileSync(capture.baselinePath);
        test.info().annotations.push({
          type: 'diopsis-written',
          description: !replaced ? 'new'
            : wrote.equals(replaced) || samePixels(wrote, replaced) ? 'unchanged' : 'changed',
        });
      }

      // The accessibility audit: once per story and mode, on the capture the plan marked —
      // its first width, never an interaction state — and strictly after the screenshot, so
      // nothing it does can touch the pixels the comparison just judged. The findings ride
      // the result as an annotation; in 'fail' mode a new finding fails the capture like a
      // change. The failure is held rather than thrown here, so the layout audit below still
      // records its findings before the capture's status is decided — one audit failing never
      // hides what the other found.
      if (capture.a11y && plan.accessibility !== 'off' && axeSource) {
        const auditing = performance.now();
        audited = true;
        const violations = await auditAccessibility(page, axeSource);
        timing.audit = Math.round(performance.now() - auditing);
        test.info().annotations.push({ type: 'diopsis-a11y', description: JSON.stringify(violations) });
        if (plan.accessibility === 'fail') {
          a11yFailure = a11yFailureOf(violations, acceptedA11y, capture.storyId, capture.mode);
        }
      }
    } finally {
      // Both records ride any exit. A retake that failed is marked as such: its own error
      // decides the capture, and the differences are reported next to it
      // (docs/decisions.md, D-051).
      if (differences.length > 0) {
        test.info().annotations.push({
          type: 'diopsis-compare',
          description: JSON.stringify({
            differences,
            matched: matched === true,
            retakeFailed: matched === undefined,
          }),
        });
      }
      test.info().annotations.push({ type: 'diopsis-timing', description: JSON.stringify(timing) });
    }

    // The layout audit, after the screenshot for the same reason: it reads the laid-out
    // page, so it must not touch what the comparison judged, and it runs only where the
    // comparison matched — a capture that differed reports that first, and the next run
    // measures the layout (D-054).
    let layoutFailure;
    if (capture.layout && plan.layout !== 'off' && matched === true) {
      layoutFailure = await measureAndReport(page, capture, framing.clip);
    }

    // Both audits recorded, the capture's status can fail: whichever audit found something
    // says so in the message, so the classifier and the summary see every problem the run
    // found, not just the first. The escape keeps the newline a newline in the emitted file:
    // a bare one inside the quoted argument would end the string and the spec's syntax with it.
    if (a11yFailure || layoutFailure) {
      throw new Error([a11yFailure, layoutFailure].filter(Boolean).join('\\n'));
    }
    // The capture ended on a load that is whole and photographed, so the next width may be
    // taken from it. Not after an interaction state, which left the page acted on, nor after
    // the audit, which put a library into it.
    if (plan.shareLoads && !capture.state && !audited) {
      loaded = { page, url, width: capture.width };
    }
  });
}

// Captures are declared in the plan's order. With loads shared, the plain captures of one
// story and mode form a group that one worker takes in order, narrowest first, so each can be
// photographed from the load before it; a retry aside, Playwright keeps such a group on one
// worker. Interaction states stay on their own, and so does everything in an update and
// every layout-only width, which has no baseline to be equal to and would only take the
// load and hand none on.
const groups = new Map();
const groupKey = (capture) => JSON.stringify([capture.storyId, capture.mode ?? null]);
if (plan.shareLoads) {
  for (const capture of plan.captures) {
    if (capture.state || capture.layoutOnly) continue;
    const key = groupKey(capture);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(capture);
  }
}
for (const capture of plan.captures) {
  const group = capture.state || capture.layoutOnly ? undefined : groups.get(groupKey(capture));
  if (!group || group.length < 2) {
    declare(capture);
    continue;
  }
  // The whole group is declared where its first capture stands in the plan.
  if (group[0] !== capture) continue;
  test.describe(() => {
    test.describe.configure({ mode: 'default' });
    for (const member of [...group].sort((one, two) => one.width - two.width)) declare(member);
  });
}

// The framing a capture selected: a component-scoped capture clips to the rendered
// component, which rides a full-page screenshot so a component below the fold is
// reachable; a story with nothing to clip falls back to the page and says so, rather than
// capturing nothing. A retake frames the story the same way, so it is said once.
async function framingOf(page, capture) {
  if (capture.scope !== 'component') return undefined;
  const clip = await componentClip(page);
  if (!clip && !test.info().annotations.some((a) => a.type === 'diopsis-scope')) {
    test.info().annotations.push({ type: 'diopsis-scope', description: 'fell back to page' });
  }
  return clip;
}

// One width's layout measurement: walk the laid-out page, decide findings in the pure
// module, record them whether clean or not — a measured-clean width and an unmeasured one
// are different facts — and keep a screenshot only where there is something to see, as the
// one artifact a layout finding has to offer. The shot wears the comparison's own framing
// and masks: what the capture selected — component or page, full page or viewport — and the
// regions the project configured Diopsis to hide are hidden in the review's artifacts too,
// not only in the pixels the comparison judged.
async function measureAndReport(page, capture, clip) {
  // The masks travel into the measurement as the elements Playwright's own selector engine
  // matched — the same regions the screenshots hide, resolved the same way, 'css=' prefixes
  // and shadow-crossing selectors included: the run's mask and the audit's must name the
  // same regions however they are written. An element inside one is collected like any
  // other, but marked, so its identifiers never ride a finding out of the review.
  const maskElements = [];
  for (const selector of plan.mask) {
    maskElements.push(...(await page.locator(selector).elementHandles()));
  }
  const measurement = await measureLayout(page, maskElements);
  const analysis = analyzeLayout(measurement.elements, measurement.page, measurement.truncated);
  test.info().annotations.push({ type: 'diopsis-layout', description: JSON.stringify(analysis) });
  if (analysis.findings.length === 0) return undefined;
  const shot = await page.screenshot({
    fullPage: clip ? true : plan.fullPage,
    ...(clip ? { clip } : {}),
    animations: 'disabled',
    mask: plan.mask.map((selector) => page.locator(selector)),
    maskColor: '#ff00ff',
  });
  const file = test.info().outputPath('layout-shot.png');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, shot);
  await test.info().attach('diopsis-layout-shot', { path: file });
  if (plan.layout === 'fail') {
    return layoutFailureOf(analysis, capture.storyId, capture.width, capture.mode);
  }
  return undefined;
}
`;
}
