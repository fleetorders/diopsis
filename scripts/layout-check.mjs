#!/usr/bin/env node
// Behavioural check for the layout audit — the walk no unit test reaches.
//
// The unit suite drives `analyzeLayout` over hand-written boxes; whether the page-side walk
// reports a real laid-out page as those boxes is only observable in a browser. This serves
// small pages shaped like a Storybook preview, opens each one through the same `openStory`
// the generated spec uses at the widths a run would set, and asserts the findings the whole
// pipeline (walk → analysis → failure line) produces. The planted case is the audit's reason
// to exist: a title an image grows over at one width only, invisible to any baseline.
//
// Wire it into the moment it protects:
//   .githooks/pre-commit.local → runs only when the audit's sources are staged
//   npm run check:layout       → by hand, any time
//
// Bypass is deliberate and loud: LAYOUT_CHECK_SKIP=1.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

if (process.env.LAYOUT_CHECK_SKIP === '1') {
  console.log('› layout-check: SKIPPED by LAYOUT_CHECK_SKIP=1');
  process.exit(0);
}

let chromium;
try {
  ({ chromium } = await import('@playwright/test'));
} catch {
  console.error('› layout-check: @playwright/test is not installed — run `npm install`.');
  process.exit(1);
}

const { measureLayout, openStory } = await import('../src/runtime/capture.ts');
const { analyzeLayout, layoutFailureOf } = await import('../src/layout.ts');
const { serveStatic } = await import('../src/server.ts');
const { defaultConfig } = await import('../src/config.ts');

const work = await mkdtemp(path.join(os.tmpdir(), 'diopsis-layout-check-'));

