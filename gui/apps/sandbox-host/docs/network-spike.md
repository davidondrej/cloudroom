# Network spike results

Results of `scripts/spike-network.sh` on the sandbox VM (`cloudroom-pve`).
Each run uses an internal Docker network with inter-container communication off, two sandboxes and a host listener on the gateway.

- Date: 2026-12-15
- Docker version: 29.1.3
- Kata version: 4.4.0

| Check                       | Want      | runc      | Kata      |
| --------------------------- | --------- | --------- | --------- |
| Gateway listener            | reachable | reachable | reachable |
| Other sandbox               | blocked   | blocked   | blocked   |
| LAN 10.10.10.10:53          | blocked   | blocked   | blocked   |
| Internet 1.1.1.1:443        | blocked   | blocked   | blocked   |
| Metadata 169.254.169.254:80 | blocked   | blocked   | blocked   |
| Host to container           | reachable | reachable | reachable |
| Legacy move                 | ok        | ok        | ok        |

Decision: every row matches under both runtimes, so Phase 6 proceeds as planned, and existing sandboxes move onto the isolated network on their next wake (decision 8 fallback not needed).
