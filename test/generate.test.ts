import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, it } from 'node:test';

import { resolveConfig } from '../src/config.ts';
import { resolveMatrix } from '../src/matrix.ts';
import { generateProject, planCaptures, projectDir } from '../src/runner/generate.ts';
import type { StoryEntry } from '../src/story-index.ts';

const temporaries: string[] = [];

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'diopsis-gen-'));
  temporaries.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(temporaries.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const stories: StoryEntry[] = [
  { id: 'a--one', name: 'One', title: 'A', tags: [] },
  { id: 'b--wide', name: 'Wide', title: 'B', tags: ['diopsis:1280'] },
];

describe('planCaptures', () => {
  it('gives every capture a unique Playwright test title', () => {
    const { captures } = resolveMatrix(stories, resolveConfig(), 'linux-x64');
    const titles = planCaptures(captures, '/repo/__screenshots__').map((c) => c.title);
    assert.equal(new Set(titles).size, titles.length);
    assert.deepEqual(titles, ['a--one @320', 'a--one @1280', 'b--wide @1280']);
  });

  it('splits the snapshot path into segments Playwright will rejoin', () => {
    const { captures } = resolveMatrix(stories, resolveConfig(), 'linux-x64');
    assert.deepEqual(planCaptures(captures, '/repo/__screenshots__')[0]?.segments, ['a--one', '320w-linux-x64.png']);
  });

  it('names the state in braces after the mode, keeping titles unique', () => {
    const tagged: StoryEntry[] = [
      { id: 'a--one', name: 'One', title: 'A', tags: ['diopsis:hover=button', 'diopsis:modes=dark'] },
    ];
    const config = resolveConfig({
      viewports: { default: [320] },
      modes: { dark: { theme: 'dark' } },
    });
    const { captures } = resolveMatrix(tagged, config, 'linux-x64');
    const planned = planCaptures(captures, '/repo/__screenshots__');
    assert.deepEqual(
      planned.map((capture) => capture.title),
      ['a--one @320', 'a--one @320 {hover}', 'a--one @320 [dark]', 'a--one @320 [dark] {hover}'],
    );
    assert.equal(new Set(planned.map((capture) => capture.title)).size, planned.length);
    // The plan carries the whole state, so the spec applies it without reading a config.
    assert.deepEqual(planned[1]?.state, { name: 'hover', action: 'hover', selector: 'button' });
  });
});

describe('projectDir', () => {
  it('sits under the tested project so the peer Playwright resolves by ordinary lookup', () => {
    assert.equal(
      projectDir('/somewhere/app'),
      path.join('/somewhere/app', 'node_modules', '.diopsis', 'project'),
    );
  });
});

describe('generateProject', () => {
  it('writes a runnable Playwright project', async () => {
    const root = await scratch();
    const config = resolveConfig();
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({
      root,
      config,
      captures,
      baseUrl: 'http://127.0.0.1:4321',
    });

    const configSource = await readFile(project.configPath, 'utf8');
    const plan = JSON.parse(await readFile(project.planPath, 'utf8')) as {
      captures: unknown[];
      baseUrl: string;
    };

    assert.equal(plan.captures.length, 3);
    assert.equal(plan.baseUrl, 'http://127.0.0.1:4321');
    assert.match(configSource, /chromium/);
    assert.match(configSource, /timezoneId: 'UTC'/);
  });

  it('applies a capture\'s interaction state and releases it after the assertion', async () => {
    const root = await scratch();
    const config = resolveConfig();
    const tagged: StoryEntry[] = [
      { id: 'a--one', name: 'One', title: 'A', tags: ['diopsis:active=button'] },
    ];
    const { captures } = resolveMatrix(tagged, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });

    const spec = await readFile(path.join(project.dir, 'diopsis.spec.js'), 'utf8');
    // The state goes on before the comparison and comes off in a finally, whatever the
    // comparison said — the page is reused, and the next capture must not inherit it.
    assert.match(spec, /if \(capture\.state\) await applyState\(page, capture\.state\);/);
    assert.match(spec, /} finally \{\s*\n\s*if \(capture\.state\) await releaseState\(page\);/);
  });

  it('points snapshots at an absolute path in the tested repo, not inside the temp project', async () => {
    const root = await scratch();
    const config = resolveConfig({ snapshotDir: '__screenshots__' });
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({
      root,
      config,
      captures,
      baseUrl: 'http://127.0.0.1:4321',
    });

    const configSource = await readFile(project.configPath, 'utf8');
    const expected = JSON.stringify(path.join(root, '__screenshots__', '{arg}{ext}'));
    assert.ok(
      configSource.includes(`snapshotPathTemplate: ${expected}`),
      `template not found in:\n${configSource}`,
    );
  });

  it('cleans up after itself', async () => {
    const root = await scratch();
    const config = resolveConfig();
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });
    await project.cleanup();
    await assert.rejects(() => readFile(project.configPath, 'utf8'));
  });
});

