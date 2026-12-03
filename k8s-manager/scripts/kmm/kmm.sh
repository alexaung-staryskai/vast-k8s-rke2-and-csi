#!/usr/bin/env bash
# Installs, checks and removes the VAST NFS client (multipath NFS) on the RKE2 workers, with
# Kernel Module Management (KMM). Based on VAST's KMM package for OpenShift, changed for RKE2: see vastnfs/README.md.
# Runs on your computer. kubectl runs on the control plane over SSH, like vast/vast.sh.
set -euo pipefail
cd "$(dirname "$0")"; HERE=$PWD; RKE=$HERE/../rke2
RST=${K8SM_STATE:-$RKE/state}
. ./kmm.env
usage(){ cat <<'U'
usage: ./kmm.sh COMMAND [options]

commands:
  preflight   check the workers and the cluster; changes nothing
  install     install cert-manager, the KMM operator and a registry in the cluster, then let KMM build
              the VAST NFS client for the workers' kernel and load it on both workers (10 to 30 minutes).
              The in-tree NFS modules are unloaded on the workers, so no pod may use an NFS volume there.
              Run it again after a worker reboots, to load the driver again.
  verify      show the VAST NFS version on each worker, and the NFS mounts with their options; changes nothing
  status      show the KMM objects and pods; changes nothing
  revert      unload the VAST NFS client and remove everything install added. The workers use the
              in-tree NFS client again at the next mount

options:
  --version V   VAST NFS version for install (default in kmm.env)
  --yes         do not ask for confirmation
SSH password: prompted for, or SSH_PASS. Not saved.
After install, run vast.sh configure csi again: it adds the multipath mount options to the storage class.
U
exit "${1:-1}"; }
die(){ echo "ERROR: $*" >&2; exit 1; }
say(){ printf '\n== %s\n' "$*"; }
CMD=${1:-}; [ $# -gt 0 ] && shift
YES=0
while [ $# -gt 0 ]; do case "$1" in
  --version) case "${2:-}" in ''|-*) die "--version needs a value";; esac; VASTNFS_VERSION=$2; shift;;
  --yes) YES=1;; -h|--help) usage 0;; *) die "unknown argument: $1";; esac; shift; done
case "$CMD" in preflight|install|verify|status|revert) ;; -h|--help|help) usage 0;; *) usage;; esac
[[ $VASTNFS_VERSION =~ ^[0-9]+(\.[0-9A-Za-z]+)+$ ]] || die "--version: '$VASTNFS_VERSION' is not a VAST NFS version such as 4.5.10.hf2"

[ -r "$RST/cluster.env" ] || die "no cluster found: install RKE2 first with rke2/rke2.sh"
read -r CP_IP W1_IP W2_IP < "$RST/cluster.env"
. "$RKE/config.env"; if [ -n "${K8SM_PROFILE_ENV:-}" ]; then . "$K8SM_PROFILE_ENV"; elif [ -f "$RKE/config.local.env" ]; then . "$RKE/config.local.env"; fi
if [ -z "${SSH_PASS:-}" ]; then read -rsp "SSH/sudo password for $SSH_USER: " SSH_PASS; echo; fi
export SSH_PASS
NOPASS=''; umask 077; TMP=$(mktemp -d /tmp/kmm.XXXXXX)
printf '#!/bin/sh\nprintf "%%s\\n" "$SSH_PASS"\n' > "$TMP/askpass"; chmod 700 "$TMP/askpass"
export SSH_ASKPASS="$TMP/askpass" SSH_ASKPASS_REQUIRE=force DISPLAY="${DISPLAY:-:0}"
SSH_OPTS=(-p "$SSH_PORT" -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=\"$RST/known_hosts\"" -o ConnectTimeout=10
  -o NumberOfPasswordPrompts=1 -o ControlMaster=auto -o ControlPath="$TMP/%C" -o ControlPersist=60 -o ServerAliveInterval=15 -o LogLevel=ERROR)
