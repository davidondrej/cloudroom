# Platform DNS record inspection

The signed-in operator can check a platform name and record type before investigating routing or mail. DNS is an independent signal from TLS, website deployment and SMTP delivery.

## Reproduction

1. Sign in to the candidate with a disposable operator and open **Admin → Domains**.
2. Query each name from the Domains selector for each of A, AAAA, CNAME, NS, MX and TXT. The API returns owner, value and TTL for matching records.
3. Run `dig +noall +comments +answer NAME TYPE` against the same configured recursive resolver. Compare the response code and sorted owner/value pairs for the requested type. Verify that every returned TTL is a nonnegative number. TTLs can decrease between requests.
4. Exercise authorization as a signed-out visitor and as a regular member. Use the isolated DNS fixture in `core/src/web/admin/domains.rs` for the NXDOMAIN and temporary resolver failure cases.

## Candidate measurements

On 2026-12-10 at 16:29 UTC, an operator queried the production names through a loopback candidate on the hosting VPS. Each API response was independently compared with `dig` through the same system resolver. All 54 comparisons matched. Twelve queries returned records and 42 returned an empty set. At measurement time the apex had two NS answers and no MX answer, and the DMARC name had no TXT answer. These are observations at a specific resolver and time.

| DNS name | Cases | Answered / empty / missing | Matches | Slowest API response |
| --- | --- | --- | --- | --- |
| bapx.in | 6 | 2 / 4 / 0 | All | 50 ms |
| www.bapx.in | 6 | 3 / 3 / 0 | All | 19 ms |
| app.bapx.in | 6 | 1 / 5 / 0 | All | 35 ms |
| docs.bapx.in | 6 | 1 / 5 / 0 | All | 34 ms |
| mediahub.bapx.in | 6 | 1 / 5 / 0 | All | 160 ms |
| admin.bapx.in | 6 | 1 / 5 / 0 | All | 106 ms |
| sandbox-check.app.bapx.in | 6 | 1 / 5 / 0 | All | 37 ms |
| mail.bapx.in | 6 | 1 / 5 / 0 | All | 75 ms |
| _dmarc.bapx.in | 6 | 1 / 5 / 0 | All | 33 ms |
