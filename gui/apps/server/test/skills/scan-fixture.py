import sys
import tempfile
from pathlib import Path

root, platform, blocked = sys.argv[1:]
sys.path.insert(0, str(Path(root, "malware-scan")))
import scan

scan.SYS = platform
scan.run = lambda args, **kwargs: (1, "", "denied") if args[0] == blocked else (0, "", "")
for name in ("check_hosts", "check_shell_rc", "check_secrets_and_seeds", "check_cloud_sync_folders",
             "check_chromium_extensions", "mac_persistence", "mac_security_and_remote", "mac_recent_drops"):
    setattr(scan, name, lambda *args: {})

with tempfile.TemporaryDirectory() as scan.HOME:
    scan.main(scan.HOME)
    print(Path(scan.HOME, "summary.md").read_text(encoding="utf-8"))
