import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  analyzeLayout,
  layoutFailureOf,
  MAX_LAYOUT_FINDINGS,
  MAX_OVERLAP_CANDIDATES,
  OVERLAP_MIN_AREA,
  type Box,
  type LayoutAnalysis,
  type LayoutFinding,
  type MeasuredElement,
  type PageGeometry,
} from '../src/layout.ts';

/** A collected element with the defaults every finding is indifferent to. */
function element(selector: string, box: Box, over: Partial<MeasuredElement> = {}): MeasuredElement {
  return { selector, kind: 'text', box, ancestors: [], ...over };
}

/** A page whose viewport is what its content fills, unless a test says otherwise. */
const page = (over: Partial<PageGeometry> = {}): PageGeometry => ({ viewportWidth: 1280, scrollWidth: 1280, ...over });

/** The findings of an analysis — the list every finding-level assertion reads. */
const findingsOf = (
  elements: MeasuredElement[],
  geometry: PageGeometry,
  walkTruncated = false,
): LayoutFinding[] => analyzeLayout(elements, geometry, walkTruncated).findings;

describe('analyzeLayout — overlaps', () => {
  it('reports a title under an image, naming the covered and the covering', () => {
    const title = element('h1.title', { x: 0, y: 0, width: 200, height: 30 });
    const image = element('img.car', { x: 60, y: 0, width: 200, height: 120 }, { kind: 'media' });
    const [finding] = findingsOf([title, image], page());
    // Document order approximates paint order: the later element is the one on top.
    assert.equal(finding?.kind, 'overlap');
    assert.deepEqual(finding && finding.kind === 'overlap' ? finding.covered.selector : undefined, 'h1.title');
    assert.deepEqual(finding && finding.kind === 'overlap' ? finding.covering.selector : undefined, 'img.car');
    assert.deepEqual(finding && finding.kind === 'overlap' ? finding.overlap : undefined, { width: 140, height: 30 });
  });

  it('stays silent on glancing contact, a share of the smaller element below the line', () => {
    // The shared 20×20 patch is 400 px² of the tall element's 20 000 — layout noise.
    const tall = element('p.body', { x: 0, y: 0, width: 20, height: 1000 });
    const badge = element('span.badge', { x: 0, y: 980, width: 400, height: 20 });
    assert.deepEqual(findingsOf([tall, badge], page()), []);
  });

  it('stays silent below the minimum overlap area, whatever the share', () => {
    // Two 8×8 boxes sharing 8×7: 87.5% of the smaller one, but 56 px².
    assert.ok(8 * 7 < OVERLAP_MIN_AREA);
    const a = element('span.a', { x: 0, y: 0, width: 8, height: 8 });
    const b = element('span.b', { x: 1, y: 0, width: 8, height: 8 });
    assert.deepEqual(findingsOf([a, b], page()), []);
  });

  it('does not report a child inside its parent, only elements that collide', () => {
    const parent = element('div.card', { x: 0, y: 0, width: 300, height: 100 }, { kind: 'container' });
    const text = element('p.body', { x: 10, y: 10, width: 280, height: 80 }, { ancestors: [0] });
    assert.equal(findingsOf([parent, text], page()).length, 0);
  });

  it('never pairs two media elements — stacked images are a technique', () => {
    const back = element('img.back', { x: 0, y: 0, width: 200, height: 200 }, { kind: 'media' });
    const front = element('img.front', { x: 0, y: 0, width: 200, height: 200 }, { kind: 'media' });
    assert.deepEqual(findingsOf([back, front], page()), []);
  });

  it('pairs media with text, which is the finding the audit exists for', () => {
    const title = element('h1.title', { x: 0, y: 0, width: 200, height: 30 });
    const image = element('img.car', { x: 0, y: 0, width: 200, height: 120 }, { kind: 'media' });
    assert.equal(findingsOf([title, image], page()).length, 1);
  });

  it('stays silent on an overlap the page marked intended', () => {
    const title = element('h1.title', { x: 0, y: 0, width: 200, height: 30 });
    const image = element('img.car', { x: 0, y: 0, width: 200, height: 120 }, { kind: 'media', intended: true });
    assert.deepEqual(findingsOf([title, image], page()), []);
  });

  it('judges text by its line boxes: a paragraph wrapping round a float is not under it', () => {
    // The paragraph's block runs under the float, but its lines start beside the image and
    // continue below it.
    const image = element('img.float', { x: 0, y: 0, width: 100, height: 100 }, { kind: 'media' });
    const paragraph = element('p.body', { x: 0, y: 0, width: 400, height: 140 }, {
      text: [
        { x: 108, y: 0, width: 292, height: 20 },
        { x: 108, y: 20, width: 292, height: 20 },
        { x: 108, y: 40, width: 292, height: 20 },
        { x: 108, y: 60, width: 292, height: 20 },
        { x: 108, y: 80, width: 292, height: 20 },
        { x: 0, y: 100, width: 400, height: 20 },
        { x: 0, y: 120, width: 180, height: 20 },
      ],
    });
    assert.deepEqual(findingsOf([image, paragraph], page()), []);
  });

  it('judges a block heading by its words, not the row it spans', () => {
    // A close button laid over the end of a heading's row, clear of the title itself.
    const heading = element('h2.title', { x: 0, y: 0, width: 400, height: 32 }, {
      text: [{ x: 0, y: 4, width: 140, height: 24 }],
    });
    const close = element('button.close', { x: 368, y: 0, width: 32, height: 32 }, { kind: 'control' });
    assert.deepEqual(findingsOf([heading, close], page()), []);
    // The same button over the words is a collision.
    const over = element('button.close', { x: 100, y: 0, width: 32, height: 32 }, { kind: 'control' });
    const [finding] = findingsOf([heading, over], page());
    assert.deepEqual(finding && finding.kind === 'overlap' ? finding.overlap : undefined, { width: 32, height: 24 });
  });

  it('judges an image a card crops by what shows, not by what the card cuts off', () => {
    // A 160 px image in a 120 px card; the heading below the card sits where the cut-off
    // part of the image would have been.
    const card = element('div.card', { x: 0, y: 0, width: 200, height: 120 }, {
      kind: 'container',
      clip: { x: 0, y: 40, ellipsis: false, lineClamp: false },
    });
    const image = element('img.photo', { x: 0, y: 0, width: 200, height: 160 }, { kind: 'media', ancestors: [0] });
    const heading = element('h3.next', { x: 0, y: 120, width: 200, height: 20 }, {
      text: [{ x: 0, y: 120, width: 132, height: 20 }],
    });
    assert.deepEqual(findingsOf([card, image, heading], page()), []);
    // The same heading moved up into the card's view is a collision.
    const inside = element('h3.next', { x: 0, y: 90, width: 200, height: 20 }, {
      text: [{ x: 0, y: 90, width: 132, height: 20 }],
    });
    const [finding] = findingsOf([card, image, inside], page());
    assert.deepEqual(finding && finding.kind === 'overlap' ? finding.overlap : undefined, { width: 132, height: 20 });
  });

  it('judges a label an ellipsis truncates by its words up to the ellipsis', () => {
    // The name's words run on under its Edit button; the span's own box cuts them off.
    const name = element('span.name', { x: 0, y: 0, width: 117, height: 20 }, {
      clip: { x: 120, y: 0, ellipsis: true, lineClamp: false },
      text: [{ x: 0, y: 0, width: 237, height: 18 }],
    });
    const edit = element('button.edit', { x: 121, y: 0, width: 39, height: 20 }, { kind: 'control' });
    assert.deepEqual(findingsOf([name, edit], page()), []);
  });

  it('cuts content to a box that scrolls it, the way it cuts it to one that hides it', () => {
    // A strip scrolling its slides sideways: the third slide is a scroll away, where a
    // caption laid out past the strip's edge sits.
    const strip = element('div.carousel', { x: 0, y: 0, width: 300, height: 60 }, {
      kind: 'container',
      crop: { x: true, y: true },
    });
    const slide = element('img.slide3', { x: 560, y: 0, width: 280, height: 60 }, { kind: 'media', ancestors: [0] });
    const caption = element('p.aside', { x: 600, y: 0, width: 200, height: 20 }, {
      text: [{ x: 600, y: 0, width: 200, height: 20 }],
    });
    // Without the strip cutting it, the slide is over the caption.
    assert.equal(findingsOf([{ ...strip, crop: undefined }, slide, caption], page()).length, 1);
    // Nor is the strip a cut-off: what it holds is a scroll away, not hidden.
    assert.deepEqual(findingsOf([strip, slide, caption], page()), []);
  });

  it('never pairs a container — only content elements collide', () => {
    // Two containers sharing every pixel, unrelated: not a finding, and not a crash.
    const a = element('div.a', { x: 0, y: 0, width: 100, height: 100 }, { kind: 'container' });
    const b = element('div.b', { x: 0, y: 0, width: 100, height: 100 }, { kind: 'container' });
    assert.deepEqual(findingsOf([a, b], page()), []);
  });

  it('judges a viewport-placed element by where it paints, outside its ancestors’ overflow', () => {
    // A fixed-position button escapes an overflow-hidden ancestor — the viewport places it,
    // and only a containing-block ancestor would clip it — so it is not cropped to the
    // ancestor's box, and what it covers there is a finding.
    const frame = element('div.frame', { x: 0, y: 0, width: 200, height: 60 }, {
      kind: 'container',
      crop: { x: true, y: true },
    });
    const fixed = element('button.fixed', { x: 240, y: 0, width: 40, height: 20 }, {
      kind: 'control',
      ancestors: [0],
      fixed: true,
    });
    const visible = element('button.visible', { x: 240, y: 0, width: 40, height: 20 }, {
      kind: 'control',
    });
    const [finding] = findingsOf([frame, fixed, visible], page());
    assert.equal(finding?.kind, 'overlap');
    // The same button without the fixed mark is ordinary: the frame's crop takes it out of
    // view, and nothing is reported.
    const ordinary = element('button.fixed', { x: 240, y: 0, width: 40, height: 20 }, {
      kind: 'control',
      ancestors: [0],
    });
    assert.deepEqual(findingsOf([frame, ordinary, visible], page()), []);
  });

  it('clips a positioned element only along its containing-block chain, not its DOM chain', () => {
    // An absolutely positioned popover in a static wrapper escapes an overflow-hidden frame
    // around them both — the frame does not place it, so it shows past the frame's edge, and
    // what it covers there is a finding. The walk records the two chains apart: DOM
    // ancestry still says the popover is inside the frame, while the clip chain — the only
    // one overflow travels — starts above it.
    const frame = element('div.frame', { x: 0, y: 0, width: 200, height: 60 }, {
      kind: 'container',
      crop: { x: true, y: true },
    });
    const popover = element('div.popover', { x: 240, y: 0, width: 40, height: 20 }, {
      kind: 'control',
      ancestors: [0],
      clippers: [],
    });
    const visible = element('button.visible', { x: 240, y: 0, width: 40, height: 20 }, {
      kind: 'control',
    });
    assert.equal(findingsOf([frame, popover, visible], page()).length, 1);
    // Placed by the frame instead — the frame in its clip chain — the crop takes it out of
    // view and nothing is reported.
    const placed = { ...popover, clippers: [0] };
    assert.deepEqual(findingsOf([frame, placed, visible], page()), []);
  });

  it('judges a wrapped inline control by its line fragments, not its bounding hull', () => {
    // A link that wraps onto a second line: its bounding rectangle spans both lines from the
    // second line's start, across the space left of its first line — where a sibling sits
    // without anything overlapping. Judged by its fragments, one per line, the sibling is
    // clear of it.
    const sibling = element('span.lead', { x: 0, y: 0, width: 100, height: 20 });
    const wrapped = element('a.more', { x: 0, y: 0, width: 300, height: 40 }, {
      kind: 'control',
      fragments: [
        { x: 180, y: 0, width: 120, height: 20 },
        { x: 0, y: 20, width: 200, height: 20 },
      ],
    });
    assert.deepEqual(findingsOf([sibling, wrapped], page()), []);
    // The same link judged by its hull — a measurement without fragments — reads the space
    // between its lines as its own, and the sibling as covered.
    const hulled = { ...wrapped, fragments: undefined };
    assert.equal(findingsOf([sibling, hulled], page()).length, 1);
  });

  it('never carries a masked element\'s identifier out of the review', () => {
    // The mask exists to keep a region's contents out of the review; a finding that names
    // the masked element by its selector would carry the identifier past the screenshot it
    // was masked from. The finding stands — the overlap is real — but names nothing.
    const masked = element('span.customer', { x: 0, y: 0, width: 200, height: 30 }, {
      masked: true,
      text: [{ x: 0, y: 0, width: 180, height: 24 }],
    });
    const banner = element('img.badge', { x: 0, y: 0, width: 120, height: 40 }, { kind: 'media' });
    const [finding] = findingsOf([masked, banner], page());
    assert.equal(finding?.kind, 'overlap');
    assert.equal(finding && finding.kind === 'overlap' ? finding.covered.selector : undefined, '[masked]');
    assert.equal(finding && finding.kind === 'overlap' ? finding.covering.selector : undefined, 'img.badge');
  });
});

