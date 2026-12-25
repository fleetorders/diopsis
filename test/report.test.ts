import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { renderReport } from '../src/report/html.ts';
import {
  needsReview,
  REVIEWABLE_STATUSES,
  type RunSummary,
} from '../src/report/summary.ts';

const summary: RunSummary = {
  diopsis: 1,
  createdAt: '2026-01-01T00:00:00Z',
  platform: 'linux',
  arch: 'x64',
  mode: 'run',
  snapshotDir: '__screenshots__',
  totals: {
    stories: 0, captures: 0, unchanged: 0, unstable: 0, changed: 0, new: 0,
    removed: 0, renderFailed: 0, failed: 0, notRun: 0,
  },
  changedStories: [],
  captures: [],
};

/** The page's data, as the script inside it reads it. */
function payloadOf(html: string): Record<string, unknown> {
  const match = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, 'the report embeds its data');
  return JSON.parse(match[1]!) as Record<string, unknown>;
}

describe('the report’s review filter', () => {
  it('takes its statuses from the one list the commands ask', async () => {
    const html = await renderReport(summary, '.diopsis');

    // Every status the commands send to a reviewer, and nothing else.
    assert.deepEqual(payloadOf(html).reviewable, REVIEWABLE_STATUSES);
    assert.ok(REVIEWABLE_STATUSES.every((status) => needsReview(status)));
    // An update has already written its new and changed baselines, so there they do not.
    const update = payloadOf(await renderReport({ ...summary, mode: 'update' }, '.diopsis'));
    assert.deepEqual(update.reviewable, ['removed', 'render-failed', 'failed']);
    // The script keeps no list of its own, which could drift from the verdicts it filters.
    assert.match(html, /const REVIEW = new Set\(data\.reviewable\);/);
  });
});
