#!/usr/bin/env bash
# CI-only disposable staging acceptance. Never execute on the existing VPS.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true && test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "${GITHUB_EVENT_NAME:-}" = pull_request || test "${GITHUB_EVENT_NAME:-}" = workflow_dispatch
root="$(mktemp -d)"
image="bapx-mail-stage-qa:${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}"
export BAPX_MAIL_HOSTNAME="mail.bapx.test"
export BAPX_MAIL_COMPOSE_PROJECT="bapx-mail-stage-qa-${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}"
export BAPX_MAIL_CONFIG="$root/config" BAPX_MAIL_DATA="$root/mail" BAPX_MAIL_QUEUE="$root/queue"
compose=(docker compose -p "$BAPX_MAIL_COMPOSE_PROJECT" -f deploy/mail-stage/compose.yml)
export BAPX_MAIL_IMAGE_ID="sha256:$(printf '0%.0s' {1..64})" # cleanup defaults before build
cleanup() {
    "${compose[@]}" down --remove-orphans || true
    for mount in "$root/mail" "$root/queue" "$root/partial-mail" "$root/partial-queue"; do
      if mountpoint -q "$mount"; then sudo umount "$mount" || return 1; fi
    done
    sudo rm -rf -- "$root"
    docker image rm "$image" "$image-wrong" "$BAPX_MAIL_IMAGE_ID" >/dev/null 2>&1 || true
}
trap cleanup EXIT
# CI-only diagnostics for the private held-state journey before cleanup.
trap 'status=$?; if test -n "${held_id:-}"; then docker inspect "$held_id" --format "HELD state={{json .State}}" || true; docker logs --tail 80 "$held_id" 2>&1 || true; fi; echo "private-stage QA failed at line $LINENO with status $status"; exit "$status"' ERR
hestia="${1:?exact stable checkout required}"
qa="${2:?exact existing QA checkout required}"
test "$(git -C "$hestia" rev-parse HEAD)" = d84cc0afba6e5ee785009aa04569d8a017e86a4a
test "$(git -C "$qa" rev-parse HEAD)" = 790a0af86aa4172312fd24756667863f3e477cda
docker build --build-context "hestia=$hestia" --tag "$image" deploy/mail-stage
export BAPX_MAIL_IMAGE_ID="$(docker image inspect "$image" --format '{{.Id}}')"
docker image inspect "$BAPX_MAIL_IMAGE_ID" --format 'STAGE image id={{.Id}} bytes={{.Size}}'

# Deterministic lifecycle guard: a reaped child PID must never be signaled
# (it may belong to a different process group by the time shutdown runs).
docker run --rm --network none --entrypoint python3 "$BAPX_MAIL_IMAGE_ID" -B -c '
import sys
sys.path.insert(0,"/opt/bapx-mail")
import stage
def unexpected(*_): raise AssertionError("reaped process group signal attempted")
stage.os.killpg=unexpected
class Reaped:
    pid=999
    def __init__(self,status): self.returncode=status
    def wait(self,*a,**kw): raise AssertionError("reaped child wait attempted")
for status in (0,1,-15): stage.terminate_group(Reaped(status))
stage.terminate_group(None)
print("PASS: already reaped native child is never signaled or waited")
'

docker run --rm --network none --entrypoint dpkg-query "$BAPX_MAIL_IMAGE_ID" \
  -W -f='${Package} ${Version}\n' exim4-daemon-heavy dovecot-core dovecot-imapd
docker run --rm --network none --entrypoint sh "$BAPX_MAIL_IMAGE_ID" -ec \
  'for p in hestia nginx apache2 mariadb-server mysql-server bind9 vsftpd proftpd-basic dovecot-pop3d clamav-daemon; do if dpkg-query -W -f="\${db:Status-Status}" "$p" 2>/dev/null | grep -qx installed; then echo "Unexpected package: $p"; exit 1; fi; done'
mkdir "$root/config" "$root/mail" "$root/queue"
sudo chown root:root "$root/config"
sudo chmod 700 "$root/config"
# Separate, hard-bounded mounts survive Docker container replacement but are
# disposed after this CI run. Never mount customer disks or use a host daemon.
sudo mount -t tmpfs -o size=64m,mode=0751,nosuid,nodev tmpfs "$root/mail"
sudo mount -t tmpfs -o size=32m,mode=0751,nosuid,nodev tmpfs "$root/queue"
sudo -E python3 - "$root/config" "$BAPX_MAIL_IMAGE_ID" <<'PY'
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
if docker run --rm --network bridge "$BAPX_MAIL_IMAGE_ID" >"$root/refusal" 2>&1; then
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
# An alternate Compose invocation must not silently bypass the swap cap.
cat >"$root/swap-override.yml" <<'YAML'
services:
  mail-stage:
    memswap_limit: 320m
