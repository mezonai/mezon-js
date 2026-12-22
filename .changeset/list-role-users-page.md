---
"mezon-js": patch
"mezon-js-protobuf": minor
"mezon-sdk": patch
---

Role users paging (mezon-protocol v2.16.25): `ListRoleUsersRequest` drops `cursor` and takes `page` (field 3, int32). `listRoleUsers(session, roleId, limit?, page?)` now takes a 1-based page number instead of a cursor. The server serves 100 users per page, caches each page under its own key, and rejects any `limit` other than 0 or 100.
