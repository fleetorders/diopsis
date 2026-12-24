---
"diopsis": minor
---

The widths of a story now share one page load. The story loads at its narrowest width and the
page is resized for each wider capture. On Storybooks of public component libraries, verifying
an unchanged build at two or three widths took about a quarter less CPU: more where stories
render quickly, less where they spend their time waiting.
Verdicts are unchanged: a capture taken from a shared load counts only when it is its baseline
pixel for pixel, and anything else is loaded fresh and compared as before. `shareLoads: false`
loads every capture fresh. In `summary.json`, a capture taken from a shared load has
`timing.load` `0`, and `timing.discarded` is the time of a shared load that was not used.
