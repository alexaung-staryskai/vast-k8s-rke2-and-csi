"""Builds a start-to-end bash script for one profile: the same steps as the app, without the app."""
import json
import shlex
from datetime import datetime

from . import demo, profiles

TEMPLATE = r'''#!/usr/bin/env bash
# k8s-manager start-to-end script for profile "__NAME__", generated __DATE__.
# Runs the same steps as k8s-manager, with the same scripts and the same profile folder, so the app
# sees what this script did. No password or token is stored here: they are asked for, or read from
# SSH_PASS and VMS_SECRET.
#
#   ./__FILE__ up          steps 2 to 10: build the cluster, connect VAST, run the demo
#   ./__FILE__ down        step 11: delete the files, the demo, the drivers, the VAST NFS client and RKE2, then reboot
#   ./__FILE__ all         up, then down
#   ./__FILE__ 7 8 9       only these steps (2 3 4 5 6 6.1 7 8 9 10 11.1 11.2 11.3 11.4 11.5 reboot)
# options:
#   --vastnfs              up also runs step 6.1: the VAST NFS multipath client on the workers (KMM)
#   --yes                  do not ask before installing or deleting
#   --adopt                step 4 adopts a cluster installed by rke2/rke2.sh instead of installing one
#   --keep-docker-stopped  step 11.4 leaves Docker stopped (default: --restore-docker)
set -euo pipefail

# ---------- settings of profile __NAME__
PROFILE=__Q_NAME__
K8SM_HOME=${K8SM_HOME:-__Q_HOME__}
CP=__Q_CP__ W1=__Q_W1__ W2=__Q_W2__
SSH_USER=__Q_USER__ SSH_PORT=__Q_PORT__
DISABLE_DOCKER=__DD__ DISABLE_FIREWALLD=__DF__
VMS=__Q_VMS__ TENANT=__Q_TENANT__ VIP_POOL=__Q_POOL__
NFS_POLICY=__Q_NFSP__ S3_POLICY=__Q_S3P__
CSI_PATH=__Q_CSIPATH__ COSI_PATH=__Q_COSIPATH__
CA_FILE=__Q_CA__ S3_SCHEME=__Q_SCHEME__
NS=__Q_NS__

# ---------- paths, the same as the app uses
PDIR=$K8SM_HOME/profiles/$PROFILE
export K8SM_STATE=$PDIR/state K8SM_PROFILE_ENV=$PDIR/profile.env K8SM_GENERATED=$PDIR/generated
export KUBECONFIG=$K8SM_STATE/kubeconfig
RKE2=$K8SM_HOME/scripts/rke2/rke2.sh VAST=$K8SM_HOME/scripts/vast/vast.sh KMM=$K8SM_HOME/scripts/kmm/kmm.sh
IPS=(--control-plane "$CP" --worker-1 "$W1" --worker-2 "$W2")
[ -x "$RKE2" ] && [ -x "$VAST" ] || { echo "k8s-manager not found at $K8SM_HOME. Set K8SM_HOME" >&2; exit 1; }
umask 077; mkdir -p "$K8SM_STATE" "$K8SM_GENERATED" "$PDIR/logs"
[ -f "$K8SM_PROFILE_ENV" ] || printf "SSH_USER='%s'\nSSH_PORT='%s'\n" "$SSH_USER" "$SSH_PORT" > "$K8SM_PROFILE_ENV"

YES=0 ADOPT=0 RESTORE=1 VASTNFS=0 STEPS=()
for a in "$@"; do case "$a" in
  --yes) YES=1;; --adopt) ADOPT=1;; --keep-docker-stopped) RESTORE=0;; --vastnfs) VASTNFS=1;;
  up) STEPS+=(2 3 4 5 6 UP61 7 8 9 10);; down) STEPS+=(11.1 11.2 11.3 11.4 11.5 reboot);;
  all) STEPS+=(2 3 4 5 6 UP61 7 8 9 10 11.1 11.2 11.3 11.4 11.5 reboot);;
  2|3|4|5|6|6.1|7|8|9|10|11.1|11.2|11.3|11.4|11.5|reboot) STEPS+=("$a");;
  -h|--help) sed -n '2,18p' "$0"; exit 0;;
  *) echo "unknown argument: $a (see --help)" >&2; exit 1;; esac; done
[ ${#STEPS[@]} -gt 0 ] || { sed -n '2,18p' "$0"; exit 1; }
# Step 6.1 is optional in up and all: only with --vastnfs.
S2=(); for s in "${STEPS[@]}"; do if [ "$s" = UP61 ]; then [ $VASTNFS = 0 ] || S2+=(6.1); else S2+=("$s"); fi; done; STEPS=("${S2[@]}")
Y=(); [ $YES = 0 ] || Y=(--yes)

say(){ printf '\n\033[1;34m== %s\033[0m\n' "$*"; }
ok(){ printf '  \033[32mok\033[0m    %s\n' "$*"; }
die(){ printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }
confirm(){ [ $YES = 1 ] && return; local r; read -rp "$1 Type '$2' to continue: " r; [ "$r" = "$2" ] || die "cancelled"; }
ssh_pass(){ if [ -z "${SSH_PASS:-}" ]; then read -rsp "SSH/sudo password for $SSH_USER: " SSH_PASS; echo; fi; export SSH_PASS; }
vms_token(){ if [ -z "${VMS_SECRET:-}" ]; then read -rsp "VMS API token (Tenant Admin of $TENANT): " VMS_SECRET; echo; fi; export VMS_SECRET; }
need(){ command -v "$1" >/dev/null || die "$1 is needed on this computer"; }
k(){ need kubectl; kubectl "$@"; }
demo_pod(){ k get pods -n "$NS" -l app=vast-demo --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}' 2>/dev/null; }
vast_args(){ local a=(--vms "$VMS" --tenant "$TENANT" --vip-pool "$VIP_POOL"); [ -z "$CA_FILE" ] || a+=(--ca "$CA_FILE"); printf '%s\n' "${a[@]}"; }

# ---------- steps
s2(){ say "2. Reach the VMs"
  for ip in "$CP" "$W1" "$W2"; do
    ping -c 2 "$ip" >/dev/null 2>&1 && ok "$ip answers ping" || echo "  warn  $ip does not answer ping"
    nc -z -w 3 "$ip" "$SSH_PORT" 2>/dev/null && ok "$ip port $SSH_PORT open" || die "$ip: SSH port $SSH_PORT is not reachable"
  done
  ssh_pass; "$RKE2" login "${IPS[@]}"; }
s3(){ say "3. RKE2 preflight"; ssh_pass
  local o=(); [ "$DISABLE_DOCKER" = 0 ] || o+=(--disable-docker); [ "$DISABLE_FIREWALLD" = 0 ] || o+=(--disable-firewalld)
  "$RKE2" preflight "${IPS[@]}" ${o[@]+"${o[@]}"}; }
s4(){ say "4. Install RKE2"; ssh_pass
  if [ -f "$K8SM_STATE/cluster.env" ]; then ok "this profile already has a cluster: $(cat "$K8SM_STATE/cluster.env")"; return; fi
  if [ $ADOPT = 1 ]; then "$RKE2" adopt "${IPS[@]}"; return; fi
  local o=(); [ "$DISABLE_DOCKER" = 0 ] || o+=(--disable-docker); [ "$DISABLE_FIREWALLD" = 0 ] || o+=(--disable-firewalld)
  "$RKE2" install "${IPS[@]}" ${o[@]+"${o[@]}"} ${Y[@]+"${Y[@]}"}; }
s5(){ say "5. Cluster status"; k get nodes -o wide; echo; k get pods -A; }
s6(){ say "6. Install the CSI and COSI drivers"; ssh_pass
  if [ "$(k get ns vast-csi -o jsonpath='{.metadata.labels.vast-demo/installed}' 2>/dev/null)" = true ] &&
     [ "$(k get ns vast-cosi -o jsonpath='{.metadata.labels.vast-demo/installed}' 2>/dev/null)" = true ]; then ok "both drivers are installed"; return; fi
  "$VAST" preflight; "$VAST" install ${Y[@]+"${Y[@]}"}; }
s6_1(){ say "6.1 VAST NFS client (KMM)"; ssh_pass
  "$KMM" preflight; "$KMM" install ${Y[@]+"${Y[@]}"}
  ok "step 7 adds the multipath mount options to the storage class"; }
s7(){ say "7. Connect to VAST"; ssh_pass; vms_token
  local a; a=($(vast_args))
  "$VAST" verify csi "${a[@]}" --nfs-policy "$NFS_POLICY" --path "$CSI_PATH"
  "$VAST" verify cosi "${a[@]}" --s3-policy "$S3_POLICY" --path "$COSI_PATH" --s3-scheme "$S3_SCHEME"
  # Configure only what is missing. CSI is configured again when the VAST NFS client (step 6.1) is loaded on
  # both workers but the storage class has no multipath options yet.
  local vn; vn=$(k get nodes -l kmm.node.kubernetes.io/vast-kmm.vastnfs.ready -o name 2>/dev/null | grep -c . || true)
  if k get storageclass vast-nfs >/dev/null 2>&1 &&
     { [ "$vn" -lt 2 ] || k get storageclass vast-nfs -o jsonpath='{.mountOptions}' | grep -q remoteports; }; then ok "CSI is configured (storage class vast-nfs)"
  else "$VAST" configure csi "${a[@]}" --nfs-policy "$NFS_POLICY" --path "$CSI_PATH" ${Y[@]+"${Y[@]}"}; fi
  if k get bucketclass vast-s3 >/dev/null 2>&1; then ok "COSI is configured (bucket class vast-s3)"
  else "$VAST" configure cosi "${a[@]}" --s3-policy "$S3_POLICY" --path "$COSI_PATH" --s3-scheme "$S3_SCHEME" ${Y[@]+"${Y[@]}"}; fi; }
s8(){ say "8. Create the demo pod in namespace $NS"
  # Objects created by the app have no last-applied annotation; kubectl adds it and warns, which is harmless.
  k apply -f - 2> >(grep -v 'last-applied-configuration' >&2) <<'JSON'
__MANIFESTS__
JSON
  k wait -n "$NS" pvc/demo-data --for=jsonpath='{.status.phase}'=Bound --timeout=180s
  k wait -n "$NS" bucketclaim/demo-bucket --for=jsonpath='{.status.bucketReady}'=true --timeout=180s
  k wait -n "$NS" bucketaccess/demo-bucket-access --for=jsonpath='{.status.accessGranted}'=true --timeout=180s
  k rollout status -n "$NS" deploy/vast-demo --timeout=600s
  k get pods,pvc,bucketclaim,bucketaccess -n "$NS"; }
s9(){ say "9. Views on VAST (read-only)"; vms_token; need curl; need python3
  local pv bucket ca=(); [ -z "$CA_FILE" ] || ca=(--cacert "$CA_FILE")
  pv=$(k get pvc demo-data -n "$NS" -o jsonpath='{.spec.volumeName}'); bucket=$(k get bucketclaim demo-bucket -n "$NS" -o jsonpath='{.status.bucketName}')
  # The token goes to curl on stdin, so it is not visible in the process list.
  printf 'Authorization: Api-Token %s\n' "$VMS_SECRET" | curl -fsS ${ca[@]+"${ca[@]}"} -H @- "https://$VMS/api/latest/views/" |
    python3 -c 'import sys,json
d=json.load(sys.stdin); d=d.get("results",d) if isinstance(d,dict) else d
for k,label in ((sys.argv[1],"volume"),(sys.argv[2],"bucket")):
    hit=[v for v in d if k and ((v.get("path") or "").rstrip("/").endswith("/"+k) or v.get("bucket")==k)]
    for v in hit: print("  ok    %s %s: view %s %s protocols=%s" % (label, k, v.get("id"), v.get("path"), v.get("protocols")))
    if not hit: print("  warn  %s %s: no view found" % (label, k))' "$pv" "$bucket"; }
s10(){ say "10. Files and persistence"
  local pod f name; pod=$(demo_pod); [ -n "$pod" ] || die "no running demo pod in $NS (step 8)"
  name="hello-vast-$(date +%Y%m%d-%H%M%S).txt"; f=$(mktemp)
  printf 'Hello from the k8s-manager script.\nWritten at %s through pod %s.\n' "$(date)" "$pod" > "$f"
  k exec -i -n "$NS" "$pod" -c shell -- sh -c "cat > '/data/$name'" < "$f"; rm -f "$f"; ok "uploaded /data/$name to the VAST volume"
  k exec -n "$NS" "$pod" -c s3 -- sh /opt/k8sm/s3.sh put "$name" 2>/dev/null; ok "copied $name to the VAST bucket"
  say "restarting pod $pod"; k delete pod -n "$NS" "$pod" --wait=true
  k rollout status -n "$NS" deploy/vast-demo --timeout=300s; sleep 3; pod=$(demo_pod)
  say "files seen by the new pod $pod"; k exec -n "$NS" "$pod" -c shell -- ls -la /data
  k exec -n "$NS" "$pod" -c shell -- test -f "/data/$name" && ok "$name is still there: the data is on VAST" || die "$name is missing"
  say "objects in the bucket"; k exec -n "$NS" "$pod" -c s3 -- sh /opt/k8sm/s3.sh ls 2>/dev/null | python3 -c 'import sys,json
d=json.loads(sys.stdin.read() or "{}")
for o in d.get("Contents",[]): print("  ", o["Key"], o.get("Size"))'; }
s11_1(){ say "11.1 Delete the uploaded files"
  local pod; pod=$(demo_pod); [ -n "$pod" ] || { ok "no running demo pod: nothing to delete"; return; }
  confirm "Deletes every file in /data and every object in the demo bucket." delete
  k exec -n "$NS" "$pod" -c shell -- sh -c 'cd /data && for f in * .[!.]*; do [ -f "$f" ] && rm -f -- "$f" && echo "  ok    deleted /data/$f"; done; true'
  k exec -n "$NS" "$pod" -c s3 -- sh /opt/k8sm/s3.sh rmall 2>/dev/null || echo "  warn  could not delete the bucket objects; 11.2 deletes the bucket"; }
s11_2(){ say "11.2 Clean up the pods, volume and bucket in $NS"
  k get ns "$NS" >/dev/null 2>&1 || { ok "namespace $NS is not there"; return; }
  confirm "Deletes namespace $NS with its volume and bucket. This deletes their views and data on VAST." delete
  local pv; pv=$(k get pvc demo-data -n "$NS" -o jsonpath='{.spec.volumeName}' 2>/dev/null || true)
  k delete deploy --all -n "$NS" --wait=true; k wait pods --all -n "$NS" --for=delete --timeout=180s || true
  k delete bucketaccess --all -n "$NS" --wait=true --timeout=180s || true
  k delete bucketclaim --all -n "$NS" --wait=true --timeout=240s || true
  k delete pvc --all -n "$NS" --wait=true --timeout=240s
  [ -z "$pv" ] || k wait "pv/$pv" --for=delete --timeout=240s || true
  k delete ns "$NS" --wait=true --timeout=300s; ok "namespace $NS and its VAST data are deleted"; }
s11_3(){ say "11.3 Remove the CSI and COSI drivers"; ssh_pass; "$VAST" revert ${Y[@]+"${Y[@]}"}; }
s11_4(){ say "11.4 Remove the VAST NFS client (KMM)"; ssh_pass; "$KMM" revert ${Y[@]+"${Y[@]}"}; }
s11_5(){ say "11.5 Uninstall RKE2"; ssh_pass
  local o=(); [ $RESTORE = 0 ] || o+=(--restore-docker)
  "$RKE2" revert "${IPS[@]}" ${o[@]+"${o[@]}"} ${Y[@]+"${Y[@]}"}; }
sreboot(){ say "Reboot the VMs"; ssh_pass; "$RKE2" reboot "${IPS[@]}" ${Y[@]+"${Y[@]}"}; }

LOG=$PDIR/logs/$(date +%Y%m%d-%H%M%S)-script-$$.log
printf '{"id":"script-%s","action":"script","title":"Start-to-end script: %s","command":"%s %s","status":"running","started":%s}\n' \
  "$$" "${STEPS[*]}" "${0##*/}" "$*" "$(date +%s)" > "${LOG%.log}.json"
echo "Profile $PROFILE, steps: ${STEPS[*]}. Output is also saved in $LOG"
START=$(date +%s)
set +e
(
set -e
for s in "${STEPS[@]}"; do case "$s" in
  6.1) s6_1;; 11.1) s11_1;; 11.2) s11_2;; 11.3) s11_3;; 11.4) s11_4;; 11.5) s11_5;; reboot) sreboot;; *) "s$s";; esac; done
say "done: ${STEPS[*]}"
) 2>&1 | tee "$LOG"
rc=${PIPESTATUS[0]}
st=ok; [ "$rc" = 0 ] || st=failed
echo "--- $st after $(( $(date +%s) - START )) s" | tee -a "$LOG"
sed -i.bak "s/\"status\":\"running\"/\"status\":\"$st\",\"ended\":$(date +%s)/" "${LOG%.log}.json" && rm -f "${LOG%.log}.json.bak"
exit "$rc"
'''


