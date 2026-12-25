---
"mezon-sdk": patch
---

A bot can post in a public thread it has not joined, also after a restart. The SDK did not recognise the server's "Must join channel" answer, so it never joined and sent again. Messages sent while the SDK joins wait for it and keep their order.
