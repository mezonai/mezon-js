---
"mezon-js": patch
"mezon-js-protobuf": minor
---

Regenerate the protobuf bindings with clan badge set API messages (`ClanBadge`, `ClanBadgeSet`, `ClanBadgeRef`, `ListClanBadgesRequest`, `ClanBadgeSetList`, `UpdateClanBadgesRequest`, `UpdateMyClanBadgesRequest`), `UserDecoration`/`UserDecorationUpdatedEvent` worn badge fields (`clan_badge`, `profile_clan_badges`), and `Envelope.clan_badges_updated_event` (111); add `ApiNameEnum` entries 228-233 (229 and 230 are the quick reaction APIs), `listClanBadges`, `updateClanBadges`, `updateMyClanBadges`, and `onclanbadgesupdated`.
