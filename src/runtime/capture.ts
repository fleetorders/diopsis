import type { ElementHandle, Locator, Page, Request } from '@playwright/test';
import type { RawA11yViolation } from '../accessibility.ts';
import type { StabilizeOptions } from '../config.ts';
import type { Box, MeasuredElement, PageGeometry } from '../layout.ts';
import type { InteractionState } from '../matrix.ts';

/** Storybook 7+ renders into `#storybook-root`; v6 used `#root`. */
export const RENDER_ROOTS = ['#storybook-root', '#root'] as const;

/** Markers that mean "this page is still loading" — waited out before capture. */
export const LOADING_SELECTORS = [
  '[aria-busy="true"]',
  '[data-diopsis-loading]',
  '[role="progressbar"]',
] as const;

/**
 * `{base}/iframe.html?viewMode=story&id={storyId}` — the preview, without the manager UI.
 * Globals, when a mode sets them, ride the URL as `&globals={key}:{value};…`, each key and
 * value percent-encoded and the pairs joined with `;` — the format the preview reads.
 */
export function storyUrlFor(
  baseUrl: string,
  storyId: string,
  globals?: Record<string, string>,
): string {
  const pairs = Object.entries(globals ?? {}).map(
    ([key, value]) => `${encodeURIComponent(key)}:${encodeURIComponent(value)}`,
  );
  return (
    `${baseUrl.replace(/\/$/, '')}/iframe.html?viewMode=story&id=${encodeURIComponent(storyId)}` +
    (pairs.length > 0 ? `&globals=${pairs.join(';')}` : '')
  );
}

export class StoryRenderError extends Error {
  detail: string;

  constructor(message: string, detail: string) {
    // The detail is the story's own error; it goes into the message because the message is
    // what reaches the summary and the terminal — a separate field never left this process.
    super(detail ? `${message}: ${detail}` : message);
    this.name = 'StoryRenderError';
    this.detail = detail;
  }
}

/**
 * Everything that must be in place *before* the story navigates.
 *
 * The clock is fixed rather than masked: a mask hides content from review and still fails the
 * diff when its bounding box moves, so time is made deterministic instead (docs/decisions.md, D-046).
 * `page.clock` is a property, not a method.
 */
export async function preparePage(page: Page, options: StabilizeOptions): Promise<void> {
  if (options.freezeClock) {
    await page.clock.setFixedTime(new Date(options.freezeClock));
  }
  if (options.disableAnimations) {
    // Playwright's own `animations: 'disabled'` covers the capture itself; this additionally
    // keeps scroll anchoring and caret blink from moving between the wait and the shutter.
    await page.addStyleTag({
      content: `
        *, *::before, *::after {
          transition-delay: 0s !important;
          transition-duration: 0s !important;
          animation-delay: -0.0001s !important;
          animation-duration: 0s !important;
          animation-iteration-count: 1 !important;
          caret-color: transparent !important;
          scroll-behavior: auto !important;
        }
      `,
    }).catch(() => {
      // No document yet on a blank page; the same style is re-applied after navigation.
    });
  }
}

/**
 * How idleness is decided.
 *
 * Playwright's own `networkidle` waits for 500 ms of silence on every navigation, which on a
 * build served from the local disk is most of what a capture costs. The 500 ms exists to catch a
 * request that starts late — typically a fetch behind a short timer. So the page is watched
 * directly instead: requests in flight are counted, and so are timers of up to
 * `TIMER_HORIZON_MS` that page code has scheduled, because each of those may be about to start
 * one. Idle means neither is pending and nothing changed for `NETWORK_QUIET_MS`. A timer
 * scheduled from inside another timer's callback is not counted, so a ticking widget cannot hold
 * the wait open until the deadline. A timer scheduled outside any timer callback still is — a
 * framework's scheduler runs its effects from a microtask or a message port, where the depth
 * guard cannot tell a re-arming tick from a fresh one — so re-arming that way is bounded by the
 * network instead: once no request has been in flight or settled for `TIMER_HORIZON_MS`
 * continuously, a pending timer whose callback source has already been scheduled before no
 * longer holds the wait. A callback scheduled for the first time still does, whenever it was
 * scheduled — a reveal or debounce set late in the quiet is a change the capture must show.
 */
export const NETWORK_QUIET_MS = 50;
export const TIMER_HORIZON_MS = 500;

/** Installed before any page script runs; counts the short timers page code has pending. */
function timerProbe(horizon: number): void {
  const w = window as unknown as Record<string, unknown>;
  if (w['__diopsisTimers']) return;
  // Pending counted timers, each with its callback's source: a source scheduled more than
  // once is a loop re-arming itself, however it gets back to setTimeout.
  const pending = new Map<unknown, string>();
  const scheduled = new Map<string, number>();
  let depth = 0;
  let lastFired = performance.now();
  let lastFreshFired = lastFired;
  const set = window.setTimeout.bind(window);
  const clear = window.clearTimeout.bind(window);
  const patched = function (handler: unknown, delay?: number, ...args: unknown[]): unknown {
    if (typeof handler !== 'function') return set(handler as string, delay);
    const track = depth === 0 && (Number(delay) || 0) <= horizon;
    let id: unknown;
    const run = function (this: unknown): unknown {
      const source = pending.get(id);
      pending.delete(id);
      // Only a counted timer can be about to start a request the wait cares about; letting a
      // re-arming one refresh this would keep an animation-paced loop busy until the deadline.
      if (track) lastFired = performance.now();
      if (source !== undefined && (scheduled.get(source) ?? 0) < 2) lastFreshFired = lastFired;
      depth += 1;
      try {
        return (handler as (...a: unknown[]) => unknown).apply(this, args);
      } finally {
        depth -= 1;
      }
    };
    id = set(run, delay);
    if (track) {
      const source = String(handler);
      scheduled.set(source, (scheduled.get(source) ?? 0) + 1);
      pending.set(id, source);
    }
    return id;
  };
  window.setTimeout = patched as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) => {
    pending.delete(id);
    clear(id);
  }) as typeof window.clearTimeout;
  w['__diopsisTimers'] = () => {
    let fresh = 0;
    for (const source of pending.values()) if ((scheduled.get(source) ?? 0) < 2) fresh += 1;
    const now = performance.now();
    return { pending: pending.size, fresh, sinceFired: now - lastFired, sinceFresh: now - lastFreshFired };
  };
}

