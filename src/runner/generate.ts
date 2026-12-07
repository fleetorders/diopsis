import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ACCEPTED_A11Y_FILENAME } from '../accessibility.ts';
import type { CompareOptions, DiopsisConfig } from '../config.ts';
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
   * every capture would pay for a screenshot that can never match — including a set written
   * under a `compress` setting the config no longer names (docs/decisions.md, D-050).
   */
  compareBytes: boolean;
  /**
   * Whether the accessibility audit runs on the captures marked as its slot, and whether a
   * new finding fails the capture. `'fail'` never survives into an update: a regeneration
   * writes baselines and passes by construction, so nothing in it can be failed.
   */
  accessibility: 'off' | 'report' | 'fail';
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
  /**
   * Whether a screenshot whose bytes equal its baseline's decides the capture without the
   * pixel comparison. Without it the config's own `compress` setting decides: on unless
   * baselines are recompressed. A run that found the baseline set on disk recompressed
   * passes `false` here whatever the config says (docs/decisions.md, D-050).
   */
  compareBytes?: boolean;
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
      `${capture.state ? ` {${capture.state.name}}` : ''}`,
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
    compareBytes: options.compareBytes ?? (config.compress !== 'auto'),
    // An update writes baselines and passes by construction; failing it on findings there
    // would be a `'fail'` run nobody can accept anything from.
    accessibility:
      options.mode === 'update' && config.accessibility === 'fail'
        ? 'report'
        : config.accessibility,
    ...(auditing && options.axePath ? { axePath: options.axePath } : {}),
    ...(auditing
      ? { a11yAcceptedPath: path.join(snapshotDir, ACCEPTED_A11Y_FILENAME) }
      : {}),
  };

  const planPath = path.join(dir, 'plan.json');
  await writeFile(planPath, JSON.stringify(plan, null, 2), 'utf8');

  // `type: module` so the generated `.js` files are ESM regardless of the host project.
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2), 'utf8');

  await writeFile(path.join(dir, 'diopsis.spec.js'), specSource(runtimeUrl, accessibilityUrl), 'utf8');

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

