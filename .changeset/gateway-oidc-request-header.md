---
"blume": patch
---

Fix the assistant answering "The assistant is not configured" on Vercel when it relies on the deployment's OIDC token instead of `AI_GATEWAY_API_KEY`. Vercel hands a running function that token in a request header rather than an environment variable, and the route now accepts it there, so no key setup is needed.
