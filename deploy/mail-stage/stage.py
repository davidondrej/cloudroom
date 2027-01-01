"""Private, local-only Hestia-derived mail stage entrypoint.

Python performs strict operator manifest validation, config materialization and
PID1 supervision; Exim and Dovecot own all mail protocols and storage.
No fixture credential, DNS client, public router or account activation.
"""
import grp
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import signal
import socket
import stat
import subprocess
import time
import uuid

MAIL = Path("/var/lib/bapx-mail")
QUEUE = Path("/var/spool/bapx-mail")
CFG = Path("/config")
RUNTIME = Path("/run/bapx-mail")
SOURCE = Path("/opt/bapx-mail/upstream")
EXIM = "/usr/sbin/exim4"
EXCONF = "/etc/exim4/exim4.conf"
DOVECONF = str(RUNTIME/"dovecot.conf")
MIB = 1024*1024
MAX_MAIL, MAX_QUEUE = 512*MIB, 128*MIB
AUTH_GROUP = "bapx-mail-auth"
PROVENANCE = {
    "exim4.conf.4.95.template": "12b29f3c3caa483d43850b6d091db6b01dd94159",
    "auth-passwdfile.conf.ext": "04a465413755122e1787c4028c88bfc67b0f9725",
    "90-quota.conf": "f8c903907f6c2967f4e059670f4b7bbd0bf31ee6",
    "LICENSE": "94a9ed024d3859793618152ea559a168bbcbb5e2",
}
DOMAIN = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.test\Z")
LOCAL = re.compile(r"[a-z0-9][a-z0-9._-]{0,62}\Z")
HASH = re.compile(r"\{BLF-CRYPT\}\$2[aby]\$(?:1[0-4])\$[./A-Za-z0-9]{53}\Z")

def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)

def run(*args, check=True):
    # Fixed native executable/operation set; hostname is validated .test and
    # mounted file paths are constructed internally. No shell interpretation.
    require(args[:2] in (("openssl","verify"),("openssl","x509"),("openssl","pkey"),
                         (EXIM,"-bV"),("doveconf","-c")),"unsupported native command")
    result = subprocess.run(args, shell=False, capture_output=True, text=True, timeout=25)
    if check and result.returncode:
        raise RuntimeError(f"{Path(args[0]).name} failed ({result.returncode})")
    return result

def no_duplicates(items):
    result = {}
    for key,value in items:
        require(key not in result, "duplicate manifest field")
        result[key] = value
    return result

def secret_file(name, private=False):
    p=CFG/name
    s=p.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_uid==0 and s.st_nlink==1,
            "configuration must be root-owned regular file")
    require(stat.S_IMODE(s.st_mode)==0o600 if private else not (s.st_mode & 0o022),
            "unsafe configuration file mode")
    require(0<s.st_size<=256*1024, "configuration file size outside bounds")
    return p

def manifest():
    raw=json.loads(secret_file("manifest.json",True).read_text(),object_pairs_hook=no_duplicates)
    require(type(raw) is dict and set(raw)=={"instanceId","hostname","domains"},
            "manifest fields invalid")
    ident=raw["instanceId"]
    require(type(ident) is str and str(uuid.UUID(ident))==ident, "invalid stage instance identifier")
    host=raw["hostname"]
    require(type(host) is str and len(host)<=253 and DOMAIN.fullmatch(host),
            "stage requires a private .test hostname")
    domains=raw["domains"]
    require(type(domains) is dict and 1<=len(domains)<=8, "domain count outside stage limits")
    slots=set(); total=0; count=0; topology={}
    for domain,d in domains.items():
        require(len(domain)<=253 and DOMAIN.fullmatch(domain) and type(d) is dict
                and set(d)=={"slot","mailboxes"}, "domain record invalid")
        slot=d["slot"]
        require(type(slot) is int and 1<=slot<=8 and slot not in slots, "tenant slots must be unique")
        slots.add(slot)
        boxes=d["mailboxes"]
        require(type(boxes) is dict and 1<=len(boxes)<=16, "mailbox count outside limits")
        topology[domain]={"slot":slot,"mailboxes":{}}
        for local,b in boxes.items():
            require(LOCAL.fullmatch(local) and type(b) is dict and set(b)=={"hash","quotaMiB"},
                    "mailbox record invalid")
            require(type(b["hash"]) is str and HASH.fullmatch(b["hash"]), "password hash invalid")
            q=b["quotaMiB"]
            require(type(q) is int and 1<=q<=64, "mailbox quota outside stage limits")
            count+=1; total+=q
            topology[domain]["mailboxes"][local]=q
    require(count<=32 and total<=256, "aggregate mailbox quota outside stage limits")
    return raw,topology,total