NODES="control-plane worker-1 worker-2" WORKERS="worker-1 worker-2"
ip_of(){ case "$1" in control-plane) echo "$CP_IP";; worker-1) echo "$W1_IP";; worker-2) echo "$W2_IP";; esac; }
on(){ local n=$1; shift; ssh "${SSH_OPTS[@]}" "$SSH_USER@$(ip_of "$n")" "$@"; }
CACHE=/run/vast-kmm-cache-$$
cleanup(){ local n; [ -z "$NOPASS" ] || rt control-plane "rm -rf $CACHE" </dev/null 2>/dev/null || true
  for n in $NODES; do ssh "${SSH_OPTS[@]}" -O exit "$SSH_USER@$(ip_of "$n")" 2>/dev/null || true; done; rm -rf "$TMP"; }
trap cleanup EXIT; trap 'exit 130' INT TERM PIPE
# Runs a command as root on node $1, passing stdin through. The password goes first, only if sudo will read it.
rt(){ local n=$1; shift; if [ "$NOPASS" = yes ]; then on "$n" "sudo -n $*"; else { printf '%s\n' "$SSH_PASS"; cat; } | on "$n" "sudo -k -S -p '' $*"; fi; }
# Runs node.sh MODE ARGS as root on node $1.
nd(){ local n=$1; shift; rt "$n" "bash -s -- $*" < "$HERE/node.sh"; }
root_init(){ local t n
  NOPASS=$(on control-plane "if sudo -n -k true 2>/dev/null; then echo yes; else echo no; fi" </dev/null) || die "cannot log in to $CP_IP"
  for n in $NODES; do rt "$n" true </dev/null || die "cannot log in or sudo on $n ($(ip_of "$n"))"; done
  t="probe-$$-$RANDOM"; [ "$(printf '%s\nline2\n' "$t" | rt control-plane cat)" = "$t"$'\n'line2 ] || die "data does not arrive unchanged through sudo; stopping before anything is written"; }
K="/var/lib/rancher/rke2/bin/kubectl --kubeconfig /etc/rancher/rke2/rke2.yaml --cache-dir=$CACHE --request-timeout=60s"
k(){ rt control-plane "$K $*" </dev/null; }
kin(){ rt control-plane "$K $*"; }
confirm(){ [ $YES = 1 ] && return; local r; read -rp "$1 Type '$2' to continue: " r; [ "$r" = "$2" ] || die "cancelled"; }
sha(){ (sha256sum "$1" 2>/dev/null || shasum -a 256 "$1") | cut -d' ' -f1; }
fetch(){ curl -fsSL -m 180 --retry 3 "$1" -o "$2" || die "cannot download $1"; [ "$(sha "$2")" = "$3" ] || die "checksum mismatch: $1"; }
MARK="vast-demo/installed=true"
exists(){ local v; v=$(k get $1 "$2" --ignore-not-found -o name) || die "the cluster did not answer (looking for $2). Nothing more was done"; [ -n "$v" ]; }
ours(){ local v; v=$(k get "$1" "$2" --ignore-not-found -o "'jsonpath={.metadata.labels.vast-demo/installed}'") || die "the cluster did not answer (looking for $2). Nothing more was done"; [ "$v" = true ]; }

REGISTRY=$CP_IP:$REGISTRY_PORT
IMAGE="$REGISTRY/vast-kmm/vastnfs:\${KERNEL_FULL_VERSION}-vastnfs-$VASTNFS_VERSION"
READY=kmm.node.kubernetes.io/vast-kmm.vastnfs.ready
MOD=modules.kmm.sigs.x-k8s.io
CM_URL=https://github.com/cert-manager/cert-manager/releases/download/$CERT_MANAGER_VERSION/cert-manager.yaml
# KMM counts as ours if its namespace has our label, or if it runs exactly the images of kmm-v2.7.0.yaml
# (an install that stopped before the label was set).
kmm_ours(){ local v; ours ns kmm-operator-system && return 0
  v=$(k -n kmm-operator-system get deploy kmm-operator-controller --ignore-not-found -o "'jsonpath={.spec.template.spec.containers[*].image}'") || return 1
  case "$v" in *kernel-module-management-operator:v20260812-v2.7.0*) return 0;; *) return 1;; esac; }
# Creates a namespace with our label before anything is put in it, so a run that stops halfway is still ours.
ns_own(){ exists ns "$1" || printf 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: %s\n  labels:\n    vast-demo/installed: "true"\n' "$1" | kin create -f - >/dev/null
  k label ns "$1" $MARK --overwrite >/dev/null; }
