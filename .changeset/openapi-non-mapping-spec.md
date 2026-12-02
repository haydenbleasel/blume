---
"blume": patch
---

Reject an OpenAPI spec that parses to a list or a string as an invalid document, with the same diagnostic an empty file gets, instead of treating a list as a document or failing on a raw `TypeError`.