def mount_opts(path):
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        cols=line.split()
        if cols[4]==str(path):
            return set(cols[5].split(","))
    return set()

def partition(path,max_size):
    s=path.lstat()
    require(stat.S_ISDIR(s.st_mode) and s.st_uid==0 and os.path.ismount(path),
            "dedicated root-owned filesystem required")
    require("rw" in mount_opts(path) and s.st_dev!=Path("/").stat().st_dev,
            "dedicated writable state mount required")
    v=os.statvfs(path)
    require(8*MIB <= v.f_frsize*v.f_blocks <= max_size, "state filesystem capacity is not bounded")
    require(v.f_frsize*v.f_bavail >=4*MIB, "insufficient free stage filesystem space")
    return s.st_dev,v.f_frsize*v.f_blocks

def guard():
    require(os.getuid()==0 and Path("/.dockerenv").is_file(), "container root only")
    require(sorted(p.name for p in Path("/sys/class/net").iterdir())==["lo"],
            "network-none only; refuse external listeners")
    require("ro" in mount_opts(Path("/")) and "ro" in mount_opts(CFG) and
            CFG.lstat().st_uid==0 and stat.S_IMODE(CFG.stat().st_mode)==0o700,
            "read-only root and private configuration mount required")
    d1,capacity=partition(MAIL,MAX_MAIL)
    d2,_=partition(QUEUE,MAX_QUEUE)
    require(d1!=d2, "mail and queue must use different bounded filesystems")
    cg=Path("/sys/fs/cgroup")
    require((cg/"memory.max").read_text().strip().isdigit() and
            int((cg/"memory.max").read_text())<=256*MIB, "memory cap required")
    require((cg/"memory.swap.max").read_text().strip()=="0", "zero extra swap required")
    require((cg/"pids.max").read_text().strip().isdigit() and
            int((cg/"pids.max").read_text())<=64, "process cap required")
    quota,period=(cg/"cpu.max").read_text().split()
    require(quota.isdigit() and int(quota)<=int(period), "CPU cap required")
    require(re.search(r"(?m)^NoNewPrivs:\s+1$",Path("/proc/self/status").read_text()), "no-new-privileges required")
    auth=grp.getgrnam(AUTH_GROUP)
    require(set(auth.gr_mem)=={"Debian-exim","dovecot"} and
            not any(u.pw_gid==auth.gr_gid for u in pwd.getpwall()),"auth group must contain only service users")
    for slot in range(1,9):
        tenant=pwd.getpwnam(owner(slot))
        require(tenant.pw_uid==29000+slot and tenant.pw_gid==grp.getgrnam("mail").gr_gid
                and auth.gr_gid not in os.getgrouplist(tenant.pw_name,tenant.pw_gid),
                "mailbox tenant must not belong to auth group")
    binary=Path(EXIM).stat()
    require(binary.st_uid==0 and binary.st_gid==grp.getgrnam("Debian-exim").gr_gid
            and stat.S_IMODE(binary.st_mode)==0o4750,"private Exim executable mode required")
    require(not Path("/usr/local/hestia").exists(), "full panel prohibited")
    for name,wanted in PROVENANCE.items():
        data=(SOURCE/name).read_bytes()
        actual=hashlib.sha1(b"blob "+str(len(data)).encode()+b"\0"+data).hexdigest()
        require(actual==wanted, "upstream file provenance failed")
    return capacity

