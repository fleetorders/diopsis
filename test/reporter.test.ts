import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { FullConfig, FullResult, TestCase, TestResult } from '@playwright/test/reporter';
import { deflateSync } from 'node:zlib';

import { resolveConfig, type UserConfig } from '../src/config.ts';
import { resolveMatrix } from '../src/matrix.ts';
import DiopsisReporter, {
  artifactsOf,
  errorTextOf,
  type DiopsisReporterOptions,
} from '../src/reporter.ts';
import { NOT_RUN, type RunSummary } from '../src/report/summary.ts';
import { planCaptures } from '../src/runner/generate.ts';
import type { StoryEntry } from '../src/story-index.ts';

const stories: StoryEntry[] = [
  { id: 'a--one', name: 'One', title: 'A', tags: [] },
  { id: 'b--two', name: 'Two', title: 'B', tags: [] },
];

const temporaries: string[] = [];

afterEach(async () => {
  await Promise.all(temporaries.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(
  withStories: StoryEntry[] = stories,
  /** The retries the simulated run was generated with; 0 is a no-retry run. */
  retries = 0,
  /** Extra reporter options, for the surfaces only some runs carry — as values, or as a
   * function of the run's own directories when an option must point inside them. */
  extra:
    | Partial<DiopsisReporterOptions>
    | ((dirs: { root: string; outputDir: string }) => Partial<DiopsisReporterOptions>) = {},
  /** Config the plan is resolved with, for the captures only some configs plan. */
  user: UserConfig = {},
): Promise<{ reporter: DiopsisReporter; outputDir: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'diopsis-reporter-'));
  temporaries.push(root);
  const config = resolveConfig(user);
  const { captures } = resolveMatrix(withStories, config, 'linux-x64');
  const planned = planCaptures(captures, path.join(root, '__screenshots__'));
  const outputDir = path.join(root, '.diopsis');
  await mkdir(outputDir, { recursive: true });
  const planPath = path.join(root, 'plan.json');
  await writeFile(
    planPath,
    JSON.stringify({
      baseUrl: 'http://127.0.0.1:4321',
      captures: planned,
      stabilize: config.stabilize,
      compare: config.compare,
      mask: config.mask,
      fullPage: config.fullPage,
    }),
  );
  const resolved = typeof extra === 'function' ? extra({ root, outputDir }) : extra;
  const reporter = new DiopsisReporter({
    planPath,
    outputDir,
    snapshotDir: '__screenshots__',
    snapshotDirAbs: path.join(root, '__screenshots__'),
    mode: 'run',
    retries,
    platform: 'linux',
    arch: 'x64',
    createdAt: '2026-01-01T00:00:00Z',
    ...resolved,
  });
  await reporter.onBegin({} as FullConfig);
  return { reporter, outputDir };
}

const testTitled = (title: string): TestCase => ({ title }) as TestCase;

const result = (over: Partial<TestResult>): TestResult =>
  ({ status: 'passed', errors: [], attachments: [], annotations: [], ...over }) as TestResult;

async function summaryAt(outputDir: string): Promise<RunSummary> {
  return JSON.parse(await readFile(path.join(outputDir, 'summary.json'), 'utf8')) as RunSummary;
}

/** The reporter prints its console block on stdout; these tests read the summary file. */
async function withCapturedStdout<T>(run: () => Promise<T>): Promise<{ value: T; out: string }> {
  const write = process.stdout.write;
  let out = '';
  process.stdout.write = ((chunk: unknown) => {
    out += String(chunk);
    return true;
  }) as typeof write;
  try {
    const value = await run();
    return { value, out };
  } finally {
    process.stdout.write = write;
  }
}

/** Warnings go to stderr; the same capture, so a test can assert what it says — or silence it. */
async function withCapturedStderr<T>(run: () => Promise<T>): Promise<{ value: T; err: string }> {
  const write = process.stderr.write;
  let err = '';
  process.stderr.write = ((chunk: unknown) => {
    err += String(chunk);
    return true;
  }) as typeof write;
  try {
    const value = await run();
    return { value, err };
  } finally {
    process.stderr.write = write;
  }
}

/*
 * A just-enough PNG encoder for the region tests: filter-0 scanlines of opaque pixels.
 * The png suite's encoder is deliberately richer; this one stays minimal and private so
 * the two cannot share a mistake.
 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function pngOf(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(height * stride); // one filter byte (0) per scanline
  for (let y = 0; y < height; y++) {
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * stride + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // truecolour with alpha
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A diff-shaped image: the greyed-out baseline with pure-red blocks painted on it. */
function diffPng(
  width: number,
  height: number,
  blocks: ReadonlyArray<readonly [number, number, number, number]> = [],
): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 128;
    rgba[i + 1] = 128;
    rgba[i + 2] = 128;
    rgba[i + 3] = 255;
  }
  for (const [x, y, w, h] of blocks) {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) {
        const i = ((y + dy) * width + (x + dx)) * 4;
        rgba[i] = 255;
        rgba[i + 1] = 0;
        rgba[i + 2] = 0;
      }
    }
  }
  return pngOf(width, height, rgba);
}

/** One changed capture whose artifacts are real files, run through to the written summary. */
async function runChanged(
  reporter: DiopsisReporter,
  outputDir: string,
  actual: Buffer,
  diff: Buffer,
): Promise<RunSummary> {
  const actualPath = path.join(outputDir, 'a--one-320-actual.png');
  const diffPath = path.join(outputDir, 'a--one-320-diff.png');
  await writeFile(actualPath, actual);
  await writeFile(diffPath, diff);
  await withCapturedStdout(async () => {
    reporter.onTestEnd(
      testTitled('a--one @320'),
      result({
        status: 'failed',
        errors: [{ message: '12 pixels (ratio 0.06 of all image pixels) are different.' }],
        annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        attachments: [
          { name: 'actual-image', contentType: 'image/png', path: actualPath },
          { name: 'diff-image', contentType: 'image/png', path: diffPath },
        ],
      }),
    );
    await reporter.onEnd({ status: 'failed' } as FullResult);
  });
  return summaryAt(outputDir);
}