YAML
if "${compose[@]}" -f "$root/swap-override.yml" run --rm mail-stage >"$root/refusal" 2>&1; then
    echo "Unexpected extra swap acceptance"; exit 1
fi
echo 'CHECK: nonzero swap refusal'
cat "$root/refusal"
grep -q 'zero extra swap required' "$root/refusal"
mkdir "$root/unbounded"
sudo chown root:root "$root/unbounded"
if BAPX_MAIL_DATA="$root/unbounded" "${compose[@]}" run --rm mail-stage >"$root/refusal" 2>&1; then
    echo "Unexpected unbounded storage acceptance"; exit 1
fi
echo 'CHECK: unbounded storage refusal'
cat "$root/refusal"
grep -q 'state filesystem capacity is not bounded' "$root/refusal"
test -z "$(sudo ls -A "$root/mail")" && test -z "$(sudo ls -A "$root/queue")"
echo 'PASS: startup refused network, permissive manifest, extra swap and unbounded state'
# Simulate interrupted first initialization without storing mail. The runtime
# must not adopt, delete or mutate either root; only this CI harness removes
# its own verified empty disposable marker after the refusal.
sudo mkdir -m 700 "$root/mail/interrupted-setup"
if "${compose[@]}" run --rm mail-stage >"$root/refusal" 2>&1; then
    echo "Unexpected partial state adoption"; exit 1
fi
cat "$root/refusal"
grep -q "incomplete stage state" "$root/refusal"
test "$(sudo ls -A "$root/mail")" = interrupted-setup && test -z "$(sudo ls -A "$root/queue")"
sudo rmdir "$root/mail/interrupted-setup"
echo "PASS: partial installation retained without adoption or deletion"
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
    import grp
    # Positive controls prove runuser executed under each real Unix identity
    # and can read/write its owned synthetic mailbox; negative tests therefore
    # cannot pass merely because runuser or the test command failed to start.
    probes={}
    for user,address,slot in ((OWNER[A],SUPPORT,1),(OWNER[B],OTHER,2)):
        require(run("runuser","-u",user,"--","id","-u").stdout.strip()==str(29000+slot),"tenant uid positive control failed")
        require(run("runuser","-u",user,"--","id","-g").stdout.strip()==str(grp.getgrnam("mail").gr_gid),"tenant gid positive control failed")
        require(str(grp.getgrnam("bapx-mail-auth").gr_gid) not in run("runuser","-u",user,"--","id","-G").stdout.split(),"tenant has auth group")
        probe=maildir(address)/".qa-owner-probe"
        script="import os, pathlib, sys; os.umask(0o077); p=pathlib.Path(sys.argv[1]); p.open('x').write('synthetic-owner-only'); assert p.read_text()=='synthetic-owner-only'"
        run("runuser","-u",user,"--","python3","-c",script,str(probe))
        require(probe.read_text()=="synthetic-owner-only" and probe.stat().st_uid==29000+slot,"tenant own file write failed")
        require(run("runuser","-u",user,"--","test","-r",str(probe)).returncode==0,"tenant own file read failed")
        probes[user]=probe
    print("PASS: both tenant effective UID/GID and owned file read/write positive controls")
    for user in OWNER.values():
        for domain,slot in OWNER.items():
            for directory in (ROOT/"tenants",ROOT/"tenants"/slot,ROOT/"tenants"/slot/"mail"/domain):
                require(directory.is_dir(),"expected tenant parent missing")
                require(run("runuser","-u",user,"--","ls","-A",str(directory),check=False).returncode==2,"mailbox parent enumeration not denied")
    print("PASS: both tenant mailbox parent enumerations denied")
    with smtp(SENDER) as client:
        require(client.mail(SENDER)[0]==250,"same-tenant sender denied")
        require(client.rcpt(OTHER)[0]>=500,"authenticated cross-tenant recipient accepted")
        require(client.rcpt(SUPPORT)[0]==250,"same-tenant recipient denied")
    print("PASS: native authenticated cross-tenant RCPT denied, same tenant accepted")
    for user,probe in probes.items():
        for sibling,other in probes.items():
            if sibling!=user:
                require(run("runuser","-u",user,"--","test","-r",str(other),check=False).returncode!=0,"tenant could read sibling probe")
        for command in ("/usr/sbin/exim4","/usr/sbin/sendmail"):
            require(run("runuser","-u",user,"--","test","-x",command,check=False).returncode!=0,"tenant could execute native administration binary")
        for path in ("/run/bapx-mail/tls/leaf.key", "/config/manifest.json", "/config/leaf.key", *[f"/etc/exim4/domains/{domain}/passwd" for domain in OWNER]):
            require(Path(path).is_file(),"expected private material missing")
            require(run("runuser","-u",user,"--","test","-r",path,check=False).returncode!=0,"mailbox tenant could read auth material")
        require(stat.S_ISSOCK(Path("/run/dovecot/auth-client").stat().st_mode),"expected native auth socket missing")
        require(run("runuser","-u",user,"--","test","-w","/run/dovecot/auth-client",check=False).returncode!=0,"mailbox tenant could use private auth socket")
    for user,probe in probes.items():
        run("runuser","-u",user,"--","rm",str(probe))
        require(not probe.exists(),"synthetic owner probe cleanup failed")
    print("PASS: sibling files, tenant native administration executable, auth hashes, TLS key and auth socket denied")
    original_phase1()
