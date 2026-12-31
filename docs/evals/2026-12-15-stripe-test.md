# Operator billing checks

Run the existing isolated Admin browser rehearsal twice against a candidate image.
Both runs use disposable accounts and a container with no network. The second adds
a synthetic fixture to exercise provider failure. Never mount a merchant credential
for this rehearsal.

```sh
node deploy/qa/admin-staging.mjs "$image" "$sha"
BAPX_ADMIN_QA_OFFLINE_BILLING=1 node deploy/qa/admin-staging.mjs "$image" "$sha"
```

The suite opens the apex account window at 1440 × 1000 and 390 × 844.
Use the following acceptance checks for the candidate. Report results on the PR.

| Case | Expected result |
| --- | --- |
| Guest reads billing | HTTP 401 |
| Guest starts verification | HTTP 401 |
| Member reads billing | HTTP 403 |
| Member starts verification | HTTP 403 |
| Operator opens Billing without configuration | Test is missing, verification disabled |
| Operator directly requests verification without configuration | HTTP 409 |
| Operator reads status | Only Test status, check time and disabled Live and Checkout flags |
| Operator refreshes | Billing settings remain available without a new provider check |
| Operator opens Billing with the offline fixture | Test configuration pending until first check |
| Operator verifies with no provider access | Visible failure and last check time, no credential or provider response |
| Operator immediately retries | HTTP 429 |
| Operator changes viewport | No horizontal scrolling, previous failed state remains visible |
| Operator continues to Websites | Existing management workflow remains usable |

The Rust tests cover rejection of insecure mount permissions, live keys, invalid
identifiers and mismatched prices. A passing rehearsal leaves seller verification,
real Stripe Test access, Checkout and signed subscription events unproven.