describe('DiopsisReporter', () => {
  it('classifies a missing baseline from the annotation, not the message wording', async () => {
    const { reporter, outputDir } = await setup();
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'failed',
          // The --update-snapshots=none wording, which the message regexes cannot catch.
          errors: [
            { message: "A snapshot doesn't exist at /repo/__screenshots__/a--one/320w-linux-x64.png." },
          ],
          annotations: [{ type: 'diopsis-baseline', description: 'missing' }],
        }),
      );
      await reporter.onEnd({ status: 'failed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const failed = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(failed?.status, 'new');
  });

  it('records an interrupted run: nothing ran, everything is listed as not run', async () => {
    const { reporter, outputDir } = await setup();
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), result({ status: 'interrupted' }));
      reporter.onTestEnd(testTitled('b--two @320'), result({ status: 'skipped' }));
      await reporter.onEnd({ status: 'interrupted' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    assert.equal(summary.interrupted, true);
    // Four captures were planned; none completed, so all four are not-run, not failed.
    assert.equal(summary.totals.notRun, 4);
    assert.equal(summary.totals.failed, 0);
    assert.equal(summary.captures.length, 4);
    assert.equal(summary.captures[0]?.status, 'failed');
    assert.equal(summary.captures[0]?.error, NOT_RUN);
    assert.match(out, /run interrupted — 4 captures did not run/);
    assert.deepEqual(summary.changedStories, []);
  });

  it('fills in only the captures the run never reached', async () => {
    const { reporter, outputDir } = await setup();
    await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), result({}));
      await reporter.onEnd({ status: 'interrupted' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    assert.equal(summary.interrupted, true);
    assert.equal(summary.totals.unchanged, 1);
    assert.equal(summary.totals.notRun, 3);
  });

  it('leaves an uninterrupted summary without the interrupted marker', async () => {
    const { reporter, outputDir } = await setup();
    await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), result({}));
      await reporter.onEnd({ status: 'failed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    assert.equal(summary.interrupted, undefined);
    assert.equal(summary.totals.notRun, 0);
  });

  it('formats differing pixel counts with a pinned locale, not the machine’s', async () => {
    const { reporter } = await setup();
    const original = Number.prototype.toLocaleString;
    // A machine whose locale groups with dots prints "1.234.567 px differ" from the same
    // run unless the locale is pinned; the terminal output must read the same everywhere.
    Number.prototype.toLocaleString = function (this: Number, locale?: string | string[]) {
      return original.call(this, locale ?? 'de-DE');
    };
    let out: string;
    try {
      ({ out } = await withCapturedStdout(async () => {
        reporter.onTestEnd(
          testTitled('a--one @320'),
          result({
            status: 'failed',
            errors: [
              { message: '1,234,567 pixels (ratio 0.5 of all image pixels) are different.' },
            ],
            annotations: [{ type: 'diopsis-baseline', description: 'present' }],
          }),
        );
        await reporter.onEnd({ status: 'failed' } as FullResult);
      }));
    } finally {
      Number.prototype.toLocaleString = original;
    }
    assert.match(out, /~ a--one @320  1,234,567 px differ/);
  });

  it('carries a shard’s before-image inside the shard, so the merge can embed it anywhere', async () => {
    // A shard runs on one machine and is merged on another; a path climbing up to the
    // snapshot directory names nothing there, and merge refuses it. The baseline travels
    // with the shard instead, copied under baselines/ inside its own output directory.
    const { reporter, outputDir } = await setup(stories, 0, { shard: { index: 1, total: 2 } });
    const snapshotDirAbs = path.resolve(outputDir, '..', '__screenshots__');
    const baseline = path.join(snapshotDirAbs, 'a--one', '320w-linux-x64.png');
    await mkdir(path.dirname(baseline), { recursive: true });
    await writeFile(baseline, 'baseline');

    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    // Artifact names in the summary are report paths: forward slashes on every platform,
    // because a shard merges on a machine that may not run Windows.
    assert.equal(capture?.artifacts.expected, 'baselines/a--one/320w-linux-x64.png');
    assert.equal(
      await readFile(path.join(outputDir, capture?.artifacts.expected ?? ''), 'utf8'),
      'baseline',
    );
  });

  it('refuses a baseline that is a symlink out of the snapshot directory', async () => {
    // `copyFileSync` follows symlinks: a baseline planted as a link out of the snapshot
    // directory would carry bytes the run never wrote into the shard, where the merge's
    // containment check — seeing them already inside — would vouch for them. The copy is
    // refused and the shard keeps no before-image rather than one it cannot vouch for.
    const { reporter, outputDir } = await setup(stories, 0, { shard: { index: 1, total: 2 } });
    const snapshotDirAbs = path.resolve(outputDir, '..', '__screenshots__');
    const baseline = path.join(snapshotDirAbs, 'a--one', '320w-linux-x64.png');
    await mkdir(path.dirname(baseline), { recursive: true });
    const outside = path.resolve(outputDir, '..', 'outside-secret.png');
    await writeFile(outside, 'outside bytes');
    await symlink(outside, baseline);

    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(capture?.artifacts.expected, undefined);
    // What the link named is untouched: no bytes moved.
    assert.equal(await readFile(outside, 'utf8'), 'outside bytes');
  });

  it('refuses to write a shard baseline through a symlinked baselines directory', async () => {
    // The copy's destination is verified like its source: a `baselines/` replaced by a
    // link to elsewhere would have the shard's own before-images written through it,
    // outside the output directory the run owns.
    const { reporter, outputDir } = await setup(stories, 0, { shard: { index: 1, total: 2 } });
    const snapshotDirAbs = path.resolve(outputDir, '..', '__screenshots__');
    const baseline = path.join(snapshotDirAbs, 'a--one', '320w-linux-x64.png');
    await mkdir(path.dirname(baseline), { recursive: true });
    await writeFile(baseline, 'baseline');
    const escape = path.resolve(outputDir, '..', 'escape');
    await mkdir(escape);
    await symlink(escape, path.join(outputDir, 'baselines'));

    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(capture?.artifacts.expected, undefined);
    const written = await readdir(escape);
    assert.deepEqual(written, []);
  });

  it('rebuilds a shard\'s baselines directory rather than adding to the previous run\'s', async () => {
    // An earlier run of the same shard — one narrowed to fewer stories — left its copies
    // under `baselines/`; a rerun that did not clear them would ship the excluded
    // stories' screenshots along with the shard.
    const { reporter, outputDir } = await setup(stories, 0, { shard: { index: 1, total: 2 } });
    const stale = path.join(outputDir, 'baselines', 'b--two', '320w-linux-x64.png');
    await mkdir(path.dirname(stale), { recursive: true });
    await writeFile(stale, 'previous run');

    await withCapturedStdout(async () => {
      await reporter.onBegin({} as FullConfig);
    });
    await assert.rejects(() => readFile(stale));

    // The run's own copy still lands where the shard expects it.
    const snapshotDirAbs = path.resolve(outputDir, '..', '__screenshots__');
    const baseline = path.join(snapshotDirAbs, 'a--one', '320w-linux-x64.png');
    await mkdir(path.dirname(baseline), { recursive: true });
    await writeFile(baseline, 'baseline');
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(capture?.artifacts.expected, 'baselines/a--one/320w-linux-x64.png');
  });

  it('keeps the configured baselines when they live inside the shard\'s copy directory', async () => {
    // The shard cleanup rebuilds `baselines/` inside the output directory; a snapshot
    // directory configured to live inside it — an overlapping setup — would have that
    // rebuild delete the baselines the run compares against. The overlap is refused with
    // a warning instead, and the baselines stay.
    const { reporter, outputDir } = await setup(stories, 0, ({ outputDir: dir }) => ({
      shard: { index: 1, total: 2 },
      snapshotDirAbs: path.join(dir, 'baselines', 'configured'),
    }));
    const baseline = path.join(outputDir, 'baselines', 'configured', 'a--one', '320w-linux-x64.png');
    await mkdir(path.dirname(baseline), { recursive: true });
    await writeFile(baseline, 'configured baseline');
    const { err } = await withCapturedStderr(async () => {
      await withCapturedStdout(async () => {
        await reporter.onBegin({} as FullConfig);
      });
    });
    assert.equal(await readFile(baseline, 'utf8'), 'configured baseline');
    assert.match(err, /snapshot directory overlaps the shard baseline copies/);
  });

  it('removes Playwright\'s error contexts, which carry the page as text', async () => {
    // `error-context.md` is an aria snapshot of the whole page as Playwright saw it — every
    // text on it, including the regions the run masks to keep them out of review — written
    // beside the artifacts a CI job uploads. The report is the review surface, so the file
    // never outlives the run; the images beside it are not the file's to take with it.
    const { reporter, outputDir } = await setup();
    const context = path.join(outputDir, 'test-results', 'a--one-320', 'error-context.md');
    const kept = path.join(outputDir, 'test-results', 'a--one-320', 'test-failed-1.png');
    await mkdir(path.dirname(context), { recursive: true });
    await writeFile(context, '- button "Pay now: the whole balance"');
    await writeFile(kept, 'pixels');
    await withCapturedStdout(async () => {
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    await assert.rejects(() => readFile(context));
    assert.equal(await readFile(kept, 'utf8'), 'pixels');
  });
});

describe('DiopsisReporter per-story tolerance', () => {
  it('records the tolerance in effect, and only for the stories that set one', async () => {
    const { reporter, outputDir } = await setup([
      { id: 'a--one', name: 'One', title: 'A', tags: ['diopsis:threshold=0.4'] },
      { id: 'b--two', name: 'Two', title: 'B', tags: [] },
    ]);
    await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), result({}));
      reporter.onTestEnd(testTitled('b--two @320'), result({}));
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    assert.deepEqual(
      summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320)?.tolerance,
      { threshold: 0.4 },
    );
    assert.equal(
      summary.captures.find((c) => c.storyId === 'b--two' && c.width === 320)?.tolerance,
      undefined,
    );
  });
});