describe('generateProject per-story tolerance', () => {
  it('resolves story overrides into the plan, replacing the configured count limits', async () => {
    const root = await scratch();
    const config = resolveConfig({ compare: { maxDiffPixels: 40 } });
    const tagged: StoryEntry[] = [
      {
        id: 'a--one',
        name: 'One',
        title: 'A',
        tags: ['diopsis:threshold=0.4', 'diopsis:max-diff-pixels=200'],
      },
    ];
    const { captures } = resolveMatrix(tagged, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });

    const plan = JSON.parse(await readFile(project.planPath, 'utf8')) as {
      compare: { maxDiffPixels?: number };
      captures: Array<{ compare?: Record<string, number> }>;
    };
    assert.equal(plan.compare.maxDiffPixels, 40);
    assert.deepEqual(plan.captures[0]?.compare, { threshold: 0.4, maxDiffPixels: 200 });

    const spec = await readFile(path.join(project.dir, 'diopsis.spec.js'), 'utf8');
    assert.match(spec, /capture\.compare \?\? plan\.compare/);
    assert.match(spec, /maxDiffPixels: compare\.maxDiffPixels/);
  });

  it('leaves an unset pixel count out of the options rather than tolerating zero', async () => {
    const root = await scratch();
    const config = resolveConfig();
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });

    const plan = JSON.parse(await readFile(project.planPath, 'utf8')) as {
      compare: Record<string, unknown>;
      captures: Array<{ compare?: Record<string, number> }>;
    };
    assert.equal('maxDiffPixels' in plan.compare, false);
    assert.equal(plan.captures.every((capture) => capture.compare === undefined), true);
    const spec = await readFile(path.join(project.dir, 'diopsis.spec.js'), 'utf8');
    assert.match(spec, /compare\.maxDiffPixels === undefined/);
  });
});

describe('generateProject component scope', () => {
  it('clips component captures and records the fallback when there is nothing to clip', async () => {
    const root = await scratch();
    const config = resolveConfig({ capture: 'component', viewports: { default: [320] } });
    const scoped: StoryEntry[] = [
      { id: 'a--chip', name: 'Chip', title: 'A', tags: ['diopsis:component'] },
      { id: 'b--page', name: 'Page', title: 'B', tags: ['diopsis:page'] },
    ];
    const { captures } = resolveMatrix(scoped, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });

    const plan = JSON.parse(await readFile(project.planPath, 'utf8')) as {
      captures: Array<{ scope: string }>;
    };
    assert.deepEqual(plan.captures.map((capture) => capture.scope), ['component', 'page']);

    const spec = await readFile(path.join(project.dir, 'diopsis.spec.js'), 'utf8');
    assert.match(spec, /capture\.scope !== 'component'/);
    assert.match(spec, /componentClip\(page\)/);
    assert.match(spec, /fullPage: clip \? true : plan\.fullPage/);
    assert.match(spec, /type: 'diopsis-scope'/);
    assert.match(spec, /'fell back to page'/);
  });
});