describe('analyzeLayout — text clips', () => {
  // Its words run 30 px past the right edge and 60 px past the bottom; what each case
  // reports is decided by what the box says it hides.
  const clipping = (clip: MeasuredElement['clip']): MeasuredElement =>
    element('p.cut', { x: 0, y: 0, width: 100, height: 20 }, {
      clip,
      text: [{ x: 0, y: 0, width: 130, height: 80 }],
    });

  it('reports text the element\'s own box hides, on the axis that hides more', () => {
    const [finding] = findingsOf(
      [clipping({ x: 6, y: 40, ellipsis: false, lineClamp: false })],
      page(),
    );
    assert.equal(finding?.kind, 'text-clip');
    assert.deepEqual(
      finding && finding.kind === 'text-clip' ? { axis: finding.axis, hidden: finding.hidden } : undefined,
      { axis: 'y', hidden: 40 },
    );
  });

  it('treats an ellipsis on the axis as the design, not a cut-off', () => {
    assert.deepEqual(
      findingsOf([clipping({ x: 30, y: 0, ellipsis: true, lineClamp: false })], page()),
      [],
    );
  });

  it('treats a line clamp the same way on the vertical axis', () => {
    assert.deepEqual(
      findingsOf([clipping({ x: 0, y: 60, ellipsis: false, lineClamp: true })], page()),
      [],
    );
  });

  it('stays silent below the rounding threshold', () => {
    assert.deepEqual(findingsOf([clipping({ x: 3, y: 0, ellipsis: false, lineClamp: false })], page()), []);
  });

  it('reports a container that hides text below it, and not one hiding only media', () => {
    const container = (child: MeasuredElement): MeasuredElement[] => [
      element('div.frame', { x: 0, y: 0, width: 100, height: 50 }, { kind: 'container', clip: { x: 20, y: 0, ellipsis: false, lineClamp: false } }),
      { ...child, ancestors: [0] },
    ];
    // A thumbnail cropping its image is the design working.
    assert.deepEqual(
      findingsOf(
        container(element('img.thumb', { x: 0, y: 0, width: 80, height: 40 }, { kind: 'media' })),
        page(),
      ),
      [],
    );
    // The same box hiding a line of text is a cut-off.
    assert.equal(
      findingsOf(
        container(element('p.caption', { x: 0, y: 0, width: 80, height: 40 }, {
          text: [{ x: 0, y: 0, width: 120, height: 20 }],
        })),
        page(),
      ).length,
      1,
    );
  });

  // A card hiding 58 px of overflow: a tall image is what overflows, and its caption is
  // where the case decides.
  const card = (captionY: number): MeasuredElement[] => [
    element('div.card', { x: 0, y: 0, width: 200, height: 120 }, {
      kind: 'container',
      clip: { x: 0, y: 58, ellipsis: false, lineClamp: false },
    }),
    element('p.caption', { x: 0, y: captionY, width: 200, height: 18 }, {
      ancestors: [0],
      text: [{ x: 0, y: captionY, width: 60, height: 18 }],
    }),
    element('img.photo', { x: 0, y: 18, width: 200, height: 160 }, { kind: 'media', ancestors: [0] }),
  ];

  it('stays silent on a card that crops its image while its text sits in full view', () => {
    assert.deepEqual(findingsOf(card(0), page()), []);
  });

  it('reports the card once its text is past the edge, by how far the text reaches', () => {
    // The caption's line ends 8 px past the bottom; the box hides more than that, but only
    // the 8 px are text.
    const finding = findingsOf(card(110), page()).find((f) => f.kind === 'text-clip');
    assert.deepEqual(
      finding && finding.kind === 'text-clip'
        ? { selector: finding.element.selector, axis: finding.axis, hidden: finding.hidden }
        : undefined,
      { selector: 'div.card', axis: 'y', hidden: 8 },
    );
  });

  it('leaves text a nearer clipping box already hides to that box', () => {
    const frame = element('div.frame', { x: 0, y: 0, width: 100, height: 40 }, {
      kind: 'container',
      clip: { x: 60, y: 0, ellipsis: false, lineClamp: false },
    });
    const ellipsized = element('span.name', { x: 0, y: 0, width: 100, height: 20 }, {
      ancestors: [0],
      clip: { x: 60, y: 0, ellipsis: true, lineClamp: false },
      text: [{ x: 0, y: 0, width: 160, height: 20 }],
    });
    // The span truncates its own words with an ellipsis; the frame around it hides nothing
    // the span had not already hidden.
    assert.deepEqual(findingsOf([frame, ellipsized], page()), []);
  });

  it('leaves text a nearer scrolling box holds to that box', () => {
    // A card hiding a tall image's overflow, holding a list that scrolls its own long text:
    // the text past the card's edge is a scroll away inside the list, not cut off.
    const card = element('div.card', { x: 0, y: 0, width: 200, height: 120 }, {
      kind: 'container',
      clip: { x: 0, y: 60, ellipsis: false, lineClamp: false },
    });
    const list = element('ul.list', { x: 0, y: 40, width: 200, height: 60 }, {
      kind: 'container',
      ancestors: [0],
      crop: { x: false, y: true },
    });
    const item = element('li.item', { x: 0, y: 40, width: 200, height: 140 }, {
      ancestors: [0, 1],
      text: [{ x: 0, y: 40, width: 180, height: 140 }],
    });
    assert.deepEqual(findingsOf([card, list, item], page()), []);
  });

  it('does not count content a positioned child paints outside the box as its hidden text', () => {
    // A card hiding 78 px of overflow whose only collected content is a button an
    // absolutely positioned wrapper paints past the card's edge: the DOM says the button
    // is inside the card, the clip chain — the one overflow travels — says it is not, and
    // content the card does not clip is not text the card hides.
    const card = element('div.card', { x: 0, y: 0, width: 200, height: 120 }, {
      kind: 'container',
      clip: { x: 78, y: 0, ellipsis: false, lineClamp: false },
    });
    const escaping = element('button.done', { x: 210, y: 0, width: 68, height: 20 }, {
      kind: 'control',
      ancestors: [0],
      clippers: [],
    });
    assert.deepEqual(findingsOf([card, escaping], page()), []);
    // Placed by the card instead — in its clip chain — the same button is text it hides.
    const placed = { ...escaping, clippers: [0] };
    const [finding] = findingsOf([card, placed], page());
    assert.deepEqual(
      finding && finding.kind === 'text-clip'
        ? { axis: finding.axis, hidden: finding.hidden }
        : undefined,
      { axis: 'x', hidden: 78 },
    );
  });

  it('counts a control\'s own overflowing label as text its container hides', () => {
    // A one-line button 95 px wide inside a 100 px container that hides overflow: the
    // label's unbroken text runs on to 259 px, past the button and the container both.
    // Judged by the button's shape alone the container hides nothing; the label's words
    // are what the container cuts off.
    const container = element('div.bar', { x: 0, y: 0, width: 100, height: 40 }, {
      kind: 'container',
      clip: { x: 159, y: 0, ellipsis: false, lineClamp: false },
    });
    const button = element('button.save', { x: 0, y: 0, width: 95, height: 40 }, {
      kind: 'control',
      ancestors: [0],
      text: [{ x: 0, y: 0, width: 259, height: 40 }],
    });
    const [finding] = findingsOf([container, button], page());
    assert.deepEqual(
      finding && finding.kind === 'text-clip'
        ? { selector: finding.element.selector, axis: finding.axis, hidden: finding.hidden }
        : undefined,
      { selector: 'div.bar', axis: 'x', hidden: 159 },
    );
  });
});