describe('DiopsisReporter changed regions', () => {
  it('locates the regions of a changed capture and the size of its actual image', async () => {
    const { reporter, outputDir } = await setup();
    const summary = await runChanged(
      reporter,
      outputDir,
      diffPng(20, 10),
      diffPng(20, 10, [[4, 3, 6, 2]]),
    );

    const changed = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(changed?.status, 'changed');
    assert.deepEqual(changed?.regions, [{ x: 4, y: 3, width: 6, height: 2, pixels: 12 }]);
    assert.deepEqual(changed?.size, { width: 20, height: 10 });
    assert.equal(changed?.regionsDropped, undefined);
  });

  it('records no regions when the diff cannot be decoded, and the run still completes', async () => {
    const { reporter, outputDir } = await setup();
    const summary = await runChanged(
      reporter,
      outputDir,
      diffPng(20, 10),
      Buffer.from('this file is not a PNG, whatever its name says', 'utf8'),
    );

    const changed = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(changed?.status, 'changed');
    assert.equal(changed?.regions, undefined);
    assert.equal(changed?.size, undefined);
    assert.equal(changed?.regionsDropped, undefined);
  });

  it('caps the recorded regions at 20 and counts the rest as dropped', async () => {
    // Twenty-five single-pixel dots on a 5x5 grid, 20px apart — beyond the merge gap, so
    // each is its own region and the cap is what drops the last five.
    const dots: Array<readonly [number, number, number, number]> = [];
    for (let gy = 0; gy < 5; gy++) {
      for (let gx = 0; gx < 5; gx++) dots.push([5 + gx * 20, 5 + gy * 20, 1, 1]);
    }
    const { reporter, outputDir } = await setup();
    const summary = await runChanged(reporter, outputDir, diffPng(100, 100), diffPng(100, 100, dots));

    const changed = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(changed?.regions?.length, 20);
    assert.equal(changed?.regionsDropped, 5);
    // Ties on pixel count order top-down then left-to-right, so the first rows survive.
    assert.deepEqual(changed?.regions?.[0], { x: 5, y: 5, width: 1, height: 1, pixels: 1 });
    assert.deepEqual(changed?.regions?.[19], { x: 85, y: 65, width: 1, height: 1, pixels: 1 });
  });
});

describe('error text', () => {
  it('keeps the message once and drops stack frames', () => {
    const text = errorTextOf({
      status: 'failed',
      errors: [
        {
          message: 'StoryRenderError: Story play function failed: play broke',
          stack:
            'StoryRenderError: Story play function failed: play broke\n    at stabilize (/x/capture.js:1:1)',
        },
      ],
    });
    assert.equal(text, 'StoryRenderError: Story play function failed: play broke');
  });
});

