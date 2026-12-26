import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { comparePng, sameWithin } from '../src/compare.ts';
import { encodePng } from '../src/png-encode.ts';
import { decodePng } from '../src/png.ts';
import { findRegions } from '../src/regions.ts';

function solid(
  width: number,
  height: number,
  rgb: [number, number, number],
  alpha = 255,
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let at = 0; at < rgba.length; at += 4) {
    rgba[at] = rgb[0];
    rgba[at + 1] = rgb[1];
    rgba[at + 2] = rgb[2];
    rgba[at + 3] = alpha;
  }
  return encodePng(width, height, rgba);
}

/** A grey image with one black block, and the same image without it. */
function pairWithBlock(width: number, height: number, x: number, y: number, w: number, h: number) {
  const grey = new Uint8Array(width * height * 4).fill(0);
  for (let at = 0; at < grey.length; at += 4) {
    grey[at] = 128;
    grey[at + 1] = 128;
    grey[at + 2] = 128;
    grey[at + 3] = 255;
  }
  const blocked = Uint8Array.from(grey);
  for (let yy = y; yy < y + h; yy++) {
    for (let xx = x; xx < x + w; xx++) {
      const at = (yy * width + xx) * 4;
      blocked[at] = 0;
      blocked[at + 1] = 0;
      blocked[at + 2] = 0;
    }
  }
  return [encodePng(width, height, grey), encodePng(width, height, blocked)] as const;
}

describe('comparePng', () => {
  it('reports nothing for identical images', () => {
    const image = solid(8, 6, [128, 128, 128]);
    const result = comparePng(image, image);
    assert.equal(result.diffPixels, 0);
    assert.equal(result.width, 8);
    assert.equal(result.height, 6);
  });

  it('counts one changed pixel and paints it red over the greyed base', () => {
    const [base, head] = pairWithBlock(6, 5, 2, 3, 1, 1);
    const result = comparePng(base, head);
    assert.equal(result.diffPixels, 1);
    const diff = decodePng(result.diff);
    const at = (3 * 6 + 2) * 4;
    assert.deepEqual(Array.from(diff.rgba.subarray(at, at + 4)), [255, 0, 0, 255]);
    // An unchanged pixel is the base's luma washed 90% toward white: grey 128 stays grey,
    // only paler — the backdrop the red stands out against.
    const washed = Array.from(diff.rgba.subarray(0, 4));
    assert.equal(washed[0], washed[1]);
    assert.equal(washed[1], washed[2]);
    assert.equal(washed[3], 255);
    assert.ok(washed[0] !== undefined && washed[0] > 128 && washed[0] < 255);
  });

  it('counts pixels beyond either image’s edge as differing', () => {
    const grown = comparePng(solid(4, 2, [10, 20, 30]), solid(4, 3, [10, 20, 30]));
    assert.equal(grown.diffPixels, 4); // one whole new row
    assert.deepEqual([grown.width, grown.height], [4, 3]);
    const widened = comparePng(solid(2, 2, [10, 20, 30]), solid(3, 2, [10, 20, 30]));
    assert.equal(widened.diffPixels, 2); // one whole new column
  });

  it('blends with white by alpha before comparing', () => {
    // A transparent black pixel and an opaque white one both sit on white: no difference.
    assert.equal(
      comparePng(solid(2, 2, [0, 0, 0], 0), solid(2, 2, [255, 255, 255])).diffPixels,
      0,
    );
    // At half alpha the same black pixel is a mid grey — a real difference from white.
    assert.equal(
      comparePng(solid(2, 2, [0, 0, 0], 128), solid(2, 2, [255, 255, 255])).diffPixels,
      4,
    );
  });

  it('honours the threshold', () => {
    const near = solid(1, 1, [100, 100, 100]);
    const nearer = solid(1, 1, [101, 100, 100]);
    assert.equal(comparePng(near, nearer, 0.1).diffPixels, 0);
    assert.equal(comparePng(near, nearer, 0.001).diffPixels, 1);
  });

  it('produces a diff the region finder reads', () => {
    const [base, head] = pairWithBlock(40, 30, 10, 8, 6, 4);
    const result = comparePng(base, head);
    const diff = decodePng(result.diff);
    const { regions } = findRegions(diff.rgba, diff.width, diff.height);
    assert.equal(regions.length, 1);
    assert.equal(regions[0]?.pixels, 24);
    assert.equal(regions[0]?.x, 10);
    assert.equal(regions[0]?.y, 8);
  });
});

/** A grey image, and the same image with one pixel set to another colour. */
function pairWithPixel(rgb: [number, number, number]) {
  const base = solid(6, 4, [128, 128, 128]);
  const { rgba } = decodePng(base);
  const touched = Uint8Array.from(rgba);
  touched.set(rgb, 4 * 9);
  return [base, encodePng(6, 4, touched)] as const;
}