describe('analyzeLayout — horizontal overflow', () => {
  it('names the element reaching furthest past the right edge', () => {
    const near = element('table.rows', { x: 300, y: 0, width: 240, height: 20 }, { kind: 'container' });
    const far = element('img.hero', { x: 310, y: 40, width: 260, height: 20 }, { kind: 'media' });
    const [finding] = findingsOf([near, far], page({ viewportWidth: 320, scrollWidth: 570 }));
    assert.equal(finding?.kind, 'horizontal-overflow');
    assert.deepEqual(
      finding && finding.kind === 'horizontal-overflow'
        ? { selector: finding.element?.selector, beyond: finding.beyond }
        : undefined,
      { selector: 'img.hero', beyond: 250 },
    );
  });

  it('measures each element\'s reach by what shows, not by what a box around it holds out of view', () => {
    // A carousel's third slide sits far past the edge inside a strip that scrolls it; the
    // page scrolls because of the row below, which reaches 50 px past.
    const strip = element('div.carousel', { x: 0, y: 0, width: 300, height: 60 }, {
      kind: 'container',
      crop: { x: true, y: true },
    });
    const slide = element('img.slide3', { x: 560, y: 0, width: 280, height: 60 }, { kind: 'media', ancestors: [0] });
    const row = element('p.row', { x: 0, y: 60, width: 650, height: 20 });
    const [finding] = findingsOf([strip, slide, row], page({ viewportWidth: 600, scrollWidth: 650 }));
    assert.deepEqual(
      finding && finding.kind === 'horizontal-overflow'
        ? { selector: finding.element?.selector, beyond: finding.beyond }
        : undefined,
      { selector: 'p.row', beyond: 50 },
    );
  });

  it('judges a text element\'s reach by its words, so an unbreakable word is named', () => {
    // The paragraph's box stays 280 px wide; its word runs on to 1040. The page scrolls
    // because of the text, and the finding names the paragraph the word lives in.
    const paragraph = element('p.body', { x: 0, y: 0, width: 280, height: 20 }, {
      text: [{ x: 0, y: 0, width: 1040, height: 20 }],
    });
    const [finding] = findingsOf([paragraph], page({ viewportWidth: 320, scrollWidth: 1040 }));
    assert.deepEqual(
      finding && finding.kind === 'horizontal-overflow'
        ? { selector: finding.element?.selector, beyond: finding.beyond }
        : undefined,
      { selector: 'p.body', beyond: 720 },
    );
  });

  it('measures a right-to-left page by its leftward reach', () => {
    // The row's content runs to negative x — the edge a right-to-left page scrolls towards.
    const row = element('p.row', { x: -200, y: 0, width: 520, height: 20 });
    const [finding] = findingsOf([row], page({ viewportWidth: 320, scrollWidth: 520, direction: 'rtl' }));
    assert.deepEqual(
      finding && finding.kind === 'horizontal-overflow'
        ? { selector: finding.element?.selector, beyond: finding.beyond }
        : undefined,
      { selector: 'p.row', beyond: 200 },
    );
  });

  it('does not name leftward content on a left-to-right page', () => {
    // Off-screen to the left is unreachable on a page that scrolls right; it is nobody's
    // culprit, whatever the scroll width. The scroll itself is still a fact: the finding
    // that reports it names the page, never the leftward element.
    const stray = element('span.stray', { x: -200, y: 0, width: 100, height: 20 });
    const findings = findingsOf([stray], page({ viewportWidth: 320, scrollWidth: 520 }));
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.kind, 'horizontal-overflow');
    assert.equal(findings[0] && findings[0].kind === 'horizontal-overflow' ? findings[0].element : undefined, undefined);
  });

  it('stays silent on a page that does not scroll sideways', () => {
    const wide = element('div.wide', { x: 0, y: 0, width: 400, height: 20 }, { kind: 'container' });
    assert.deepEqual(findingsOf([wide], page({ viewportWidth: 400, scrollWidth: 400 })), []);
  });

  it('reports the page\'s own reach when no collected element reaches past the edge', () => {
    // A pseudo-element, or a walk that stopped at its limit: nothing measured reaches past
    // the edge, and the page scrolls all the same — silence would read a sideways page as
    // a sound one, so the finding names the scroll itself.
    const inside = element('p.body', { x: 0, y: 0, width: 100, height: 20 });
    const [finding] = findingsOf([inside], page({ viewportWidth: 320, scrollWidth: 500 }));
    assert.deepEqual(
      finding && finding.kind === 'horizontal-overflow'
        ? { element: finding.element, beyond: finding.beyond }
        : undefined,
      { element: undefined, beyond: 180 },
    );
  });

  it('never blames a viewport-placed element for sideways scrolling', () => {
    // A fixed button parked past the viewport's right edge paints where the viewport puts
    // it; it cannot make the page scroll, so the row that actually pushes the page wide is
    // the one named — however much further the fixed box reaches.
    const row = element('p.row', { x: 0, y: 0, width: 370, height: 20 });
    const fixed = element('button.help', { x: 1200, y: 0, width: 249, height: 20 }, {
      kind: 'control',
      fixed: true,
    });
    const [finding] = findingsOf([row, fixed], page({ viewportWidth: 320, scrollWidth: 370 }));
    assert.deepEqual(
      finding && finding.kind === 'horizontal-overflow'
        ? { selector: finding.element?.selector, beyond: finding.beyond }
        : undefined,
      { selector: 'p.row', beyond: 50 },
    );
  });

  it('stays silent on a page whose own overflow cuts the sideways edge', () => {
    // The root clips horizontal overflow: the scroll width still reports what lies past
    // the edge, but the page cannot scroll to it — the content is cut, not reached, and a
    // sideways-scrolling finding would name a scroll that cannot happen.
    const wide = element('div.wide', { x: 0, y: 0, width: 400, height: 20 }, { kind: 'container' });
    assert.deepEqual(
      findingsOf([wide], page({ viewportWidth: 320, scrollWidth: 400, viewportClipsX: true })),
      [],
    );
  });
});