describe('DiopsisReporter flake guard', () => {
  /** One attempt of a capture that differed by `pixels`, at Playwright attempt `retry`. */
  const differed = (
    pixels: number,
    retry = 0,
    attachments: TestResult['attachments'] = [],
  ): TestResult =>
    result({
      status: 'failed',
      retry,
      errors: [{ message: `${pixels} pixels (ratio 0.06 of all image pixels) are different.` }],
      annotations: [{ type: 'diopsis-baseline', description: 'present' }],
      attachments,
    });

  it('keeps a new capture new when its retry passes against the baseline the first attempt wrote', async () => {
    const { reporter, outputDir } = await setup(stories, 1);
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'failed',
          errors: [
            {
              message:
                "A snapshot doesn't exist at /repo/__screenshots__/a--one/320w-linux-x64.png, writing actual.",
            },
          ],
          annotations: [{ type: 'diopsis-baseline', description: 'missing' }],
        }),
      );
      // The first attempt wrote the baseline, so this retry compared against it and passed.
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'passed',
          retry: 1,
          annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(capture?.status, 'new');
    assert.equal(capture?.unstable, undefined);
    assert.equal(summary.totals.new, 1);
    assert.equal(summary.totals.unstable, 0);
    assert.match(out, /\+ a--one @320  new/);
  });

  it('reports a capture that differed once and matched when taken again as unstable, not changed', async () => {
    const { reporter, outputDir } = await setup(stories, 1);
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), differed(12));
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'passed',
          retry: 1,
          annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(capture?.status, 'unchanged');
    assert.equal(capture?.unstable, true);
    assert.equal(capture?.unstableStatus, 'changed');
    assert.equal(capture?.unstableDiffPixels, 12);
    assert.equal(capture?.diffPixels, undefined);
    assert.equal(summary.totals.unchanged, 1);
    assert.equal(summary.totals.unstable, 1);
    assert.equal(summary.totals.changed, 0);
    // Unstable is a pass: nothing to accept, so the run must not offer to.
    assert.deepEqual(summary.changedStories, []);
    assert.match(out, /1 unstable — differed on one load, matched on the next/);
    assert.match(out, /\? a--one @320  12 px differ/);
    assert.doesNotMatch(out, /Accept as the new baseline/);
  });

  it('keeps a capture that differs on every attempt changed, on the final attempt’s evidence', async () => {
    const { reporter, outputDir } = await setup(stories, 1);
    const firstDiff = path.join(outputDir, 'attempt-1-diff.png');
    const finalDiff = path.join(outputDir, 'attempt-2-diff.png');
    await writeFile(firstDiff, diffPng(20, 10, [[4, 3, 6, 2]]));
    await writeFile(finalDiff, diffPng(20, 10, [[2, 2, 3, 3]]));
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        differed(12, 0, [{ name: 'diff-image', contentType: 'image/png', path: firstDiff }]),
      );
      reporter.onTestEnd(
        testTitled('a--one @320'),
        differed(40, 1, [{ name: 'diff-image', contentType: 'image/png', path: finalDiff }]),
      );
      await reporter.onEnd({ status: 'failed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(capture?.status, 'changed');
    assert.equal(capture?.diffPixels, 40);
    assert.equal(capture?.unstable, undefined);
    // The regions belong to the attempt that decided the capture, not the one it replaced.
    assert.deepEqual(capture?.regions, [{ x: 2, y: 2, width: 3, height: 3, pixels: 9 }]);
    assert.equal(summary.totals.changed, 1);
    assert.equal(summary.totals.unstable, 0);
    assert.match(out, /~ a--one @320  40 px differ/);
  });

  it('records what the load that differed was when it was not a comparison', async () => {
    const { reporter, outputDir } = await setup(stories, 1);
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'failed',
          errors: [{ message: 'StoryRenderError: the story never left its loading state' }],
          annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        }),
      );
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'passed',
          retry: 1,
          annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(capture?.status, 'unchanged');
    assert.equal(capture?.unstable, true);
    assert.equal(capture?.unstableStatus, 'render-failed');
    assert.equal(capture?.unstableDiffPixels, undefined);
    assert.equal(summary.totals.unstable, 1);
    assert.match(out, /\? a--one @320  render-failed/);
  });

  it('leaves an unstable capture without regions, whatever its differing attempt produced', async () => {
    const { reporter, outputDir } = await setup(stories, 1);
    const diffPath = path.join(outputDir, 'attempt-1-diff.png');
    const actualPath = path.join(outputDir, 'attempt-1-actual.png');
    await writeFile(diffPath, diffPng(20, 10, [[4, 3, 6, 2]]));
    await writeFile(actualPath, diffPng(20, 10));
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        differed(12, 0, [
          { name: 'actual-image', contentType: 'image/png', path: actualPath },
          { name: 'diff-image', contentType: 'image/png', path: diffPath },
        ]),
      );
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'passed',
          retry: 1,
          annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(capture?.status, 'unchanged');
    assert.equal(capture?.unstable, true);
    // The capture passed: no diff of its own to decode, and nothing of the superseded
    // attempt's may leak into it.
    assert.equal(capture?.regions, undefined);
    assert.equal(capture?.size, undefined);
  });
});

describe('DiopsisReporter modes', () => {
  it('carries the mode into the summary and the terminal line', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'diopsis-reporter-'));
    temporaries.push(root);
    const modes = { dark: { theme: 'dark' } };
    const config = resolveConfig({ viewports: { default: [320] }, modes });
    const { captures } = resolveMatrix([stories[0]!], config, 'linux-x64');
    const planned = planCaptures(captures, path.join(root, '__screenshots__'), undefined, modes);
    const outputDir = path.join(root, '.diopsis');
    await mkdir(outputDir, { recursive: true });
    const planPath = path.join(root, 'plan.json');
    await writeFile(
      planPath,
      JSON.stringify({
        baseUrl: 'http://127.0.0.1:4321',
        captures: planned,
        stabilize: config.stabilize,
        compare: config.compare,
        mask: config.mask,
        fullPage: config.fullPage,
      }),
    );
    const reporter = new DiopsisReporter({
      planPath,
      outputDir,
      snapshotDir: '__screenshots__',
      snapshotDirAbs: path.join(root, '__screenshots__'),
      mode: 'run',
      platform: 'linux',
      arch: 'x64',
      createdAt: '2026-01-01T00:00:00Z',
      retries: 0,
    });
    await reporter.onBegin({} as FullConfig);
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), result({}));
      reporter.onTestEnd(
        testTitled('a--one @320 [dark]'),
        result({
          status: 'failed',
          errors: [{ message: '500 pixels (ratio 0.1 of all image pixels) are different.' }],
          annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        }),
      );
      await reporter.onEnd({ status: 'failed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    assert.equal(summary.captures.find((c) => c.mode === 'dark')?.status, 'changed');
    // The base capture carries no mode key at all, so it stays byte-identical to before.
    assert.equal('mode' in (summary.captures[0] ?? {}), false);
    assert.match(out, /~ a--one @320 \[dark\]  500 px differ/);
  });
});

describe('DiopsisReporter states', () => {
  it('carries the state into the summary and the terminal line', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'diopsis-reporter-'));
    temporaries.push(root);
    const config = resolveConfig({ viewports: { default: [320] } });
    const tagged: StoryEntry[] = [
      { id: 'a--one', name: 'One', title: 'A', tags: ['diopsis:hover=button'] },
    ];
    const { captures } = resolveMatrix(tagged, config, 'linux-x64');
    const planned = planCaptures(captures, path.join(root, '__screenshots__'));
    const outputDir = path.join(root, '.diopsis');
    await mkdir(outputDir, { recursive: true });
    const planPath = path.join(root, 'plan.json');
    await writeFile(
      planPath,
      JSON.stringify({
        baseUrl: 'http://127.0.0.1:4321',
        captures: planned,
        stabilize: config.stabilize,
        compare: config.compare,
        mask: config.mask,
        fullPage: config.fullPage,
      }),
    );
    const reporter = new DiopsisReporter({
      planPath,
      outputDir,
      snapshotDir: '__screenshots__',
      snapshotDirAbs: path.join(root, '__screenshots__'),
      mode: 'run',
      platform: 'linux',
      arch: 'x64',
      createdAt: '2026-01-01T00:00:00Z',
      retries: 0,
    });
    await reporter.onBegin({} as FullConfig);
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), result({}));
      reporter.onTestEnd(
        testTitled('a--one @320 {hover}'),
        result({
          status: 'failed',
          errors: [{ message: '500 pixels (ratio 0.1 of all image pixels) are different.' }],
          annotations: [{ type: 'diopsis-baseline', description: 'present' }],
        }),
      );
      await reporter.onEnd({ status: 'failed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    assert.equal(summary.captures.find((c) => c.state === 'hover')?.status, 'changed');
    // The plain capture carries no state key at all, so it stays byte-identical to before.
    assert.equal('state' in (summary.captures[0] ?? {}), false);
    assert.match(out, /~ a--one @320 \{hover\}  500 px differ/);
  });
});

