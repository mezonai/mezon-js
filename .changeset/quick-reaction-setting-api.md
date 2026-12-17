---
"mezon-js": patch
"mezon-js-protobuf": minor
---

Regenerate the protobuf bindings from mezon-protocol v2.16.17 with `QuickReactionSetting` and `Envelope.quick_reaction_setting_event` (113); add `ApiNameEnum` entries 229-230 to match mezon-api, which moves `ListClanBadges`, `UpdateClanBadges` and `UpdateMyClanBadges` to 231-233; add `getQuickReactionSetting`, `updateQuickReactionSetting`, and `onquickreactionsettingupdated`.