# cert-manager's pods are ready a little before its webhook has a trusted certificate. Until then, creating
# an Issuer or Certificate fails with "x509: certificate signed by unknown authority". Wait for it.
cm_webhook(){ local i
  for i in $(seq 1 36); do
    printf 'apiVersion: cert-manager.io/v1\nkind: Issuer\nmetadata:\n  name: vast-kmm-probe\n  namespace: cert-manager\nspec:\n  selfSigned: {}\n' |
      kin create --dry-run=server -f - >/dev/null 2>&1 && { echo "  ok    cert-manager's webhook answers"; return 0; }
    [ $i = 1 ] && echo "  waiting for cert-manager's webhook certificate"; sleep 5; done
  die "cert-manager's webhook did not become ready in 3 minutes. See: kubectl -n cert-manager logs deploy/cert-manager-cainjector"; }
fill(){ sed -e "s|__IMAGE__|$IMAGE|g" -e "s|__VASTNFS_VERSION__|$VASTNFS_VERSION|g" -e "s|__REGISTRY_IMAGE__|$REGISTRY_IMAGE|g" -e "s|__PORT__|$REGISTRY_PORT|g" "$1"; }
ready_count(){ k get nodes -l "$READY" -o name | grep -c . || true; }
wait_ready(){ local i; sleep 5; for i in $(seq 1 36); do
  [ "$(k get node "$1" -o "'jsonpath={.status.conditions[?(@.type==\"Ready\")].status}'" 2>/dev/null)" = True ] && { echo "  ok    $1 Ready"; return; }; sleep 5; done
  die "$1 is not Ready after restarting rke2-agent. See: kubectl describe node $1"; }

preflight(){ local n bad=0 v kv
  for n in $WORKERS; do say "preflight $n ($(ip_of "$n"))"; nd "$n" check "$REGISTRY" </dev/null || bad=1; done
  say "preflight cluster"
  kv=$(for n in $WORKERS; do on "$n" uname -r </dev/null; done | sort -u)
  [ "$(echo "$kv" | wc -l | tr -d ' ')" = 1 ] && echo "  ok    both workers run kernel $kv: one build" || echo "  warn  the workers run different kernels ($(echo $kv)): KMM builds once per kernel"
  v=$(k get nodes --no-headers) || die "the cluster did not answer"
  v=$(echo "$v" | awk '$2!="Ready"{print $1}' | xargs); [ -z "$v" ] && echo "  ok    all nodes Ready" || { echo "  FAIL  not Ready: $v"; bad=1; }
  v=$(k get svc -A -o "'jsonpath={range .items[*]}{.metadata.namespace}/{.metadata.name}:{.spec.ports[*].nodePort}{\"\\n\"}{end}'" | awk -F: -v p="$REGISTRY_PORT" '$1!="vast-kmm/vastnfs-registry" && (" "$2" ") ~ (" "p" ")')
  [ -z "$v" ] && echo "  ok    node port $REGISTRY_PORT is free for the registry" || { echo "  FAIL  node port $REGISTRY_PORT is used by $v (change REGISTRY_PORT in kmm.env)"; bad=1; }
  if exists ns cert-manager; then ours ns cert-manager && echo "  ok    cert-manager installed by kmm.sh" || echo "  ok    cert-manager is already installed: used as it is, and not removed by revert"
  else echo "  ok    cert-manager $CERT_MANAGER_VERSION will be installed"; fi
  if exists crd $MOD; then kmm_ours && echo "  ok    KMM installed by kmm.sh (completed or repaired by install)" || echo "  ok    KMM is already installed: used as it is, and not removed by revert"
  else echo "  ok    KMM $KMM_VERSION will be installed"; fi
  echo "  note  VAST NFS $VASTNFS_VERSION, built in the cluster from VAST's source for kernel $(echo $kv)"
  [ $bad = 0 ] || die "preflight failed; nothing was changed"; }