describe('DiopsisReporter change-aware fields', () => {
  it('records what the affected set was decided against and what it carried', async () => {
    const { reporter, outputDir } = await setup(
      stories,
      0,
      {
        affected: {
          base: 'main',
          mergeBase: '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b',
          changedFiles: 3,
        },
        carried: [
          { storyId: 'b--two', width: 320 },
          { storyId: 'b--two', width: 320, mode: 'dark' },
        ],
      },
    );
    await reporter.onEnd({ status: 'passed' } as FullResult);

    const summary = await summaryAt(outputDir);
    assert.equal(summary.affected?.base, 'main');
    assert.equal(summary.affected?.mergeBase, '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b');
    assert.equal(summary.affected?.changedFiles, 3);
    assert.equal(summary.affected?.full, undefined);
    assert.equal(summary.totals.carried, 2);
    assert.deepEqual(summary.carried, [
      { storyId: 'b--two', width: 320 },
      { storyId: 'b--two', width: 320, mode: 'dark' },
    ]);
  });

  it('states the reason a full run was forced', async () => {
    const { reporter, outputDir } = await setup(stories, 0, {
      affected: {
        base: 'main',
        mergeBase: 'ffffffffffffffffffffffffffffffffffffffff',
        changedFiles: 1,
        full: 'package.json is a package manifest or lockfile',
      },
    });
    await reporter.onEnd({ status: 'passed' } as FullResult);
    const summary = await summaryAt(outputDir);
    assert.match(summary.affected?.full ?? '', /package manifest or lockfile/);
    assert.equal(summary.totals.carried, undefined);
    assert.equal(summary.carried, undefined);
  });
});

describe('DiopsisReporter with the accessibility audit', () => {
  const findings = [
    {
      id: 'image-alt',
      impact: 'serious',
      help: 'Images must have alternate text',
      helpUrl: 'https://example.com/rules/image-alt',
      targets: ['img.hero', 'img.logo'],
    },
  ];

  /** A reporter whose accepted-findings file exists before onBegin reads it. */
  async function setupWithAccepted(accepted: string | undefined): Promise<{
    reporter: DiopsisReporter;
    outputDir: string;
  }> {
    const root = await mkdtemp(path.join(tmpdir(), 'diopsis-reporter-a11y-'));
    temporaries.push(root);
    if (accepted !== undefined) {
      await mkdir(path.join(root, '__screenshots__'), { recursive: true });
      await writeFile(path.join(root, '__screenshots__', 'accessibility.json'), accepted, 'utf8');
    }
    const config = resolveConfig();
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const planned = planCaptures(captures, path.join(root, '__screenshots__'));
    const outputDir = path.join(root, '.diopsis');
    await mkdir(outputDir, { recursive: true });
    const planPath = path.join(root, 'plan.json');
    await writeFile(
      planPath,
      JSON.stringify({
        baseUrl: 'http://127.0.0.1:4321',
        captures: planned,
        stabilize: config.stabilize,
        compare: config.compare,
        mask: config.mask,
        fullPage: config.fullPage,
        accessibility: 'report',
      }),
    );
    const reporter = new DiopsisReporter({
      planPath,
      outputDir,
      snapshotDir: '__screenshots__',
      snapshotDirAbs: path.join(root, '__screenshots__'),
      mode: 'run',
      retries: 0,
      platform: 'linux',
      arch: 'x64',
      createdAt: '2026-01-01T00:00:00Z',
    });
    await reporter.onBegin({} as FullConfig);
    return { reporter, outputDir };
  }

  const audited = (status: string) =>
    result({
      status: status as TestResult['status'],
      ...(status === 'passed'
        ? {}
        : { errors: [{ message: 'New accessibility findings: 1 in a--one (image-alt)' }] }),
      annotations: [
        { type: 'diopsis-baseline', description: 'present' },
        { type: 'diopsis-a11y', description: JSON.stringify(findings) },
      ],
    });

  it('marks findings new against the accepted file, and totals them', async () => {
    const { reporter, outputDir } = await setupWithAccepted(
      '{ "a--one": { "image-alt": ["img.hero"] } }',
    );
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), audited('passed'));
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one');
    // img.hero was accepted; img.logo was not — the report's "new" marker and the count
    // both come from that match.
    assert.deepEqual(capture?.accessibility?.violations[0]?.targets, [
      { target: 'img.hero' },
      { target: 'img.logo', new: true },
    ]);
    assert.equal(capture?.accessibility?.new, 1);
    assert.equal(summary.totals.a11yNew, 1);
    assert.match(out, /  a11y      1 new finding in 1 story/);
    assert.match(out, /  ! a--one  image-alt \(1\)/);
    // 'report' mode never touched the exit code: the capture stayed unchanged.
    assert.equal(capture?.status, 'unchanged');
    assert.deepEqual(summary.changedStories, []);
  });

  it('fails a capture with new findings in fail mode, like a change', async () => {
    const { reporter, outputDir } = await setupWithAccepted(undefined);
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), audited('failed'));
      await reporter.onEnd({ status: 'failed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one');
    assert.equal(capture?.status, 'changed');
    assert.deepEqual(summary.changedStories, ['a--one']);
    assert.match(out, /~ a--one @320  changed/);
    assert.match(out, /Accept as the new baseline/);
  });

  it('keeps a clean audit on the record — an audited story is not an unaudited one', async () => {
    const { reporter, outputDir } = await setupWithAccepted(undefined);
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'passed',
          annotations: [
            { type: 'diopsis-baseline', description: 'present' },
            { type: 'diopsis-a11y', description: '[]' },
          ],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one');
    assert.deepEqual(capture?.accessibility, { violations: [], new: 0 });
    assert.equal(summary.totals.a11yNew, 0);
  });

  it('prints no a11y line when every finding was accepted', async () => {
    const { reporter, outputDir } = await setupWithAccepted(
      '{ "a--one": { "image-alt": ["img.hero", "img.logo"] } }',
    );
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), audited('passed'));
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    assert.doesNotMatch(out, /^  a11y /m);
    assert.equal((await summaryAt(outputDir)).totals.a11yNew, 0);
  });
});

