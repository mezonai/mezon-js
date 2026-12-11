---
"mezon-js": patch
"mezon-js-protobuf": minor
---

Regenerate the protobuf bindings with `UserDecoration.show_pro_badge` (4), `UpdateUserDecorationRequest.show_pro_badge` (2), and `UserDecorationUpdatedEvent.show_pro_badge` (4) as `google.protobuf.BoolValue`, and accept optional `showProBadge` in `updateUserDecoration`.