describe('analyzeLayout — order and caps', () => {
  /** `n` disjoint pairs of fully overlapping text elements, sizes shrinking with the index. */
  const pairs = (n: number): MeasuredElement[] =>
    Array.from({ length: n }, (_, i) => {
      const box = { x: 0, y: i * 100, width: 120 - i, height: 40 };
      return [
        element(`span.a${i}`, box),
        element(`span.b${i}`, box),
      ];
    }).flat();

  it('leads with overlaps, largest first, and caps the list', () => {
    assert.ok(pairs(MAX_LAYOUT_FINDINGS + 5).length / 2 > MAX_LAYOUT_FINDINGS);
    const findings = findingsOf(pairs(MAX_LAYOUT_FINDINGS + 5), page());
    assert.equal(findings.length, MAX_LAYOUT_FINDINGS);
    assert.ok(findings.every((finding) => finding.kind === 'overlap'));
    // Largest first: every following overlap is no larger than the one before it.
    const sizes = findings.map((f) => (f.kind === 'overlap' ? f.overlap.width * f.overlap.height : 0));
    assert.deepEqual(sizes, [...sizes].sort((a, b) => b - a));
  });

  it('counts every detected finding even past the display cap, by kind', () => {
    // A page with more findings than the list holds: the list caps, the count does not —
    // a total that shrank to fit its display would read a half-examined page as cleaner.
    const analysis = analyzeLayout(pairs(MAX_LAYOUT_FINDINGS + 5), page());
    assert.equal(analysis.findings.length, MAX_LAYOUT_FINDINGS);
    assert.equal(analysis.total, MAX_LAYOUT_FINDINGS + 5);
    assert.deepEqual(analysis.counts, { overlap: MAX_LAYOUT_FINDINGS + 5 });
    assert.equal(analysis.candidateCap, undefined);
    assert.equal(analysis.walkTruncated, undefined);
  });

  it('never pairs an element beyond the walk\'s candidate cap', () => {
    // The first MAX_OVERLAP_CANDIDATES candidates sit far apart; the colliding pair comes
    // after them, so the cap excludes it — the same page yields the same findings on every
    // machine precisely because the cut is by document order, not by luck.
    const filler = Array.from({ length: MAX_OVERLAP_CANDIDATES }, (_, i) =>
      element(`span.f${i}`, { x: 0, y: i * 50, width: 100, height: 20 }),
    );
    const box = { x: 0, y: 100000, width: 200, height: 30 };
    const findings = findingsOf([...filler, element('span.late-a', box), element('span.late-b', box)], page());
    assert.equal(findings.filter((f) => f.kind === 'overlap').length, 0);
  });

  it('says the overlap coverage was capped, rather than reading as complete', () => {
    const filler = Array.from({ length: MAX_OVERLAP_CANDIDATES }, (_, i) =>
      element(`span.f${i}`, { x: 0, y: i * 50, width: 100, height: 20 }),
    );
    const analysis = analyzeLayout(
      [...filler, element('span.late', { x: 0, y: 100000, width: 200, height: 30 })],
      page(),
    );
    assert.equal(analysis.candidateCap, true);
  });

  it('carries a walk that stopped at its element limit as incomplete coverage', () => {
    const analysis = analyzeLayout(
      [element('p.body', { x: 0, y: 0, width: 100, height: 20 })],
      page(),
      true,
    );
    assert.equal(analysis.walkTruncated, true);
  });

  it('yields byte-identical findings for the same measurements', () => {
    const measurements = pairs(8);
    const first = JSON.stringify(findingsOf(measurements, page()));
    const second = JSON.stringify(findingsOf(measurements, page()));
    assert.equal(first, second);
  });
});