def build(name: str) -> tuple[str, str]:
    p = profiles.load(name)
    m = demo.manifests(p["demo_namespace"], True, p["s3_scheme"])
    items = [m[k] for k in ("namespace", "pvc", "tools", "claim", "access", "deployment")]
    manifest = json.dumps({"apiVersion": "v1", "kind": "List", "items": items}, indent=2)
    fname = f"k8sm-{name}.sh"
    q = shlex.quote
    rep = {
        "__NAME__": name, "__DATE__": datetime.now().strftime("%Y-%m-%d %H:%M"), "__FILE__": fname,
        "__Q_NAME__": q(name), "__Q_HOME__": q(str(profiles.ROOT)),
        "__Q_CP__": q(p["control_plane"]), "__Q_W1__": q(p["worker_1"]), "__Q_W2__": q(p["worker_2"]),
        "__Q_USER__": q(p["ssh_user"]), "__Q_PORT__": q(str(p["ssh_port"])),
        "__DD__": "1" if p["disable_docker"] else "0", "__DF__": "1" if p["disable_firewalld"] else "0",
        "__Q_VMS__": q(p["vms"]), "__Q_TENANT__": q(p["tenant"]), "__Q_POOL__": q(p["vip_pool"]),
        "__Q_NFSP__": q(p["nfs_policy"]), "__Q_S3P__": q(p["s3_policy"]),
        "__Q_CSIPATH__": q(p["csi_path"]), "__Q_COSIPATH__": q(p["cosi_path"]),
        "__Q_CA__": q(p["ca_file"]), "__Q_SCHEME__": q(p["s3_scheme"]), "__Q_NS__": q(p["demo_namespace"]),
        "__MANIFESTS__": manifest,
    }
    out = TEMPLATE
    for k in sorted(rep, key=len, reverse=True):
        out = out.replace(k, rep[k])
    return fname, out