def qlogs(qid):
    path=Path("/var/spool/bapx-mail/logs/mainlog")
    return [x for x in path.read_text(errors="replace").splitlines() if qid in x.split()]

def hold_enqueue():
    wait_ready()
    mid,qid=send(SENDER,SUPPORT,"graceful native queue drain fixture",SENDER)
    require(queued(qid),"held message not in native queue")
    with imap(SUPPORT) as box: require(not search(box,mid),"held message arrived too soon")
    put(ROOT/"held-receipt.json",json.dumps({"mid":mid,"qid":qid}))
    print("PASS: actual accepted message pending while native runner is held")
def hold_received():
    wait_ready()
    receipt=json.loads((ROOT/"held-receipt.json").read_text())
    with imap(SUPPORT) as box: delivered(box,receipt["mid"])
    require(not queued(receipt["qid"]),"held message still queued")
    logs=qlogs(receipt["qid"])
    require(sum(" => " in x and SUPPORT in x and "T=local_delivery" in x for x in logs)==1,"held message delivered more than once")
    (ROOT/"held-receipt.json").unlink()
    print("PASS: actual held native queue delivered once after stop and replacement")

PY
    printf '%s()\n' "$1"
}
# Deliberately move the mutable build tag to a different local image. The
# reviewed startup must resolve the immutable ID, not the retagged alias.
wrong_image="$image-wrong"
wrong_container="$(docker create --network none --entrypoint /bin/true "$BAPX_MAIL_IMAGE_ID")"
docker commit --change 'LABEL io.bapx.qa.unreviewed=true' "$wrong_container" "$wrong_image" >/dev/null
docker rm "$wrong_container" >/dev/null
docker tag "$wrong_image" "$image"
test "$(docker image inspect "$image" --format '{{.Id}}')" != "$BAPX_MAIL_IMAGE_ID"
if BAPX_MAIL_IMAGE_ID="$image" bash deploy/mail-stage/start-stage.sh >"$root/refusal" 2>&1; then
    echo "Mutable stage image tag accepted"; exit 1
fi
grep -q 'requires an immutable local image ID' "$root/refusal"
bash deploy/mail-stage/start-stage.sh
id_before="$("${compose[@]}" ps -aq mail-stage)"
if ! test -n "$id_before"; then "${compose[@]}" logs --tail=80 mail-stage; exit 1; fi
test "$(docker inspect "$id_before" --format '{{.Image}}')" = "$BAPX_MAIL_IMAGE_ID"
echo "PASS: retagged alias cannot replace reviewed immutable stage image"
docker inspect "$id_before" --format 'STAGE network={{.HostConfig.NetworkMode}} root_read_only={{.HostConfig.ReadonlyRootfs}} memory={{.HostConfig.Memory}} memory_plus_swap={{.HostConfig.MemorySwap}} pids={{.HostConfig.PidsLimit}} cpu={{.HostConfig.NanoCpus}} port_bindings={{json .HostConfig.PortBindings}}'
test "$("${compose[@]}" exec -T mail-stage cat /sys/fs/cgroup/memory.swap.max)" = 0
echo "PASS: actual cgroup memory.swap.max=0"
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
bash deploy/mail-stage/start-stage.sh
id_after="$("${compose[@]}" ps -aq mail-stage)"
if ! test -n "$id_after" || test "$id_before" = "$id_after"; then "${compose[@]}" logs --tail=80 mail-stage; exit 1; fi
if ! fixture phase2 | "${compose[@]}" exec -T mail-stage python3 -; then
    "${compose[@]}" logs --tail=80 mail-stage
    exit 1
