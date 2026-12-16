#!/usr/bin/env python3
# App Store Connect API helper for TESTFLIGHT.md. Runs on the Mac with the API key named in ~/.appstoreconnect/cloudroom.env;
# no key leaves the Mac and nothing secret is printed. Standard library only.
#   asc.py distcert             once: an Apple Distribution certificate, its private key made here and kept in the keychain
#   asc.py profile <bundle id>  the App Store profile for that certificate, installed for Xcode
#   asc.py builds               recent builds and their processing state
#   asc.py notes <build> <text> TestFlight's "What to Test" for that build
# (API keys can't use Xcode's cloud-managed distribution certificate, so the build signs manually with these two.)
import base64, json, os, subprocess, sys, time, urllib.error, urllib.parse, urllib.request

env = {}
for line in open(os.path.expanduser("~/.appstoreconnect/cloudroom.env")):
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        k, v = line.split("=", 1)
        env[k.replace("export ", "")] = os.path.expanduser(os.path.expandvars(v.strip('"\'')))

def b64(b): return base64.urlsafe_b64encode(b).rstrip(b"=")

def token():
    head = b64(json.dumps({"alg": "ES256", "kid": env["ASC_KEY_ID"], "typ": "JWT"}).encode())
    now = int(time.time())
    body = b64(json.dumps({"iss": env["ASC_ISSUER_ID"], "iat": now, "exp": now + 900, "aud": "appstoreconnect-v1"}).encode())
    msg = head + b"." + body
    der = subprocess.run(["openssl", "dgst", "-sha256", "-sign", env["ASC_KEY_PATH"]], input=msg, capture_output=True, check=True).stdout
    # DER ECDSA signature -> raw r||s (32 bytes each)
    i = 2 if der[1] < 0x80 else 3
    rl = der[i + 1]; r = der[i + 2:i + 2 + rl]; i = i + 2 + rl
    sl = der[i + 1]; s = der[i + 2:i + 2 + sl]
    raw = r[-32:].rjust(32, b"\0") + s[-32:].rjust(32, b"\0")
    return (msg + b"." + b64(raw)).decode()

TOKEN = token()

def api(method, path, data=None):
    req = urllib.request.Request("https://api.appstoreconnect.apple.com" + path, method=method,
                                 data=json.dumps(data).encode() if data else None,
                                 headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        sys.exit(f"{method} {path} -> {e.code}: {e.read().decode()[:400]}")

def builds():
    return api("GET", f"/v1/builds?filter[app]={env['ASC_APP_ID']}&sort=-uploadedDate&limit=5")["data"]

cmd = sys.argv[1]
if cmd == "builds":
    for b in builds():
        a = b["attributes"]
        print(a["version"], a["processingState"], "uploaded", a["uploadedDate"], "encryption", a.get("usesNonExemptEncryption"))
elif cmd == "notes":
    b = next(x for x in builds() if x["attributes"]["version"] == sys.argv[2])
    locs = api("GET", f"/v1/builds/{b['id']}/betaBuildLocalizations")["data"]
    en = next((l for l in locs if l["attributes"]["locale"] == "en-US"), None)
    attrs = {"whatsNew": sys.argv[3]}
    if en:
        api("PATCH", f"/v1/betaBuildLocalizations/{en['id']}", {"data": {"type": "betaBuildLocalizations", "id": en["id"], "attributes": attrs}})
    else:
        api("POST", "/v1/betaBuildLocalizations", {"data": {"type": "betaBuildLocalizations", "attributes": {"locale": "en-US", **attrs},
                                                             "relationships": {"build": {"data": {"type": "builds", "id": b["id"]}}}}})
    print("what to test set for", sys.argv[2])
elif cmd == "distcert":
    key = os.path.expanduser("~/.appstoreconnect/private_keys/ios-distribution.key")
    if os.path.exists(key): sys.exit(f"{key} exists: the certificate is already set up")
    os.umask(0o077)
    run = lambda *a: subprocess.run(a, check=True, capture_output=True)
    run("/usr/bin/openssl", "genrsa", "-out", key, "2048")
    csr = run("/usr/bin/openssl", "req", "-new", "-key", key, "-subj", "/CN=Cloudroom iOS Distribution").stdout.decode()
    csr = "".join(l for l in csr.splitlines() if "-----" not in l)
    c = api("POST", "/v1/certificates", {"data": {"type": "certificates", "attributes": {"certificateType": "DISTRIBUTION", "csrContent": csr}}})["data"]["attributes"]
    cer = key.replace(".key", ".cer"); open(cer, "wb").write(base64.b64decode(c["certificateContent"]))
    # The keychain imports a key and its certificate together from a PKCS#12 file, here with a throwaway password.
    p12, pw = "/tmp/cloudroom-dist.p12", base64.b64encode(os.urandom(18)).decode()
    pem = run("/usr/bin/openssl", "x509", "-inform", "der", "-in", cer).stdout
    subprocess.run(["/usr/bin/openssl", "pkcs12", "-export", "-inkey", key, "-out", p12, "-passout", "pass:" + pw], input=pem, check=True)
    try: run("security", "import", p12, "-P", pw, "-T", "/usr/bin/codesign", "-T", "/usr/bin/xcodebuild")
    finally: os.remove(p12)
    print("in the keychain:", c["name"], "until", c["expirationDate"])
elif cmd == "profile":
    bid = next(b for b in api("GET", f"/v1/bundleIds?filter[identifier]={sys.argv[2]}")["data"] if b["attributes"]["identifier"] == sys.argv[2])
    name = f"Cloudroom App Store {sys.argv[2]}"
    p = next((p for p in api("GET", f"/v1/profiles?filter[name]={urllib.parse.quote(name)}")["data"] if p["attributes"]["profileState"] == "ACTIVE"), None)
    if not p:
        cert = max(api("GET", "/v1/certificates?filter[certificateType]=DISTRIBUTION")["data"], key=lambda c: c["attributes"]["expirationDate"])
        p = api("POST", "/v1/profiles", {"data": {"type": "profiles", "attributes": {"name": name, "profileType": "IOS_APP_STORE"},
            "relationships": {"bundleId": {"data": {"type": "bundleIds", "id": bid["id"]}}, "certificates": {"data": [{"type": "certificates", "id": cert["id"]}]}}}})["data"]
    a = p["attributes"]
    folder = os.path.expanduser("~/Library/Developer/Xcode/UserData/Provisioning Profiles"); os.makedirs(folder, exist_ok=True)
    open(f"{folder}/{a['uuid']}.mobileprovision", "wb").write(base64.b64decode(a["profileContent"]))
    print(name)