function specSource(runtimeUrl: string, accessibilityUrl: string): string {
  return `// Generated by Diopsis. Rewritten on every run; edits are lost.
import { existsSync, readFileSync } from 'node:fs';
import { devices, expect, test } from '@playwright/test';
import { applyState, auditAccessibility, componentClip, openStory, releaseState, shutterOptions, storyUrlFor } from ${JSON.stringify(runtimeUrl)};
import { a11yFailureOf } from ${JSON.stringify(accessibilityUrl)};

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
 */
async function shoot(page, capture, compare, baselineBytes, baseline, timing) {
  // The interaction state is held for the shutter — a pressed element stays pressed
  // through the comparison — and released however the shot ends: this page is reused for
  // the next load, which must not inherit a held mouse button. Focus and hover need no
  // cleanup of their own; the next navigation replaces the document they lived in.
  const started = performance.now();
  try {
    if (capture.state) await applyState(page, capture.state);

    // A component-scoped capture photographs the rendered component alone. The clip rides a
    // full-page screenshot so a component below the fold is reachable; a story with nothing
    // to clip falls back to the page and says so, rather than capturing nothing. It is
    // measured after the state, so a state that changes what is drawn changes the clip.
    let clip;
    if (capture.scope === 'component') {
      clip = await componentClip(page);
      if (!clip && !test.info().annotations.some((a) => a.type === 'diopsis-scope')) {
        test.info().annotations.push({ type: 'diopsis-scope', description: 'fell back to page' });
      }
    }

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
      // Only the comparator's own verdict is a difference (docs/decisions.md, D-051): an
      // expect failure carries its result, and one that compared a screenshot leaves the
      // actual beside it; a missing baseline is decided by the filesystem, not by how any
      // version words the error. Anything else — a timeout, a capture that never happened —
      // is thrown, fails the test and is retried by Playwright as before.
      const verdict = error && typeof error === 'object' ? error.matcherResult : undefined;
      const compared = (verdict?.attachments ?? []).some(
        (attachment) => typeof attachment?.path === 'string' && attachment.path.endsWith('-actual.png'),
      );
      if (verdict?.name === 'toHaveScreenshot' && (compared || baseline === 'missing')) {
        return error instanceof Error ? error.message : String(error);
      }
      throw error;
    } finally {
      timing.compare += Math.round(performance.now() - comparing);
    }
  } finally {
    if (capture.state) await releaseState(page);
  }
}

for (const capture of plan.captures) {
  it(capture.title, async ({ page }) => {
    // Baseline existence decides "new" against "changed"; Playwright words a missing
    // snapshot differently per mode and version, while the filesystem does not.
    const baseline = existsSync(capture.baselinePath) ? 'present' : 'missing';
    test.info().annotations.push({ type: 'diopsis-baseline', description: baseline });

    const url = storyUrlFor(plan.baseUrl, capture.storyId, capture.globals);
    await page.setViewportSize({ width: capture.width, height: capture.height });
    const timing = { ...(await openStory(page, url, plan.stabilize)), shot: 0, compare: 0 };

    // Everything after the first load runs inside this try: the timing annotation rides its
    // finally, so a capture that photographed and then threw — a retake that timed out, an
    // audit that failed — still reports where its time went (docs/decisions.md, D-050).
    try {
      // A story's tolerance tags were resolved against the configured comparison when the plan
      // was written; a capture without them runs the configured comparison as it is.
      const compare = capture.compare ?? plan.compare;

      // The baseline's bytes, when comparing them can decide the capture: a baseline exists, and
      // the set is not recompressed, which would make equal pixels unequal bytes.
      const baselineBytes = plan.compareBytes && baseline === 'present'
        ? readFileSync(capture.baselinePath)
        : undefined;

      // A capture that differs is recorded rather than failed, and retaken here from a fresh
      // load of the same page (docs/decisions.md, D-051): a failed test would cost the worker
      // its browser, and the retake a second one. A capture with no baseline is never retaken:
      // a fresh load could only match what the first one may just have written. The retakes
      // share the capture's timeout.
      const differences = [];
      let matched = await shoot(page, capture, compare, baselineBytes, baseline, timing);
      try {
        while (matched !== true) {
          differences.push(matched);
          if (baseline === 'missing' || differences.length > plan.retakes) break;
          const retaking = performance.now();
          try {
            await openStory(page, url, plan.stabilize);
            // A retake's phases are counted whole, under retake, not mixed into the first load's.
            matched = await shoot(page, capture, compare, baselineBytes, baseline, { shot: 0, compare: 0 });
          } finally {
            timing.retake = (timing.retake ?? 0) + Math.round(performance.now() - retaking);
          }
        }
      } catch (error) {
        // A retake that dies mid-load has no verdict of its own, but the load that differed
        // is still what this capture did: the record is written before the error fails the
        // test, because the reporter reads a record from a failed result too — without it,
        // the difference would be discarded and re-decided by a retry in a fresh worker
        // (docs/decisions.md, D-051).
        test.info().annotations.push({
          type: 'diopsis-compare',
          description: JSON.stringify({ differences, matched: false }),
        });
        throw error;
      }
      if (differences.length > 0) {
        test.info().annotations.push({
          type: 'diopsis-compare',
          description: JSON.stringify({ differences, matched: matched === true }),
        });
      }

      // The accessibility audit: once per story and mode, on the capture the plan marked —
      // its first width, never an interaction state — and strictly after the screenshot, so
      // nothing it does can touch the pixels the comparison just judged. The findings ride
      // the result as an annotation; in 'fail' mode a new finding fails the capture like a
      // change: the page's own verdict is already recorded.
      if (capture.a11y && plan.accessibility !== 'off' && axeSource) {
        const auditing = performance.now();
        const violations = await auditAccessibility(page, axeSource);
        timing.audit = Math.round(performance.now() - auditing);
        test.info().annotations.push({ type: 'diopsis-a11y', description: JSON.stringify(violations) });
        if (plan.accessibility === 'fail') {
          const failure = a11yFailureOf(violations, acceptedA11y, capture.storyId, capture.mode);
          if (failure) throw new Error(failure);
        }
      }
    } finally {
      test.info().annotations.push({ type: 'diopsis-timing', description: JSON.stringify(timing) });
    }
  });
}
`;
}
