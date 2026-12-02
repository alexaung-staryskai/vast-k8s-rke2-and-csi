#!/usr/bin/env bash
# Installs, configures and reverts the VAST CSI (NFS) and COSI (S3) drivers on the RKE2 cluster.
# Runs on your computer. Helm and kubectl run on the control plane over SSH.
# k8s-manager copy of vast/vast.sh. Differences are listed in ../CHANGES.md.
set -euo pipefail
cd "$(dirname "$0")"; HERE=$PWD; RKE=$HERE/../rke2
# One state folder and one folder of generated files per k8s-manager profile.
RST=${K8SM_STATE:-$RKE/state} GEN=${K8SM_GENERATED:-$HERE/generated}
. ./vast.env
usage(){ cat <<'U'
usage: ./vast.sh COMMAND [csi|cosi|all] [options]     (default: all)

commands:
  preflight   check the nodes and the cluster; changes nothing
  install     install Helm and the drivers. Does not contact VAST, needs no credentials
  verify      check the VAST settings and reach every VIP from every node; changes nothing
  configure   verify, generate YAML files from templates/ into generated/TENANT/, then create
              the secret and the storage, snapshot and bucket classes
  status      show what is installed
  revert      remove the drivers, and Helm if this script installed it

options for verify and configure (the password or token is prompted for):
  --vms HOST              VMS host name or IP
  --tenant NAME           VAST tenant
  --vip-pool NAME         VIP pool, in that tenant
  --nfs-policy NAME       view policy for CSI, in that tenant
  --s3-policy NAME        view policy for COSI, in that tenant
  --path PATH             directory on VAST for all volumes and buckets, for example /k8s-demo
  --auth token|password   API token of a user of that tenant (default), or --user and a password
  --user NAME             VMS user, only with --auth password
  --ca FILE               CA certificate, if VMS does not use a publicly trusted one
  --s3-scheme https|http  S3 endpoint (default https)
  --nfs-multipath auto|on|off
                          configure csi: add the VAST NFS multipath mount options (nconnect, remoteports
                          over all VIPs of the pool) to the storage class. auto (default): only if the
                          VAST NFS client is loaded on both workers (kmm/kmm.sh install)
other options:
  --yes                   do not ask for confirmation
SSH password: prompted for, or SSH_PASS. VMS secret: prompted for, or VMS_SECRET. Neither is saved.
U
exit "${1:-1}"; }
die(){ echo "ERROR: $*" >&2; exit 1; }
say(){ printf '\n== %s\n' "$*"; }
CMD=${1:-}; [ $# -gt 0 ] && shift
WHAT=all YES=0 MP=auto VIPS='' NFSOPTS='[]' VMS='' TENANT='' POOL='' NFSP='' S3P='' VPATH='' AUTH=token VUSER='' CA='' SCHEME=https
while [ $# -gt 0 ]; do
  case "$1" in --vms|--tenant|--vip-pool|--nfs-policy|--s3-policy|--path|--auth|--user|--ca|--s3-scheme|--nfs-multipath)
    case "${2:-}" in ''|-*) die "$1 needs a value";; esac;; esac
  case "$1" in
  --vms) VMS=$2; shift;; --tenant) TENANT=$2; shift;; --vip-pool) POOL=$2; shift;; --nfs-policy) NFSP=$2; shift;;
  --s3-policy) S3P=$2; shift;; --path) VPATH=$2; shift;; --auth) AUTH=$2; shift;; --user) VUSER=$2; shift;;
  --ca) CA=$2; shift;; --s3-scheme) SCHEME=$2; shift;; --nfs-multipath) MP=$2; shift;;
  --yes) YES=1;; csi|cosi|all) WHAT=$1;; -h|--help) usage 0;; *) die "unknown argument: $1";; esac; shift; done