// The planted overlap: below 800 px the image is drawn over the title; wide, it sits
// beside it. The title is a plain block heading: text is judged by its line boxes, so the
// rest of its row is free space, not title.
await writeFile(path.join(work, 'car-over-title.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0}h1{width:200px;margin:0;font-size:24px}
#car{position:absolute;top:0;width:220px;height:120px}
@media (max-width:799px){#car{left:0}}
@media (min-width:800px){#car{left:260px}}</style>
<div id="storybook-root">
  <h1 id="title">Reserve a car</h1>
  <img id="car" alt="A car"
    src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">
</div>`);

// The same planted overlap inside a wrapper that marks it intended: an image partly over
// free space is a design, and `data-diopsis-overlap` is how a story says so.
await writeFile(path.join(work, 'intended-overlap.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0}h1{display:inline-block;width:200px;margin:0}
#badge{position:absolute;left:40px;top:0;width:180px;height:90px}</style>
<div id="storybook-root">
  <div data-diopsis-overlap>
    <h1 id="title">Reserve a car</h1>
    <img id="badge" alt="A badge"
      src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">
  </div>
</div>`);

// Text a container hides on its horizontal axis: the cut-off the audit reports where an
// ellipsis would be the design.
await writeFile(path.join(work, 'cut-off.html'), `<!doctype html><meta charset=utf-8>
<div id="storybook-root">
  <p id="cut" style="width:120px;margin:0;overflow:hidden;white-space:nowrap">
    The quick brown fox jumps over the lazy dog, again and again</p>
</div>`);

// The vertical twin, as a deliberate truncation: a line clamp hides text on purpose, and
// the walk must read the computed clamp rather than the hidden pixels alone.
await writeFile(path.join(work, 'clamped.html'), `<!doctype html><meta charset=utf-8>
<div id="storybook-root">
  <p id="clamped" style="width:200px;margin:0;display:-webkit-box;-webkit-box-orient:vertical;
    -webkit-line-clamp:2;overflow:hidden">
    First line of a caption that runs long.
    Second line, also long.
    Third line the clamp exists to hide.
    Fourth line, hidden the same way.</p>
</div>`);

// A page that scrolls sideways because an element reaches past the right edge: the audit
// names the element that reaches furthest. Body margin zeroed so the reach asserted below
// is exact.
await writeFile(path.join(work, 'sideways.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0}</style>
<div id="storybook-root">
  <p id="wide" style="width:1500px;margin:0">a row the viewport cannot hold</p>
</div>`);

// Ordinary layouts a block box would misread, every one clean: an icon button labelled by
// screen-reader-only text, a paragraph wrapping round a floated image, a close button laid
// at the end of a heading's row, and a card that crops its tall image under a caption in
// full view.
const pixel =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
await writeFile(path.join(work, 'ordinary.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0;font:16px/20px sans-serif}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;
  clip:rect(0,0,0,0);white-space:nowrap;border:0}
section{margin-bottom:24px}</style>
<div id="storybook-root">
  <section><button id="icon" style="width:32px;height:32px;padding:0">
    <svg width="16" height="16" viewBox="0 0 16 16"><path d="M2 2l12 12M14 2L2 14" stroke="#000"/></svg>
    <span class="sr-only">Close the dialog</span></button></section>
  <section style="width:400px"><img id="float" alt="" src="${pixel}"
    style="float:left;width:100px;height:100px;margin-right:8px">
    <p id="wrap" style="margin:0">A paragraph long enough to wrap beside the floated image and
    then carry on underneath it, line after line, the way an article body sits next to its
    picture. Its block runs under the float; its words never do. One more sentence to make
    sure the text reaches below the image.</p></section>
  <section style="position:relative;width:400px"><h2 id="heading" style="margin:0;font-size:20px;line-height:32px">Dialog title</h2>
    <button id="close" style="position:absolute;top:0;right:0;width:32px;height:32px">×</button></section>
  <section id="card" style="width:200px;height:120px;overflow:hidden">
    <p style="margin:0">Caption</p>
    <img alt="" src="${pixel}" style="display:block;width:200px;height:160px"></section>
</div>`);

// The card's true positive: the same crop with the caption under the image, past the edge.
await writeFile(path.join(work, 'card-cuts-caption.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0;font:16px/20px sans-serif}</style>
<div id="storybook-root">
  <div id="card" style="width:200px;height:120px;overflow:hidden">
    <img alt="" src="${pixel}" style="display:block;width:200px;height:110px">
    <p style="margin:0;white-space:nowrap">Cut caption</p></div>
</div>`);

// Content cut off by a box around it shows only inside that box, so nothing past the edge
// collides: a card cropping a tall image above the next heading, a name an ellipsis
// truncates beside its Edit button, a caption that appears on hover inside a transparent
// wrapper laid over its image, and a carousel whose later slides wait a scroll away.
await writeFile(path.join(work, 'cropped.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0;font:16px/20px sans-serif}h3{margin:0;font-size:16px}
section{margin-bottom:24px}</style>
<div id="storybook-root">
  <section><div style="width:200px;height:120px;overflow:hidden">
    <img alt="" src="${pixel}" style="display:block;width:200px;height:160px"></div>
    <h3 id="next">The next heading</h3></section>
  <section style="display:flex;width:160px;gap:4px"><span id="name"
    style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">A
    name far too long for its row</span><button id="edit" style="flex:none">Edit</button></section>
  <section style="position:relative;width:200px;height:120px">
    <img alt="" src="${pixel}" style="display:block;width:200px;height:120px">
    <div style="position:absolute;inset:0;opacity:0"><p id="hover" style="margin:0">Shown on hover</p></div></section>
  <section id="carousel" style="width:300px;overflow-x:auto;display:flex">
    <img alt="" src="${pixel}" style="flex:none;width:280px;height:60px">
    <img alt="" src="${pixel}" style="flex:none;width:280px;height:60px">
    <img id="slide3" alt="" src="${pixel}" style="flex:none;width:280px;height:60px"></section>
</div>`);

// The same carousel on a page a real culprit makes scroll sideways: the finding names the
// element that reaches past the edge, not a slide its strip holds out of view.
await writeFile(path.join(work, 'carousel-and-culprit.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0;font:16px/20px sans-serif}</style>
<div id="storybook-root">
  <section style="width:300px;overflow-x:auto;display:flex">
    <img alt="" src="${pixel}" style="flex:none;width:280px;height:60px">
    <img alt="" src="${pixel}" style="flex:none;width:280px;height:60px">
    <img alt="" src="${pixel}" style="flex:none;width:280px;height:60px"></section>
  <p id="culprit" style="width:650px;margin:0">a row 50 px wider than the viewport</p>
</div>`);

// Nothing wrong anywhere: a paragraph and an image in normal flow.
await writeFile(path.join(work, 'clean.html'), `<!doctype html><meta charset=utf-8>
<div id="storybook-root">
  <h1 style="margin:0">Reserve a car</h1>
  <img alt="A car" width="60" height="40"
    src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">
</div>`);

// A word too unbroken for its paragraph: the paragraph's box stays narrow, its text runs on
// past the viewport, and the page scrolls sideways because of the TEXT — an overflow judged
// by border boxes alone never names it.
await writeFile(path.join(work, 'unbroken-word.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0}</style>
<div id="storybook-root">
  <p id="unbroken" style="width:280px;margin:0">A
    SupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidocious</p>
</div>`);

// The right-to-left twin: the row is wider than the viewport and overflows to the LEFT —
// the page scrolls towards negative x, where a left-to-right page scrolls past the right
// edge. An audit that only looks right reports nothing.
await writeFile(path.join(work, 'rtl-row.html'), `<!doctype html><meta charset=utf-8 dir=rtl>
<style>body{margin:0}</style>
<div id="storybook-root" style="display:flex">
  <span style="flex:none;width:400px">first</span>
  <span style="flex:none;width:400px">second</span>
</div>`);

// Content inside an open shadow root: laid out, painted and overlapping like any other —
// a walk that follows only light-DOM children never measures it.
await writeFile(path.join(work, 'shadow-card.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0}</style>
<div id="storybook-root"><div id="card"></div></div>
<script>
  const root = document.getElementById('card').attachShadow({ mode: 'open' });
  root.innerHTML = '<style>:host{position:relative;display:block;width:300px}</style>' +
    '<h3 id="title" style="margin:0;font-size:16px">Card title</h3>' +
    '<button id="over" style="position:absolute;left:0;top:0;width:120px;height:20px">×</button>';
</script>`);

// Storybook's own nesting: `#root` inside `#storybook-root`. Walking both roots measures
// the same subtree twice, and every element reports as covering itself; the walk picks the
// first root that matches, as the component clip already does.
await writeFile(path.join(work, 'nested-roots.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0}</style>
<div id="storybook-root"><div id="root">
  <h1 style="margin:0">Reserve a car</h1>
  <img alt="A car" width="60" height="40"
    src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">
</div></div>`);

// A button entirely past the LEFT edge of an overflow-hidden container: cut off — and
// scrollWidth cannot see it (it only grows rightward and downward), so the hidden amount
// is measured from the boxes themselves. The cut-off is the finding; the hidden button
// must still not overlap the visible one beside it.
await writeFile(path.join(work, 'clipped-left.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0;position:relative}</style>
<div id="storybook-root">
  <div id="frame" style="position:relative;width:200px;height:60px;overflow:hidden">
    <button id="hidden" style="position:absolute;left:-100px;top:0;width:40px;height:20px">✕</button>
  </div>
  <button id="visible" style="position:absolute;left:-100px;top:80px;width:40px;height:20px">✕</button>
</div>`);

// A plain flex row wider than the viewport, holding content that is not: the page scrolls
// sideways because of the ROW, and the audit must name it — a walk that collects only
// content and cropping containers sees nothing past the edge at all.
await writeFile(path.join(work, 'wide-flex.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0}</style>
<div id="storybook-root">
  <div id="row" style="display:flex;width:640px;height:40px"><button id="short">✕</button></div>
</div>`);

// Slotted content, assigned to a slot inside a transparent wrapper in an open shadow root:
// where the element renders is inside the wrapper, so the wrapper's transparency hides it —
// a walk that measures slotted elements from the host misses that and reports an overlap.
const slotPage = (wrapStyle, wrapExtra = '') => `<!doctype html><meta charset=utf-8>
<style>body{margin:0}</style>
<div id="storybook-root">
  <div id="card"><button id="slotted" slot="actions" style="width:40px;height:20px">✕</button></div>
  <button id="plain" style="position:absolute;left:0;top:0;width:40px;height:20px">✕</button>
</div>
<script>
  const root = document.getElementById('card').attachShadow({ mode: 'open' });
  root.innerHTML = '<div id="wrap" style="width:40px;height:20px;${wrapStyle}"${wrapExtra}><slot name="actions"></slot></div>';
</script>`;
await writeFile(path.join(work, 'slot-transparent.html'), slotPage('opacity:0'));
await writeFile(path.join(work, 'slot-visible.html'), slotPage(''));
// The same slotted overlap, marked as intended on the wrapper the slot renders in: the
// marking governs the slotted element, not only the shadow tree's own content.
await writeFile(path.join(work, 'slot-marked.html'), slotPage('', ' data-diopsis-overlap'));

// A viewport-fixed button inside an overflow-hidden frame: the frame's overflow does not
// reach it (the viewport places it), so it paints in full over whatever sits at its point —
// an audit that crops fixed content to every overflow ancestor would hide the overlap.
await writeFile(path.join(work, 'fixed-escape.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0}</style>
<div id="storybook-root">
  <div id="frame" style="width:200px;height:60px;overflow:hidden">
    <button id="fixed" style="position:fixed;left:240px;top:0;width:40px;height:20px">✕</button>
  </div>
  <button id="under" style="position:absolute;left:240px;top:0;width:40px;height:20px">✕</button>
</div>`);

const results = [];
const check = (name, pass, detail) => results.push({ name, pass, detail });

let browser;
const server = await serveStatic(work);
try {
  browser = await chromium.launch();
} catch (error) {
  console.error('› layout-check: could not launch Chromium — run `npx playwright install chromium`.');
  console.error('  ' + String(error).split('\n')[0]);
  await server.close();
  await rm(work, { recursive: true, force: true });
  process.exit(1);
}

// A wrapped inline link beside a sibling span: the link's bounding rectangle is the hull of
// both its lines and reaches left across the space before its first line — where the span
// sits. Judged by its line fragments, one per line, the two are clear of each other.
await writeFile(path.join(work, 'wrapped-link.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0;font:16px/20px sans-serif}</style>
<div id="storybook-root" style="width:320px">
  <span id="lead" style="display:inline-block;width:100px">Lead words</span><a
    id="more" href="#">a link long enough to wrap onto a second line and keep going past it</a>
</div>`);

// An absolutely positioned button inside a static wrapper inside an overflow-hidden frame:
// the frame does not place it, so it paints past the frame's edge, and what it covers there
// is a finding. Cropping it to the frame's box — the DOM chain, not the containing-block
// one — is the miss this page exists to catch.
await writeFile(path.join(work, 'static-escape.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0}</style>
<div id="storybook-root">
  <div id="outer" style="position:relative;width:400px;height:100px">
    <div id="frame" style="width:200px;height:60px;overflow:hidden">
      <button id="escape" style="position:absolute;left:240px;top:0;width:40px;height:20px">✕</button>
    </div>
    <button id="visible" style="position:absolute;left:240px;top:0;width:40px;height:20px">✕</button>
  </div>
</div>`);

// A page that scrolls sideways because of a pseudo-element: nothing walked reaches past the
// edge, and the scroll is still the finding — named for the page, not for an element.
await writeFile(path.join(work, 'pseudo-overflow.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0}
#host{position:relative;width:320px;height:40px}
#host::before{content:"";position:absolute;left:0;top:0;width:640px;height:10px}</style>
<div id="storybook-root"><div id="host"></div></div>`);

// A label with `display: contents`: it generates no box, but its text renders — under the
// ancestry above it — and an image grown over that text is a finding like any other.
await writeFile(path.join(work, 'contents-label.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0;font:16px/20px sans-serif}</style>
<div id="storybook-root" style="position:relative;width:300px">
  <label id="name" style="display:contents">A customer name worth masking</label>
  <img id="cover" alt="" src="${pixel}"
    style="position:absolute;left:0;top:0;width:200px;height:40px">
</div>`);

// The same overlap inside a region the run masks: the finding stands, but the masked
// element's selector never leaves the page — the mask governs the record too.
await writeFile(path.join(work, 'masked.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0;font:16px/20px sans-serif}</style>
<div id="storybook-root" style="position:relative;width:300px">
  <div id="secret"><p id="named" style="margin:0">A customer name worth masking</p></div>
  <img id="cover" alt="" src="${pixel}"
    style="position:absolute;left:0;top:0;width:200px;height:40px">
</div>`);

// Two overlapping buttons outside an overflow-hidden frame, one carried by a plain
// absolutely positioned wrapper whose containing block is above the frame: the frame does
// not place the wrapper, so its overflow cuts neither the wrapper nor the button inside
// it — and the overlap out there is a finding all the same.
await writeFile(path.join(work, 'escaping-wrapper.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0;font:14px/20px sans-serif}</style>
<div id="storybook-root" style="position:relative;width:400px;height:120px">
  <div id="frame" style="overflow:hidden;width:200px;height:120px">
    <div id="wrap" style="position:absolute;left:220px;top:10px;width:120px;height:40px">
      <button id="one" style="width:120px;height:40px">One</button>
    </div>
  </div>
  <button id="two" style="position:absolute;left:260px;top:10px;width:120px;height:40px">Two</button>
</div>`);

// A container laid out right-to-left, its button parked past the right edge: the edge an
// RTL box does not scroll towards, so no scroll size sees it — the walk's own geometry
// must, or the cut-off stays silent.
await writeFile(path.join(work, 'rtl-cut.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0;font:14px/20px sans-serif}</style>
<div id="storybook-root" style="width:300px;height:120px">
  <div id="box" dir="rtl" style="position:relative;overflow:hidden;width:200px;height:60px">
    <button id="cut" style="position:absolute;left:150px;top:10px;width:100px;height:40px">Hidden</button>
  </div>
</div>`);

// A row wider than the viewport on a page whose body clips sideways overflow: the scroll
// width still reports the row, but the page cannot scroll to it — that is a cut, not a
// scroll, and the audit must not report one.
await writeFile(path.join(work, 'clipped-root.html'), `<!doctype html><meta charset=utf-8>
<style>body{margin:0;font:14px/20px sans-serif;overflow-x:hidden}</style>
<div id="storybook-root" style="width:900px;height:40px"><p style="margin:0">A row wider than the viewport</p></div>`);

// One capture's worth of the pipeline, exactly as the generated spec runs it: open at the
// width, walk, analyse — and the line a 'fail' run would fail the capture with. The masks,
// when a page passes them, are resolved to elements by Playwright's own selector engine,
// the way the generated spec resolves them for a run.
async function audit(file, storyId, width, masks = []) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const p = await context.newPage();
  await openStory(p, `${server.url}/${file}`, defaultConfig.stabilize);
  const maskElements = [];
  for (const selector of masks) maskElements.push(...(await p.locator(selector).elementHandles()));
  const measurement = await measureLayout(p, maskElements);
  const analysis = analyzeLayout(measurement.elements, measurement.page, measurement.truncated);
  await context.close();
  return {
    findings: analysis.findings,
    analysis,
    failure: layoutFailureOf(analysis, storyId, width),
    measured: JSON.stringify(measurement),
  };
}

try {
  const broken = await audit('car-over-title.html', 'car--over-title', 600);
  const [overlap] = broken.findings;
  check(
    'a title under an image at the broken width is an overlap finding',
    broken.findings.length === 1 &&
      overlap?.kind === 'overlap' &&
      overlap.covered.selector === 'h1#title' &&
      overlap.covering.selector === 'img#car',
    JSON.stringify(broken.findings),
  );
  check(
    'the failure line names the story and the width',
    broken.failure === 'New layout findings: 1 in car--over-title @600 (overlap ×1)',
    broken.failure ?? 'none',
  );

  const clean = await audit('car-over-title.html', 'car--over-title', 1000);
  check(
    'the same story at the width where the layout holds reports nothing',
    clean.findings.length === 0,
    JSON.stringify(clean.findings),
  );

  const intended = await audit('intended-overlap.html', 'intended-overlap', 600);
  check(
    'an overlap marked data-diopsis-overlap stays silent',
    intended.findings.length === 0,
    JSON.stringify(intended.findings),
  );

  const cut = await audit('cut-off.html', 'cut-off', 600);
  const [clip] = cut.findings;
  check(
    'text a container hides past its box is a text-clip finding',
    cut.findings.length === 1 &&
      clip?.kind === 'text-clip' &&
      clip.element.selector === 'p#cut' &&
      clip.axis === 'x',
    JSON.stringify(cut.findings),
  );

  const clamped = await audit('clamped.html', 'clamped', 600);
  check(
    'a line clamp hides text on purpose and is not a finding',
    clamped.findings.length === 0,
    JSON.stringify(clamped.findings),
  );

  const sideways = await audit('sideways.html', 'sideways', 600);
  const [overflow] = sideways.findings;
  check(
    'a page that scrolls sideways names the element reaching furthest past the edge',
    sideways.findings.length === 1 &&
      overflow?.kind === 'horizontal-overflow' &&
      overflow.element.selector === 'p#wide' &&
      overflow.beyond === 900,
    JSON.stringify(sideways.findings),
  );

  const ordinary = await audit('ordinary.html', 'ordinary', 600);
  check(
    'screen-reader text, a float, a close button on a heading row and a cropped image are not findings',
    ordinary.findings.length === 0,
    JSON.stringify(ordinary.findings),
  );

  const caption = await audit('card-cuts-caption.html', 'card-cuts-caption', 600);
  const [cutCaption] = caption.findings;
  check(
    'a card cutting off its caption is a text-clip finding, sized by the text past the edge',
    // The line reaches 10 px past the edge at its line height; its glyph box ends a pixel
    // or two sooner, depending on the font, so the reach is a range rather than one number.
    caption.findings.length === 1 &&
      cutCaption?.kind === 'text-clip' &&
      cutCaption.element.selector === 'div#card' &&
      cutCaption.axis === 'y' &&
      cutCaption.hidden > 4 &&
      cutCaption.hidden <= 10,
    JSON.stringify(caption.findings),
  );

  const cropped = await audit('cropped.html', 'cropped', 600);
  check(
    'a cropped image, an ellipsized name, a transparent hover caption and a carousel are not findings',
    cropped.findings.length === 0,
    JSON.stringify(cropped.findings),
  );

  const culprit = await audit('carousel-and-culprit.html', 'carousel-and-culprit', 600);
  const [reach] = culprit.findings;
  check(
    'sideways scrolling names the element past the edge, not a slide its strip holds out of view',
    culprit.findings.length === 1 &&
      reach?.kind === 'horizontal-overflow' &&
      reach.element.selector === 'p#culprit' &&
      reach.beyond === 50,
    JSON.stringify(culprit.findings),
  );

  const plain = await audit('clean.html', 'clean', 600);
  check('a page with nothing wrong reports nothing', plain.findings.length === 0,
    JSON.stringify(plain.findings));

  const unbroken = await audit('unbroken-word.html', 'unbroken-word', 600);
  const [word] = unbroken.findings;
  check(
    'an unbreakable word scrolling the page sideways is named by its text, not its box',
    unbroken.findings.length === 1 &&
      word?.kind === 'horizontal-overflow' &&
      word.element.selector === 'p#unbroken',
    JSON.stringify(unbroken.findings),
  );

  const rtl = await audit('rtl-row.html', 'rtl-row', 600);
  const [leftward] = rtl.findings;
  check(
    'a right-to-left page overflowing to the left is named, sized by its leftward reach',
    rtl.findings.length === 1 &&
      leftward?.kind === 'horizontal-overflow' &&
      leftward.beyond >= 199 &&
      leftward.beyond <= 201,
    JSON.stringify(rtl.findings),
  );

  const shadow = await audit('shadow-card.html', 'shadow-card', 600);
  const [shadowed] = shadow.findings;
  check(
    'an overlap inside an open shadow root is measured like any other',
    shadow.findings.length === 1 &&
      shadowed?.kind === 'overlap' &&
      shadowed.covered.selector === 'h3#title' &&
      shadowed.covering.selector === 'button#over',
    JSON.stringify(shadow.findings),
  );

  const nested = await audit('nested-roots.html', 'nested-roots', 600);
  check(
    'nested render roots are walked once, not measured over themselves',
    nested.findings.length === 0,
    JSON.stringify(nested.findings),
  );

  const clipped = await audit('clipped-left.html', 'clipped-left', 600);
  const [leftClip] = clipped.findings;
  check(
    'a button past the left edge of an overflow-hidden box is a cut-off, never an overlap',
    clipped.findings.length === 1 &&
      leftClip?.kind === 'text-clip' &&
      leftClip.element.selector === 'div#frame' &&
      leftClip.axis === 'x' &&
      leftClip.hidden === 100,
    JSON.stringify(clipped.findings),
  );

  const wideRow = await audit('wide-flex.html', 'wide-flex', 320);
  const [wide] = wideRow.findings;
  check(
    'a plain container wider than the viewport is named as the sideways scroll itself',
    wideRow.findings.length === 1 &&
      wide?.kind === 'horizontal-overflow' &&
      wide.element.selector === 'div#row' &&
      wide.beyond === 320,
    JSON.stringify(wideRow.findings),
  );

  const slottedHidden = await audit('slot-transparent.html', 'slot-transparent', 600);
  check(
    'slotted content inside a transparent wrapper in a shadow root is hidden, not overlapping',
    slottedHidden.findings.length === 0,
    JSON.stringify(slottedHidden.findings),
  );

  const slottedShown = await audit('slot-visible.html', 'slot-visible', 600);
  const [slotted] = slottedShown.findings;
  check(
    'slotted content inside a visible wrapper is measured like any other',
    slottedShown.findings.length === 1 &&
      slotted?.kind === 'overlap' &&
      (slotted.covered.selector === 'button#slotted' || slotted.covering.selector === 'button#slotted'),
    JSON.stringify(slottedShown.findings),
  );

  const slottedMarked = await audit('slot-marked.html', 'slot-marked', 600);
  check(
    'a marking on the wrapper a slot renders in governs the slotted element too',
    slottedMarked.findings.length === 0,
    JSON.stringify(slottedMarked.findings),
  );

  const escaped = await audit('fixed-escape.html', 'fixed-escape', 600);
  const [escapedFinding] = escaped.findings;
  check(
    'a viewport-fixed button paints outside its overflow-hidden ancestor, overlap and all',
    escaped.findings.length === 1 &&
      escapedFinding?.kind === 'overlap' &&
      (escapedFinding.covered.selector === 'button#fixed' || escapedFinding.covering.selector === 'button#fixed'),
    JSON.stringify(escaped.findings),
  );

  const wrapped = await audit('wrapped-link.html', 'wrapped-link', 600);
  check(
    'a wrapped inline link is judged by its lines, not the hull across them',
    wrapped.findings.length === 0 && wrapped.measured.includes('"fragments"'),
    JSON.stringify(wrapped.findings),
  );

  const staticEscape = await audit('static-escape.html', 'static-escape', 600);
  const [unclipped] = staticEscape.findings;
  check(
    'a positioned button escapes an overflow frame it sits inside but is not placed by',
    staticEscape.findings.length === 1 &&
      unclipped?.kind === 'overlap' &&
      (unclipped.covered.selector === 'button#escape' || unclipped.covering.selector === 'button#escape'),
    JSON.stringify(staticEscape.findings),
  );

  const pseudo = await audit('pseudo-overflow.html', 'pseudo-overflow', 320);
  const [pseudoFinding] = pseudo.findings;
  check(
    'a sideways scroll with no measured culprit is reported for the page itself',
    pseudo.findings.length === 1 &&
      pseudoFinding?.kind === 'horizontal-overflow' &&
      pseudoFinding.element === undefined &&
      pseudoFinding.beyond === 320,
    JSON.stringify(pseudo.findings),
  );

  const contentsLabel = await audit('contents-label.html', 'contents-label', 600);
  const [contentsFinding] = contentsLabel.findings;
  check(
    'the text of a display:contents label is measured where it renders',
    contentsLabel.findings.length === 1 &&
      contentsFinding?.kind === 'overlap' &&
      (contentsFinding.covered.selector === 'label#name' || contentsFinding.covering.selector === 'label#name'),
    JSON.stringify(contentsLabel.findings),
  );

  const masked = await audit('masked.html', 'masked', 600, ['#secret']);
  const [maskedFinding] = masked.findings;
  check(
    'a masked element is never named in the finding its overlap becomes',
    masked.findings.length === 1 &&
      maskedFinding?.kind === 'overlap' &&
      (maskedFinding.covered.selector === '[masked]' || maskedFinding.covering.selector === '[masked]') &&
      !JSON.stringify(masked.findings).includes('#named'),
    JSON.stringify(masked.findings),
  );

  const escaping = await audit('escaping-wrapper.html', 'escaping-wrapper', 500);
  const [escapeFinding] = escaping.findings;
  check(
    'an overlap outside a frame a positioned wrapper escapes is still found',
    escaping.findings.length === 1 &&
      escapeFinding?.kind === 'overlap' &&
      escapeFinding.covered.selector === 'button#one' &&
      escapeFinding.covering.selector === 'button#two',
    JSON.stringify(escaping.findings),
  );

  const rtlCut = await audit('rtl-cut.html', 'rtl-cut', 400);
  const [rtlFinding] = rtlCut.findings;
  check(
    'a right-to-left container hides content past its right edge',
    rtl.findings.length === 1 &&
      rtlFinding?.kind === 'text-clip' &&
      rtlFinding.element.selector === 'div#box' &&
      rtlFinding.axis === 'x' &&
      rtlFinding.hidden === 50,
    JSON.stringify(rtl.findings),
  );

  const clippedRoot = await audit('clipped-root.html', 'clipped-root', 400);
  check(
    'a page whose body clips sideways overflow reports no sideways scrolling',
    clippedRoot.findings.length === 0,
    JSON.stringify(clippedRoot.findings),
  );

  const again = await audit('car-over-title.html', 'car--over-title', 600);
  check(
    'the same page at the same width measures byte-identically',
    again.measured === broken.measured,
    'measurements differ between runs',
  );
} finally {
  await browser.close();
  await server.close();
  await rm(work, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.pass);
for (const r of failed) console.error(`  ✗ ${r.name} (${r.detail})`);
if (failed.length) {
  console.error(`› layout-check: ${failed.length} of ${results.length} checks failed.`);
  process.exit(1);
}
console.log(`› layout-check: ${results.length} checks passed.`);
