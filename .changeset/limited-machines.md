---
"diopsis": minor
---

Runs cost less CPU, which matters most on small machines and CI runners. The browser keeps the
Storybook build for the whole run instead of fetching it for every capture, and a screenshot
whose bytes equal its baseline's is unchanged without the pixel comparison. A changed capture
is retaken in the same browser instead of restarting it; the run still fails on it. Because
the Diopsis reporter now decides that failure, `run` refuses a Playwright `--reporter` passed
after `--`, which would replace it. Diopsis now needs `@playwright/test` 1.52 or later, the first
version that hands a reporter each result's own annotations; `run` refuses an older one.

The default worker count is now one per CPU the run may use, within its memory, read from
container limits rather than the host's CPU count; the run header and `doctor` say how many
and why. A `workers` percentage is taken of those CPUs too.

`summary.json` gives every photographed capture a `timing` field: where its time went, phase
by phase.