describe('the reporter and the layout audit', () => {
  const overlap = {
    kind: 'overlap',
    covered: { selector: 'h1.title', kind: 'text', box: { x: 0, y: 0, width: 200, height: 30 } },
    covering: { selector: 'img.car', kind: 'media', box: { x: 0, y: 0, width: 200, height: 120 } },
    overlap: { width: 200, height: 30 },
  };
  const clip = {
    kind: 'text-clip',
    element: { selector: 'p.body', kind: 'text', box: { x: 0, y: 40, width: 100, height: 20 } },
    axis: 'x',
    hidden: 30,
  };

  const measured = (findings: unknown[]) =>
    result({
      annotations: [
        { type: 'diopsis-baseline', description: 'present' },
        { type: 'diopsis-layout', description: JSON.stringify(findings) },
      ],
    });

  it('records a width\'s findings, with the width on the line', async () => {
    const { reporter, outputDir } = await setup();
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), measured([overlap, clip]));
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one');
    assert.deepEqual(capture?.layout?.findings, [overlap, clip]);
    assert.equal(summary.totals.layoutFindings, 2);
    // 'report' mode never touched the exit code, and the line carries the width — the same
    // story can be broken at one width and clean at another.
    assert.equal(capture?.status, 'unchanged');
    assert.match(out, /  layout    2 findings in 1 story/);
    assert.match(out, /  ! a--one @320  overlap ×1, text-clip ×1/);
  });

  it('counts findings the display cap hid, and says when coverage was capped', async () => {
    const { reporter, outputDir } = await setup();
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          annotations: [
            { type: 'diopsis-baseline', description: 'present' },
            {
              type: 'diopsis-layout',
              description: JSON.stringify({
                findings: [overlap, clip],
                total: 25,
                counts: { overlap: 24, 'text-clip': 1 },
                candidateCap: true,
              }),
            },
          ],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    const summary = await summaryAt(outputDir);
    // The total counts what was detected, and the line says both what the cap hid and that
    // the audit judged only part of the page — never a clean-looking partial.
    assert.equal(summary.totals.layoutFindings, 25);
    assert.match(out, /  layout    25 findings in 1 story/);
    assert.match(out, /  ! a--one @320  overlap ×24, text-clip ×1; \+23 more; overlap coverage capped/);
  });

  it('says a capped or truncated audit is incomplete even when it found nothing', async () => {
    const { reporter, outputDir } = await setup();
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          annotations: [
            { type: 'diopsis-baseline', description: 'present' },
            {
              type: 'diopsis-layout',
              description: JSON.stringify({
                findings: [],
                total: 0,
                counts: {},
                candidateCap: true,
                walkTruncated: true,
              }),
            },
          ],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    // The findings line prints with nothing to count: what the audit never judged must not
    // read as a completed clean audit, which is what silence would say.
    assert.match(out, /  ! a--one @320  overlap coverage capped; walk stopped at its limit/);
  });

  it('keeps a measured-clean width on the record — clean is a fact, not an absence', async () => {
    const { reporter, outputDir } = await setup();
    await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), measured([]));
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    const summary = await summaryAt(outputDir);
    // A payload from before the audit carried its own totals still reads as a bare list;
    // the clean record it becomes carries the total the list implies.
    assert.deepEqual(summary.captures.find((c) => c.storyId === 'a--one')?.layout, { findings: [], total: 0 });
    assert.equal(summary.totals.layoutFindings, 0);
  });

  it('reads a failed layout-only capture as a layout to look at, never as a new story', async () => {
    const { reporter, outputDir } = await setup(stories, 0, {}, {
      layout: { mode: 'fail', widths: [480] },
    });
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @480 [layout]'),
        result({
          status: 'failed',
          errors: [{ message: 'Error: New layout findings: 1 in a--one @480 (overlap ×1)' }],
          // The placeholder path of a layout-only capture never exists; a "missing" record
          // for it must not decide the verdict.
          annotations: [
            { type: 'diopsis-baseline', description: 'missing' },
            { type: 'diopsis-layout', description: JSON.stringify([overlap]) },
          ],
        }),
      );
      await reporter.onEnd({ status: 'failed' } as FullResult);
    });
    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 480);
    assert.equal(capture?.status, 'changed');
    assert.equal(summary.totals.new, 0);
  });

  it('reads an unreadable payload as unmeasured, never as clean', async () => {
    const { reporter, outputDir } = await setup();
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          annotations: [
            { type: 'diopsis-baseline', description: 'present' },
            { type: 'diopsis-layout', description: '{"findings":' },
          ],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    const summary = await summaryAt(outputDir);
    assert.equal(summary.captures.find((c) => c.storyId === 'a--one')?.layout, undefined);
    assert.equal('layoutFindings' in summary.totals, false);
  });

  it('keeps the evidence shot of a width whose comparison matched', async () => {
    // 'report' mode passes every capture it measures, so a layout finding there rides a
    // capture classified unchanged — and the evidence screenshot is the one artifact a
    // finding has to show. It is not one of the comparison's images, which belong to a load
    // that differed: the audit photographs the page as the load that matched left it.
    const { reporter, outputDir } = await setup();
    const shot = path.join(outputDir, 'test-results', 'a--one-320', 'layout-shot.png');
    const earlier = path.join(outputDir, 'test-results', 'a--one-320', 'a--one-320-1-actual.png');
    for (const file of [shot, earlier]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, 'image');
    }
    const attachments = [shot, earlier].map((file) => ({
      name: file === shot ? 'diopsis-layout-shot' : 'a--one-320-1-actual',
      path: file,
      contentType: 'image/png',
    }));
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          annotations: [
            { type: 'diopsis-baseline', description: 'present' },
            { type: 'diopsis-layout', description: JSON.stringify({ findings: [overlap], total: 1 }) },
          ],
          attachments,
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one');
    assert.equal(capture?.status, 'unchanged');
    assert.equal(capture?.artifacts.shot, artifactsOf(attachments, outputDir).shot);
    // The comparison's own image is still dropped: a matched capture shows its baseline.
    assert.equal(capture?.artifacts.actual, undefined);
  });

  it('lets an update pass a layout-only capture, which has no written baseline to record', async () => {
    // A width only the audit measures compares nothing, so the spec records no baseline
    // written for it — in an update as in a run. Read as a missing record, every such
    // width made the update unreadable, and a clean update failed.
    const { reporter, outputDir } = await setup(
      stories,
      0,
      { mode: 'update' },
      { layout: { mode: 'fail', widths: [480] } },
    );
    let status: unknown;
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @480 [layout]'),
        result({
          annotations: [
            { type: 'diopsis-layout', description: JSON.stringify({ findings: [], total: 0 }) },
          ],
        }),
      );
      status = await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    assert.equal(status, undefined);
    const summary = await summaryAt(outputDir);
    assert.equal('unreadable' in summary, false);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 480);
    assert.equal(capture?.status, 'unchanged');
    assert.deepEqual(capture?.layout?.findings, []);
  });

  it('records a width the audit could not measure, and says so on the line', async () => {
    // A story that will not render at a width only the audit measures is not a failed
    // run: the capture passes, the width is on the record as unmeasured — the same way
    // incomplete coverage is, never reading as a clean one.
    const { reporter, outputDir } = await setup();
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          annotations: [
            { type: 'diopsis-baseline', description: 'present' },
            {
              type: 'diopsis-layout',
              description: JSON.stringify({ findings: [], total: 0, counts: {}, measureFailed: true }),
            },
          ],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one');
    assert.equal(capture?.layout?.measureFailed, true);
    assert.equal(capture?.status, 'unchanged');
    assert.match(out, /  ! a--one @320  measurement failed at this width/);
  });
});


