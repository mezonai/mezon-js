---
"mezon-sdk": patch
---

`Message.update()` with an attachment works on a message the bot has just sent. The SDK kept 0 as its creation time, and the server refuses attachments without one.
