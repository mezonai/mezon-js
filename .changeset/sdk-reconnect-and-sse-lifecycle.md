---
"mezon-sdk": patch
---

Keep `MezonClientCore` socket reconnects alive across extended gateway outages instead of falling back to `login()` (which set `isHardDisconnect = true` and closed Agent SSE), deduplicate `SocketManager.retriesConnect()` loops and cancel pending timers on `closeSocket()`, and improve `EventSourceManager` reconnect/error handling (unlimited Agent SSE retries, close the old `EventSource` immediately on error to prevent duplicate 503 storms/races, include HTTP status/message with `token` redaction, and cleanly recycle `_agentManager` on `initManager()`).