describe('DiopsisReporter recorded differences', () => {
  /** A capture whose test passed with the loads that differed recorded beside it. */
  const recorded = (
    differences: string[],
    matched: boolean,
    extra: Partial<TestResult> = {},
  ): TestResult =>
    result({
      status: 'passed',
      annotations: [
        { type: 'diopsis-baseline', description: 'present' },
        { type: 'diopsis-compare', description: JSON.stringify({ differences, matched }) },
      ],
      ...extra,
    });
  const pixels = (count: number): string =>
    `expect(page).toHaveScreenshot(expected) failed\n\n  ${count} pixels (ratio 0.06 of all image pixels) are different.`;

  it('reports a capture whose every load differed as changed, on the last load’s evidence', async () => {
    const { reporter, outputDir } = await setup(stories, 1);
    let status: unknown;
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), recorded([pixels(12), pixels(30)], false));
      status = await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(capture?.status, 'changed');
    assert.equal(capture?.diffPixels, 30);
    assert.equal(capture?.unstable, undefined);
    assert.match(capture?.error ?? '', /30 pixels/);
    assert.deepEqual(summary.changedStories, ['a--one']);
    // The test passed, so the reporter is what fails the run.
    assert.deepEqual(status, { status: 'failed' });
    assert.match(out, /~ a--one @320  30 px differ/);
  });

  it('reports a capture that matched on a fresh load as unstable, with the first load’s count', async () => {
    const { reporter, outputDir } = await setup(stories, 1);
    const actual = path.join(outputDir, 'stale-actual.png');
    let status: unknown;
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        recorded([pixels(12)], true, {
          // The load that differed wrote its images; the load that matched never rewrites them.
          attachments: [{ name: 'actual-image', contentType: 'image/png', path: actual }],
        }),
      );
      status = await reporter.onEnd({ status: 'passed' } as FullResult);
    });

    const summary = await summaryAt(outputDir);
    const capture = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(capture?.status, 'unchanged');
    assert.equal(capture?.unstable, true);
    assert.equal(capture?.unstableStatus, 'changed');
    assert.equal(capture?.unstableDiffPixels, 12);
    assert.equal(capture?.artifacts.actual, undefined);
    assert.equal(summary.totals.unstable, 1);
    assert.deepEqual(summary.changedStories, []);
    assert.equal(status, undefined);
  });

  it('leaves the verdict of a run with nothing to review to Playwright', async () => {
    const { reporter } = await setup(stories, 1);
    let status: unknown;
    await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), result({ status: 'passed' }));
      status = await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    assert.equal(status, undefined);
  });

  it('never fails an update, whose comparisons write the baselines they find different', async () => {
    const { reporter } = await setup(stories, 0, { mode: 'update' });
    let status: unknown;
    await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), result({ status: 'passed', annotations: [{ type: 'diopsis-written', description: 'changed' }] }));
      status = await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    assert.equal(status, undefined);
  });

  it('records an update capture that failed before it wrote as failed, not as new', async () => {
    // A story with no baseline timed out: nothing was written. Read as new, it waited on no
    // reviewer, and a merged run passed where the update itself failed.
    const { reporter, outputDir } = await setup(stories, 0, { mode: 'update' });
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'failed',
          errors: [{ message: 'Timed out waiting for the story to render' }],
          annotations: [{ type: 'diopsis-baseline', description: 'missing' }],
        }),
      );
      await reporter.onEnd({ status: 'failed' } as FullResult);
    });
    const summary = await summaryAt(outputDir);
    assert.equal(summary.captures[0]?.status, 'failed');
    assert.equal(summary.totals.new, 0);
    assert.equal(summary.totals.failed, 1);
    assert.deepEqual(summary.changedStories, ['a--one']);
  });

  it('fails an update whose record of what it wrote is missing or garbled, and says so in the summary', async () => {
    const { reporter, outputDir } = await setup(stories, 0, { mode: 'update' });
    let status: unknown;
    await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), result({ status: 'passed' }));
      reporter.onTestEnd(
        testTitled('b--two @320'),
        result({ status: 'passed', annotations: [{ type: 'diopsis-written', description: 'garbled' }] }),
      );
      status = await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    assert.deepEqual(status, { status: 'failed' });
    const summary = await summaryAt(outputDir);
    assert.equal(summary.unreadable, true);
    assert.equal(summary.totals.unchanged, 0);
  });

  it('counts what an update wrote, not every passing capture as unchanged', async () => {
    const { reporter, outputDir } = await setup(stories, 0, { mode: 'update' });
    const wrote = (description: string): TestResult =>
      result({ status: 'passed', annotations: [{ type: 'diopsis-written', description }] });
    let status: unknown;
    const { out } = await withCapturedStdout(async () => {
      reporter.onTestEnd(testTitled('a--one @320'), wrote('new'));
      reporter.onTestEnd(testTitled('b--two @320'), wrote('changed'));
      reporter.onTestEnd(testTitled('a--one @1280'), wrote('unchanged'));
      status = await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    assert.equal(status, undefined);
    assert.match(out, /1 unchanged · 1 changed · 1 new\n/);
    // A rewritten baseline is named; a new one is only counted.
    assert.match(out, /~ b--two @320  changed/);
    assert.doesNotMatch(out, /a--one @320/);
    assert.doesNotMatch(out, /accept/);
    const summary = await summaryAt(outputDir);
    assert.equal(summary.totals.new, 1);
    assert.equal(summary.totals.changed, 1);
    assert.deepEqual(summary.changedStories, []);
  });

  it('keeps a matched capture’s stale images away from accept when the audit then fails it', async () => {
    const { reporter, outputDir } = await setup(stories, 0);
    const actual = path.join(outputDir, 'stale-actual.png');
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        recorded([pixels(12)], true, {
          status: 'failed',
          errors: [{ message: 'New accessibility findings: 1 in a--one (image-alt)' }],
          attachments: [{ name: 'actual-image', contentType: 'image/png', path: actual }],
        }),
      );
      await reporter.onEnd({ status: 'failed' } as FullResult);
    });
    const capture = (await summaryAt(outputDir)).captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    // The finding needs review; the pixels matched on the last load, so there is no run
    // image for accept to copy over the baseline.
    assert.equal(capture?.status, 'changed');
    assert.equal(capture?.artifacts.actual, undefined);
    assert.equal(capture?.diffPixels, undefined);
    assert.equal(capture?.unstable, undefined);
  });

  it('judges a capture by its last difference when the audit fails it after every load differed', async () => {
    const { reporter, outputDir } = await setup(stories, 0);
    const actual = path.join(outputDir, 'a--one-320-actual.png');
    await writeFile(actual, diffPng(20, 10));
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        recorded([pixels(12), pixels(30)], false, {
          status: 'failed',
          errors: [{ message: 'New accessibility findings: 1 in a--one (image-alt)' }],
          attachments: [{ name: 'actual-image', contentType: 'image/png', path: actual }],
        }),
      );
      await reporter.onEnd({ status: 'failed' } as FullResult);
    });
    const capture = (await summaryAt(outputDir)).captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.equal(capture?.status, 'changed');
    assert.equal(capture?.diffPixels, 30);
    assert.ok(capture?.artifacts.actual);
  });

  it('reports a retake that failed to render by its own error, next to the difference before it', async () => {
    const { reporter, outputDir } = await setup(stories, 0);
    const actual = path.join(outputDir, 'stale-actual.png');
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'failed',
          errors: [{ message: 'StoryRenderError: Story failed to render: boom' }],
          annotations: [
            { type: 'diopsis-baseline', description: 'present' },
            {
              type: 'diopsis-compare',
              description: JSON.stringify({
                differences: [pixels(12)],
                matched: false,
                retakeFailed: true,
              }),
            },
          ],
          attachments: [{ name: 'actual-image', contentType: 'image/png', path: actual }],
        }),
      );
      await reporter.onEnd({ status: 'failed' } as FullResult);
    });
    const capture = (await summaryAt(outputDir)).captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    // The last load decides, and it never rendered: calling it changed would let accept take
    // the image of a load the story did not repeat.
    assert.equal(capture?.status, 'render-failed');
    assert.match(capture?.error ?? '', /Story failed to render: boom/);
    assert.match(capture?.error ?? '', /An earlier load differed from the baseline by 12 px\./);
    assert.equal(capture?.diffPixels, undefined);
    assert.equal(capture?.artifacts.actual, undefined);
  });

  it('starts region work on a recorded difference at once: a passed test is never retried', async () => {
    const { reporter, outputDir } = await setup(stories, 1);
    const actualPath = path.join(outputDir, 'a--one-320-actual.png');
    const diffPath = path.join(outputDir, 'a--one-320-diff.png');
    await writeFile(actualPath, diffPng(20, 10));
    await writeFile(diffPath, diffPng(20, 10, [[4, 3, 6, 2]]));
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        recorded([pixels(12), pixels(12)], false, {
          attachments: [
            { name: 'actual-image', contentType: 'image/png', path: actualPath },
            { name: 'diff-image', contentType: 'image/png', path: diffPath },
          ],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    const capture = (await summaryAt(outputDir)).captures.find((c) => c.storyId === 'a--one');
    assert.deepEqual(capture?.regions, [{ x: 4, y: 3, width: 6, height: 2, pixels: 12 }]);
  });

  it('fails the run when results carry no annotations, as Playwright before 1.52 sends them', async () => {
    const { reporter } = await setup(stories, 0);
    let status: unknown;
    const { value: _ } = await withCapturedStdout(async () => {
      const stderr = process.stderr.write;
      process.stderr.write = (() => true) as typeof stderr;
      try {
        // The shape Playwright 1.50 and 1.51 hand a reporter: no `annotations` on the result,
        // so a capture whose difference was recorded there passed its test unseen.
        const bare = { ...result({ status: 'passed' }) } as Partial<TestResult>;
        delete bare.annotations;
        reporter.onTestEnd(testTitled('a--one @320'), bare as TestResult);
        status = await reporter.onEnd({ status: 'passed' } as FullResult);
      } finally {
        process.stderr.write = stderr;
      }
    });
    assert.deepEqual(status, { status: 'failed' });
  });

  it('keeps a changed run failed when the report cannot be written', async () => {
    const { reporter, outputDir } = await setup(stories, 1);
    // A folder where the summary file goes makes its write fail.
    await mkdir(path.join(outputDir, 'summary.json'), { recursive: true });
    let status: unknown;
    let err = '';
    await withCapturedStdout(async () => {
      const stderr = process.stderr.write;
      process.stderr.write = ((chunk: unknown) => {
        err += String(chunk);
        return true;
      }) as typeof stderr;
      try {
        reporter.onTestEnd(testTitled('a--one @320'), recorded([pixels(12)], false));
        status = await reporter.onEnd({ status: 'passed' } as FullResult);
      } finally {
        process.stderr.write = stderr;
      }
    });
    assert.deepEqual(status, { status: 'failed' });
    assert.match(err, /Could not write the report/);
  });

  it('carries the timing the spec measured, whole milliseconds per phase', async () => {
    const { reporter, outputDir } = await setup();
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'passed',
          annotations: [
            { type: 'diopsis-baseline', description: 'present' },
            {
              type: 'diopsis-timing',
              description: JSON.stringify({ load: 120.4, settle: 80, shot: 30, compare: 0, junk: 'x' }),
            },
          ],
        }),
      );
      reporter.onTestEnd(
        testTitled('b--two @320'),
        result({
          status: 'passed',
          annotations: [{ type: 'diopsis-timing', description: 'not json' }],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    const summary = await summaryAt(outputDir);
    const timed = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.deepEqual(timed?.timing, { load: 120, settle: 80, shot: 30, compare: 0 });
    const untimed = summary.captures.find((c) => c.storyId === 'b--two' && c.width === 320);
    assert.equal(untimed?.timing, undefined);
  });

  it('carries a shared load as no load at all, and a discarded one beside the fresh load', async () => {
    const { reporter, outputDir } = await setup();
    await withCapturedStdout(async () => {
      reporter.onTestEnd(
        testTitled('a--one @320'),
        result({
          status: 'passed',
          annotations: [
            { type: 'diopsis-baseline', description: 'present' },
            {
              type: 'diopsis-timing',
              description: JSON.stringify({ load: 0, settle: 41, shot: 30, compare: 0 }),
            },
          ],
        }),
      );
      reporter.onTestEnd(
        testTitled('b--two @320'),
        result({
          status: 'passed',
          annotations: [
            { type: 'diopsis-baseline', description: 'present' },
            {
              type: 'diopsis-timing',
              description: JSON.stringify({ load: 110, settle: 80, shot: 30, compare: 0, discarded: 95.6 }),
            },
          ],
        }),
      );
      await reporter.onEnd({ status: 'passed' } as FullResult);
    });
    const summary = await summaryAt(outputDir);
    const shared = summary.captures.find((c) => c.storyId === 'a--one' && c.width === 320);
    assert.deepEqual(shared?.timing, { load: 0, settle: 41, shot: 30, compare: 0 });
    assert.equal(shared?.status, 'unchanged');
    const fresh = summary.captures.find((c) => c.storyId === 'b--two' && c.width === 320);
    assert.deepEqual(fresh?.timing, { load: 110, settle: 80, shot: 30, compare: 0, discarded: 96 });
    assert.equal(fresh?.status, 'unchanged');
  });
});
