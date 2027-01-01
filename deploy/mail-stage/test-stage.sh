#!/usr/bin/env bash
# CI-only disposable staging acceptance. Never execute on the existing VPS.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true && test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "${GITHUB_EVENT_NAME:-}" = pull_request || test "${GITHUB_EVENT_NAME:-}" = workflow_dispatch
root="$(mktemp -d)"
image="bapx-mail-stage-qa:${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}"
export BAPX_MAIL_IMAGE="$image" BAPX_MAIL_HOSTNAME="mail.bapx.test"
export BAPX_MAIL_CONFIG="$root/config" BAPX_MAIL_DATA="$root/mail" BAPX_MAIL_QUEUE="$root/queue"
compose=(docker compose -p "bapx-mail-stage-qa-${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}" -f deploy/mail-stage/compose.yml)
cleanup() {
    "${compose[@]}" down --remove-orphans || true
    for mount in "$root/mail" "$root/queue"; do
      if mountpoint -q "$mount"; then sudo umount "$mount" || return 1; fi
    done
    sudo rm -rf -- "$root"
    docker image rm "$image" >/dev/null 2>&1 || true
}
trap cleanup EXIT
hestia="${1:?exact stable checkout required}"
qa="${2:?exact existing QA checkout required}"
test "$(git -C "$hestia" rev-parse HEAD)" = d84cc0afba6e5ee785009aa04569d8a017e86a4a
test "$(git -C "$qa" rev-parse HEAD)" = 790a0af86aa4172312fd24756667863f3e477cda
docker build --build-context "hestia=$hestia" --tag "$image" deploy/mail-stage
docker image inspect "$image" --format 'STAGE image id={{.Id}} bytes={{.Size}}'
docker run --rm --network none --entrypoint dpkg-query "$image" \
  -W -f='${Package} ${Version}\n' exim4-daemon-heavy dovecot-core dovecot-imapd
docker run --rm --network none --entrypoint sh "$image" -ec \
  'for p in hestia nginx apache2 mariadb-server mysql-server bind9 vsftpd proftpd-basic dovecot-pop3d clamav-daemon; do if dpkg-query -W -f="\${db:Status-Status}" "$p" 2>/dev/null | grep -qx installed; then echo "Unexpected package: $p"; exit 1; fi; done'
mkdir "$root/config" "$root/mail" "$root/queue"
sudo chown root:root "$root/config"
sudo chmod 700 "$root/config"
# Separate, hard-bounded mounts survive Docker container replacement but are
# disposed after this CI run. Never mount customer disks or use a host daemon.
sudo mount -t tmpfs -o size=64m,mode=0751,nosuid,nodev tmpfs "$root/mail"
sudo mount -t tmpfs -o size=32m,mode=0751,nosuid,nodev tmpfs "$root/queue"
sudo -E python3 - "$root/config" "$image" <<'PY'
import json,os,pathlib,secrets,subprocess,sys,uuid
p=pathlib.Path(sys.argv[1]); image=sys.argv[2]
os.umask(0o077)
def run(*a): return subprocess.run(a,check=True,capture_output=True,text=True,timeout=40).stdout.strip()
def put(name,text): (p/name).write_text(text)
host="mail.bapx.test"
put("ca.cnf","[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\nCN=Disposable stage CA\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n")
run("openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","7","-config",str(p/"ca.cnf"),"-keyout",str(p/"ca.key"),"-out",str(p/"ca.crt"))
run("openssl","req","-newkey","rsa:2048","-nodes","-subj","/CN="+host,"-keyout",str(p/"leaf.key"),"-out",str(p/"leaf.csr"))
put("leaf.ext","basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nsubjectAltName=DNS:"+host+"\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n")
run("openssl","x509","-req","-in",str(p/"leaf.csr"),"-CA",str(p/"ca.crt"),"-CAkey",str(p/"ca.key"),"-CAcreateserial","-days","5","-out",str(p/"leaf.crt"),"-extfile",str(p/"leaf.ext"))
(p/"ca.key").unlink()
passwords={}; domains={}
for slot,domain,locals in [(1,"a.bapx.test",["support","noreply"]),(2,"b.bapx.test",["support"])]:
    boxes={}
    for local in locals:
        value=secrets.token_hex(24)
        passwords[local+"@"+domain]=value
        hashed=run("docker","run","--rm","--network","none","--entrypoint","doveadm",image,"pw","-s","BLF-CRYPT","-r","12","-p",value)
        boxes[local]={"hash":hashed,"quotaMiB":1}
    domains[domain]={"slot":slot,"mailboxes":boxes}
put("manifest.json",json.dumps({"instanceId":str(uuid.uuid4()),"hostname":host,"domains":domains}))
put("fixture-passwords.json",json.dumps(passwords))
PY
if docker run --rm --network bridge "$image" >"$root/refusal" 2>&1; then
    echo "Unexpected network acceptance"; exit 1
fi
echo 'CHECK: nonprivate network refusal'
cat "$root/refusal"
grep -q network-none "$root/refusal"
sudo chmod 644 "$root/config/manifest.json"
if "${compose[@]}" run --rm mail-stage >"$root/refusal" 2>&1; then
    echo "Unexpected permissive credential file acceptance"; exit 1
fi
echo 'CHECK: permissive manifest refusal'
cat "$root/refusal"
grep -q 'unsafe configuration file mode' "$root/refusal"
sudo chmod 600 "$root/config/manifest.json"
mkdir "$root/unbounded"
sudo chown root:root "$root/unbounded"
if BAPX_MAIL_DATA="$root/unbounded" "${compose[@]}" run --rm mail-stage >"$root/refusal" 2>&1; then
    echo "Unexpected unbounded storage acceptance"; exit 1