do_install(){ local n v p last t0 f i
  preflight
  confirm "On $W1_IP and $W2_IP: the in-tree NFS modules will be replaced by the VAST NFS client $VASTNFS_VERSION, and rke2-agent restarted once. cert-manager, KMM and a registry are added to the cluster." install

  say "cert-manager $CERT_MANAGER_VERSION"
  if exists ns cert-manager && ! ours ns cert-manager; then echo "already installed: used as it is"
  else # server-side apply: also completes an install that stopped halfway
    fetch "$CM_URL" "$TMP/cm.yaml" "$CERT_MANAGER_SHA"; ns_own cert-manager
    kin apply --server-side --force-conflicts -f - < "$TMP/cm.yaml" >/dev/null || die "cert-manager could not be applied"; fi
  k -n cert-manager wait --for=condition=Available deploy --all --timeout=300s --request-timeout=0 || die "cert-manager did not start"
  cm_webhook

  say "KMM operator $KMM_VERSION"
  if exists crd $MOD && ! kmm_ours; then echo "already installed: used as it is"
  else ns_own kmm-operator-system
    kin apply --server-side --force-conflicts -f - < "kmm-$KMM_VERSION.yaml" >/dev/null 2>"$TMP/kmm.err" || { grep -v '^Warning:' "$TMP/kmm.err" >&2; die "KMM could not be applied. Running install again continues from here"; }; fi
  k -n kmm-operator-system wait --for=condition=Available deploy --all --timeout=300s --request-timeout=0 || die "the KMM operator did not start. See: kubectl -n kmm-operator-system get pods"

  say "namespace vast-kmm and the registry at http://$REGISTRY"
  if ! exists ns vast-kmm; then printf 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: vast-kmm\n  labels:\n    vast-demo/installed: "true"\n    pod-security.kubernetes.io/enforce: privileged\n' | kin create -f - >/dev/null; fi
  ours ns vast-kmm || die "namespace vast-kmm exists and is not ours"
  nd control-plane registry-dir </dev/null
  fill vastnfs/registry.yaml | kin apply -f - >/dev/null
  k -n vast-kmm rollout status deploy/vastnfs-registry --timeout=300s --request-timeout=0 || die "the registry did not start"

  say "workers: containerd may pull from http://$REGISTRY"
  for n in $WORKERS; do nd "$n" mirror "$REGISTRY" </dev/null || die "could not set up $n. Undo with: ./kmm.sh revert"; wait_ready "$n"; done
  v=$(on worker-1 "curl -s -m 10 -o /dev/null -w '%{http_code}' http://$REGISTRY/v2/" </dev/null) || true
  [ "$v" = 200 ] && echo "  ok    worker-1 reaches the registry" || die "worker-1 cannot reach http://$REGISTRY/v2/ (HTTP '$v')"

  say "the VAST NFS Module (version $VASTNFS_VERSION)"
  fill vastnfs/dockerfile.yaml | kin apply -f - >/dev/null
  # KMM keeps a failed build pod and does not build again until it is deleted.
  v=$(k -n vast-kmm get pods --field-selector=status.phase=Failed -o name | grep -- '-build-' || true)
  if [ -n "$v" ]; then echo "  removing the failed build pod of an earlier run: $(echo $v)"; k -n vast-kmm delete $v --wait=true >/dev/null; fi
  for i in 1 2 3 4 5 6; do fill vastnfs/module.yaml | kin apply -f - >/dev/null && break
    [ $i = 6 ] && die "the Module was refused. See: kubectl -n kmm-operator-system logs deploy/kmm-operator-webhook"; echo "  KMM's webhook is not ready yet, retrying"; sleep 10; done
  echo "  ok    Module vast-kmm/vastnfs, image $IMAGE"

  say "workers: free the in-tree NFS modules"
  for n in $WORKERS; do echo "$n:"; nd "$n" unhold </dev/null && nd "$n" intree </dev/null || { nd "$n" rehold </dev/null || true; die "$n is not ready for the swap (see FAIL above). Nothing was loaded"; }; done
  k label node $WORKERS vast-demo/vastnfs=true --overwrite >/dev/null

  say "KMM builds the driver in the cluster and loads it (the first build takes 10 to 30 minutes)"
  t0=$(date +%s) last=
  while :; do
    p=$(k -n vast-kmm get pods --no-headers -o "'custom-columns=POD:.metadata.name,PHASE:.status.phase,WAIT:.status.containerStatuses[*].state.waiting.reason,NODE:.spec.nodeName'" 2>/dev/null | grep -v '^vastnfs-registry' || true)
    if [ "$p" != "$last" ]; then printf '  %3d min\n' $(( ($(date +%s)-t0)/60 )); echo "$p" | sed '/^$/d; s/^/    /'; last=$p; fi
    [ "$(ready_count)" = 2 ] && break
    f=$(echo "$p" | awk '$1 ~ /build/ && $2 == "Failed" {print $1; exit}')
    if [ -n "$f" ]; then k -n vast-kmm logs "$f" --tail=60 || true
      die "the build failed (log above). After fixing the cause, run install again: it removes the failed build pod. Or run revert"; fi
    if [ $(( $(date +%s)-t0 )) -gt 2700 ]; then k -n vast-kmm get events --sort-by=.lastTimestamp | tail -20 || true
      die "the driver is not loaded after 45 minutes. See ./kmm.sh status"; fi
    sleep 20
  done
  echo "  ok    loaded on both workers after $(( ($(date +%s)-t0)/60 )) min"

  say "workers: restart the NFS helper services"
  for n in $WORKERS; do echo "$n:"; nd "$n" rehold </dev/null || true; done
  do_verify
  say "next: configure CSI again (k8s-manager step 7, or vast.sh configure csi) to add the multipath mount options"; }

