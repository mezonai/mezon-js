---
"mezon-sdk": minor
---

Expose a verified `hls_url` on received video attachments and messages loaded from the local database. Match the web client's master/index playlist paths and preserve the original `url` for compatibility. Export attachment resolvers so bots can recheck videos that are still uploading or converting.

The SDK computes this metadata locally without a backend or protobuf schema change. It preserves both protobuf and legacy JSON-array attachments and rechecks stored files on content-only upload completion events.

After publishing, notify the Mezube (MEZON-1224) and mezon-komu (MEZON-1225) maintainers to update `mezon-sdk` and read `attachment.hls_url ?? attachment.url` from the latest message event. Bots that reuse pending attachments should call `resolveMessageAttachments` when the upload finishes. HLS URLs require a consumer that can read playlists.