describe('layoutFailureOf', () => {
  const findings: LayoutFinding[] = [
    {
      kind: 'overlap',
      covered: { selector: 'h1.title', kind: 'text', box: { x: 0, y: 0, width: 200, height: 30 } },
      covering: { selector: 'img.car', kind: 'media', box: { x: 0, y: 0, width: 200, height: 120 } },
      overlap: { width: 200, height: 30 },
    },
    {
      kind: 'text-clip',
      element: { selector: 'p.body', kind: 'text', box: { x: 0, y: 40, width: 100, height: 20 } },
      axis: 'x',
      hidden: 30,
    },
  ];
  const analysis: LayoutAnalysis = { findings, total: 2, counts: { overlap: 1, 'text-clip': 1 } };

  it('names the story, the width and the kinds, in the classifier\'s marker words', () => {
    assert.equal(
      layoutFailureOf(analysis, 'card--default', 320),
      'New layout findings: 2 in card--default @320 (overlap ×1, text-clip ×1)',
    );
  });

  it('keys the story by mode, the way the terminal line it becomes does', () => {
    assert.equal(
      layoutFailureOf(analysis, 'card--default', 320, 'dark'),
      'New layout findings: 2 in card--default[@dark] @320 (overlap ×1, text-clip ×1)',
    );
  });

  it('counts the detected total, not the capped list it shows', () => {
    assert.equal(
      layoutFailureOf({ findings: [], total: 25, counts: { overlap: 25 } }, 'card--default', 320),
      'New layout findings: 25 in card--default @320 (overlap ×25)',
    );
  });

  it('names incomplete coverage inside the failure, never as a clean result', () => {
    assert.equal(
      layoutFailureOf(
        {
          findings,
          total: 2,
          counts: { overlap: 1, 'text-clip': 1 },
          candidateCap: true,
          walkTruncated: true,
        },
        'card--default',
        320,
      ),
      'New layout findings: 2 in card--default @320 (overlap ×1, text-clip ×1; ' +
        `coverage capped at ${MAX_OVERLAP_CANDIDATES} elements; walk stopped at its element limit)`,
    );
  });

  it('passes a capture the audit found nothing in', () => {
    assert.equal(layoutFailureOf({ findings: [], total: 0, counts: {} }, 'card--default', 320), undefined);
  });
});
