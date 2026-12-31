# MCP site status candidate

On 10 December 2026, an isolated VPS test published a disposable project's
static build through `publish-site stage` and `publish-site release`. The
candidate Rust public web process used private web data and the resulting
release store. A loopback HTTP proxy presented the canonical first-party Host
for client interoperability tests. No production grant or model provider was used.

| Check | Observed result |
| --- | --- |
| Guest discovery, unrelated bearer | 401 for both |
| Foreign browser origin, unsupported protocol header | 403 and 400 respectively |
| Initialize with 2025-06-18, initialized notification, ping | Version negotiated, 202 with no body, successful ping |
| Tool discovery | Exactly `bapx_site_status` |
| Status with empty arguments | Assigned fixture hostname and exact selected publication |
| Project override, publish tool, unknown RPC method | Invalid arguments for the first two and method not found for the third |
| Issue a grant for another business | Refused |
| Remove the fixture's selected revision ownership record | Existing grant read and new grant issuance both refused |
| Revoke the connection ID, then repeat the tool call | 401 with the same bearer |

All 15 cases passed. Median case elapsed time on this shared test host was
23.8 ms. The maximum was 578 ms. Codex 0.172.0 app-server and the Model Context
Protocol TypeScript SDK each received a distinct credential and independently
returned publication `de128048a3f2b86ba1da5c12cd0a6edc`. Neither client
needed an inference request.

An independent verifier used Claude Code 2.1.341 with a distinct bearer.
`claude mcp list` reported the server connected. The verifier separately
issued a fresh credential, initialized and listed tools, read the exact
fixture revision, rejected a site override, and confirmed that revocation
returned an empty, uncacheable 401. The implementer and independent verifier
both exercised the anonymous denial and the setup guide in Chromium at 1440
and 390 px. Claude Code's connection check did not exercise a model turn,
the hosted Claude OAuth connector, or production DNS/TLS.

Repeat with a freshly published disposable site, dedicated client credentials,
the [operator provisioning instructions](../../deploy/README.md#issue-a-read-only-site-connection),
and the [client configuration](../../gui/docs/configuration.md#read-a-published-sites-revision-over-mcp).
See [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
and [Codex MCP](https://developers.openai.com/codex/mcp/).