def put(path,text,mode=0o600,user="root",group="root"):
    p=Path(path)
    fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,mode)
    with os.fdopen(fd,"wb") as f:
        f.write(text.encode() if isinstance(text,str) else text)
        os.fchown(f.fileno(),pwd.getpwnam(user).pw_uid,grp.getgrnam(group).gr_gid)
        os.fchmod(f.fileno(),mode)
        f.flush(); os.fsync(f.fileno())

def directory(path,mode=0o700,user="root",group="root",create=True):
    p=Path(path)
    uid=pwd.getpwnam(user).pw_uid; gid=grp.getgrnam(group).gr_gid
    if create:
        p.mkdir()
        os.chown(p,uid,gid); p.chmod(mode)
    s=p.lstat()
    require(stat.S_ISDIR(s.st_mode) and s.st_uid==uid and s.st_gid==gid
            and stat.S_IMODE(s.st_mode)==mode, "state directory ownership/mode mismatch")

def owner(slot):
    return f"bapx-mail-{slot}"

def prepare_state(raw,topology,capacity,total):
    require(total*MIB <= capacity*0.75, "declared quotas exceed bounded mail capacity")
    # Bind state identity and topology to both volumes. No implicit migration,
    # adoption, resize, removal or repair of nonempty/unmatched volumes.
    marker=json.dumps({"instanceId":raw["instanceId"],"hostname":raw["hostname"],
                       "topology":topology},sort_keys=True,separators=(",",":"))+"\n"
    marks=[MAIL/"stage-identity.json",QUEUE/"stage-identity.json"]
    fresh=all(not any(x.iterdir()) for x in (MAIL,QUEUE))
    if not fresh:
        for p in marks:
            try: s=p.lstat()
            except FileNotFoundError:
                raise RuntimeError("incomplete stage state; preserve both volumes for operator recovery") from None
            require(stat.S_ISREG(s.st_mode) and s.st_uid==0 and s.st_nlink==1
                    and stat.S_IMODE(s.st_mode)==0o600 and p.read_text()==marker,
                    "unmatched stage identity/topology; refuse automatic migration")
    else:
        os.chown(MAIL,0,grp.getgrnam("mail").gr_gid); MAIL.chmod(0o751)
        os.chown(QUEUE,0,grp.getgrnam("mail").gr_gid); QUEUE.chmod(0o751)
    directory(MAIL,0o751,group="mail",create=False)
    directory(QUEUE,0o751,group="mail",create=False)
    directory(MAIL/"tenants",0o711,create=fresh)
    directory(MAIL/"dovecot-state",0o755,create=fresh)
    directory(QUEUE/"spool",0o750,"Debian-exim","Debian-exim",create=fresh)
    directory(QUEUE/"logs",0o750,"Debian-exim","Debian-exim",create=fresh)
    for domain,d in raw["domains"].items():
        usr=owner(d["slot"])
        tenant=MAIL/"tenants"/usr
        for p in (tenant, tenant/"mail", tenant/"mail"/domain):
            # Root-owned, traverse-only ancestors do not reveal mailbox names
            # to any tenant and cannot be chmodded or renamed by a mailbox UID.
            directory(p,0o711,create=fresh)
        for local in d["mailboxes"]:
            home=tenant/"mail"/domain/local
            directory(home,0o700,usr,"mail",create=fresh)
            for sub in ("cur","new","tmp"):
                directory(home/sub,0o700,usr,"mail",create=fresh)
    if fresh:
        for p in marks:
            put(p,marker)
            fd=os.open(p.parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
            try: os.fsync(fd)
            finally: os.close(fd)

def materialize(raw):
    directory(RUNTIME,0o751,group=AUTH_GROUP)
    directory(RUNTIME/"domains",0o750,group=AUTH_GROUP)
    directory(RUNTIME/"tls",0o750,group=AUTH_GROUP)
    for domain,d in raw["domains"].items():
        usr=owner(d["slot"])
        records=[]
        directory(RUNTIME/"domains"/domain,0o750,group=AUTH_GROUP)
        for local,b in d["mailboxes"].items():
            home=MAIL/"tenants"/usr/"mail"/domain/local
            q=b["quotaMiB"]
            records.append(f'{local}:{b["hash"]}:{usr}:mail::{home}:{q}:userdb_quota_storage_size={q}M\n')
        put(RUNTIME/"domains"/domain/"passwd","".join(records),0o640,"dovecot",AUTH_GROUP)
    ca=secret_file("ca.crt")
    cert=secret_file("leaf.crt")
    key=secret_file("leaf.key",True)
    run("openssl","verify","-x509_strict","-purpose","sslserver","-verify_hostname",
        raw["hostname"],"-CAfile",str(ca),str(cert))
    require(run("openssl","x509","-in",str(cert),"-pubkey","-noout").stdout==
            run("openssl","pkey","-in",str(key),"-pubout","-passin","pass:").stdout,
            "TLS private key does not match leaf")
    put(RUNTIME/"tls"/"leaf.crt",cert.read_bytes(),0o644)
    put(RUNTIME/"tls"/"leaf.key",key.read_bytes(),0o640,group=AUTH_GROUP)

def stanza(template, name):
    match = re.search(r"(?m)^" + re.escape(name) + r":\n(?:[^\n]*\n)*?(?=\n\S|\n\n|\Z)", template)
    require(match is not None, "missing exact Hestia stanza "+name)
    return match.group(0).strip("\n")

def configure(raw):
    exim = (SOURCE/"exim4.conf.4.95.template").read_text()
    localuser = stanza(exim, "localuser")
    transport = stanza(exim, "local_delivery")
    # Stable Ubuntu installer chooses the detainted 4.95 template for Exim
    # 4.99. Apply its exact Dovecot 2.4 home-path substitution, not a raw
    # domain expansion. The other router/transport bytes remain unmodified.
    old = "  directory = \"${extract{5}{:}{${lookup{$local_part}lsearch{/etc/exim4/domains/${lookup{$domain}dsearch{/etc/exim4/domains/}}/passwd}}}}/mail/${lookup{$domain}dsearch{/etc/exim4/domains/}}/${lookup{$local_part}dsearch{${extract{5}{:}{${lookup{$local_part}lsearch{/etc/exim4/domains/${lookup{$domain}dsearch{/etc/exim4/domains/}}/passwd}}}}/mail/${lookup{$domain}dsearch{/etc/exim4/domains/}}}}\""
    replacement = "  directory = \"${extract{5}{:}{${lookup{$local_part}lsearch{/etc/exim4/domains/${lookup{$domain}dsearch{/etc/exim4/domains/}}/passwd}}}}\""
    require(transport.count(old) == 1 and "maildir_use_size_file" in transport
            and "dsearch{/etc/exim4/domains/}" in localuser, "stock Exim transport drift")
    transport = transport.replace(old, replacement)
    auth = "\n\n".join(stanza(exim,n) for n in ("dovecot_plain","dovecot_login"))
    require("driver = dovecot" in auth and "/run/dovecot/auth-client" in auth, "native auth seam drift")
    # An explicit isolated local-only ACL. Deliberately omit Hestia's
    # trusted-loopback shortcut, remote routers, forwarding and system filter.
    config = """
primary_hostname = @HOSTNAME@
exim_user = Debian-exim
exim_group = bapx-mail-auth
add_environment = <; PATH=/bin:/usr/bin
keep_environment =
local_interfaces = 127.0.0.1
daemon_smtp_ports = 2525
smtp_accept_max = 16
smtp_accept_max_per_host = 8
smtp_receive_timeout = 30s
message_size_limit = 2M
# With no-new-privileges, SMTP children must only queue. The root PID1
# invokes native queue runs; Exim drops to each mailbox's ordinary uid.
queue_only = true
disable_ipv6 = true
spool_directory = /var/spool/bapx-mail/spool
log_file_path = /var/spool/bapx-mail/logs/%slog
domainlist local_domains = dsearch;/etc/exim4/domains/
tls_advertise_hosts = *
tls_certificate = /run/bapx-mail/tls/leaf.crt
tls_privatekey = /run/bapx-mail/tls/leaf.key
auth_advertise_hosts = ${if eq{$tls_in_cipher}{}{}{*}}
never_users = root
host_lookup =
rfc1413_query_timeout = 0s
acl_smtp_mail = check_mail
acl_smtp_rcpt = check_rcpt
acl_smtp_data = check_data

begin acl
check_mail:
  deny authenticated = *
       condition = ${if eqi{$sender_address}{$authenticated_id}{no}{yes}}
       message = Authenticated sender mismatch
  deny !authenticated = *
       sender_domains = +local_domains
       message = Local sender requires authentication
  accept
check_rcpt:
  deny domains = !+local_domains
       message = Private stage forbids relay
  deny authenticated = *
       condition = ${if eqi{$domain}{${domain:$authenticated_id}}{no}{yes}}
       message = Private stage tenant recipient mismatch
  require verify = recipient
  accept
check_data:
  deny !verify = header_syntax
       message = Invalid message headers
  deny !encrypted = *
       message = TLS is required for local delivery
  deny authenticated = *
       condition = ${if eqi{${address:$h_from:}}{$authenticated_id}{no}{yes}}
       message = Authenticated From mismatch
  deny !authenticated = *
       condition = ${if match_domain{${domain:$h_from:}}{+local_domains}{yes}{no}}
       message = Local From requires authentication
  accept

begin authenticators
""" + auth + "\n\nbegin routers\n" + localuser + "\n\nbegin transports\n" + transport + """
 
begin retry
* * F,2h,15m; G,16h,1h,1.5; F,4d,6h
"""
    put(RUNTIME/"exim.conf", config.replace("@HOSTNAME@",raw["hostname"]), 0o644)
    # Preserve exact stable passdb/userdb and the reviewed Maildir overlay.
    dov = """
dovecot_config_version = 2.4.0
dovecot_storage_version = 2.4.0
protocols = imap
listen = 127.0.0.1
base_dir = /run/dovecot/
state_dir = /var/lib/bapx-mail/dovecot-state
log_path = /dev/stderr
info_log_path = /dev/stderr
default_login_user = dovecot
auth_allow_cleartext = no
auth_username_format = %{user | lower}
auth_mechanisms = plain login
mail_privileged_group = mail
mail_access_groups = mail
mail_driver = maildir
mail_home = ~
mail_path = ~
mail_plugins = quota
protocol imap {
  mail_plugins = quota imap_quota
}
ssl = required
ssl_min_protocol = TLSv1.2
ssl_server_cert_file = /run/bapx-mail/tls/leaf.crt
ssl_server_key_file = /run/bapx-mail/tls/leaf.key
service imap-login {
  inet_listener imap {
    port = 0
  }
  inet_listener imaps {
    port = 2993
    ssl = yes
  }
}
service auth {
  user = dovecot
  extra_groups = bapx-mail-auth
  unix_listener auth-client {
    group = bapx-mail-auth
    mode = 0660
    user = dovecot
  }
}
!include /opt/bapx-mail/upstream/auth-passwdfile.conf.ext
!include /opt/bapx-mail/upstream/90-quota.conf
""".strip()+"\n"
    put(DOVECONF, dov, 0o644)
    result = run(EXIM, "-bV", check=False)
    if result.returncode:
        raise RuntimeError("Invalid Exim configuration")
    require(EXCONF in result.stdout, "Exim did not select the exact ordinary stage configuration")
    result = run("doveconf","-c",DOVECONF,"-n",check=False)
    if result.returncode:
        raise RuntimeError("Invalid Dovecot configuration")
    require(re.search(r"(?m)^\s*(?:quota_driver|driver)\s*=\s*maildir\s*$", result.stdout),
            "native Dovecot does not show effective Maildir quota driver")


def acquire_state_locks():
    locks=[]
    try:
        for p in (MAIL,QUEUE):
            fd=os.open(p,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
            locks.append(fd)
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError:
        raise RuntimeError("state filesystem already owned by running stage")
    return locks

def terminate_group(child,timeout=3):
    """Stop only a dedicated child process group, including native descendants."""
    if child is None or child.returncode is not None: return
    try: os.killpg(child.pid,signal.SIGTERM)
    except ProcessLookupError: pass
    try: child.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        try: os.killpg(child.pid,signal.SIGKILL)
        except ProcessLookupError: pass
        try: child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            raise RuntimeError("native process did not stop; operator recovery required") from None
    # Do not signal a process-group ID after its leader has been reaped;
    # an unrelated newly spawned process could reuse that numeric ID.

def serve():
    capacity=guard()
    locks=acquire_state_locks()  # held by PID1 until death; never inherited by children
    raw,topology,total=manifest()
    require(socket.gethostname()==raw["hostname"],"container hostname must match private manifest")
    # Validate all mounted credential files and TLS before touching state.
    materialize(raw)
    prepare_state(raw,topology,capacity,total)
    configure(raw)
    directory(Path("/run/dovecot"),0o755)
    dovecot=smtp=queue_job=None
    next_queue=time.monotonic()
    queue_started=0.0
    stopping=False
    def stop(*_):
        nonlocal stopping
        stopping=True
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    graceful=False
    try:
        dovecot=subprocess.Popen(["dovecot","-F","-c",DOVECONF],start_new_session=True)
        smtp=subprocess.Popen([EXIM,"-bdf"],start_new_session=True)
        print("private mail stage started",flush=True)
        while not stopping:
            require(dovecot.poll() is None and smtp.poll() is None,"native daemon exited")
            now=time.monotonic()
            if queue_job is not None:
                if queue_job.poll() is not None:
                    require(queue_job.returncode==0,"native queue runner failed")
                    queue_job=None
                    next_queue=now+3
                else:
                    require(now-queue_started<=25,"native queue runner timed out; operator recovery required")
            if queue_job is None and now>=next_queue and not stopping:
                # Single native queue run, already effective root, so native
                # local_delivery can drop to the owner without setuid regain.
                # Never force retries or launch a second concurrent runner.
                queue_job=subprocess.Popen([EXIM,"-q"],start_new_session=True)
                queue_started=now
            time.sleep(.5)
        graceful=True
    finally:
        # Stop accepting SMTP and its active protocol sessions before draining
        # the already-started native queue. No new scheduled run on shutdown.
        terminate_group(smtp)
        drain_error=None
        if queue_job is not None:
            if graceful:
                remaining=max(0,25-(time.monotonic()-queue_started))
                print("private stage intake stopped; draining active native queue",flush=True)
                try:
                    if queue_job.wait(timeout=remaining)!=0:
                        drain_error="native queue drain failed; operator recovery required"
                    else:
                        print("private stage active native queue drained",flush=True)
                        queue_job=None
                except subprocess.TimeoutExpired:
                    drain_error="native queue drain timed out; operator recovery required"
            terminate_group(queue_job)
        terminate_group(dovecot)
        for fd in locks: os.close(fd)
        if drain_error: raise RuntimeError(drain_error)

if __name__=="__main__":
    try:
        serve()
    except (RuntimeError,ValueError,KeyError,OSError) as exc:
        # Avoid traceback/manifest values/credentials in container logs.
        print("Private stage refused:",str(exc) if type(exc) is RuntimeError else type(exc).__name__,flush=True)
        raise SystemExit(1)
