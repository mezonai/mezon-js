# Mezon JavaScript Client

> JavaScript client for Mezon server written in TypeScript. For browser and React Native projects.

This client implements the full API for interacting with Mezon server. It's written in TypeScript with minimal dependencies to be compatible with all modern browsers and React Native.

Full documentation is online - https://mezon.ai/docs/javascript-client-guide

## Getting Started

You'll need access to an instance of the Mezon server before you can connect with the client.

1. Import the client into your project. It's [available on NPM](https://www.npmjs/package/mezon-sdk).

```shell
npm install mezon-sdk
```

You'll now see the code in the "node_modules" folder and package listed in your "package.json".

2. Use the connection credentials to build a client object.

```js
import { MezonClient } from "mezon-sdk";

const client = new MezonClient({ botId: BOT_ID, token: BOT_MEZON_TOKEN });

// Login to initialize session
await client.login();
```

## Usage

The client object has many method to execute various features in the server.

### Video attachments and HLS

The media server can replace an uploaded video with an HLS stream while its message keeps the original attachment URL. Receiving messages and reading the local message cache do not make CDN requests. When your bot needs a video, call `resolveAttachment` or `resolveMessageAttachments` to verify its playlist and get `hls_url`. The API does not need to return this field. Files and videos without a verified playlist keep using `url`.

```ts
import { resolveMessageAttachments } from "mezon-sdk";

client.onChannelMessage(async (message) => {
  // Call this only when the bot needs to consume the attachments.
  const resolved = await resolveMessageAttachments(message);
  for (const attachment of resolved.attachments ?? []) {
    const source = attachment.hls_url ?? attachment.url;
    // Pass source to an HLS-capable consumer when hls_url is present.
  }
});
```

The SDK follows the web client's CDN origins and playlist paths. It preserves any existing query string on `master.m3u8` and selects an unsigned `index.m3u8` for files marked by `content.presign_ingest`. If your CDN requires a fresh signature for the master playlist, keep signing it with `client.generateCDNSignature` for the upload channel. CDN checks time out after five seconds and only delay the explicit resolver call. Message delivery continues in arrival order while a resolver is pending.

A missing `hls_url` in a resolver result means the playlist could not be verified at that time. An upload or conversion may still be running. When the web client reports new `presign_finish` keys in a content-only edit, the SDK restores the original attachments and ingest markers from the local database without contacting the CDN. Call the resolver on the updated event when your bot needs the video. If your bot keeps an earlier message or reads from memory, call `await resolveAttachment(attachment, message.content)` or `await resolveMessageAttachments(message)` to recheck later. Both helpers leave the original `url`, message and cache unchanged. Use their returned value when selecting `hls_url ?? url`.

For a custom Mezon CDN, set `NX_MEZON_CDN_URL` to the same CDN origin as the web client. `getHlsMasterPlaylistUrl` and `getHlsIndexPlaylistUrl` are also exported to build candidate URLs without probing them. Constructing a URL does not confirm that a playlist exists.

An HLS source is a playlist and needs an HLS-capable player or downloader.

### Long messages

One message to the server holds at most 4,096 bytes, so about 2,900 Vietnamese characters or 4,000 plain letters. The SDK takes care of longer ones:

- `channel.send()`, `message.reply()` and `user.sendDM()` split a long text at a blank line, a line break or a space, never inside a mention, hashtag, emoji or link. The parts are sent in order.
- A reply to a long message, a big embed and a big `message.update()` cannot be split. They go over HTTP, where the server accepts one request a second from each bot.
- `channel.sendEphemeral()` splits the text and shortens the quoted message. An ephemeral message that still does not fit is refused before anything is sent.
- A text above 12,288 characters is refused. Send it as a file.

The returned message is the first part, which also holds the embed and the buttons. All parts are in `message.parts`:

```js
const message = await channel.send({ t: longText });
for (const part of message.parts ?? [message]) {
  await part.delete();
}
```

