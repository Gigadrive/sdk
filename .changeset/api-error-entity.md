---
'@gigadrive/sdk': minor
---

`ApiError` now has an optional `entity`: on a 404, the kind of resource that was not found, such as `application` or `environment`. It is `undefined` when the API does not send it. The new `ApiErrorEntity` type lists the known kinds and accepts any other string.