describe('generateProject spec validity', () => {
  it('emits a spec Node can parse, audits on or off', async () => {
    // The spec is built by string templating, so nothing else guards its syntax: an escape
    // lost in a template literal turns into a broken quoted string that every run hits.
    // `node --check` parses without running, which is exactly the contract here.
    const root = await scratch();
    const config = resolveConfig({
      layout: { mode: 'fail', widths: [480] },
      accessibility: 'fail',
    });
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });
    for (const mode of ['run', 'update'] as const) {
      await generateProject({ root, config, captures, baseUrl: 'http://x', mode });
      const check = spawnSync(process.execPath, ['--check', path.join(project.dir, 'diopsis.spec.js')]);
      assert.equal(check.status, 0, String(check.stderr));
    }
  });
});

describe('planCaptures baseline paths', () => {
  it('carries the absolute baseline path the spec checks before comparing', () => {
    const { captures } = resolveMatrix(stories, resolveConfig(), 'linux-x64');
    const root = path.resolve('/repo/__screenshots__');
    const planned = planCaptures(captures, root);
    assert.equal(planned[0]?.baselinePath, path.join(root, 'a--one', '320w-linux-x64.png'));
  });
});

describe('generateProject spec annotations', () => {
  it('records baseline existence as an annotation instead of trusting message wording', async () => {
    const root = await scratch();
    const config = resolveConfig();
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({
      root,
      config,
      captures,
      baseUrl: 'http://127.0.0.1:4321',
    });

    const spec = await readFile(path.join(project.dir, 'diopsis.spec.js'), 'utf8');
    assert.match(spec, /existsSync\(capture\.baselinePath\)/);
    assert.match(spec, /type: 'diopsis-baseline'/);
  });

  it('writes the baseline path into the plan the spec reads', async () => {
    const root = await scratch();
    const config = resolveConfig();
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({
      root,
      config,
      captures,
      baseUrl: 'http://127.0.0.1:4321',
    });

    const plan = JSON.parse(await readFile(project.planPath, 'utf8')) as {
      captures: { baselinePath: string }[];
    };
    assert.equal(
      plan.captures[0]?.baselinePath,
      path.join(root, '__screenshots__', 'a--one/320w-linux-x64.png'),
    );
  });
});

describe('generateProject retries', () => {
  const configOf = (retries: number) => resolveConfig({ stabilize: { retries } });

  it('runs with the configured retries', async () => {
    const root = await scratch();
    const config = configOf(3);
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });
    const configSource = await readFile(project.configPath, 'utf8');
    assert.match(configSource, /retries: 3,/);
  });

  it('defaults to one retry in run mode', async () => {
    const root = await scratch();
    const config = resolveConfig();
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });
    const configSource = await readFile(project.configPath, 'utf8');
    assert.match(configSource, /retries: 1,/);
  });

  it('regenerates baselines with retries off, whatever the config says', async () => {
    const root = await scratch();
    const config = configOf(3);
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x', mode: 'update' });
    const configSource = await readFile(project.configPath, 'utf8');
    // A retry would compare against the baseline the first attempt just wrote and pass.
    assert.match(configSource, /retries: 0,/);
    assert.doesNotMatch(configSource, /retries: 3/);
  });
});

describe('generateProject workers', () => {
  it('quotes a percentage workers setting, so the generated config stays valid JavaScript', async () => {
    const root = await scratch();
    const config = resolveConfig({ workers: '50%' });
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });
    const configSource = await readFile(project.configPath, 'utf8');
    // Bare interpolation would emit `workers: 50%,` — a syntax error in the generated file.
    assert.match(configSource, /workers: "50%",/);
  });

  it('writes the worker count the run settled on over the config’s own setting', async () => {
    const root = await scratch();
    const config = resolveConfig({ workers: '50%' });
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x', workers: 2 });
    const configSource = await readFile(project.configPath, 'utf8');
    assert.match(configSource, /workers: 2,/);
    assert.doesNotMatch(configSource, /50%/);
  });

  it('emits a numeric workers setting as a number', async () => {
    const root = await scratch();
    const config = resolveConfig({ workers: 4 });
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });
    const configSource = await readFile(project.configPath, 'utf8');
    assert.match(configSource, /workers: 4,/);
  });
});

