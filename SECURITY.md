# Security Policy

## Reporting a Vulnerability

Please do not open public GitHub issues for security vulnerabilities.

Report security issues privately using either option:

- **GitHub Security Advisories:** [Submit a private report](https://github.com/davidondrej/cloudroom/security/advisories/new)
- **Email:** [david@cloudroom.dev](mailto:david@cloudroom.dev) (Security lead: David Ondrej, CEO)

Include clear steps to reproduce, affected versions or components, and the expected impact.

## Testing Boundaries

- **Allowed without asking:** testing your own Cloudroom account, a local copy of our open-source code, or your own hosted `*.cloudroom.page` / `*.cloudroom.run` apps.
- **Not allowed without prior written permission:** automated scanning, fuzzing, brute-forcing, credential stuffing, or offensive probing against live Cloudroom services (`cloudroom.dev`, `www.cloudroom.dev`, `inference.cloudroom.run`, relay, or Metal infrastructure) or other users' accounts — including through Cloudroom Uncensored or the Inference API.

Good-faith reports within these boundaries are welcome via GitHub Security Advisories or email above. Unauthorized attacks against live Cloudroom services may result in an immediate account ban.

## Supported Versions

Security fixes ship on the latest release of the Cloudroom desktop app and `cloudroom-core`. Older versions are not patched.

## Security Overview

See [cloudroom.dev/security](https://cloudroom.dev/security) for our security architecture, trust boundaries, official domains, and known limits, and [cloudroom.dev/privacy](https://cloudroom.dev/privacy) for our privacy policy.