export interface RequestTracker {
  /** Resolves once no request is in flight and none has started or ended for `quietMs`. */
  idle(quietMs: number, timeout: number): Promise<void>;
  dispose(): void;
}

/** Pages that already carry the timer probe; an init script added twice runs twice. */
const probed = new WeakSet<Page>();

/** Count the page's requests and short timers from before navigation, so none are missed. */
export async function trackRequests(page: Page): Promise<RequestTracker> {
  if (!probed.has(page)) {
    await page.addInitScript(timerProbe, TIMER_HORIZON_MS);
    probed.add(page);
  }
  // Requests are held by identity. One that began before this tracker listened still reports
  // its end here, on a page that keeps its document across a resize, and that end must not be
  // taken for the end of a request that is counted.
  const pending = new Set<Request>();
  let lastChange = Date.now();
  const started = (request: Request): void => {
    pending.add(request);
    lastChange = Date.now();
  };
  const settled = (request: Request): void => {
    pending.delete(request);
    lastChange = Date.now();
  };
  page.on('request', started);
  page.on('requestfinished', settled);
  page.on('requestfailed', settled);
  return {
    idle: async (quietMs, timeout) => {
      const giveUp = Date.now() + timeout;
      while (Date.now() < giveUp) {
        if (pending.size === 0 && Date.now() - lastChange >= quietMs) {
          const timers = await page
            .evaluate(() => {
              const probe = (window as unknown as Record<string, unknown>)['__diopsisTimers'];
              return typeof probe === 'function'
                ? (probe as () => Record<'pending' | 'fresh' | 'sinceFired' | 'sinceFresh', number>)()
                : { pending: 0, fresh: 0, sinceFired: Infinity, sinceFresh: Infinity };
            })
            .catch(() => ({ pending: 0, fresh: 0, sinceFired: Infinity, sinceFresh: Infinity }));
          // A whole horizon of network quiet with only re-armed timers pending is a loop the
          // depth guard cannot see (a framework schedules outside any timer callback), and
          // it no longer holds the wait; a timer scheduled for the first time still does.
          const quietHorizon = Date.now() - lastChange >= TIMER_HORIZON_MS;
          const holding = quietHorizon ? timers.fresh : timers.pending;
          // A timer that just fired may have started a request the page has not reported yet.
          const sinceFired = quietHorizon ? timers.sinceFresh : timers.sinceFired;
          if (holding === 0 && sinceFired >= quietMs && pending.size === 0) {
            return;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    dispose: () => {
      page.off('request', started);
      page.off('requestfinished', settled);
      page.off('requestfailed', settled);
    },
  };
}

function deadline(timeout: number): { left(): number } {
  const start = Date.now();
  return { left: () => Math.max(0, timeout - (Date.now() - start)) };
}

/**
 * Render phases that mean the story, its play function included when it has one, is done.
 * Storybook 10 ends every render in `finished`, earlier versions in `completed`; `played` is
 * not final, because the story's cleanup hooks still run after it.
 */
const PLAY_DONE_PHASES = ['completed', 'finished', 'errored', 'aborted'] as const;

/**
 * Installed before any page script runs. Storybook assigns its event channel to a global, so a
 * property trap sees the channel the moment it exists and subscribes before the story renders.
 * A failed play function is reported as an event rather than a phase in current Storybook: the
 * `storyFinished` status is `error`. That status is also `error` when an addon report failed —
 * an accessibility check, say — which is not a broken story, so a finish explained by a failed
 * report is not counted.
 */
function playProbe(): void {
  const w = window as unknown as Record<string, unknown>;
  if (Object.getOwnPropertyDescriptor(w, '__STORYBOOK_ADDONS_CHANNEL__')) return;
  const state: { failed: boolean; detail: string } = { failed: false, detail: '' };
  w['__diopsisPlay'] = state;
  const fail = (detail: unknown): void => {
    state.failed = true;
    if (!state.detail && detail) state.detail = String(detail);
  };
  const messageOf = (value: unknown): string => {
    const first = Array.isArray(value) ? value[0] : value;
    if (first && typeof first === 'object' && 'message' in first) {
      return String((first as { message: unknown }).message);
    }
    return first === undefined ? '' : String(first);
  };
  let channel: unknown;
  Object.defineProperty(w, '__STORYBOOK_ADDONS_CHANNEL__', {
    configurable: true,
    get: () => channel,
    set: (next: unknown) => {
      channel = next;
      const on = (next as { on?: (event: string, fn: (payload: unknown) => void) => void })?.on;
      if (typeof on !== 'function') return;
      const listen = on.bind(next);
      listen('playFunctionThrewException', (error) => fail(messageOf(error)));
      listen('unhandledErrorsWhilePlaying', (errors) => fail(messageOf(errors)));
      listen('storyFinished', (payload) => {
        const finished = payload as { status?: string; reporters?: Array<{ status?: string }> };
        const reportFailed = (finished?.reporters ?? []).some((r) => r?.status === 'failed');
        if (finished?.status === 'error' && !reportFailed) fail('');
      });
    },
  });
}

/** Pages that already carry the play probe. */
const playProbed = new WeakSet<Page>();

/** Install the play probe before navigation, once per page. */
export async function probePlay(page: Page): Promise<void> {
  if (playProbed.has(page)) return;
  await page.addInitScript(playProbe);
  playProbed.add(page);
}

/**
 * What a failed play function says on the page, if anything: Storybook's error display names
 * the failure in `#error-message` and `#error-stack`; that text is the detail worth
 * reporting. When neither is showing, the phase itself is all the page knows.
 */
async function playFailureDetail(page: Page): Promise<string> {
  const parts: string[] = [];
  for (const selector of ['#error-message', '#error-stack']) {
    const display = page.locator(selector);
    if (!(await display.isVisible().catch(() => false))) continue;
    const text = (await display.innerText().catch(() => '')).trim();
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n') : 'the story reported an errored render phase';
}

/**
 * Wait until the story is actually painted.
 *
 * "The root exists" is not enough — the root exists while the skeleton is on screen, and a
 * capture taken there is a false baseline that only fails once the mock resolves faster.
 */
export async function stabilize(
  page: Page,
  options: StabilizeOptions,
  requests?: RequestTracker,
): Promise<void> {
  const budget = deadline(options.settleTimeout);

  // The render root must have a laid-out child, not merely be present. A story that throws
  // never gets one: the preview shows its error instead, whenever the throw comes, so the wait
  // ends on either.
  const outcome = await page.waitForFunction(
    (roots: readonly string[]) => {
      const error = document.querySelector<HTMLElement>('#error-message');
      if (error) {
        const { width, height } = error.getBoundingClientRect();
        if (width > 0 && height > 0 && getComputedStyle(error).visibility === 'visible') {
          return { error: error.innerText.trim() };
        }
      }
      for (const selector of roots) {
        const root = document.querySelector(selector);
        if (!root) continue;
        for (const child of Array.from(root.children)) {
          const rect = child.getBoundingClientRect();
          if (rect.width > 0 || rect.height > 0) return { error: null };
        }
      }
      return false;
    },
    RENDER_ROOTS,
    { timeout: budget.left() || 1 },
  );
  const shown = await outcome.jsonValue();
  if (shown && shown.error !== null) {
    throw new StoryRenderError('Story failed to render', shown.error);
  }

  if (options.waitForPlay) {
    // A play function runs after the story has rendered, so every wait above can pass while
    // an interaction is still being applied; a capture taken there photographs it half-done.
    // Storybook's preview exposes the render phase. A preview without one, an older
    // Storybook, skips the wait rather than paying for a phase that will never appear.
    const phaseTracked = await page
      .evaluate(() => {
        const preview = (window as unknown as Record<string, unknown>)['__STORYBOOK_PREVIEW__'] as
          | { currentRender?: { phase?: unknown } }
          | undefined;
        return typeof preview?.currentRender?.phase === 'string';
      })
      .catch(() => false);
    if (phaseTracked) {
      // Still playing at the deadline gives up like the other waits, not a run failure.
      const phase = await page
        .waitForFunction(
          (done: readonly string[]) => {
            const preview = (window as unknown as Record<string, unknown>)[
              '__STORYBOOK_PREVIEW__'
            ] as { currentRender?: { phase?: unknown } } | undefined;
            const phase = preview?.currentRender?.phase;
            return typeof phase === 'string' && done.includes(phase) ? phase : null;
          },
          PLAY_DONE_PHASES,
          { timeout: budget.left() || 1 },
        )
        .then((handle) => handle.jsonValue())
        .catch(() => undefined);
      const reported = await page
        .evaluate(() => (window as unknown as Record<string, unknown>)['__diopsisPlay'] as
          | { failed: boolean; detail: string }
          | undefined)
        .catch(() => undefined);
      if (phase === 'errored' || reported?.failed) {
        const shown = await playFailureDetail(page);
        const detail =
          reported?.detail && shown === 'the story reported an errored render phase'
            ? reported.detail
            : shown;
        throw new StoryRenderError('Story play function failed', detail);
      }
    }
  }

  if (options.waitForNetworkIdle) {
    // A story holding a long-poll open should slow a run, not fail it: both waits give up at
    // the deadline instead of throwing.
    if (requests) {
      await requests.idle(NETWORK_QUIET_MS, budget.left());
    } else {
      await page.waitForLoadState('networkidle', { timeout: budget.left() || 1 }).catch(() => undefined);
    }
  }

  if (options.waitForLoadingStates) {
    const selector = LOADING_SELECTORS.join(', ');
    await page
      .waitForFunction(
        (sel: string) =>
          Array.from(document.querySelectorAll(sel)).every((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width === 0 && rect.height === 0;
          }),
        selector,
        { timeout: budget.left() || 1 },
      )
      .catch(() => {
        // A permanently-busy widget is a story-authoring matter, not a run failure.
      });
  }

  if (options.waitForFonts) {
    await page.evaluate(() => document.fonts.ready.then(() => undefined)).catch(() => undefined);
  }

  if (options.waitForImages) {
    await page
      .waitForFunction(
        () =>
          Array.from(document.images).every((img) => img.complete && img.naturalWidth > 0),
        undefined,
        { timeout: budget.left() || 1 },
      )
      .catch(() => undefined);
  }

  // One more frame, so anything scheduled by the waits above has painted.
  await nextPaint(page);
}

/**
 * Two animation frames: enough for anything the page just scheduled — the last wait of a
 * capture, or a state the browser is still applying — to reach the screen.
 */
async function nextPaint(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

/** Padding, in CSS pixels, added around a component's union box before clipping. */
export const COMPONENT_PADDING = 8;

/** The descendant walk stops here, so clipping cannot become a scan of a pathological page. */
const MAX_WALKED_ELEMENTS = 5000;

/**
 * Line boxes kept per element's own text: enough to follow a paragraph round a float, few
 * enough that a long one stays a short list; past it, consecutive lines fold into bands.
 */
const MAX_TEXT_BOXES = 32;

/** A clip rectangle in document coordinates, whole CSS pixels. */
export interface ComponentClip {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The box a component-scoped capture photographs: the union of the render root's children
 * that have a non-zero box, together with their descendants' — a child whose contents
 * overflow it, an absolutely positioned popover say, must not be cut short — padded on every
 * side and rounded outward to whole pixels. Undefined when nothing has a box, which is the
 * caller's signal to fall back to the page capture.
 *
 * Boxes are read in document coordinates, scroll offsets added, because a clip is applied to
 * a full-page screenshot: the coordinate system is the page, not the viewport.
 */
export async function componentClip(page: Page): Promise<ComponentClip | undefined> {
  return page.evaluate(
    ({ roots, padding, limit }: { roots: readonly string[]; padding: number; limit: number }) => {
      let root: Element | null = null;
      for (const selector of roots) {
        root = document.querySelector(selector);
        if (root) break;
      }
      if (!root) return undefined;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let any = false;
      let walked = 0;
      // A zero box contributes nothing to a union, and a display:none subtree reports zeros
      // at the origin — including it would drag the box to the page's corner.
      const include = (element: Element): boolean => {
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) return false;
        const x1 = rect.left + window.scrollX;
        const y1 = rect.top + window.scrollY;
        const x2 = x1 + rect.width;
        const y2 = y1 + rect.height;
        minX = Math.min(minX, x1);
        minY = Math.min(minY, y1);
        maxX = Math.max(maxX, x2);
        maxY = Math.max(maxY, y2);
        any = true;
        return true;
      };

      for (const child of Array.from(root.children)) {
        if (walked >= limit) break;
        if (!include(child)) continue;
        const stack: Element[] = [child];
        while (stack.length > 0 && walked < limit) {
          const element = stack.pop();
          if (!element) break;
          walked += 1;
          for (const descendant of Array.from(element.children)) {
            include(descendant);
            stack.push(descendant);
          }
        }
      }
      if (!any) return undefined;

      const x = Math.max(0, Math.floor(minX - padding));
      const y = Math.max(0, Math.floor(minY - padding));
      return {
        x,
        y,
        width: Math.ceil(maxX + padding) - x,
        height: Math.ceil(maxY + padding) - y,
      };
    },
    { roots: RENDER_ROOTS, padding: COMPONENT_PADDING, limit: MAX_WALKED_ELEMENTS },
  );
}

/** The layout audit's page-side walk: what it collected, and the page's own geometry. */
export interface LayoutMeasurement {
  elements: MeasuredElement[];
  page: PageGeometry;
  /** The walk stopped at its element limit with subtree left unvisited. */
  truncated?: true;
}

/**
 * Walk the story's render root and report where its content sits, as plain data for
 * `analyzeLayout` (docs/decisions.md, D-054).
 *
 * The walk collects only what a layout finding can be about: elements with text of their
 * own, controls, media, and boxes that hide more content than they show. It reads and
 * never writes, which is also why it can run after the screenshot without touching the
 * pixels the comparison just judged. Nothing is decided here — thresholds and pair rules
 * live in the pure module, so the same measurements always yield the same findings.
 *
 * Ancestors are recorded as indices into the returned list, collected ancestors only, so
 * the analysis can tell a child inside its parent from two elements colliding; beside them
 * each element carries the chain that can actually clip it — its containing-block chain —
 * because overflow cuts only along that chain. The `data-diopsis-overlap` marking is read
 * here because it is a property of the tree, not of the boxes.
 *
 * `maskElements` names the regions the run hides from review, already resolved to elements
 * by Playwright's own selector engine — the same regions the screenshots mask, matched the
 * same way, `css=` prefixes and shadow-crossing selectors included. An element inside one
 * is collected like any other, but marked, so the analysis can keep its identifiers out of
 * the findings the mask exists to protect; matching is identity along the composed chain,
 * never a re-parse of the selector string the page's CSS engine would reject.
 */
export async function measureLayout(
  page: Page,
  /** The masked regions, resolved to elements by Playwright's own selector engine. */
  masks: readonly ElementHandle[] = [],
): Promise<LayoutMeasurement> {
  return page.evaluate(
    ({
      roots,
      limit,
      textBoxLimit,
      maskElements,
    }: {
      roots: readonly string[];
      limit: number;
      textBoxLimit: number;
      maskElements: readonly unknown[];
    }) => {
      // Element handles cross into the page as the elements they hold.
      const masked = maskElements as Element[];
      const MEDIA_TAGS = new Set(['img', 'video', 'canvas', 'svg', 'picture', 'iframe']);
      const CONTROL_TAGS = new Set([
        'button', 'a', 'input', 'select', 'textarea', 'label', 'summary',
      ]);
      const selectorOf = (element: Element): string => {
        let selector = element.tagName.toLowerCase();
        if (element.id) {
          selector += '#' + element.id;
        } else if (element.classList.length > 0) {
          selector += '.' + Array.from(element.classList).slice(0, 2).join('.');
        }
        return selector.length > 60 ? selector.slice(0, 60) : selector;
      };
      // Where an element's own words sit: one box per line fragment of each text node, so a
      // paragraph wrapping round a float, or a heading whose block runs on past its words,
      // is judged by its text and not by its whole box. Text that a slot has taken renders
      // at the slot, so it is measured there — with the ancestry it renders under — and
      // skipped at the DOM parent that owns the node; a slot with nothing assigned measures
      // its own fallback instead. A long paragraph is folded into consecutive bands to stay
      // a bounded list; bands still follow the lines they hold.
      const textOf = (element: Element): Box[] | undefined => {
        const boxes: Box[] = [];
        let nodes: Node[];
        if (element.tagName === 'SLOT') {
          const assigned = (element as HTMLSlotElement).assignedNodes();
          nodes = assigned.length > 0 ? assigned : Array.from(element.childNodes);
        } else {
          nodes = Array.from(element.childNodes).filter(
            (node) => !(node instanceof Text && node.assignedSlot !== null),
          );
        }
        const collect = (node: Node): void => {
          if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) return;
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const fragment of Array.from(range.getClientRects())) {
            const x = Math.round(fragment.left);
            const y = Math.round(fragment.top);
            const width = Math.round(fragment.right) - x;
            const height = Math.round(fragment.bottom) - y;
            if (width > 0 && height > 0) boxes.push({ x, y, width, height });
          }
        };
        for (const node of nodes) collect(node);
        if (boxes.length === 0) return undefined;
        if (boxes.length <= textBoxLimit) return boxes;
        const per = Math.ceil(boxes.length / textBoxLimit);
        const bands: Box[] = [];
        for (let start = 0; start < boxes.length; start += per) {
          const group = boxes.slice(start, start + per);
          const left = Math.min(...group.map((box) => box.x));
          const top = Math.min(...group.map((box) => box.y));
          const right = Math.max(...group.map((box) => box.x + box.width));
          const bottom = Math.max(...group.map((box) => box.y + box.height));
          bands.push({ x: left, y: top, width: right - left, height: bottom - top });
        }
        return bands;
      };
      // The boxes an inline-level element occupies, one per line it spans: its bounding
      // rectangle is the hull of them and reaches across the space between its lines, where
      // a sibling sits without anything overlapping. Only inline rendering makes a box of
      // several fragments; everything else has one, which is the box already recorded.
      const fragmentsOf = (element: Element, style: CSSStyleDeclaration): Box[] | undefined => {
        if (!style.display.startsWith('inline')) return undefined;
        const boxes: Box[] = [];
        for (const fragment of Array.from(element.getClientRects())) {
          const x = Math.round(fragment.left);
          const y = Math.round(fragment.top);
          const width = Math.round(fragment.right) - x;
          const height = Math.round(fragment.bottom) - y;
          if (width > 0 && height > 0) boxes.push({ x, y, width, height });
        }
        return boxes.length > 0 ? boxes : undefined;
      };
      // Screen-reader-only text is hidden from sight on purpose, and so is everything else
      // inside such a box: a box 1 px or less on an axis that clips that axis shows nothing
      // it holds — the visually-hidden pattern every design system ships — and a legacy
      // `clip` rectangle on a positioned element exists for that pattern alone. `clip-path`
      // is not read: a rounded or angled crop of a card is a common design whose content
      // still shows.
      const visuallyHidden = (rect: DOMRect, style: CSSStyleDeclaration): boolean =>
        (rect.width <= 1 && style.overflowX !== 'visible') ||
        (rect.height <= 1 && style.overflowY !== 'visible') ||
        (style.clip !== 'auto' && style.clip !== '' &&
          (style.position === 'absolute' || style.position === 'fixed'));
      // What an element's box cuts off of its content: `crop` for every axis whose overflow
      // is not visible — hidden and clipped content, and content a scroll away, all show only
      // inside the box — and `clip` for what it hides outright, which only `hidden` and
      // `clip` do; a scroll container's overflow is reachable, so it is never cut-off text.
      // `crop` is read from the style; `clip` is decided after the walk, from the scroll
      // sizes read here and from how far the content the walk collected reaches past the
      // edges the scroll sizes never see — the scroll sizes reach only the edge the
      // container scrolls towards, the right one left-to-right and the left one
      // right-to-left, so the geometric pass covers the others.
      // The walk itself is the scan: it reaches through shadow roots and stops only at its
      // own limit, where the analysis says the audit was incomplete, so no clipping can
      // escape notice by sitting past a separate scan's cap or behind a shadow boundary.
      // One entry per collected element, index-aligned; undefined for elements that crop
      // nothing.
      const clipFacts: Array<
        | {
            hidX: boolean;
            hidY: boolean;
            scrollX: number;
            scrollY: number;
            ellipsis: boolean;
            lineClamp: boolean;
          }
        | undefined
      > = [];
      const cropOf = (
        element: Element,
        style: CSSStyleDeclaration,
      ): {
        crop: { x: boolean; y: boolean };
        facts: {
          hidX: boolean;
          hidY: boolean;
          scrollX: number;
          scrollY: number;
          ellipsis: boolean;
          lineClamp: boolean;
        };
      } | undefined => {
        const cropX = style.overflowX !== 'visible';
        const cropY = style.overflowY !== 'visible';
        if (!cropX && !cropY) return undefined;
        return {
          crop: { x: cropX, y: cropY },
          facts: {
            // Overflow that hides outright cuts on BOTH edges of its axis; `auto` and
            // `scroll` keep the far edge a scroll away — which edge is far is the
            // direction's to say, so both are measured and the scroll size says which
            // one was reachable.
            hidX: style.overflowX === 'hidden' || style.overflowX === 'clip',
            hidY: style.overflowY === 'hidden' || style.overflowY === 'clip',
            scrollX: Math.max(0, element.scrollWidth - element.clientWidth),
            scrollY: Math.max(0, element.scrollHeight - element.clientHeight),
            ellipsis: style.textOverflow.includes('ellipsis'),
            lineClamp: (style as unknown as Record<string, string>).webkitLineClamp !== 'none',
          },
        };
      };

      // An element's ancestors the way it renders them: up the light DOM, through a slot to
      // the wrapper around it in the shadow tree, and through a shadow root to its host —
      // `closest` stops at each boundary, and both the intended-overlap marking and the
      // run's masks are properties of that rendered chain.
      const composedAncestors = (element: Element): Element[] => {
        const found: Element[] = [];
        const seen = new Set<Node>();
        const climb = [element];
        while (climb.length > 0) {
          const node = climb.pop()!;
          if (seen.has(node)) continue;
          seen.add(node);
          if (node instanceof Element) {
            found.push(node);
            if (node.assignedSlot) climb.push(node.assignedSlot);
          }
          if (node.parentElement) climb.push(node.parentElement);
          else if (node.parentNode instanceof ShadowRoot) climb.push(node.parentNode.host);
        }
        return found;
      };
      // The intended-overlap marking, read across shadow boundaries the same way: a marking
      // on the host — or further up its light DOM, or on the wrapper around a slot —
      // governs the content that renders under it.
      const marked = (element: Element): boolean =>
        composedAncestors(element).some((ancestor) =>
          ancestor.hasAttribute('data-diopsis-overlap'),
        );
      // Whether the element renders inside a region the run masks: its identifiers may not
      // travel with a finding, so the element is collected masked and the analysis keeps
      // its selector out of everything it records.
      const insideMask =
        masked.length > 0
          ? (element: Element): boolean =>
              composedAncestors(element).some((ancestor) => masked.includes(ancestor))
          : undefined;

      // Whether an element takes over the placement of a fixed-position descendant: a
      // transform, a perspective or a filter — announced ahead of time by `will-change`, or
      // the newer individual transform properties — or one of the containing forms of
      // `contain`. Such an element is the containing block a `position: fixed` descendant is
      // placed by, and its overflow clips that descendant like anyone else's; without one
      // between it and the viewport, a fixed element paints where the viewport puts it,
      // outside every ancestor's overflow, and the walk marks it `fixed` so the analysis
      // treats only its own box as its cropper.
      const holdsFixed = (style: CSSStyleDeclaration): boolean => {
        const s = style as unknown as Record<string, string>;
        return (
          style.transform !== 'none' ||
          style.perspective !== 'none' ||
          style.filter !== 'none' ||
          (s.backdropFilter ?? 'none') !== 'none' ||
          (s.translate ?? 'none') !== 'none' ||
          (s.rotate ?? 'none') !== 'none' ||
          (s.scale ?? 'none') !== 'none' ||
          /transform|perspective|filter/.test(style.willChange) ||
          /paint|layout|strict|content/.test(style.contain)
        );
      };

      // The page's own geometry, read before the walk so a plain container can be judged
      // against the edge the page scrolls towards as it is collected.
      const layoutViewport = document.documentElement.clientWidth;
      const rtl =
        getComputedStyle(document.scrollingElement ?? document.documentElement).direction === 'rtl';
      // Whether the viewport itself cuts the sideways edge instead of scrolling to it: the
      // root's own `overflow-x`, or the body's once the root leaves its own visible — the
      // pair that decides how the viewport scrolls.
      const rootStyle = getComputedStyle(document.documentElement);
      const bodyStyle = document.body ? getComputedStyle(document.body) : null;
      const viewportClipsX =
        rootStyle.overflowX !== 'visible' ||
        (bodyStyle !== null &&
          rootStyle.overflowX === 'visible' &&
          bodyStyle.overflowX !== 'visible');

      const elements: MeasuredElement[] = [];
      let walked = 0;
      // An explicit stack, not recursion: the walk is bounded in element count, and a deep
      // chain must not be able to trade that bound for a call-stack overflow. Each entry
      // carries what its element inherited: the collected DOM ancestors, the collected
      // containing-block chain that can clip it, the chain an absolutely positioned child
      // would inherit (from the nearest ancestor that places it), and whether a fixed
      // position has been taken over by an ancestor.
      const stack: Array<{
        element: Element;
        collectedAncestors: number[];
        inheritedClippers: number[];
        absContainer: number[] | null;
        fixedHeld: boolean;
      }> = [];
      // The first render root that matches, never several: Storybook nests `#root` inside
      // `#storybook-root`, and walking both would measure the same subtree twice — every
      // element its own overlap. `componentClip` picks its root the same way.
      let rootElement: Element | null = null;
      for (const selector of roots) {
        rootElement = document.querySelector(selector);
        if (rootElement) break;
      }
      if (rootElement)
        stack.push({
          element: rootElement,
          collectedAncestors: [],
          inheritedClippers: [],
          absContainer: null,
          fixedHeld: false,
        });
      while (stack.length > 0 && walked < limit) {
        const {
          element,
          collectedAncestors,
          inheritedClippers,
          absContainer,
          fixedHeld,
        } = stack.pop()!;
        walked += 1;
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        // Nothing below a visually hidden box is seen, so nothing below it is collected. Nor
        // is anything below a fully transparent one: unlike `visibility`, which a child can
        // set back, opacity multiplies down the tree, so a caption inside a wrapper waiting
        // to fade in on hover is as unseen as the wrapper.
        if (visuallyHidden(rect, style) || style.opacity === '0') continue;
        const position = style.position;
        // Overflow cuts a descendant only along its containing-block chain. An element
        // placed by its containing block — absolutely positioned, or a fixed one an
        // ancestor took over — escapes the overflow of every DOM ancestor between the two:
        // the chain that clips it starts at the nearest ancestor that places it. An
        // ordinarily placed element is cut by its DOM chain, and a fixed one the viewport
        // places is cut by nothing but itself.
        const viewportPlaced = position === 'fixed' && !fixedHeld;
        const myClippers = viewportPlaced
          ? []
          : position === 'absolute' || position === 'fixed'
            ? (absContainer ?? [])
            : inheritedClippers;
        let ancestorsForChildren = collectedAncestors;
        let clippersForChildren = inheritedClippers;
        let absForChildren = absContainer;
        let collectedIndex: number | undefined;
        if (rect.width > 0 && rect.height > 0) {
          const visible = style.visibility !== 'hidden' && style.display !== 'none';
          const tag = element.tagName.toLowerCase();
          const text = MEDIA_TAGS.has(tag) ? undefined : textOf(element);
          const kind = MEDIA_TAGS.has(tag)
            ? ('media' as const)
            : CONTROL_TAGS.has(tag)
              ? ('control' as const)
              : text
                ? ('text' as const)
                : ('container' as const);
          const cropped = cropOf(element, style);
          // A plain container is collected only when it cuts content off — or when its own
          // box reaches past the edge the page scrolls towards. The page scrolls sideways
          // because something is that wide, and on a page of nested wrappers the wide thing
          // is usually a container that hides nothing: uncollected, the page would scroll
          // while every collected element sat inside the viewport, and the audit would
          // report nothing at all.
          const x = Math.round(rect.left);
          const y = Math.round(rect.top);
          const width = Math.round(rect.right) - x;
          const pastEdge = rtl ? x < -1 : x + width > layoutViewport + 1;
          if (visible && (kind !== 'container' || cropped !== undefined || pastEdge)) {
            const index = elements.length;
            const fragments = fragmentsOf(element, style);
            elements.push({
              selector: selectorOf(element),
              kind,
              box: { x, y, width, height: Math.round(rect.bottom) - y },
              ancestors: collectedAncestors,
              clippers: myClippers,
              ...(text ? { text } : {}),
              ...(fragments ? { fragments } : {}),
              ...(cropped ? { crop: cropped.crop } : {}),
              ...(viewportPlaced ? { fixed: true as const } : {}),
              ...(marked(element) ? { intended: true as const } : {}),
              ...(insideMask && insideMask(element) ? { masked: true as const } : {}),
            });
            clipFacts.push(cropped?.facts);
            collectedIndex = index;
            ancestorsForChildren = [...collectedAncestors, index];
            clippersForChildren = [...myClippers, index];
          }
        } else if (style.display === 'contents') {
          // An element with `display: contents` generates no box: its children render as if
          // children of its parent — and so does its own text, under the ancestry that
          // renders it. The text is still content a finding can be about, so it is collected
          // against the union of its words while its children inherit nothing from it: not
          // its ancestry, not its clip chain — they are placed as its siblings are.
          const tag = element.tagName.toLowerCase();
          const text = MEDIA_TAGS.has(tag) ? undefined : textOf(element);
          if (text && style.visibility !== 'hidden') {
            const index = elements.length;
            const left = Math.min(...text.map((box) => box.x));
            const top = Math.min(...text.map((box) => box.y));
            const right = Math.max(...text.map((box) => box.x + box.width));
            const bottom = Math.max(...text.map((box) => box.y + box.height));
            elements.push({
              selector: selectorOf(element),
              kind: MEDIA_TAGS.has(tag)
                ? ('media' as const)
                : CONTROL_TAGS.has(tag)
                  ? ('control' as const)
                  : ('text' as const),
              box: { x: left, y: top, width: right - left, height: bottom - top },
              ancestors: collectedAncestors,
              clippers: myClippers,
              text,
              ...(marked(element) ? { intended: true as const } : {}),
              ...(insideMask && insideMask(element) ? { masked: true as const } : {}),
            });
            clipFacts.push(undefined);
            collectedIndex = index;
          }
        }
        // An element that establishes a containing block for positioned descendants — any
        // position besides static, or a transform-like property — hands them its own clip
        // chain; a `display: contents` element generates no box to place anyone. Every
        // child it places, positioned or not, is clipped along the chain that reaches it
        // through the element — never along the DOM chain that placed the element itself:
        // an uncollected positioned wrapper must not hand a frame's scissors to content
        // the frame does not place.
        if (style.display !== 'contents' && (position !== 'static' || holdsFixed(style))) {
          absForChildren =
            collectedIndex === undefined ? myClippers : [...myClippers, collectedIndex];
          clippersForChildren = absForChildren;
        }
        // Light-DOM children first, then an open shadow root's — its content is laid out and
        // painted like any other, and the host is its ancestor for the pairing rules. A
        // closed root is unreachable by design: nothing can measure it. A slot's list is its
        // assigned elements: slotted content renders where the slot sits, inside the wrapper
        // that surrounds it in the shadow tree, so it is walked from there — its visibility,
        // clipping and marking read from the tree it renders in — and a child assigned to a
        // slot is left out of the host's own list, which would otherwise measure it beside
        // the wrapper that hides it. A slot with nothing assigned shows its fallback, its
        // own children. Reversed so children are visited in document order out of the stack.
        const assigned =
          element.tagName === 'SLOT' ? (element as HTMLSlotElement).assignedElements() : [];
        const young = [
          ...(assigned.length > 0 ? assigned : Array.from(element.children)),
          ...(element.shadowRoot ? Array.from(element.shadowRoot.children) : []),
        ].reverse();
        for (const child of young) {
          if (child.assignedSlot !== null && child.parentElement === element) continue;
          stack.push({
            element: child,
            collectedAncestors: ancestorsForChildren,
            inheritedClippers: clippersForChildren,
            absContainer: absForChildren,
            fixedHeld: fixedHeld || holdsFixed(style),
          });
        }
      }

      // What each clipping box hides past the edges its scroll sizes cannot see, decided
      // here from the content the walk itself collected and judged along the chain that
      // actually clips it. Overflow that hides outright cuts both sideways edges, and the
      // scroll sizes reach only the one the container scrolls towards — so a container
      // laid out right-to-left hides content past its right edge unseen by any scroll
      // size, and the geometric pass is what catches it. Deriving it from the walk is
      // what keeps the coverage honest: content behind a shadow boundary or past any
      // separate scan's cap is the walk's to miss, and a walk that misses says so.
      const hiddenPast = elements.map(() => ({ left: 0, right: 0, top: 0 }));
      for (const element of elements) {
        for (const cropper of element.clippers ?? element.ancestors) {
          const facts = clipFacts[cropper];
          const clipping = elements[cropper];
          const past = hiddenPast[cropper];
          if (!facts || !clipping || !past) continue;
          if (facts.hidX) {
            past.left = Math.max(past.left, clipping.box.x - element.box.x);
            past.right = Math.max(
              past.right,
              element.box.x + element.box.width - (clipping.box.x + clipping.box.width),
            );
          }
          if (facts.hidY) {
            past.top = Math.max(past.top, clipping.box.y - element.box.y);
          }
        }
      }
      for (const [index, facts] of clipFacts.entries()) {
        if (!facts) continue;
        const past = hiddenPast[index];
        const element = elements[index];
        if (!past || !element) continue;
        const hiddenX = Math.max(facts.scrollX, past.left, past.right);
        const hiddenY = Math.max(facts.scrollY, past.top);
        const clipsX = facts.hidX && hiddenX > 1;
        const clipsY = facts.hidY && hiddenY > 1;
        if (clipsX || clipsY) {
          element.clip = {
            x: clipsX ? hiddenX : 0,
            y: clipsY ? hiddenY : 0,
            ellipsis: facts.ellipsis,
            lineClamp: facts.lineClamp,
          };
        }
      }

      const scrollWidth = document.scrollingElement
        ? document.scrollingElement.scrollWidth
        : document.documentElement.scrollWidth;
      return {
        elements,
        page: {
          viewportWidth: layoutViewport,
          scrollWidth,
          direction: rtl ? ('rtl' as const) : ('ltr' as const),
          ...(viewportClipsX ? { viewportClipsX: true as const } : {}),
        },
        // A walk that stopped at its limit examined part of the page; the analysis says so
        // rather than letting a clean-looking half stand for the whole.
        ...(stack.length > 0 ? { truncated: true as const } : {}),
      };
    },
    { roots: RENDER_ROOTS, limit: MAX_WALKED_ELEMENTS, textBoxLimit: MAX_TEXT_BOXES, maskElements: masks },
  );
}

/** The first element inside a render root that a state's selector names — it alone, never the manager UI around the root. */
async function stateTarget(page: Page, selector: string): Promise<Locator> {
  for (const root of RENDER_ROOTS) {
    const found = page.locator(root).locator(selector);
    if ((await found.count()) > 0) return found.first();
  }
  // An element without a box is as unusable for a state as a selector naming nothing: both
  // leave the tag pointing at nothing the camera can hold.
  throw new StoryRenderError('State target not found', selector);
}

/**
 * Hold a story's interaction state for the shutter — the pointer and keyboard states a play
 * function cannot still be holding when the screenshot is taken, which is why they are
 * applied after `openStory` rather than scripted into the story.
 *
 * `hover` moves the pointer onto the target; `focus` focuses it after pressing and releasing
 * Shift, because `:focus-visible` follows the browser's focus modality and an element focused
 * from a script shows that styling only once a key has gone down — Shift being the one no
 * story listens for; `active` scrolls the target into view, presses its centre and leaves
 * the button down, since releasing it is what ends `:active` — the release is
 * `releaseState`'s, after the assertion.
 */
export async function applyState(page: Page, state: InteractionState): Promise<void> {
  const target = await stateTarget(page, state.selector);
  if (state.action === 'hover') {
    await target.hover();
  } else if (state.action === 'focus') {
    await page.keyboard.press('Shift');
    await target.focus();
  } else {
    if (!(await target.boundingBox())) {
      throw new StoryRenderError('State target not found', state.selector);
    }
    // `hover` and `focus` scroll to their target; the raw mouse only reaches what is on screen.
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    if (!box) throw new StoryRenderError('State target not found', state.selector);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
  }
  await nextPaint(page);
}

/**
 * Give back what a state held. The page is reused for the captures one worker takes, so a
 * button still down — or a pointer still parked over the element — would leak into the next
 * story's capture: the button goes up and the pointer returns to the corner it started
 * from. Focus and hover need nothing here; the next capture's navigation replaces the
 * document they lived in.
 */
export async function releaseState(page: Page): Promise<void> {
  await page.mouse.up().catch(() => undefined);
  await page.mouse.move(0, 0).catch(() => undefined);
}

/** Nodes kept per rule: enough to find every failing element, few enough to stay compact. */
const MAX_A11Y_NODES = 10;

/** axe names a node by a selector, or a chain of them through shadow roots and frames. */
function targetString(target: unknown): string {
  const parts = Array.isArray(target) ? target : [target];
  return parts.map((part) => (Array.isArray(part) ? part.join(' ') : String(part))).join(' >> ');
}

/** What the page-side audit hands back, before it is trimmed to the review's shape. */
interface RawAxeResult {
  violations: Array<{
    id: string;
    impact: string | null;
    help: string;
    helpUrl: string;
    nodes: Array<{ target: unknown }>;
  }>;
}

/**
 * Audit the story's render root and return the violations a review needs: the rule, its
 * impact, its help text, and where it failed. The library is the tested project's own
 * axe-core (docs/decisions.md, D-041), injected as source because the page is served from a
 * static build with no way to import it; injected here rather than at navigation time
 * because the audit runs after the screenshot, so nothing it does can touch the pixels
 * the comparison just judged (docs/decisions.md, D-042).
 */
export async function auditAccessibility(page: Page, axeSource: string): Promise<RawA11yViolation[]> {
  await page.addScriptTag({ content: axeSource });
  const results = await page.evaluate(() => {
    const axe = (window as unknown as { axe?: { run: (context: string) => Promise<unknown> } }).axe;
    if (!axe) throw new Error('axe-core was not injected');
    return axe.run('#storybook-root, #root');
  });
  const raw = results as RawAxeResult;
  return (raw.violations ?? []).map((violation) => ({
    id: violation.id,
    ...(violation.impact ? { impact: violation.impact } : {}),
    help: violation.help,
    helpUrl: violation.helpUrl,
    targets: violation.nodes.slice(0, MAX_A11Y_NODES).map((node) => targetString(node.target)),
  }));
}

/**
 * Forget everything the previous story left behind.
 *
 * A page is reused across the captures one worker takes, because creating a browser context
 * per capture was a third of a run's time. Reuse is only sound if no story can see another's
 * state, so before each navigation the origin's storage is cleared through the browser itself —
 * local storage, IndexedDB, cache storage, service workers and cookies — and session storage,
 * which lives with the tab rather than the origin, is cleared in the page. In-memory state goes
 * with the document on navigation.
 */
export async function isolate(page: Page): Promise<void> {
  const current = page.url();
  if (!/^https?:/.test(current)) return;
  const origin = new URL(current).origin;
  await page.evaluate(() => {
    try {
      sessionStorage.clear();
    } catch {
      // A document that denies storage access has nothing to clear.
    }
  }).catch(() => undefined);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  await page.context().clearCookies();
}

/**
 * Where an opened story's time went, in whole milliseconds: `load` until the document was
 * parsed — clearing the previous story included — and `settle` for the waits after it.
 */
export interface OpenTiming {
  load: number;
  settle: number;
}

/** How long a resized window is given to report its new size before the waits start anyway. */
export const RESIZE_TIMEOUT_MS = 2000;

/** Navigate to a story and leave the page ready to be photographed. */
export async function openStory(
  page: Page,
  url: string,
  options: StabilizeOptions,
): Promise<OpenTiming> {
  const started = performance.now();
  await isolate(page);
  await preparePage(page, options);
  if (options.waitForPlay) await probePlay(page);
  const requests = options.waitForNetworkIdle ? await trackRequests(page) : undefined;
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const loaded = performance.now();
    // Re-apply, because the pre-navigation style tag does not survive the document swap.
    await preparePage(page, options);
    await stabilize(page, options, requests);
    return {
      load: Math.round(loaded - started),
      settle: Math.round(performance.now() - loaded),
    };
  } finally {
    requests?.dispose();
  }
}

/**
 * Lay an opened story out at another size and leave it ready to be photographed. The page
 * keeps its document, so nothing is loaded and `load` is zero; the resize is counted with
 * the waits (docs/decisions.md, D-053).
 *
 * Requests and timers are watched from before the resize, and the waits begin only once the
 * window has the new size and a frame has passed: a resize event and a media query's change
 * are dispatched ahead of a frame's animation callbacks, so by then every listener the page
 * has for them has run, and what they started — a fetch, a debounced measurement — is
 * waited for as a load's would be.
 */
export async function resizeStory(
  page: Page,
  size: { width: number; height: number },
  options: StabilizeOptions,
): Promise<OpenTiming> {
  const started = performance.now();
  const requests = options.waitForNetworkIdle ? await trackRequests(page) : undefined;
  try {
    await page.setViewportSize(size);
    // A window that never reports the size is photographed as it is; the picture then
    // decides, as it does for every shared load.
    await page
      .waitForFunction((width: number) => window.innerWidth === width, size.width, {
        timeout: Math.min(options.settleTimeout, RESIZE_TIMEOUT_MS),
      })
      .catch(() => undefined);
    await nextPaint(page);
    await stabilize(page, options, requests);
    return { load: 0, settle: Math.round(performance.now() - started) };
  } finally {
    requests?.dispose();
  }
}

/**
 * The screenshot options a comparison would take, without the comparison's own limits — the
 * one place both shutters read from, so a byte-for-byte check photographs exactly what the
 * comparator would have.
 */
export function shutterOptions<T extends Record<string, unknown>>(
  options: T,
): Omit<T, 'threshold' | 'maxDiffPixelRatio' | 'maxDiffPixels'> {
  const { threshold: _threshold, maxDiffPixelRatio: _ratio, maxDiffPixels: _pixels, ...shutter } =
    options;
  return shutter;
}
