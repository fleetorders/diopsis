---
"diopsis": patch
---

A story that throws while Diopsis is already waiting for it is reported with its own error.
It used to hold the capture until `stabilize.settleTimeout` and report that timeout instead.