/**
 * The coefficients src/compare.ts judges a pixel by, read from the file as written: the nine
 * of the colour metric, the three weights of its distance and the scale of its limit.
 */
function coefficientsOf(metric: string): number[] {
  const block = metric.slice(metric.indexOf('const Y_R'), metric.indexOf('interface Rgb'));
  const named = Array.from(block.matchAll(/= (-?[\d.]+);/g), (match) => Number(match[1]));
  const weights = metric.match(
    /return ([\d.]+) \* dY \* dY \+ ([\d.]+) \* dI \* dI \+ ([\d.]+) \* dQ \* dQ;/,
  );
  const scale = metric.match(/return (\d+) \* threshold \* threshold;/);
  const found = [...named, ...(weights ?? []).slice(1), ...(scale ?? []).slice(1)].map(Number);
  assert.equal(found.length, 13, 'the metric gained or lost a coefficient: read it anew here');
  return found;
}

describe('the metric', () => {
  it('is the one the installed test runner compares with', () => {
    // A fresh load is judged by the runner's own comparator and a shared load by the copy of
    // its metric in src/compare.ts, which is what lets a shared load only confirm: a runner
    // upgrade that changes a coefficient would let it confirm more. The runner ships the
    // comparator inside a bundle no module can import, so the copy is held to the bundle's
    // text. That sees a changed coefficient, not a changed formula.
    const fromTest = createRequire(import.meta.url);
    const fromPlaywright = createRequire(fromTest.resolve('playwright/package.json'));
    const lib = join(dirname(fromPlaywright.resolve('playwright-core/package.json')), 'lib');
    let bundle: string;
    try {
      bundle = readFileSync(join(lib, 'coreBundle.js'), 'utf8');
    } catch {
      assert.fail(`the runner's comparator is no longer in ${join(lib, 'coreBundle.js')}: find it, then check the copy in src/compare.ts`);
    }
    const metric = readFileSync(new URL('../src/compare.ts', import.meta.url), 'utf8');
    for (const coefficient of coefficientsOf(metric)) {
      const spelled = String(Math.abs(coefficient)).replace('.', '\\.');
      assert.match(bundle, new RegExp(`(?<![\\d.])${spelled}(?![\\d.])`), String(coefficient));
    }
  });
});

describe('sameWithin', () => {
  it('passes one picture, whatever bytes encode it', () => {
    const image = solid(6, 4, [128, 128, 128]);
    assert.equal(sameWithin(image, image, 0.2), true);
    assert.equal(sameWithin(image, Uint8Array.from(image), 0), true);
  });

  it('passes a pixel that is off by less than the threshold, and none at a threshold of 0', () => {
    const [base, head] = pairWithPixel([129, 128, 127]);
    assert.equal(sameWithin(base, head, 0.2), true);
    assert.equal(sameWithin(base, head, 0), false);
  });

  it('forgives no pixel over the threshold, however few', () => {
    // One pixel of ten thousand is a 0.01% share: inside the 0.1% a comparison allows by
    // default, so the comparator passes this picture where the shared load discards it.
    const base = solid(100, 100, [128, 128, 128]);
    const touched = Uint8Array.from(decodePng(base).rgba);
    touched.set([0, 0, 0], 0);
    const head = encodePng(100, 100, touched);
    assert.equal(comparePng(base, head, 0.2).diffPixels, 1);
    assert.ok(1 / (100 * 100) < 0.001);
    assert.equal(sameWithin(base, head, 0.2), false);
  });

  it('confirms nothing against a threshold that is not a finite number', () => {
    // Such a threshold holds no pixel over any limit: without the guard two different
    // pictures pass, whatever stood in the threshold's place.
    const [base, head] = pairWithPixel([0, 0, 0]);
    for (const threshold of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(sameWithin(base, head, threshold as number), false, String(threshold));
    }
  });

  it('agrees with the comparison on where the threshold lies', () => {
    for (const level of [130, 140, 150, 160, 170, 180, 200, 255]) {
      const [base, head] = pairWithPixel([level, level, level]);
      assert.equal(sameWithin(base, head, 0.2), comparePng(base, head, 0.2).diffPixels === 0, String(level));
    }
  });

  it('never passes pictures of different sizes', () => {
    assert.equal(sameWithin(solid(4, 2, [10, 20, 30]), solid(4, 3, [10, 20, 30]), 1), false);
    assert.equal(sameWithin(solid(2, 2, [10, 20, 30]), solid(3, 2, [10, 20, 30]), 1), false);
  });

  it('never passes bytes that are not a picture', () => {
    const image = solid(2, 2, [10, 20, 30]);
    assert.equal(sameWithin(image, Uint8Array.of(1, 2, 3), 1), false);
    assert.equal(sameWithin(Uint8Array.of(1, 2, 3), image, 1), false);
  });
});