do_verify(){ local n v bad=0 o
  say "VAST NFS client on the workers"
  for n in $WORKERS; do v=$(on "$n" "cat /sys/module/sunrpc/parameters/nfs_bundle_version 2>/dev/null || true" </dev/null)
    [ -n "$v" ] && echo "  ok    $n: VAST NFS $v" || { echo "  FAIL  $n: in-tree NFS client (VAST NFS is not loaded)"; bad=1; }; done
  say "storage class vast-nfs"
  o=$(k get storageclass vast-nfs --ignore-not-found -o "'jsonpath={.mountOptions}'") || o=
  case "$o" in *remoteports*) echo "  ok    multipath mount options: $o";; '') echo "  note  no mount options (or no class yet). Configure CSI again to add them";;
    *) echo "  note  mount options without multipath: $o. Configure CSI again to add them";; esac
  say "NFS mounts on the workers (a VAST multipath mount shows remoteports= and nconnect=)"
  for n in $WORKERS; do echo "$n:"; nd "$n" mounts </dev/null || true; done
  [ $bad = 0 ] || die "VAST NFS is not active on every worker"; echo; echo "VAST NFS is active on both workers."; }

do_status(){
  say "nodes"; k get nodes -L vast-demo/vastnfs,"$READY" 2>&1 || true
  say "Module and pods in vast-kmm"; k -n vast-kmm get $MOD,pods -o wide 2>&1 || true
  say "KMM operator"; k -n kmm-operator-system get pods 2>&1 || true
  say "cert-manager"; k -n cert-manager get pods 2>&1 || true; }

# KMM keeps, per node, a record (NodeModulesConfig status) of what it loaded, and unloads what is recorded but no
# longer wanted. Once the Module is out of a node's spec and the modules are already unloaded, drop that record.
forget_loaded(){ local n i j names
  for n in $WORKERS; do
    for i in $(seq 1 30); do
      k get nmc "$n" --ignore-not-found -o "'jsonpath={range .spec.modules[*]}{.namespace}/{.name} {end}'" | grep -q "vast-kmm/vastnfs" || break; sleep 2; done
    names=$(k get nmc "$n" --ignore-not-found -o "'jsonpath={range .status.modules[*]}{.namespace}/{.name} {end}'") || die "the cluster did not answer"
    j=0; for i in $names; do
      if [ "$i" = vast-kmm/vastnfs ]; then
        k patch nmc "$n" --subresource=status --type=json -p "'[{\"op\":\"test\",\"path\":\"/status/modules/$j/name\",\"value\":\"vastnfs\"},{\"op\":\"remove\",\"path\":\"/status/modules/$j\"}]'" >/dev/null ||
          die "could not clear KMM's record on $n"
        echo "  ok    $n: KMM's record of the loaded modules cleared"; break; fi
      j=$((j+1)); done
  done
  for i in $(k -n vast-kmm get pods -o name | grep '/kmm-worker-' || true); do k -n vast-kmm delete "$i" --wait=false >/dev/null 2>&1 || true; done; }