fi
echo 'CHECK: unbounded storage refusal'
cat "$root/refusal"
grep -q 'state filesystem capacity is not bounded' "$root/refusal"
test -z "$(sudo ls -A "$root/mail")" && test -z "$(sudo ls -A "$root/queue")"
echo 'PASS: startup refused network, permissive manifest and unbounded state'
# Reuse the immutable upstream QA script for the native protocol assertions.
# It is never copied into the stage image or placed in the source runtime.
fixture() {
    printf '__name__ = "private_stage_qa"\n'
    cat "$qa/test/bapx-mail-only.py"
    cat <<'PY'
OWNER={A:"bapx-mail-1",B:"bapx-mail-2"}
def passwords(): return json.loads(Path("/config/fixture-passwords.json").read_text())
def ctx(): return ssl.create_default_context(cafile="/config/ca.crt")
def check_stage_tls():
    with smtp(tls=False) as client:
        require(client.mail("outsider@external.test")[0]==250 and client.rcpt(SUPPORT)[0]==250,"plaintext envelope fixture")
        _,raw=message("outsider@external.test",SUPPORT,"must not arrive in plaintext")
        try: code=client.data(raw)[0]
        except smtplib.SMTPDataError as exc: code=exc.smtp_code
        require(code>=500,"plaintext DATA accepted")
    with smtp() as client:
        require(client.mail("outsider@external.test")[0]==250 and client.rcpt(SUPPORT)[0]==250,"synthetic external envelope")
        _,raw=message(OTHER,SUPPORT,"unauthenticated local From")
        try: code=client.data(raw)[0]
        except smtplib.SMTPDataError as exc: code=exc.smtp_code
        require(code>=500,"unauthenticated local From accepted")
    print("PASS: plaintext DATA and unauthenticated local From denied")
original_phase1=phase1
def phase1():
    wait_ready(); check_stage_tls()
    for user in OWNER.values():
        for command in ("/usr/sbin/exim4","/usr/sbin/sendmail"):
            require(run("runuser","-u",user,"--","test","-x",command,check=False).returncode!=0,"tenant could execute native administration binary")
        for path in ("/run/bapx-mail/tls/leaf.key", "/config/manifest.json", "/config/leaf.key", *[f"/etc/exim4/domains/{domain}/passwd" for domain in OWNER]):
            require(run("runuser","-u",user,"--","test","-r",path,check=False).returncode!=0,"mailbox tenant could read auth material")
        require(run("runuser","-u",user,"--","test","-w","/run/dovecot/auth-client",check=False).returncode!=0,"mailbox tenant could use private auth socket")
    print("PASS: tenant native administration executable, auth hashes, TLS key and auth socket denied")
    original_phase1()
def qlogs(qid):
    path=Path("/var/spool/bapx-mail/logs/mainlog")
    return [x for x in path.read_text(errors="replace").splitlines() if qid in x.split()]
PY
    printf '%s()\n' "$1"
}
"${compose[@]}" up -d --no-build
id_before="$("${compose[@]}" ps -aq mail-stage)"
if ! test -n "$id_before"; then "${compose[@]}" logs --tail=80 mail-stage; exit 1; fi
docker inspect "$id_before" --format 'STAGE network={{.HostConfig.NetworkMode}} root_read_only={{.HostConfig.ReadonlyRootfs}} memory={{.HostConfig.Memory}} pids={{.HostConfig.PidsLimit}} cpu={{.HostConfig.NanoCpus}} port_bindings={{json .HostConfig.PortBindings}}'
if ! fixture phase1 | "${compose[@]}" exec -T mail-stage python3 -; then
    "${compose[@]}" logs --tail=80 mail-stage
    exit 1
fi
docker stats --no-stream --format 'STAGE memory={{.MemUsage}} processes={{.PIDs}}' "$id_before"
if "${compose[@]}" run --rm mail-stage >"$root/refusal" 2>&1; then
    echo "Unexpected simultaneous state owner"; exit 1
fi
echo 'CHECK: simultaneous state owner refusal'
cat "$root/refusal"
grep -q 'state filesystem already owned by running stage' "$root/refusal"
echo 'PASS: simultaneous state owner denied'
"${compose[@]}" stop mail-stage
"${compose[@]}" rm -f mail-stage
"${compose[@]}" up -d --no-build
id_after="$("${compose[@]}" ps -aq mail-stage)"
if ! test -n "$id_after" || test "$id_before" = "$id_after"; then "${compose[@]}" logs --tail=80 mail-stage; exit 1; fi
if ! fixture phase2 | "${compose[@]}" exec -T mail-stage python3 -; then
    "${compose[@]}" logs --tail=80 mail-stage
    exit 1
fi
docker stats --no-stream --format 'STAGE memory={{.MemUsage}} processes={{.PIDs}}' "$id_after"
"${compose[@]}" stop mail-stage
"${compose[@]}" rm -f mail-stage
sudo python3 - "$root/config/manifest.json" <<'PY'
import json,pathlib,sys,uuid
p=pathlib.Path(sys.argv[1]); data=json.loads(p.read_text())
data["instanceId"]=str(uuid.uuid4()); p.write_text(json.dumps(data))
PY
if "${compose[@]}" run --rm mail-stage >"$root/refusal" 2>&1; then
    echo "Unexpected state adoption"; exit 1
fi
echo 'CHECK: wrong instance refusal'
cat "$root/refusal"
grep -q 'unmatched stage identity/topology' "$root/refusal"
echo 'PASS: replacement preserved both independent bounded filesystems; foreign instance rejected'
echo 'No external email, public DNS, customer account or live deployment.'