fi
docker stats --no-stream --format 'STAGE memory={{.MemUsage}} processes={{.PIDs}}' "$id_after"
"${compose[@]}" stop mail-stage
"${compose[@]}" rm -f mail-stage
# CI-only deterministic queue-start hold. The actual production supervisor
# is unmodified; only this disposable test entrypoint wraps its exact native
# queue child before exec. It then resumes the real Exim queue command.
cat >"$root/held.yml" <<'YAML'
services:
  mail-stage:
    entrypoint:
      - python3
      - -B
      - -c
      - |
        import sys, pathlib, subprocess
        sys.path.insert(0,"/opt/bapx-mail")
        import stage
        original=subprocess.Popen
        def held(args,*a,**kw):
            if args==[stage.EXIM,"-q"]:
                child=original([sys.executable,"-B","-c","import os,signal; os.kill(os.getpid(),signal.SIGSTOP); os.execv('/usr/sbin/exim4',['/usr/sbin/exim4','-q'])"],*a,**kw)
                pathlib.Path("/run/bapx-mail/qa-held").write_text(str(child.pid))
                return child
            return original(args,*a,**kw)
        subprocess.Popen=held
        try:
            stage.serve()
        except RuntimeError as error:
            print("Private stage refused:",str(error),flush=True)
            raise SystemExit(1)
YAML
held_compose=("${compose[@]}" -f "$root/held.yml")
"${held_compose[@]}" up -d --no-build
held_id="$("${held_compose[@]}" ps -aq mail-stage)"
# The wrapper PID is in the isolated container namespace, not a host PID.
ready=false
for i in $(seq 1 20); do
    if docker exec "$held_id" python3 -c 'from pathlib import Path; p=Path("/run/bapx-mail/qa-held"); assert p.exists(); assert next(x for x in Path("/proc/"+p.read_text()+"/status").read_text().splitlines() if x.startswith("State:")).split()[1]=="T"' >/dev/null 2>&1; then ready=true; break; fi
    sleep .2
done
test "$ready" = true
echo "CHECK: native queue child held before exec"
fixture hold_enqueue | "${held_compose[@]}" exec -T mail-stage python3 -
echo "CHECK: sending graceful TERM to isolated supervisor"
docker kill --signal TERM "$held_id" >/dev/null
echo "CHECK: TERM sent; verifying intake stopped while child held"
# Intake closed, held native child still alive; release before the bounded
# drain deadline. This proves graceful stop, not arbitrary crash atomicity.
docker exec "$held_id" python3 -c 'import socket,time; from pathlib import Path; p=Path("/run/bapx-mail/qa-held"); pid=p.read_text(); end=time.monotonic()+5
while time.monotonic()<end:
    with socket.socket() as s:
        if s.connect_ex(("127.0.0.1",2525))!=0: break
    time.sleep(.1)
else: raise RuntimeError("SMTP intake still open")
assert next(x for x in Path("/proc/"+pid+"/status").read_text().splitlines() if x.startswith("State:")).split()[1]=="T"'
echo "CHECK: intake closed and native queue child still held"
docker exec "$held_id" sh -c 'kill -CONT "$(cat /run/bapx-mail/qa-held)"'
echo "CHECK: resumed held native queue child"
exit_status="$(docker wait "$held_id")"; echo "CHECK: held supervisor exit=$exit_status"
test "$exit_status" = 0
docker logs "$held_id" 2>&1 | grep 'active native queue drained'
"${held_compose[@]}" rm -f mail-stage
bash deploy/mail-stage/start-stage.sh
fixture hold_received | "${compose[@]}" exec -T mail-stage python3 -
"${compose[@]}" stop mail-stage
"${compose[@]}" rm -f mail-stage
# A genuinely held queue exceeds its deadline: private stage stops nonzero,
# no restart loop, accepted native queue survives and operator restart drains it.
"${held_compose[@]}" up -d --no-build
held_id="$("${held_compose[@]}" ps -aq mail-stage)"
fixture hold_enqueue | "${held_compose[@]}" exec -T mail-stage python3 -
exit_status="$(docker wait "$held_id")"; echo "CHECK: held timeout supervisor exit=$exit_status"
test "$exit_status" = 1
docker logs "$held_id" 2>&1 | grep 'native queue runner timed out; operator recovery required'
test "$(docker inspect "$held_id" --format '{{.RestartCount}}')" = 0
"${held_compose[@]}" rm -f mail-stage
bash deploy/mail-stage/start-stage.sh
fixture hold_received | "${compose[@]}" exec -T mail-stage python3 -
"${compose[@]}" stop mail-stage
"${compose[@]}" rm -f mail-stage
echo 'PASS: bounded timeout failed closed without restart and pending native queue recovered on explicit replacement'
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