When a part fails, the ones after it are not sent. The error says which part failed, and `error.parts` holds the `ack` and `data` of the parts that were sent.

### Authenticate

To authenticate with the Mezon server you must provide an identifier for the user.

```js
const appId = "<AppId>";
const botId = "<BotId>";

async authenticate(botId, apiKey) {
    return this.apiClient
      .mezonAuthenticate(apiKey, "", {
        account: {
          appid: botId,
          token: apiKey,
        },
      })
      .then(async (apiSession: ApiSession) => {
        this.session = new Session(apiSession);
        return this.session;
      });
  }
```

### Sessions

When authenticated the server responds with an auth token (JWT) which contains useful properties and gets deserialized into a `Session` object.

```js
console.info(session.token); // raw JWT token
console.info(session.refreshToken); // refresh token
console.info("Session has expired?", session.isexpired(Date.now() / 1000));
const expiresAt = session.expires_at;
console.warn(
  "Session will expire at:",
  new Date(expiresAt * 1000).toISOString()
);

### Requests

The client includes lots of builtin APIs for various features of the Mezon server. These can be accessed with the methods which return Promise objects.

Most requests are sent with a session object which authorizes the client.

```js
const flags = await client.getFlags(session);
console.info("Flags:", flags);
```

### Token Transfers

The mezon-sdk supports secure token transfers using the **Mezon Money Network (MMN)** with zero-knowledge proofs for enhanced privacy and security.

**Generate Ephemeral Key Pair**

```js
const keyPair = await client.getEphemeralKeyPair();
// Returns: { publicKey: string, privateKey: string }
```

**Get Recipient Wallet Address**

```js
const address = await client.getAddress(senderId);
// Returns: string (wallet address)
```

**Fetch Current Nonce**

```js
const nonce = await client.getCurrentNonce(senderId, "pending");
// Returns: number (transaction sequence)
```

**Generate Zero-Knowledge Proof**

```js
const session = client.login();
const zkProofs = await client.getZkProofs({
  user_id: senderId,
  jwt: session.token,
  address: address,
  ephemeral_public_key: keyPair.publicKey,
});
// Returns: { zkProof: string, zkPub: string }
```

**Execute Token Transfer**

```js
const sendTokenData: APISentTokenRequest = {
      sender_id: client.clientId,
      sender_name: BOT_NAME,
      receiver_id: receiver_id,
      amount: amount,
    }
const result = await client.sendToken(sendTokenData);
// Returns: { tx_hash: string, ok: boolean, error: string }
```

#### Setting Up the Client for Token Transfers

```js
import { MezonClient } from "mezon-sdk";

const client = new MezonClient({ botId: BOT_ID, token: BOT_MEZON_TOKEN });

// Login to initialize session
await client.login();
```

## Contribute

The development roadmap is managed as GitHub issues and pull requests are welcome. If you're interested in enhancing the code please open an issue to discuss the changes or drop in and discuss it in the [community forum](https://forum.mezon.ai).

### Source Builds

Ensure you are using Node v18>.

The codebase is multi-package monorepo written in TypeScript and can be built with [esbuild](https://github.com/evanw/esbuild). All dependencies are managed with Yarn.

To build from source, install dependencies and build the `mezon-sdk` package:

```shell
npm install --workspace=mezon-sdk && npm run build --workspace=mezon-sdk
```

### Run Tests

To run tests you will need access to an instance of the Mezon server.

Tests are run against each workspace bundle; if you have made source code changes, you should `npm run build --workspace=<workspace>` prior to running tests.

```shell
npm run test --workspace=mezon-sdk-test
```

### Release Process

To release onto NPM if you have access to the "@mezon" organization you can use NPM.

```shell
npm run build --workspace=<workspace> && npm publish --access=public --workspace=<workspace>
```

### Generate Docs

API docs are generated with typedoc and deployed to GitHub pages.

To run typedoc:

```
npm install && npm run docs
```

### License

This project is licensed under the [Apache-2 License](https://github.com/mezon/mezon/blob/master/LICENSE).