do_revert(){ local n v any=0 i
  for n in $NODES; do [ "$(rt "$n" "sh -c 'test -d /var/lib/vast-kmm && echo yes || echo no'" </dev/null)" = no ] || any=1; done
  for v in vast-kmm cert-manager; do ! exists ns $v || ! ours ns $v || any=1; done
  ! exists ns kmm-operator-system || ! kmm_ours || any=1
  [ $any = 1 ] || { echo "nothing to revert"; return 0; }
  say "checking that reverting is safe"
  for n in $WORKERS; do v=$(on "$n" "findmnt -rn -t nfs,nfs4 -o TARGET" </dev/null || true)
    [ -z "$v" ] || die "$n has NFS mounts in use: $(echo $v | cut -c1-200). Delete the pods that use VAST volumes first"; done
  echo "  ok    no NFS mounts on the workers"
  confirm "This unloads the VAST NFS client from $W1_IP and $W2_IP and removes the registry, KMM and cert-manager that install added." revert
  if exists crd $MOD && exists "-n vast-kmm $MOD" vastnfs; then
    say "unloading VAST NFS"
    # KMM's own unload ('modprobe -r sunrpc rpcrdma ...', sunrpc first) always fails while the other NFS modules
    # hold sunrpc, so its unload pods crash and the Module stays. We unload the modules ourselves, then tell KMM.
    for n in $WORKERS; do echo "$n:"; nd "$n" unhold </dev/null || die "cannot free the NFS modules on $n"
      nd "$n" unload </dev/null || die "cannot unload VAST NFS on $n. See ./kmm.sh status"; done
    k -n vast-kmm delete $MOD vastnfs --wait=false >/dev/null || die "the Module could not be deleted"
    echo "  ok    Module vastnfs marked for deletion"
    forget_loaded
    k -n vast-kmm wait --for=delete $MOD/vastnfs --timeout=180s --request-timeout=0 >/dev/null 2>&1 ||
      { echo "  warn  KMM kept its finalizer although the modules are unloaded: removing it"
        k -n vast-kmm patch $MOD vastnfs --type=merge -p "'{\"metadata\":{\"finalizers\":null}}'" >/dev/null 2>&1 || true
        k -n vast-kmm wait --for=delete $MOD/vastnfs --timeout=60s --request-timeout=0 >/dev/null || die "the Module was not deleted. See ./kmm.sh status"; }
    echo "  ok    Module vastnfs deleted"
    for i in $(seq 1 12); do [ "$(ready_count)" = 0 ] && break; sleep 5; done
    [ "$(ready_count)" = 0 ] || k label node $WORKERS "$READY-" >/dev/null 2>&1 || true
    echo "  ok    unloaded"; fi
  k label node $WORKERS vast-demo/vastnfs- >/dev/null 2>&1 || true
  for n in $WORKERS; do nd "$n" rehold </dev/null >/dev/null || true; done
  if exists ns vast-kmm && ours ns vast-kmm; then say "removing namespace vast-kmm (registry, build files)"
    k delete ns vast-kmm --timeout=300s --request-timeout=0 || die "namespace vast-kmm was not removed"; fi
  say "workers: remove the registry mirror"
  for n in $WORKERS; do nd "$n" unmirror </dev/null || die "could not undo the mirror on $n"; wait_ready "$n"; done
  if exists ns kmm-operator-system && kmm_ours; then say "removing the KMM operator"
    kin delete -f - --ignore-not-found --timeout=300s --request-timeout=0 < "kmm-$KMM_VERSION.yaml" >/dev/null || die "KMM was not removed completely"; fi
  if exists ns cert-manager && ours ns cert-manager; then say "removing cert-manager"
    fetch "$CM_URL" "$TMP/cm.yaml" "$CERT_MANAGER_SHA"
    kin delete -f - --ignore-not-found --timeout=300s --request-timeout=0 < "$TMP/cm.yaml" >/dev/null || die "cert-manager was not removed completely"; fi
  for n in $NODES; do nd "$n" cleanup </dev/null >/dev/null; done
  say "check"
  for n in $WORKERS; do v=$(on "$n" "cat /sys/module/sunrpc/parameters/nfs_bundle_version 2>/dev/null || true" </dev/null)
    [ -z "$v" ] && echo "  ok    $n: VAST NFS unloaded; the in-tree client loads at the next NFS mount" || echo "  warn  $n still reports VAST NFS $v: reboot it"; done
  say "revert complete. If the storage class has multipath mount options, configure CSI again to remove them"; }

root_init
case "$CMD" in preflight) preflight; echo; echo "All checks passed.";; install) do_install;; verify) do_verify;; status) do_status;; revert) do_revert;; esac
