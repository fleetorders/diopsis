---
"diopsis": patch
---

`diopsis update` says what it wrote. It used to count every baseline as unchanged; now new
baselines and rewritten ones are counted apart, and each rewritten one is listed.

`summary.json` carries `unreadable: true` when some results could not be read, instead of
looking like a smaller run. An update whose results lack the record of what was written now
fails rather than counting those captures as unchanged.
