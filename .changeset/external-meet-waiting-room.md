---
"mezon-js": patch
"mezon-js-protobuf": minor
"mezon-sdk": patch
---

External meet waiting room (mezon-protocol#108): regenerate the protobuf bindings with `GetMeetJoinStatusRequest` and `GetMeetJoinStatusResponse`; add `ApiNameEnum.ListVoiceJoinWaiting` (233) and `listVoiceJoinWaiting` for the event creator and co-host; add `getMeetJoinStatus` and `MeetJoinStatus` for waiting guests; `generateMeetTokenExternal` takes an optional `session` so the gateway lets the creator and co-host in directly. An empty `token` with a non-zero `guest_user_id` means the guest has to wait for approval.