describe('planCaptures with modes', () => {
  const modes = { dark: { theme: 'dark' }, rtl: { direction: 'rtl' } };

  function plannedFor(tags: string[]) {
    const config = resolveConfig({ viewports: { default: [320] }, modes });
    const { captures } = resolveMatrix(
      [{ id: 'a--one', name: 'One', title: 'A', tags }],
      config,
      'linux-x64',
    );
    return planCaptures(captures, '/repo/__screenshots__', undefined, modes);
  }

  it('keeps titles unique by naming the mode in brackets', () => {
    const planned = plannedFor([]);
    assert.deepEqual(planned.map((c) => c.title), [
      'a--one @320',
      'a--one @320 [dark]',
      'a--one @320 [rtl]',
    ]);
    assert.equal(new Set(planned.map((c) => c.title)).size, planned.length);
  });

  it('resolves each mode into the globals the spec will pass, once, at planning time', () => {
    const planned = plannedFor([]);
    assert.deepEqual(planned.map((c) => c.globals), [undefined, { theme: 'dark' }, { direction: 'rtl' }]);
  });

  it('keeps the base capture free of globals', () => {
    const planned = plannedFor(['diopsis:modes=dark']);
    assert.equal(planned.length, 2);
    assert.equal('globals' in (planned[0] ?? {}), false);
    assert.deepEqual(planned[1]?.globals, { theme: 'dark' });
  });
});

describe('generateProject with modes', () => {
  it('writes the resolved globals into the plan and passes them from the spec', async () => {
    const root = await scratch();
    const modes = { dark: { theme: 'dark mode' } };
    const config = resolveConfig({ viewports: { default: [320] }, modes });
    const { captures } = resolveMatrix(
      [{ id: 'a--one', name: 'One', title: 'A', tags: [] }],
      config,
      'linux-x64',
    );
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });

    const plan = JSON.parse(await readFile(project.planPath, 'utf8')) as {
      captures: Array<{ title: string; globals?: Record<string, string>; mode?: string }>;
    };
    assert.deepEqual(plan.captures.map((capture) => capture.title), [
      'a--one @320',
      'a--one @320 [dark]',
    ]);
    assert.equal(plan.captures[1]?.mode, 'dark');
    assert.deepEqual(plan.captures[1]?.globals, { theme: 'dark mode' });

    // The spec hands the plan's globals to the URL builder; it never reads the config.
    const spec = await readFile(path.join(project.dir, 'diopsis.spec.js'), 'utf8');
    assert.match(spec, /storyUrlFor\(plan\.baseUrl, capture\.storyId, capture\.globals\)/);
  });
});

describe('generateProject with the accessibility audit', () => {
  it('carries the mode, the library and the accepted-findings file in the plan', async () => {
    const root = await scratch();
    const config = resolveConfig({ accessibility: 'report' });
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({
      root,
      config,
      captures,
      baseUrl: 'http://x',
      axePath: '/tested/node_modules/axe-core/axe.js',
    });

    const plan = JSON.parse(await readFile(project.planPath, 'utf8')) as {
      accessibility: string;
      axePath?: string;
      a11yAcceptedPath?: string;
    };
    assert.equal(plan.accessibility, 'report');
    assert.equal(plan.axePath, '/tested/node_modules/axe-core/axe.js');
    assert.equal(plan.a11yAcceptedPath, path.join(root, '__screenshots__', 'accessibility.json'));

    // The spec audits the marked capture, records the findings, and never decides anything
    // itself: the plan says whether a new finding fails the run.
    const spec = await readFile(path.join(project.dir, 'diopsis.spec.js'), 'utf8');
    assert.match(spec, /if \(capture\.a11y && plan\.accessibility !== 'off' && axeSource\)/);
    assert.match(spec, /type: 'diopsis-a11y'/);
    assert.match(spec, /if \(plan\.accessibility === 'fail'\)/);
  });

  it('plans nothing for an off run, and never fails an update', async () => {
    const root = await scratch();
    const { captures } = resolveMatrix(stories, resolveConfig(), 'linux-x64');

    const off = await generateProject({ root, config: resolveConfig(), captures, baseUrl: 'http://x' });
    const offPlan = JSON.parse(await readFile(off.planPath, 'utf8')) as { accessibility: string };
    assert.equal(offPlan.accessibility, 'off');
    assert.equal('axePath' in offPlan, false);

    // A regeneration writes baselines and passes by construction; failing it on findings
    // would be a 'fail' run nothing can be accepted from.
    const update = await generateProject({
      root,
      config: resolveConfig({ accessibility: 'fail' }),
      captures,
      baseUrl: 'http://x',
      mode: 'update',
    });
    const updatePlan = JSON.parse(await readFile(update.planPath, 'utf8')) as { accessibility: string };
    assert.equal(updatePlan.accessibility, 'report');
  });
});

