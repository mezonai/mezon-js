---
"mezon-js": patch
"mezon-js-protobuf": patch
---

`UpdateUserDecorationRequest` gets `clan_badge` and `profile_clan_badges` (with `ClanBadgeRefList`), and `UpdateMyClanBadgesRequest` is gone. `ApiNameEnum` lists 228-232 (229 and 230 are the quick reaction APIs, so the clan badge APIs move to 231 and 232). `updateUserDecoration` takes the clan badge next to the name and the profile badges and saves them together with the frame; `updateMyClanBadges` is gone.