case "$CMD" in preflight|install|verify|configure|status|revert) ;; -h|--help|help) usage 0;; *) usage;; esac
has(){ [ "$WHAT" = all ] || [ "$WHAT" = "$1" ]; }
# Everything below ends up in YAML or in a remote command, so allow only plain characters.
plain(){ [[ $2 =~ ^[A-Za-z0-9._:@+-]+$ ]] || die "$1: '$2' has characters that are not allowed"; }
if [ "$CMD" = verify ] || [ "$CMD" = configure ]; then
  VMS=${VMS#https://}; VMS=${VMS%/}
  for v in "--vms:$VMS" "--tenant:$TENANT" "--vip-pool:$POOL"; do [ -n "${v#*:}" ] || die "missing ${v%%:*}"; plain "${v%%:*}" "${v#*:}"; done
  case $TENANT in .*) die "--tenant: a name starting with . is not allowed";; esac   # it becomes a folder name
  if has csi; then [ -n "$NFSP" ] || die "missing --nfs-policy"; plain --nfs-policy "$NFSP"; fi
  if has cosi; then [ -n "$S3P" ] || die "missing --s3-policy"; plain --s3-policy "$S3P"; fi
  [[ $VPATH =~ ^(/[A-Za-z0-9._-]+)+$ ]] || die "--path must be a directory such as /k8s-demo, and not /"
  case "/$VPATH/" in */../*|*/./*) die "--path must not contain . or ..";; esac
  case $AUTH in token) [ -z "$VUSER" ] || die "--user is only for --auth password";; password) [ -n "$VUSER" ] || die "--auth password needs --user"; plain --user "$VUSER";; *) die "--auth is token or password";; esac
  case $SCHEME in http|https) ;; *) die "--s3-scheme is http or https";; esac
  case $MP in auto|on|off) ;; *) die "--nfs-multipath is auto, on or off";; esac
  [ -z "$CA" ] || [ -r "$CA" ] || die "cannot read $CA"
  command -v python3 >/dev/null || die "python3 is needed on this computer"
fi

[ -r "$RST/cluster.env" ] || die "no cluster found: install RKE2 first with rke2/rke2.sh"
read -r CP_IP W1_IP W2_IP < "$RST/cluster.env"
. "$RKE/config.env"; if [ -n "${K8SM_PROFILE_ENV:-}" ]; then . "$K8SM_PROFILE_ENV"; elif [ -f "$RKE/config.local.env" ]; then . "$RKE/config.local.env"; fi
if [ -z "${SSH_PASS:-}" ]; then read -rsp "SSH/sudo password for $SSH_USER: " SSH_PASS; echo; fi
export SSH_PASS
NOPASS=''; umask 077; TMP=$(mktemp -d /tmp/vast.XXXXXX)
printf '#!/bin/sh\nprintf "%%s\\n" "$SSH_PASS"\n' > "$TMP/askpass"; chmod 700 "$TMP/askpass"
export SSH_ASKPASS="$TMP/askpass" SSH_ASKPASS_REQUIRE=force DISPLAY="${DISPLAY:-:0}"
SSH_OPTS=(-p "$SSH_PORT" -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=\"$RST/known_hosts\"" -o ConnectTimeout=10
  -o NumberOfPasswordPrompts=1 -o ControlMaster=auto -o ControlPath="$TMP/%C" -o ControlPersist=60 -o ServerAliveInterval=15 -o LogLevel=ERROR)
NODES="control-plane worker-1 worker-2"
ip_of(){ case "$1" in control-plane) echo "$CP_IP";; worker-1) echo "$W1_IP";; worker-2) echo "$W2_IP";; esac; }
on(){ local n=$1; shift; ssh "${SSH_OPTS[@]}" "$SSH_USER@$(ip_of "$n")" "$@"; }
cleanup(){ local n; [ -z "$NOPASS" ] || root "rm -rf $CACHE" </dev/null 2>/dev/null || true
  for n in $NODES; do ssh "${SSH_OPTS[@]}" -O exit "$SSH_USER@$(ip_of "$n")" 2>/dev/null || true; done; rm -rf "$TMP"; }
trap cleanup EXIT; trap 'exit 130' INT TERM PIPE
# Runs a command on the control plane as root, passing stdin through to it.
STATE=/var/lib/vast-demo CACHE=/run/vast-demo-cache-$$   # /run is in memory, and the cache is removed on exit
# Send the password only if sudo will really read it. Otherwise it would become part of the data.
root(){ if [ "$NOPASS" = yes ]; then on control-plane "sudo -n $*"; else { printf '%s\n' "$SSH_PASS"; cat; } | on control-plane "sudo -k -S -p '' $*"; fi; }
root_init(){ local t
  NOPASS=$(on control-plane "if sudo -n -k true 2>/dev/null; then echo yes; else echo no; fi" </dev/null) || die "cannot log in to $CP_IP"
  root true </dev/null || die "sudo failed on control-plane"
  # Prove that data arrives unchanged before anything is written or run.
  t="probe-$$-$RANDOM"; [ "$(printf '%s\nline2\n' "$t" | root cat)" = "$t"$'\n'line2 ] || die "data does not arrive unchanged through sudo; stopping before anything is written"; }
K="/var/lib/rancher/rke2/bin/kubectl --kubeconfig /etc/rancher/rke2/rke2.yaml --cache-dir=$CACHE --request-timeout=60s"
k(){ root "$K $*" </dev/null; }
kin(){ root "$K $*"; }
h(){ root "env KUBECONFIG=/etc/rancher/rke2/rke2.yaml HOME=$CACHE KUBECACHEDIR=$CACHE HELM_CACHE_HOME=$CACHE HELM_CONFIG_HOME=$CACHE HELM_DATA_HOME=$CACHE $STATE/helm $*" </dev/null; }
confirm(){ [ $YES = 1 ] && return; local r; read -rp "$1 Type '$2' to continue: " r; [ "$r" = "$2" ] || die "cancelled"; }
sha(){ (sha256sum "$1" 2>/dev/null || shasum -a 256 "$1") | cut -d' ' -f1; }
fetch(){ curl -fsSL -m 180 --retry 3 "$1" -o "$2" || die "cannot download $1"; [ "$(sha "$2")" = "$3" ] || die "checksum mismatch: $1"; }
# Written under a temporary name, and used only if the checksum on the node matches.
upload(){ local got; root "sh -c 'umask 077; cat > $2.part'" < "$1"; got=$(root "sha256sum $2.part" </dev/null | cut -d' ' -f1)
  [ "$got" = "$(sha "$1")" ] || { root "rm -f $2.part" </dev/null; die "upload of $2 was damaged and has been removed"; }
  root "mv $2.part $2" </dev/null; }
MARK="vast-demo/installed=true"
# $1 may carry a namespace, as in "-n NS secret".
# An API error must stop the script. Reading it as "not there" could make revert skip something.
exists(){ local v; v=$(k get $1 "$2" --ignore-not-found -o name) || die "the cluster did not answer (looking for $2). Nothing more was done"; [ -n "$v" ]; }
ours(){ local v; v=$(k get "$1" "$2" --ignore-not-found -o "'jsonpath={.metadata.labels.vast-demo/installed}'") || die "the cluster did not answer (looking for $2). Nothing more was done"; [ "$v" = true ]; }

cat > "$TMP/node.sh" <<'N'
bad=0; ok(){ echo "  ok    $*"; }; no(){ echo "  FAIL  $*"; bad=1; }; wa(){ echo "  warn  $*"; }
command -v mount.nfs >/dev/null || [ -x /sbin/mount.nfs ] && ok "NFS client installed" || no "NFS client missing (Rocky: nfs-utils, Ubuntu: nfs-common)"
if command -v getenforce >/dev/null && [ "$(getenforce)" = Enforcing ]; then
  [ "$(getsebool virt_use_nfs 2>/dev/null | awk '{print $3}')" = on ] && ok "SELinux enforcing, virt_use_nfs on" || no "SELinux: virt_use_nfs is off, pods could not use NFS volumes"; fi
v=$(df -Pm /var/lib | awk 'NR==2{print $4}'); [ "$v" -ge 5000 ] && ok "$v MB free" || no "$v MB free on /var/lib, need 5 GB"
for u in https://index.docker.io/v2/ https://registry.k8s.io/v2/; do g=0; for i in 1 2 3 4 5; do curl -s -m 8 -o /dev/null $u && g=$((g+1)); done
  [ $g = 5 ] && ok "reaches $u" || { [ $g -ge 3 ] && wa "unreliable: $u $g/5" || no "cannot reach $u: $g/5"; }; done
exit $bad
N
preflight(){ local n bad=0 v
  for n in $NODES; do say "preflight $n ($(ip_of "$n"))"; on "$n" 'bash -s' < "$TMP/node.sh" || bad=1; done
  say "preflight cluster"
  v=$(k get nodes --no-headers) || die "the cluster did not answer"
  v=$(echo "$v" | awk '$2!="Ready"{print $1}' | xargs); [ -z "$v" ] && echo "  ok    all nodes Ready" || { echo "  FAIL  not Ready: $v"; bad=1; }
  v=$(k get crd volumesnapshots.snapshot.storage.k8s.io --ignore-not-found -o name); [ -n "$v" ] && echo "  ok    snapshot CRDs present (RKE2's own, left alone)" || { echo "  FAIL  snapshot CRDs missing"; bad=1; }
  if has csi; then
    if exists csidriver csi.vastdata.com && ! exists_ours vast-csi; then echo "  FAIL  another VAST CSI driver is installed"; bad=1; else echo "  ok    no foreign VAST CSI driver"; fi
    if exists ns vast-csi && ! ours ns vast-csi; then echo "  FAIL  namespace vast-csi exists and is not ours"; bad=1; fi; fi
  if has cosi; then
    if exists ns vast-cosi && ! ours ns vast-cosi; then echo "  FAIL  namespace vast-cosi exists and is not ours"; bad=1; fi
    if exists crd buckets.objectstorage.k8s.io && ! ours crd buckets.objectstorage.k8s.io; then echo "  FAIL  COSI CRDs exist and are not ours"; bad=1; else echo "  ok    no foreign COSI CRDs"; fi; fi
  [ $bad = 0 ] || die "preflight failed; nothing was changed"; }
exists_ours(){ ours ns "$1"; }

get_helm(){ local arch
  root "test -x $STATE/helm" </dev/null && { echo "Helm already installed in $STATE"; return; }
  arch=$(on control-plane uname -m); case $arch in x86_64) arch=amd64;; aarch64) arch=arm64;; *) die "unsupported CPU $arch";; esac
  eval "v=\$HELM_SHA_$arch"; fetch "https://get.helm.sh/helm-$HELM_VERSION-linux-$arch.tar.gz" "$TMP/helm.tgz" "$v"
  tar xzf "$TMP/helm.tgz" -C "$TMP" "linux-$arch/helm"
  root "mkdir -p -m 700 $STATE" </dev/null
  upload "$TMP/linux-$arch/helm" "$STATE/helm.new"
  root "sh -c 'chmod 755 $STATE/helm.new && mv $STATE/helm.new $STATE/helm && chmod 755 $STATE'" </dev/null
  # Make it a normal command too, unless the VM already has one.
  root "sh -c 'if [ ! -e /usr/local/bin/helm ] && [ ! -L /usr/local/bin/helm ]; then ln -s $STATE/helm /usr/local/bin/helm; fi'" </dev/null
  h version --short; }
ns_create(){ exists ns "$1" || { printf 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: %s\n  labels:\n    vast-demo/installed: "true"\n' "$1" | kin create -f -; }; ours ns "$1" || die "namespace $1 is not ours"; }
release(){ local c=$1 ns=$2; h upgrade --install "$c" "$STATE/$c.tgz" -n "$ns" -f "$STATE/$c-values.yaml" --atomic --timeout 10m >/dev/null || {
    root "sh -c 'if [ -f $STATE/$c-values.old ]; then mv $STATE/$c-values.old $STATE/$c-values.yaml; fi'" </dev/null
    die "Helm could not install $c and rolled it back. Look at: kubectl -n $ns get events"; }; h list -n "$ns"; }
do_install(){ local c
  preflight
  confirm "Helm and the $WHAT driver(s) will be installed on $CP_IP, $W1_IP and $W2_IP. VAST is not contacted." install
  say "Helm $HELM_VERSION on control-plane"; get_helm
  for c in csi cosi; do has $c || continue
    eval "v=\$VAST$(echo $c | tr a-z A-Z)_SHA"
    say "VAST $c driver $DRIVER_VERSION"
    fetch "https://github.com/vast-data/vast-csi/releases/download/helm-vast$c-$DRIVER_VERSION/vast$c-$DRIVER_VERSION.tgz" "$TMP/vast$c.tgz" "$v"
    upload "$TMP/vast$c.tgz" "$STATE/vast$c.tgz"
    if [ $c = cosi ]; then
      exists crd buckets.objectstorage.k8s.io || { kin create -f - < cosi-v0.2.2.yaml; for r in $COSI_CRDS; do k label crd "$r" $MARK >/dev/null; done; k label ns container-object-storage-system $MARK >/dev/null; }
      k -n container-object-storage-system rollout status deploy/container-object-storage-controller --timeout=300s --request-timeout=0 || die "the COSI controller did not start"
    fi
    ns_create vast-$c
    root "test -f $STATE/vast$c-values.yaml" </dev/null || { base_values $c > "$TMP/v.yaml"; upload "$TMP/v.yaml" "$STATE/vast$c-values.yaml"; }
    release vast$c vast-$c
  done
  say "installed. Next: ./vast.sh configure (see --help)"; }
COSI_CRDS="bucketaccessclasses.objectstorage.k8s.io bucketaccesses.objectstorage.k8s.io bucketclaims.objectstorage.k8s.io bucketclasses.objectstorage.k8s.io buckets.objectstorage.k8s.io"
base_values(){ echo "verifySsl: true"; if [ "$1" = csi ]; then printf 'node:\n  propagateHostMountOptions: false\n'; fi; }

# --- VAST side: read-only calls only ---
api(){ # GET path. The secret goes to curl on stdin, never on a command line.
  { if [ "$AUTH" = token ]; then printf 'header = "Authorization: Api-Token %s"\n' "$VMS_SECRET"
    else printf 'user = "%s:%s"\nheader = "X-Tenant-Name: %s"\n' "$VUSER" "$(printf %s "$VMS_SECRET" | sed 's/\\/\\\\/g; s/"/\\"/g')" "$TENANT"; fi
    [ -z "$CA" ] || printf 'cacert = "%s"\n' "$CA"; } | curl -sS -m 30 -G -K - -w '\n%{http_code}' "$@"; }
get(){ local out code; out=$(api "https://$VMS/api/v8/$1/" --data-urlencode page_size=1000) || die "cannot reach VMS at $VMS"
  code=${out##*$'\n'}; [ "$code" = 200 ] || die "VMS answered HTTP $code for $1. Check the token or password, the tenant and the user's permissions (Logical realm)"
  printf '%s' "${out%$'\n'*}"; }
ask_secret(){ if [ -z "${VMS_SECRET:-}" ]; then read -rsp "VMS $( [ $AUTH = token ] && echo 'API token' || echo "password for $VUSER"): " VMS_SECRET; echo; fi
  [ -n "$VMS_SECRET" ] || die "empty"; case $VMS_SECRET in *$'\n'*) die "the secret must be one line";; esac
  [ $AUTH = password ] || plain "API token" "$VMS_SECRET"; }
cat > "$TMP/vast.py" <<'P'
import json,sys,ipaddress
d=sys.argv[1]; tenant,pool,nfs,s3=sys.argv[2:6]
bad=0
def load(n):
    x=json.load(open(f"{d}/{n}.json"))
    if isinstance(x,dict) and x.get("next"): no(f"more than 1000 {n}: this script cannot check them all")
    return x if isinstance(x,list) else x.get("results",[])
bad=0
def no(m):
    global bad; bad=1; print("  FAIL  "+m,file=sys.stderr)
def ok(m): print("  ok    "+m,file=sys.stderr)
def pick(kind,name):
    m=[x for x in load(kind) if x.get("name")==name and x.get("tenant_name") in (tenant,None)]
    if len(m)==1 and m[0].get("tenant_name")==tenant: ok(f"{dict(vippools="VIP pool",viewpolicies="view policy")[kind]} {name} is in tenant {tenant}"); return m[0]
    o=[x.get("tenant_name") for x in load(kind) if x.get("name")==name]
    no(f"{dict(vippools='VIP pool',viewpolicies='view policy')[kind]} '{name}' " + (f"is in tenant {o}, not {tenant}" if o else "not found, or not visible to this user")); return None
# A Tenant Admin sees only its own tenant. Seeing others means the login is a Cluster Admin.
others=sorted({str(x.get("tenant_name")) for k in("vippools","viewpolicies") for x in load(k) if x.get("tenant_name") not in(tenant,None,"")})
if others:
    m=f"this login sees {len(others)} other tenant(s), so it is not a Tenant Admin of {tenant}. Use a token of a Tenant Admin"
    if s3: no(m+". With a Cluster Admin, COSI creates bucket owners that the tenant cannot find")
    else: print("  warn  "+m,file=sys.stderr)
elif s3 or nfs: ok(f"login sees only tenant {tenant}")
p=pick("vippools",pool)
for n,proto in((nfs,"NFS"),(s3,"S3")):
    if n: pick("viewpolicies",n)
if s3:
    base=sys.argv[6].rstrip("/"); views=[x for x in load("views") if x.get("tenant_name") in(tenant,None)]
    def parent(a,b): return a=="/" or b==a or b.startswith(a.rstrip("/")+"/")
    hit=[x for x in views if x.get("path") and parent(x["path"],base) and (x.get("bucket") or any(str(q).upper() in("S3","ENDPOINT") for q in x.get("protocols") or []))]
    for x in hit: no(f"COSI path {base} is on or inside the S3 view {x['path']}. VAST refuses buckets there: choose another --path")
    if not hit: ok(f"COSI path {base} is not inside an S3 view")
if p:
    if p.get("enabled") is False: no(f"VIP pool {pool} is disabled")
    ips=[]
    for r in p.get("ip_ranges") or [[p.get("start_ip"),p.get("end_ip")]]:
        a,b=(r if isinstance(r,list) else (r.get("start_ip"),r.get("end_ip")))
        a,b=ipaddress.ip_address(a),ipaddress.ip_address(b or a)
        while a<=b and len(ips)<64: ips.append(str(a)); a+=1
    if not ips: no("the VIP pool has no IPs")
    print(" ".join(ips))
sys.exit(bad)
P
do_verify(){ local n bad=0 vips ports
  ask_secret; say "VAST settings on $VMS (read-only)"
  get vippools > "$TMP/vippools.json"; get viewpolicies > "$TMP/viewpolicies.json"
  if has cosi; then get views > "$TMP/views.json"; fi
  vips=$(python3 -I "$TMP/vast.py" "$TMP" "$TENANT" "$POOL" "$(has csi && echo "$NFSP")" "$(has cosi && echo "$S3P")" "$VPATH/cosi") || die "VAST settings are not right; nothing was changed"
  [[ $vips =~ ^[0-9a-f.:\ ]+$ ]] || die "unexpected VIP list"
  VIPS=$vips
  ports=; if has csi; then ports="2049 111"; fi; if has cosi; then ports="$ports $( [ $SCHEME = https ] && echo 443 || echo 80)"; fi
  say "every VIP from every node"
  for n in $NODES; do on "$n" "bash -s -- $VMS '$vips' '$ports'" <<'V' || bad=1
b=0; t(){ local i; for i in 1 2 3; do timeout 5 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null && return 0; sleep 1; done; return 1; }
echo "$(hostname)"
# Look the name up first, on its own: a lost DNS packet costs 5 seconds and must not look like a dead server.
ip= slow=0; for i in 1 2 3 4 5; do a=$(date +%s%N); x=$(timeout 16 getent ahostsv4 "$1" | awk 'NR==1{print $1}'); [ -n "$x" ] && ip=$x
  if [ -z "$x" ] || [ $(( ($(date +%s%N)-a)/1000000 )) -gt 2000 ]; then slow=$((slow+1)); fi; done
if [ -z "$ip" ]; then echo "  FAIL  DNS cannot find $1"; b=1
else [ $slow = 0 ] || echo "  warn  DNS: $slow of 5 lookups of $1 were slow or failed. It works, but can delay the drivers"
  t "$ip" 443 && echo "  ok    VMS $1 ($ip):443" || { echo "  FAIL  VMS $1 ($ip):443 cannot be reached"; b=1; }; fi
for v in $2; do f=; for p in $3; do t $v $p || f="$f $p"; done; [ -z "$f" ] && echo "  ok    $v ports $3" || { echo "  FAIL  $v closed:$f"; b=1; }; done; exit $b
V
  done
  if has cosi; then echo "  note  COSI needs Trash Folder Access on the VAST cluster (Settings > Cluster > General). Check that it is on."; fi
  [ $bad = 0 ] || die "some network checks failed (see FAIL above); nothing was changed"; echo; echo "VAST settings and network are fine."; }
# Fills in templates/ and writes the result to generated/TENANT/. No passwords or tokens go into these files.
# Everything is checked first; the old files are replaced only if all templates are fine.
generate(){ local c t out new="$TMP/gen" dst="$GEN/$TENANT"
  for c in csi cosi; do has $c || continue; mkdir -p "$new/$c"
    [ -f templates/$c/values.yaml ] || die "templates/$c/values.yaml is missing"
    for t in templates/$c/*.yaml; do out="$new/$c/${t##*/}"
      { echo "# GENERATED by vast.sh configure from $t. Edit the template instead: the next run replaces this file."
        sed -e "s|__TENANT__|$TENANT|g" -e "s|__VMS__|$VMS|g" -e "s|__VIP_POOL__|$POOL|g" -e "s|__NFS_POLICY__|$NFSP|g" \
            -e "s|__S3_POLICY__|$S3P|g" -e "s|__PATH__|$VPATH|g" -e "s|__S3_SCHEME__|$SCHEME|g" -e "s|__NFS_MOUNT_OPTIONS__|$NFSOPTS|g" "$t"; } > "$out"
      if sed 1d "$out" | grep -qE '__(TENANT|VMS|VIP_POOL|NFS_POLICY|S3_POLICY|PATH|S3_SCHEME|NFS_MOUNT_OPTIONS)__|__[A-Z][A-Z0-9_]*[A-Z0-9]__'; then die "$t: unknown placeholder: $(sed 1d "$out" | grep -oE '__[A-Z][A-Z0-9_]*__' | sort -u | xargs)"; fi
    done; done
  for c in csi cosi; do has $c || continue
    mkdir -p "$dst/$c"; rm -f "$dst/$c"/*.yaml; cp "$new/$c"/*.yaml "$dst/$c/"; done
  say "generated files in $dst"; for c in csi cosi; do has $c || continue; ls "$dst/$c" | sed "s|^|  $c/|"; done; }
b64(){ base64 | tr -d '\n'; }
secret(){ printf 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: vast-mgmt\n  namespace: %s\ntype: Opaque\ndata:\n  endpoint: %s\n' "$1" "$(printf %s "$VMS" | b64)"
  # An API token must not be combined with a tenant: VMS can answer HTTP 400. The token's user decides the tenant.
  if [ $AUTH = token ]; then printf '  token: %s\n' "$(printf %s "$VMS_SECRET" | b64)"
  else printf '  username: %s\n  password: %s\n  tenant: %s\n' "$(printf %s "$VUSER" | b64)" "$(printf %s "$VMS_SECRET" | b64)" "$(printf %s "$TENANT" | b64)"; fi
  [ -z "$CA" ] || printf '  ssl_cert: %s\n' "$(b64 < "$CA")"; }
do_configure(){ local c
  for c in csi cosi; do has $c || continue; ours ns vast-$c || die "the $c driver is not installed. Run ./vast.sh install first"; done
  do_verify
  if has csi; then multipath; fi
  echo; echo "The classes will create views and data only under $VPATH on tenant $TENANT, when someone creates a claim."
  echo "Deleting a claim deletes its data on VAST."
  confirm "Save the credentials in the cluster and create the classes for: $WHAT." configure
  generate
  for c in csi cosi; do has $c || continue; say "configure $c"
    # replace/create instead of apply: apply would copy the secret into an annotation.
    if exists "-n vast-$c secret" vast-mgmt; then secret vast-$c | kin replace -f -; else secret vast-$c | kin create -f -; fi
    upload "$GEN/$TENANT/$c/values.yaml" "$STATE/vast$c-values.new"
    root "cp $STATE/vast$c-values.yaml $STATE/vast$c-values.old" </dev/null; root "mv $STATE/vast$c-values.new $STATE/vast$c-values.yaml" </dev/null
    release vast$c vast-$c
  done; do_status
  say "try it (nothing is created on VAST until you run these)"
  for c in csi cosi; do has $c || continue
    echo "  kubectl apply -f $GEN/$TENANT/$c/namespace.yaml"
    if [ $c = csi ]; then echo "  kubectl apply -f $GEN/$TENANT/csi/pvc.yaml -f $GEN/$TENANT/csi/pod.yaml"
    else echo "  kubectl apply -f $GEN/$TENANT/cosi/bucketclaim.yaml -f $GEN/$TENANT/cosi/bucketaccess.yaml"; fi; done; }
# The VAST NFS client (kmm/kmm.sh) spreads one mount over several connections (nconnect) and over all
# VIPs of the pool (remoteports). The in-tree NFS client refuses these options, so they are added only
# when every worker runs VAST NFS. Options from VAST's KMM guide; remoteports lists the pool's VIPs.
multipath(){ local n v on=1 rp
  say "NFS multipath (--nfs-multipath $MP)"
  [ $MP != off ] || { echo "  off: plain NFS mounts"; return; }
  for n in worker-1 worker-2; do v=$(on $n "cat /sys/module/sunrpc/parameters/nfs_bundle_version 2>/dev/null || true" </dev/null) || v=
    if [ -n "$v" ]; then echo "  ok    $n runs VAST NFS $v"; else echo "  note  $n runs the in-tree NFS client"; on=0; fi; done
  if [ $on = 0 ]; then [ $MP = auto ] || die "--nfs-multipath on needs the VAST NFS client on both workers: run kmm/kmm.sh install first"
    echo "  plain NFS mounts. Install the VAST NFS client (kmm/kmm.sh install), then configure csi again for multipath"; return; fi
  rp=$(python3 -I -c '
import sys,ipaddress
ips=sorted({ipaddress.ip_address(x) for x in sys.argv[1:]}); out=[]; a=b=None
for i in ips:
    if b is not None and int(i)==int(b)+1: b=i; continue
    if a is not None: out.append(str(a) if a==b else f"{a}-{b}")
    a=b=i
if a is not None: out.append(str(a) if a==b else f"{a}-{b}")
print("~".join(out))' $VIPS) || die "cannot build the remoteports list"
  [[ $rp =~ ^[0-9a-f.:~-]+$ ]] || die "unexpected remoteports list: $rp"
  NFSOPTS="[\"nconnect=8\", \"noatime\", \"nodiratime\", \"rsize=1048576\", \"wsize=1048576\", \"tcp\", \"vers=3\", \"remoteports=$rp\"]"
  echo "  on: storage class vast-nfs gets mountOptions $NFSOPTS"
  echo "  Volumes created before keep their old mount options. New volumes use these."; }
do_status(){ say "Helm"; root "test -x $STATE/helm" </dev/null && h list -A || echo "  not installed by this script"
  say "drivers"; k get pods -n vast-csi -o wide 2>&1; k get pods -n vast-cosi -o wide 2>&1; k get pods -n container-object-storage-system 2>&1
  say "classes"; k get csidriver,storageclass,volumesnapshotclass 2>&1; k get bucketclass,bucketaccessclass 2>/dev/null || true
  say "in use"; k get pv 2>&1; k get buckets.objectstorage.k8s.io 2>/dev/null || true; }
do_revert(){ local v c n
  v=$(root "sh -c 'test -d $STATE && echo yes || echo no'" </dev/null) || die "cannot check the control plane"
  [ "$v" = yes ] || { echo "nothing to revert"; return; }
  say "checking that reverting is safe"
  if has csi; then
    v=$(k get pv -o "jsonpath='{range .items[?(@.spec.csi.driver==\"csi.vastdata.com\")]}{.metadata.name}{\" \"}{end}'") || die "cannot list volumes"
    [ -z "${v// /}" ] || die "VAST volumes still exist: $v. Delete their claims first, otherwise their data and views stay behind on VAST"
    v=$(k get volumesnapshotcontents.snapshot.storage.k8s.io -o "jsonpath='{range .items[?(@.spec.driver==\"csi.vastdata.com\")]}{.metadata.name}{\" \"}{end}'") || die "cannot list snapshots"
    [ -z "${v// /}" ] || die "VAST snapshots still exist: $v. Delete them first"; fi
  if has cosi && exists crd buckets.objectstorage.k8s.io; then
    for c in buckets bucketclaims bucketaccesses; do v=$(k get $c.objectstorage.k8s.io -A -o name) || die "cannot list $c"; [ -z "$v" ] || die "COSI objects still exist: $(echo $v). Delete the bucket accesses, then the bucket claims"; done; fi
  confirm "This removes the $WHAT driver(s), their credentials and classes." revert
  for c in csi cosi; do has $c || continue
    if ours ns vast-$c; then say "removing $c"
      v=$(h list -n vast-$c -q -a) || die "cannot list Helm releases"
      if [ -n "$v" ]; then h uninstall vast$c -n vast-$c --wait --timeout 5m || die "Helm could not remove vast$c"; fi
      k delete ns vast-$c --timeout=180s --request-timeout=0 || die "namespace vast-$c was not removed"; fi
    if [ $c = csi ]; then # the driver leaves its socket folder on the nodes; rmdir removes it only if empty
      for n in $NODES; do printf '%s\n' "$SSH_PASS" | on $n "sudo -k -S -p '' sh -c 'd=/var/lib/kubelet/plugins/csi.vastdata.com; if [ -d \$d ]; then if [ -S \$d/csi-vastdata-com.sock ]; then rm -f \$d/csi-vastdata-com.sock; fi; rmdir \$d; fi'" || echo "  note: could not remove the empty driver folder on $n"; done; fi
    if [ $c = cosi ] && ours crd buckets.objectstorage.k8s.io; then kin delete -f - --ignore-not-found --timeout=180s --request-timeout=0 < cosi-v0.2.2.yaml || die "the COSI CRDs and controller were not removed"; fi
    root "rm -f $STATE/vast$c.tgz $STATE/vast$c-values.yaml $STATE/vast$c-values.old $STATE/vast$c-values.new" </dev/null
  done
  if ! exists ns vast-csi && ! exists ns vast-cosi; then say "removing Helm"
    root "sh -c 'if [ \"\$(readlink /usr/local/bin/helm)\" = $STATE/helm ]; then rm -f /usr/local/bin/helm; fi; rm -rf --one-file-system $STATE'" </dev/null; fi
  say "revert complete"; }
root_init
case "$CMD" in preflight) preflight; echo; echo "All checks passed.";; install) do_install;; verify) do_verify;; configure) do_configure;; status) do_status;; revert) do_revert;; esac
