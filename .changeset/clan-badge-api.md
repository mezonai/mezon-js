---
"mezon-js": patch
"mezon-js-protobuf": minor
---

Regenerate the protobuf bindings with clan badge set API messages (`ClanBadge`, `ClanBadgeSet`, `ClanBadgeRef`, `ListClanBadgesRequest`, `ClanBadgeSetList`, `UpdateClanBadgesRequest`, `ClanBadgeRefList`), `UpdateUserDecorationRequest.clan_badge` and `profile_clan_badges`, `UserDecoration`/`UserDecorationUpdatedEvent` worn badge fields (`clan_badge`, `profile_clan_badges`), and `Envelope.clan_badges_updated_event` (111); add `ApiNameEnum` entries 228-232 (229 and 230 are the quick reaction APIs), `listClanBadges`, `updateClanBadges`, and `onclanbadgesupdated`. `updateUserDecoration` takes the clan badge next to the name and the profile badges and saves them together with the frame; `updateMyClanBadges` is gone.
