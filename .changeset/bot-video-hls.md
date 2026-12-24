---
"mezon-sdk": minor
---

Expose on-demand attachment resolvers that return a verified `hls_url` for received or cached video attachments. Match the web client's master/index playlist paths and preserve the original `url` for compatibility. Receiving messages and reading the local cache do not wait for the CDN. Bots only perform playlist checks when they call a resolver.

The SDK computes this metadata locally without a backend or protobuf schema change. It preserves both protobuf and legacy JSON-array attachments and restores stored files on content-only upload completion events so bots can resolve them when needed.

Bots that read video attachments should call `resolveAttachment` or `resolveMessageAttachments` and use `attachment.hls_url ?? attachment.url` from the result. Call the resolver again when a pending upload finishes. HLS URLs need a consumer that can read playlists.
