---
"diopsis": minor
---

The widths of a story now share one page load. The story loads at its narrowest width and the
page is resized for each wider capture. On Storybooks of public component libraries, verifying
an unchanged build at two or three widths took about a quarter less CPU: more where stories
render quickly, less where they spend their time waiting. A capture taken from a shared load
counts only when no pixel of it differs from its baseline by more than `compare.threshold`: the
allowance for a number of differing pixels never applies to it, and anything else is loaded
fresh and compared as before. One kind of change can pass unseen: one that shows only when a
story loads at the wider width and that a resize does not bring out. `shareLoads: false` loads
every capture fresh, for where that matters. In `summary.json`, a capture taken from a shared
load has `timing.load` `0`, and `timing.discarded` is the time of a shared load that was not
used.
