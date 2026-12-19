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
  const dir = projectDir(root);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });

  const snapshotDir = path.resolve(root, config.snapshotDir);
  const outputDir = options.outputDir ?? path.resolve(root, config.outputDir);
  const runtimeUrl = pathToFileURL(path.join(distRoot(), 'runtime', 'capture.js')).href;
  const accessibilityUrl = pathToFileURL(path.join(distRoot(), 'accessibility.js')).href;
  const layoutUrl = pathToFileURL(path.join(distRoot(), 'layout.js')).href;
  const auditing = config.accessibility !== 'off';
  const plan: RunPlan = {
    baseUrl,
    captures: planCaptures(options.captures, snapshotDir, config.compare, config.modes),
    stabilize: config.stabilize,
    compare: config.compare,
    mask: config.mask,
    fullPage: config.fullPage,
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
    specSource(runtimeUrl, accessibilityUrl, layoutUrl),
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
  ${config.workers === undefined ? '' : `workers: ${JSON.stringify(config.workers)},\n  `}timeout: ${config.timeout},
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

function specSource(runtimeUrl: string, accessibilityUrl: string, layoutUrl: string): string {
  return `// Generated by Diopsis. Rewritten on every run; edits are lost.
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { devices, expect, test } from '@playwright/test';
import { applyState, auditAccessibility, componentClip, measureLayout, openStory, releaseState, storyUrlFor } from ${JSON.stringify(runtimeUrl)};
import { a11yFailureOf } from ${JSON.stringify(accessibilityUrl)};
import { analyzeLayout, layoutFailureOf } from ${JSON.stringify(layoutUrl)};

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

for (const capture of plan.captures) {
  it(capture.title, async ({ page }) => {
    // Baseline existence decides "new" against "changed"; Playwright words a missing
    // snapshot differently per mode and version, while the filesystem does not. A
    // layout-only capture records none: its placeholder path never exists, and "missing"
    // would classify its findings as a new story rather than a layout to look at.
    if (!capture.layoutOnly) {
      test.info().annotations.push({
        type: 'diopsis-baseline',
        description: existsSync(capture.baselinePath) ? 'present' : 'missing',
      });
    }

    await page.setViewportSize({ width: capture.width, height: capture.height });

    // A layout-only capture in report mode cannot fail its run by failing to render: the
    // width is one only the audit measures — no baseline covers it — and a story that
    // hides its contents at the breakpoint hides them, while the widths that compare still
    // compared. The measurement that could not happen is recorded as exactly that, and
    // the capture passes. In 'fail' mode the width is judged like any other: a break
    // confined to a breakpoint no baseline covers is still a break.
    if (capture.layoutOnly && plan.layout === 'report') {
      try {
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

    await openStory(page, storyUrlFor(plan.baseUrl, capture.storyId, capture.globals), plan.stabilize);

    // A layout-only capture exists for the audit alone: it navigates and measures and never
    // compares, because no baseline lives at its width and none ever should (D-050). It is
    // plain-form — no state, no mode — so its framing is the capture's own scope, and a
    // finding fails it exactly as one on a compared width would: a break confined to a
    // breakpoint no baseline covers is still a break.
    if (capture.layoutOnly) {
      const layoutFailure = await measureAndReport(page, capture, await framingOf(page, capture));
      if (layoutFailure) throw new Error(layoutFailure);
      return;
    }

    // A story's tolerance tags were resolved against the configured comparison when the plan
    // was written; a capture without them runs the configured comparison as it is.
    const compare = capture.compare ?? plan.compare;

    // The interaction state is held for the shutter — a pressed element stays pressed
    // through the comparison — and released however the capture ends: this page is reused
    // for the worker's next capture, which must not inherit a held mouse button. Focus and
    // hover need no cleanup of their own; the next capture's navigation replaces the
    // document they lived in.
    let clip;
    try {
      if (capture.state) await applyState(page, capture.state);

      // The component framing is measured after the state, so a state that changes what is
      // drawn changes the clip; the same framing serves the layout audit's evidence shot
      // below, so the audit is evidenced by what the capture actually selected.
      clip = await framingOf(page, capture);

      await expect(page).toHaveScreenshot(capture.segments, {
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
      });
    } finally {
      if (capture.state) await releaseState(page);
    }

    // The accessibility audit: once per story and mode, on the capture the plan marked —
    // its first width, never an interaction state — and strictly after the screenshot, so
    // nothing it does can touch the pixels the comparison just judged. The findings ride
    // the result as an annotation; in 'fail' mode a new finding fails the capture like a
    // change. The failure is held rather than thrown here, outside the try above (the state
    // is already released and the page's own verdict already recorded), so the layout audit
    // below still records its findings before the capture's status is decided — one audit
    // failing never hides what the other found.
    let a11yFailure;
    if (capture.a11y && plan.accessibility !== 'off' && axeSource) {
      const violations = await auditAccessibility(page, axeSource);
      test.info().annotations.push({ type: 'diopsis-a11y', description: JSON.stringify(violations) });
      if (plan.accessibility === 'fail') {
        a11yFailure = a11yFailureOf(violations, acceptedA11y, capture.storyId, capture.mode);
      }
    }

    // The layout audit, after the screenshot for the same reason: it reads the laid-out
    // page, so it must not touch what the comparison judged, and it runs only where the
    // comparison passed — a capture that failed reports its own problem first, and the
    // next run measures the layout (D-050).
    let layoutFailure;
    if (capture.layout && plan.layout !== 'off') {
      layoutFailure = await measureAndReport(page, capture, clip);
    }

    // Both audits recorded, the capture's status can fail: whichever audit found something
    // says so in the message, so the classifier and the summary see every problem the run
    // found, not just the first. The escape keeps the newline a newline in the emitted file:
    // a bare one inside the quoted argument would end the string and the spec's syntax with it.
    if (a11yFailure || layoutFailure) {
      throw new Error([a11yFailure, layoutFailure].filter(Boolean).join('\\n'));
    }
  });
}

// The framing a capture selected: a component-scoped capture clips to the rendered
// component, which rides a full-page screenshot so a component below the fold is
// reachable; a story with nothing to clip falls back to the page and says so, rather than
// capturing nothing.
async function framingOf(page, capture) {
  if (capture.scope !== 'component') return undefined;
  const clip = await componentClip(page);
  if (!clip) {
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
