---
"mezon-sdk": minor
---

Keep every socket frame within the server's limit of 4,096 bytes. A longer frame made the server close the connection, so long Vietnamese messages, replies to a long message, big embeds and big edits disconnected the bot.

- `send`, `reply` and `sendDM` split a long text with the rules of the Mezon apps and send the parts in order. They return the first part; `message.parts` lists all of them.
- A quote, an embed or an edit that does not fit goes over HTTP. HTTP sends of one client wait for each other and are tried again after a 429.
- Ephemeral messages split the text and shorten the quote.
- A text above 12,288 characters is refused, and so is any other frame above the limit, before anything is written to the socket.
- An HTTP call no longer waits without an end while the bot keeps calling APIs over the socket.

The check for 4,000 characters of content is gone. `MezonApi.sendChannelMessage` and `MezonApi.updateChannelMessage` now use HTTP with the bearer token they are given.
