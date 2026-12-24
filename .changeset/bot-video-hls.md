---
"mezon-sdk": minor
---

Expose on-demand attachment resolvers that return a verified `hls_url` for received or cached video attachments. Match the web client's master/index playlist paths and preserve the original `url` for compatibility. Receiving messages and reading the local cache do not wait for the CDN. Bots only perform playlist checks when they call a resolver.

The SDK computes this metadata locally without a backend or protobuf schema change. It preserves both protobuf and legacy JSON-array attachments and restores stored files on content-only upload completion events so bots can resolve them when needed.

After publishing, notify the Mezube (MEZON-1224) and mezon-komu (MEZON-1225) maintainers to update `mezon-sdk`, call `resolveAttachment` or `resolveMessageAttachments` when consuming videos, and read `attachment.hls_url ?? attachment.url` from the resolver result. Bots that reuse pending attachments should call the resolver again when the upload finishes. HLS URLs require a consumer that can read playlists.
