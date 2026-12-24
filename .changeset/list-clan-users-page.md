---
"mezon-js": patch
"mezon-js-protobuf": minor
"mezon-sdk": patch
---

Clan users paging (mezon-protocol v2.16.27): `ListClanUsersRequest` gains `page` (field 2) and `limit` (field 3), both int32. `listClanUsers(session, clanId, limit?, page?)` sends them. Without a page the server returns the cached list of the 1000 most recently joined members, as before. A page is only for members past those 1000: `limit` must be 10, 50 or 100 and `page * limit` must exceed 1000, otherwise the server answers InvalidArgument.
