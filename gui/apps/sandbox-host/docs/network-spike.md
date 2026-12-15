# Network spike results

Results of `scripts/spike-network.sh` on the sandbox VM.
Run `sudo scripts/spike-network.sh runc` and `sudo scripts/spike-network.sh kata`, then fill every cell.

- Date: TODO
- Docker version (`docker version -f '{{.Server.Version}}'`): TODO
- Kata version: TODO

| Check | Want | runc | Kata |
| --- | --- | --- | --- |
| Gateway listener | reachable | TODO | TODO |
| Other sandbox | blocked | TODO | TODO |
| LAN 10.10.10.10:53 | blocked | TODO | TODO |
| Internet 1.1.1.1:443 | blocked | TODO | TODO |
| Metadata 169.254.169.254:80 | blocked | TODO | TODO |
| Host to container | reachable | TODO | TODO |
| Legacy move | ok | TODO | TODO |

Decision: TODO (proceed with Phase 6 as planned, or the fallback in decision 8).