describe('generateProject with the layout audit', () => {
  it('carries the mode in the plan, and the measuring in the spec', async () => {
    const root = await scratch();
    const config = resolveConfig({ layout: { mode: 'report', widths: [480] } });
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x' });

    const plan = JSON.parse(await readFile(project.planPath, 'utf8')) as { layout: string };
    assert.equal(plan.layout, 'report');

    // The spec measures every marked capture after the comparison, records the findings
    // whether clean or not, and never decides anything itself: the plan says whether a
    // finding fails the run.
    const spec = await readFile(path.join(project.dir, 'diopsis.spec.js'), 'utf8');
    // and only where the comparison matched: a capture that differed reports that first.
    assert.match(spec, /if \(capture\.layout && plan\.layout !== 'off' && matched === true\)/);
    assert.match(spec, /type: 'diopsis-layout'/);
    assert.match(spec, /if \(plan\.layout === 'fail'\)/);
    // A layout-only capture navigates and measures, and never compares.
    assert.match(spec, /if \(capture\.layoutOnly\)/);
    // A finding at a layout-only width fails the capture like one at a compared width: a
    // break confined to a breakpoint no baseline covers is still a break.
    assert.match(spec, /const layoutFailure = await measureAndReport\(page, capture, await framingOf\(page, capture\)\);\s*\n\s*if \(layoutFailure\) throw new Error\(layoutFailure\);/);
    // A layout-only width in report mode cannot fail the run by failing to render: a
    // story that hides its contents at the breakpoint is recorded as unmeasured, and the
    // widths that compare still decide.
    assert.match(spec, /if \(capture\.layoutOnly && plan\.layout === 'report'\)/);
    assert.match(spec, /measureFailed: true/);
    // The masks reach the measurement as elements Playwright's own engine matched — the
    // same regions the screenshots hide, selectors the page's CSS engine would reject
    // included.
    assert.match(spec, /page\.locator\(selector\)\.elementHandles\(\)/);
    assert.match(spec, /measureLayout\(page, maskElements\)/);
    // The evidence shot wears the comparison's framing — the clip a component-scoped
    // capture selected, the page mode a page capture did — not a whole-page default.
    assert.match(spec, /measureAndReport\(page, capture, framing\.clip\)/);
    // and it is the framing the last shot took — a retake re-measures it, a layout-only
    // width measures its own.
    assert.match(spec, /framing\.clip = clip;/);
    assert.match(spec, /const shot = await page\.screenshot\(\{\s*\n\s*fullPage: clip \? true : plan\.fullPage,\s*\n\s*\.\.\.\(clip \? \{ clip \} : \{\}\),/);
    // Nor does it record a baseline state: its placeholder path never exists, and
    // "missing" would classify its findings as a new story.
    assert.match(spec, /if \(!capture\.layoutOnly\) \{\s*test\.info\(\)\.annotations\.push\(\{\s*type: 'diopsis-baseline'/);
  });

  it('titles a layout-only capture so its review reads it as such', () => {
    const config = resolveConfig({ layout: { mode: 'report', widths: [480] } });
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const planned = planCaptures(captures, '/repo/__screenshots__');
    assert.deepEqual(
      planned.map((capture) => capture.title),
      [
        'a--one @320',
        'a--one @1280',
        'a--one @480 [layout]',
        'b--wide @1280',
        'b--wide @480 [layout]',
      ],
    );
    // The audit's own widths trail the story's captures, so the review list reads
    // baselines first; a width the story already captures (1280 here) is not measured twice.
    assert.equal(new Set(planned.map((capture) => capture.title)).size, planned.length);
  });

  it('never fails an update on findings, the same way the accessibility audit does not', async () => {
    const root = await scratch();
    const config = resolveConfig({ layout: { mode: 'fail', widths: [] } });
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({ root, config, captures, baseUrl: 'http://x', mode: 'update' });
    const plan = JSON.parse(await readFile(project.planPath, 'utf8')) as { layout: string };
    // A regeneration measures and records; failing it on findings would be an update
    // nothing can be accepted from.
    assert.equal(plan.layout, 'report');
  });
});


describe('generateProject load sharing', () => {
  async function generated(config = resolveConfig(), mode?: 'update') {
    const root = await scratch();
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({
      root,
      config,
      captures,
      baseUrl: 'http://x',
      ...(mode ? { mode } : {}),
    });
    return {
      plan: JSON.parse(await readFile(project.planPath, 'utf8')) as { shareLoads: boolean },
      spec: await readFile(path.join(project.dir, 'diopsis.spec.js'), 'utf8'),
    };
  }

  it('shares loads in a run by default, never in an update, and not when switched off', async () => {
    assert.equal((await generated()).plan.shareLoads, true);
    assert.equal((await generated(resolveConfig(), 'update')).plan.shareLoads, false);
    assert.equal((await generated(resolveConfig({ shareLoads: false }))).plan.shareLoads, false);
  });

  it('groups the plain captures of one story and mode, in order, only when sharing', async () => {
    const { spec } = await generated();
    // The groups are built from the plan only when it shares; without them every capture is
    // declared on its own, as it was.
    assert.match(spec, /if \(plan\.shareLoads\) \{\n\s+for \(const capture of plan\.captures\) \{\n\s+if \(capture\.state \|\| capture\.layoutOnly\) continue;/);
    assert.match(spec, /JSON\.stringify\(\[capture\.storyId, capture\.mode \?\? null\]\)/);
    assert.match(spec, /if \(!group \|\| group\.length < 2\) \{\n\s+declare\(capture\);/);
    // One worker, in order, narrowest first: the file itself stays parallel.
    assert.match(
      spec,
      /test\.describe\(\(\) => \{\n\s+test\.describe\.configure\(\{ mode: 'default' \}\);\n\s+for \(const member of \[\.\.\.group\]\.sort\(\(one, two\) => one\.width - two\.width\)\) declare\(member\);/,
    );
    assert.match(spec, /test\.describe\.configure\(\{ mode: 'parallel' \}\);/);
  });

  it('reuses a load only for a wider capture of the same page, with a baseline, on a first attempt', async () => {
    const { spec } = await generated();
    assert.match(spec, /import \{[^}]*\bresizeStory\b[^}]*\} from "file:.*capture\.js"/);
    // Taken before anything can fail, so only the capture that ends on a load hands it on.
    assert.match(spec, /const held = loaded;\n\s+loaded = null;/);
    assert.match(
      spec,
      /plan\.shareLoads && held && held\.page === page && held\.url === url &&\n\s+held\.width < capture\.width && baseline === 'present' && !capture\.state &&\n\s+!\(capture\.a11y && plan\.accessibility !== 'off'\) && test\.info\(\)\.retry === 0/,
    );
    // A capture the accessibility audit reads never shares while the audit is on: its slot is
    // the first width as the story resolves them, its narrowest only when they ascend, and the
    // audit reads the page a load at that width shows, not a resize.
    // With recompressed baselines the bytes are still read: the pixels decide.
    assert.match(spec, /shareLoad\(page, capture, compare, baselineBytes \?\? readFileSync\(capture\.baselinePath\), framing\)/);
  });

  it('judges a shared load pixel by pixel on the threshold, never through the comparator', async () => {
    const { spec } = await generated();
    const shared = spec.indexOf('if (shared) {');
    const comparator = spec.indexOf('await expect(page).toHaveScreenshot(');
    assert.ok(shared > 0 && shared < comparator, 'the shared shot returns before the comparator');
    // The threshold is the capture's own, and neither pixel allowance reaches the judgement.
    assert.match(
      spec.slice(shared, comparator),
      /if \(bytes\.equals\(baselineBytes\)\) return true;[\s\S]*return sameWithin\(bytes, baselineBytes, compare\.threshold\);/,
    );
    assert.doesNotMatch(spec.slice(shared, comparator), /maxDiffPixel/);
    assert.match(spec, /import \{ sameWithin \} from "file:.*compare\.js"/);
    assert.match(spec, /if \(await shoot\(page, capture, compare, baselineBytes, timing, framing, true\)\) return timing;/);
  });

  it('loads fresh when the shared load is not the baseline, as the capture\'s first load', async () => {
    const { spec } = await generated();
    const attempt = spec.indexOf('timing = await shareLoad(');
    const freshLoad = spec.indexOf('timing = { ...(await openStory(page, url, plan.stabilize)), shot: 0, compare: 0 };');
    const firstShot = spec.indexOf('matched = await shoot(');
    const differences = spec.indexOf('differences.push(matched);');
    assert.ok(attempt > 0 && attempt < freshLoad, 'the shared attempt comes before any load');
    assert.ok(freshLoad < firstShot && firstShot < differences, 'the fresh load is shot before anything is recorded');
    // Nothing of the discarded attempt is recorded but its time, which the capture gets back.
    assert.match(spec.slice(attempt, freshLoad), /if \(limit > 0\) test\.setTimeout\(limit \+ spent\);\n\s+if \(!timing\) discarded = spent;/);
    // The deadline moves out before the attempt, so the attempt cannot end the test, and a
    // test with no timeout is given none.
    assert.match(spec.slice(0, attempt), /const limit = test\.info\(\)\.timeout;\n\s+if \(limit > 0\) test\.setTimeout\(limit \* 2\);\n\s+$/);
    assert.doesNotMatch(spec.slice(attempt, freshLoad), /differences/);
    assert.match(spec, /if \(discarded !== undefined\) timing\.discarded = discarded;/);
    assert.match(spec, /test\.info\(\)\.annotations\.length = noted;/);
    // A page that crashed under the attempt is an error, not a picture to fall back from.
    assert.match(spec, /\} catch \(error\) \{\n\s+\/\/ A page that crashed.*\n\s+if \(page\.isClosed\(\)\) throw error;/);
    // A shared capture that matched is not shot again.
    assert.match(spec, /let matched = shared \? true : undefined;/);
    assert.match(spec, /if \(!shared\) \{\n\s+matched = await shoot\(page, capture, compare, baselineBytes, timing, framing\);/);
  });

  it('hands a load on only from a plain capture the audit did not run on', async () => {
    const { spec } = await generated();
    const guardExit = spec.indexOf("type: 'diopsis-timing', description: JSON.stringify(timing)");
    assert.match(spec, /const auditing = performance\.now\(\);\n\s+audited = true;/);
    assert.match(
      spec.slice(guardExit),
      /if \(plan\.shareLoads && !capture\.state && !audited\) \{\n\s+loaded = \{ page, url, width: capture\.width \};/,
    );
  });
});

describe('generateProject comparison', () => {
  async function planOf(config = resolveConfig(), mode?: 'update') {
    const root = await scratch();
    const { captures } = resolveMatrix(stories, config, 'linux-x64');
    const project = await generateProject({
      root,
      config,
      captures,
      baseUrl: 'http://x',
      ...(mode ? { mode } : {}),
    });
    return {
      plan: JSON.parse(await readFile(project.planPath, 'utf8')) as {
        mode: string;
        retakes: number;
        compareBytes: boolean;
      },
      spec: await readFile(path.join(project.dir, 'diopsis.spec.js'), 'utf8'),
    };
  }

  it('retakes a capture that differs as often as the config retries, and never in an update', async () => {
    assert.equal((await planOf(resolveConfig({ stabilize: { retries: 2 } }))).plan.retakes, 2);
    assert.equal((await planOf(resolveConfig({ stabilize: { retries: 2 } }), 'update')).plan.retakes, 0);
  });

  it('records what an update wrote, judged on pixels against the baseline it replaced', async () => {
    const { spec } = await planOf(resolveConfig(), 'update');
    assert.match(spec, /import \{ samePixels \} from "file:.*png\.js"/);
    assert.match(spec, /type: 'diopsis-written'/);
    // Held before the shot: the comparison overwrites the file.
    assert.ok(spec.indexOf('const replaced =') < spec.indexOf('matched = await shoot('));
  });

  it('fails an update whose comparison throws, rather than recording it', async () => {
    const { plan, spec } = await planOf(resolveConfig(), 'update');
    assert.equal(plan.mode, 'update');
    assert.match(spec, /if \(page\.isClosed\(\) \|\| plan\.mode === 'update'\) throw error;/);
  });

  it('compares bytes first unless baselines are recompressed, which makes equal pixels unequal bytes', async () => {
    assert.equal((await planOf()).plan.compareBytes, true);
    assert.equal((await planOf(resolveConfig({ compress: 'auto' }))).plan.compareBytes, false);
  });

  it('records a difference instead of failing the test, and retakes in the same page', async () => {
    const { spec } = await planOf();
    // The comparator's failure is caught, recorded and followed by a fresh load; a test that
    // threw would cost the worker its browser.
    assert.match(spec, /catch \(error\) \{\n\s+\/\/ A page that closed/);
    assert.match(spec, /type: 'diopsis-compare'/);
    assert.match(spec, /await openStory\(page, url, plan\.stabilize\);\n(\s+\/\/.*\n)*\s+matched = await shoot/);
    assert.match(spec, /bytes\.equals\(baselineBytes\)/);
    assert.match(spec, /type: 'diopsis-timing'/);
  });

  it('records the differences that triggered a retake, and the timing, whatever fails after the shot', async () => {
    const { spec } = await planOf();
    // The guard opens before the first shot, so a shot that fails still reports the load
    // behind it; both records ride the guard's finally, so a retake that fails to load
    // cannot drop the differences that caused it.
    const firstShot = spec.indexOf('matched = await shoot(');
    const guard = spec.lastIndexOf('try {', firstShot);
    const retakeLoad = spec.indexOf('await openStory(page, url, plan.stabilize);', firstShot);
    const audit = spec.indexOf("type: 'diopsis-a11y'", firstShot);
    const guardExit = spec.indexOf('} finally {', audit);
    const compare = spec.indexOf("type: 'diopsis-compare'", guardExit);
    const timing = spec.indexOf("type: 'diopsis-timing'", guardExit);
    assert.ok(firstShot > 0 && guard > 0 && guard < firstShot, 'guard opens before the first shot');
    assert.ok(retakeLoad > firstShot, 'the retake load follows the first shot');
    assert.ok(guardExit > retakeLoad, 'the guard closes after the retake');
    assert.ok(compare > guardExit, 'the compare record rides the guard');
    assert.ok(timing > compare, 'the timing record rides the guard after the compare');
    // A retake that throws leaves no verdict behind, which is what marks it as failed.
    assert.match(spec, /matched = undefined;\n\s+try \{\n\s+await openStory/);
    assert.match(spec.slice(guardExit), /retakeFailed: matched === undefined/);
    // The record is guarded by what triggered it, not pushed unconditionally.
    assert.match(
      spec.slice(guardExit, compare),
      /if \(differences\.length > 0\) \{\s*\n\s*test\.info\(\)\.annotations\.push\(/,
    );
  });
});
