---
"mezon-sdk": patch
---

Cancel pending SSE reconnect timers on manual connect(), detach and close prior EventSource instances to prevent duplicate connection storms, expose `isReconnecting`, and preserve server `disconnect` event reasons in `SSEEvents.Error`.
