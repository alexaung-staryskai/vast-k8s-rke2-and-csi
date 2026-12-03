#!/usr/bin/env bash
# =====================================================================================================================
# vast-kit.sh: installs, checks, tests and removes, on OpenShift or any Kubernetes:
#   - the VAST CSI driver   (NFS volumes for pods: PersistentVolumeClaims)
#   - the VAST COSI driver  (S3 buckets for pods: BucketClaims)
#   - optionally, the VAST NFS multipath client, loaded on the nodes by Kernel Module Management (KMM)
#
# It works from the YAML files that ./generate-yaml.sh wrote into out/, so you can review everything before it is applied.
# It runs on your computer with kubectl (or oc) and helm, and never logs in to the nodes. Only 'cleanall' changes a
# file on the nodes, through a short-lived privileged pod per node.
#
# How this file is laid out:
#   1. Command line              what was asked for (COMMAND, PART, options)
#   2. Small helpers             output, confirmations, kubectl wrappers
#   3. Settings                  site.env, versions.env and what generate-yaml.sh worked out (out/resolved.env)
#   4. Shared building blocks    VMS token, management secret, Helm charts, OpenShift operators, VAST's Makefile
#   5. One section per command   check, check-vast, install, verify, test, uninstall
#   6. Dispatch                  runs the function for the command given
#
# Safety rules followed throughout:
#   - The VMS API token is never written to a file, never put on a command line, never printed.
#   - Every step that changes something says what it will do and waits for a typed word (unless --yes).
#   - Read-only commands (check, verify, the VAST part of check-vast) change nothing.
#   - uninstall removes only what this kit installed, and refuses while volumes or buckets still hold data on VAST.
# =====================================================================================================================
set -euo pipefail                         # stop on any error, on unset variables, and on failures inside pipes
cd "$(dirname "$0")"; HERE=$PWD           # work from the kit's folder, wherever it is called from

# ---------------------------------------------------------------------------------------------------------------------
# 1. Command line
# ---------------------------------------------------------------------------------------------------------------------
# usage [EXIT_CODE]: prints the help text and exits (code 2 by default, 0 for --help).
usage(){ cat <<'U'
usage: ./vast-kit.sh COMMAND [PART] [--site FILE] [--out DIR] [--yes]

  check                      read-only: tools, cluster, platform, nodes, what is installed already
  check-vast                 the VAST settings through the VMS API (read-only), then VMS and every VIP from
                             every node, with one short-lived pod per node (deleted afterwards)
  install  [PART]            install PART, or all of them in order: cosi-controller csi cosi kmm
  kmm-prepare                Kubernetes only: drain each node in turn and unload the in-tree NFS client
                             (VAST's 'make prepare-workers'). 'install kmm' runs it for you
  verify                     read-only: is everything installed and running
  test                       create a test volume, bucket and pod, then prove they work (and multipath)
  test-clean                 delete the test namespace, its volume and bucket (their data on VAST too)
  uninstall [PART]           remove PART, or all of them in reverse order. Refuses while claims still exist
  cleanall                   remove what the test setup of MANUAL.md 6.4 left: the test registry (vast-registry)
                             and each node's registries.yaml if it holds only that registry's entry (rke2/k3s
                             restart, one node at a time)

PART: cosi-controller | csi | cosi | kmm        (kmm only with KMM=yes in site.env)
Files come from out/ (./generate-yaml.sh). The VMS API token is asked for at a hidden prompt, or read from
the environment variable VMS_TOKEN; it is put only into the cluster.
--yes skips the questions (for automation). Before each change, the command says what it will do.
U
exit "${1:-2}"; }

# The first argument is the command; the rest are an optional PART and options, in any order.
CMD=${1:-}; [ $# -gt 0 ] && shift || usage
PART='' SITE=site.env OUT=out YES=0       # defaults: ./site.env, ./out, ask before changes
while [ $# -gt 0 ]; do case "$1" in
  --site) SITE=$2; shift 2;;              # another settings file, e.g. one per cluster
  --out)  OUT=$2;  shift 2;;              # another folder of generated files (must match --site)
  --yes)  YES=1;   shift;;                # answer every confirmation (automation); the token is still needed
  -h|--help) usage 0;;
  cosi-controller|csi|cosi|kmm) PART=$1; shift;;
  *) echo "unknown argument: $1" >&2; usage;;
esac; done
case $CMD in
  check|check-vast|install|kmm-prepare|verify|test|test-clean|uninstall|cleanall) ;;
  -h|--help|help) usage 0;;
  *) usage;;
esac

# ---------------------------------------------------------------------------------------------------------------------
# 2. Small helpers
# ---------------------------------------------------------------------------------------------------------------------
die(){ echo "ERROR: $*" >&2; exit 1; }   # stop with a message
say(){ printf '\n== %s\n' "$*"; }        # section heading in the output
# Result lines. no() also sets BAD=1, so a check can list every problem first and fail at the end.
ok(){ echo "  ok    $*"; }
no(){ echo "  FAIL  $*"; BAD=1; }
wa(){ echo "  warn  $*"; }
BAD=0
# confirm MESSAGE WORD: shows what is about to happen, then requires the exact WORD (e.g. 'install').
# Anything else cancels the whole run. --yes skips the question.
confirm(){ [ $YES = 1 ] && return; local r; echo; echo "$1"; read -rp "Type '$2' to continue: " r; [ "$r" = "$2" ] || die "cancelled"; }

# ---------------------------------------------------------------------------------------------------------------------
# 3. Settings
# ---------------------------------------------------------------------------------------------------------------------
[ -r "$SITE" ] || die "$SITE not found: cp site.env.example site.env, edit it, then ./generate-yaml.sh"
. ./versions.env        # pinned versions and checksums (charts, operators, VAST's KMM package)
# shellcheck disable=SC1090
. "$SITE"               # your settings: VMS address, tenant, VIP pool, policies, class names, KMM options
case $OUT in /*) ;; *) OUT=$HERE/$OUT;; esac

# Use kubectl, or oc on OpenShift when kubectl is missing. k() adds a timeout so nothing hangs forever.
K=kubectl; command -v kubectl >/dev/null || { command -v oc >/dev/null && K=oc; } || die "kubectl or oc is needed"
k(){ "$K" --request-timeout=60s "$@"; }

# Namespaces this kit creates get the label vast-k8s-kit/installed=true. uninstall removes only labelled ones,
# so a cert-manager, KMM or COSI controller that was there before the kit is never removed.
MARK=vast-k8s-kit/installed
exists(){ k get "$@" --ignore-not-found -o name 2>/dev/null | grep -q .; }    # exists KIND [NAME] [-n NS]: is it there?
ours(){ [ "$(k get ns "$1" --ignore-not-found -o "jsonpath={.metadata.labels.vast-k8s-kit/installed}" 2>/dev/null)" = true ]; }
label_ours(){ k label ns "$1" "$MARK=true" --overwrite >/dev/null; }

# Every command except the two checks works from out/: the files must exist, be newer than site.env (otherwise
# what you reviewed is not what would be applied), and say which platform they were generated for.
if [ "$CMD" != check ] && [ "$CMD" != check-vast ] && [ "$CMD" != cleanall ]; then
  [ -r "$OUT/site.env.used" ] || die "no generated files in $OUT: run ./generate-yaml.sh first"
  [ "$OUT/site.env.used" -nt "$SITE" ] || die "$SITE changed after the files were generated: run ./generate-yaml.sh again"
  # shellcheck disable=SC1091
  . "$OUT/resolved.env"   # PLATFORM, and for KMM the registry and build image generate-yaml.sh worked out
  case $PLATFORM in openshift|kubernetes) ;; *) die "cannot tell the platform of $OUT: run ./generate-yaml.sh again";; esac
fi
KMM=${KMM:-no}
KMMV=$HERE/vendor/vastnfs-kmm-operator   # VAST's vastnfs-kmm-operator package, fetched by generate-yaml.sh at a pinned commit
# The node label KMM sets once the VAST NFS client is loaded on a node; multipath pods are scheduled only there.
READY=kmm.node.kubernetes.io/${KMM_NAMESPACE:-vastnfs-kmm}.vastnfs.ready

# ---------------------------------------------------------------------------------------------------------------------
# 4. Shared building blocks
# ---------------------------------------------------------------------------------------------------------------------

# --- The VMS API token: asked for once per run, kept only in this process's memory.
# It is a Tenant Admin's token (see MANUAL.md section 2). VMS_TOKEN in the environment avoids the prompt (automation).
TOKEN=''
token(){ [ -n "$TOKEN" ] && return
  if [ -n "${VMS_TOKEN:-}" ]; then TOKEN=$VMS_TOKEN; else read -rsp "VMS API token of the Tenant Admin of $TENANT: " TOKEN; echo; fi
  [ -n "$TOKEN" ] || die "no token given"; }

# mgmt_secret NAMESPACE: creates or replaces the secret vast-mgmt (VMS address, token, optional CA) that the
# VAST Helm charts read. The token reaches kubectl on stdin. 'kubectl apply' is not used on purpose: it would copy
# the whole secret, token included, into the last-applied-configuration annotation.
mgmt_secret(){ local ns=$1 how=create; token
  exists -n "$ns" secret vast-mgmt && how=replace
  printf %s "$TOKEN" | k -n "$ns" create secret generic vast-mgmt --from-literal=endpoint="$VMS_HOST" --from-file=token=/dev/stdin \
    ${VMS_CA_FILE:+--from-file=ssl_cert="$VMS_CA_FILE"} --dry-run=client -o yaml | k "$how" -f - >/dev/null
  ok "secret vast-mgmt in $ns (VMS $VMS_HOST)"; }

# chart NAME SHA256: downloads VAST's Helm chart (vastcsi or vastcosi) at DRIVER_VERSION into .cache/, checks it
# against the pinned SHA-256 from versions.env, and prints its path. A mismatching file is deleted, never used.
chart(){ local c=$1 sha=$2 f="$HERE/.cache/$1-$DRIVER_VERSION.tgz"; mkdir -p "$HERE/.cache"
  if [ ! -f "$f" ]; then curl -fsSL -m 180 --retry 3 -o "$f.part" \
      "https://github.com/vast-data/vast-csi/releases/download/helm-$c-$DRIVER_VERSION/$c-$DRIVER_VERSION.tgz" || die "cannot download the $c chart"
    mv "$f.part" "$f"; fi
  [ "$( (sha256sum "$f" 2>/dev/null || shasum -a 256 "$f") | cut -d' ' -f1)" = "$sha" ] || { rm -f "$f"; die "$c chart: checksum mismatch"; }
  echo "$f"; }

# --- OpenShift operators (OLM). The kit subscribes with manual approval, so no upgrade happens behind your back.
# approve_first NAMESPACE PACKAGE: approves the first install plan of PACKAGE (the install you asked for);
# later install plans (upgrades) wait for you: oc -n NAMESPACE get installplan.
approve_first(){ local ns=$1 pkg=$2 i ip
  for i in $(seq 1 60); do      # up to 5 minutes for OLM to create the install plan
    ip=$(k -n "$ns" get installplan -o jsonpath="{range .items[?(@.spec.approved==false)]}{.metadata.name} {.spec.clusterServiceVersionNames}{'\n'}{end}" 2>/dev/null | grep "$pkg" | head -1 | cut -d' ' -f1 || true)
    [ -n "$ip" ] && break; exists -n "$ns" csv -l "operators.coreos.com/$pkg.$ns" && return 0; sleep 5; done
  [ -n "$ip" ] || die "no install plan for $pkg appeared in $ns: oc -n $ns get subscription,installplan"
  k -n "$ns" patch installplan "$ip" --type merge -p '{"spec":{"approved":true}}' >/dev/null; ok "approved install plan $ip ($pkg)"; }
# wait_csv NAMESPACE CSV_PREFIX: waits up to 10 minutes for the operator's ClusterServiceVersion to reach Succeeded.
wait_csv(){ local ns=$1 want=$2 i p
  for i in $(seq 1 60); do
    p=$(k -n "$ns" get csv -o jsonpath="{range .items[*]}{.metadata.name} {.status.phase}{'\n'}{end}" 2>/dev/null | grep "^$want" | head -1 || true)
    case "$p" in *" Succeeded") ok "operator ${p% *} is ready"; return 0;; esac; sleep 10; done
  die "operator $want in $ns did not become ready in 10 minutes: oc -n $ns get csv,installplan,subscription"; }

# --- VAST's own package for the VAST NFS client.
# make_vast TARGET: runs a target of VAST's Makefile (build-only, prepare-workers, install, uninstall) with this
# site's values. On Kubernetes, generate-yaml.sh adds the kit's steps for Rocky/RHEL nodes to VAST's files first
# (lib/patch-vast-build.pl); refuse to run without them, or the build fails on those nodes.
make_vast(){
  [ -d "$KMMV/.git" ] || die "vendor/vastnfs-kmm-operator is missing: run ./generate-yaml.sh with KMM=yes"
  [ "$PLATFORM" = openshift ] || grep -q 'vast-k8s-kit: kernel-devel' "$KMMV/k8s/overlays/vanilla/base/vastnfs-kmm-build-dockerfile.cm.yaml" ||
    die "vendor/vastnfs-kmm-operator lacks the kit's kernel-headers step: run ./generate-yaml.sh again"
  make -C "$KMMV" "$@" PLATFORM="$([ "$PLATFORM" = openshift ] && echo openshift || echo vanilla)" KUBE_CMD="$K" \
    VASTNFS_VERSION="$VASTNFS_VERSION" NAMESPACE="$KMM_NAMESPACE" KMM_IMG_REPO="$KMM_IMG_REPO" \
    KMM_PULL_SECRET="${KMM_PULL_SECRET:-}" BUILD_IMAGE="${BUILD_IMAGE:-}" NODE_SELECTOR="${KMM_NODE_SELECTOR:-}" \
    KUSTOMIZE="$HERE/bin/kustomize"; }

# webhook_wait: KMM's install fails if cert-manager's webhook is not serving yet. Its pods report ready before the
# webhook has a trusted certificate, so this asks the API server to validate a throw-away Issuer (dry run: nothing
# is created) until the webhook answers, for up to 3 minutes.
webhook_wait(){ local i
  for i in $(seq 1 36); do
    printf 'apiVersion: cert-manager.io/v1\nkind: Issuer\nmetadata:\n  name: probe\n  namespace: cert-manager\nspec:\n  selfSigned: {}\n' |
      k create --dry-run=server -f - >/dev/null 2>&1 && { ok "cert-manager's webhook answers"; return 0; }; sleep 5; done
  die "cert-manager's webhook did not become ready"; }

# =====================================================================================================================
# 5a. check (read-only): is this computer and this cluster ready for the kit?
# Lists every problem, then fails at the end if there was any FAIL line.
# =====================================================================================================================
do_check(){
  # --- Tools on this computer
  say "tools on this computer"
  ok "$K: $("$K" version --client 2>/dev/null | head -1)"
  command -v helm >/dev/null && ok "helm: $(helm version --short 2>/dev/null)" || no "helm is missing (https://helm.sh/docs/intro/install/)"
  command -v curl >/dev/null && ok "curl" || no "curl is missing"
  command -v kubectl >/dev/null && ok "kubectl (generate-yaml.sh needs it)" || no "kubectl is missing: generate-yaml.sh needs it, also on OpenShift"
  command -v python3 >/dev/null && ok "python3 (check-vast)" || wa "python3 is missing: check-vast needs it"
  if [ "$KMM" = yes ]; then for t in git make perl envsubst; do command -v $t >/dev/null && ok "$t (for KMM)" ||
      no "$t is missing; KMM needs it$([ $t = envsubst ] && echo ' (package gettext; macOS: brew install gettext)')"; done; fi

  # --- The cluster: reachable, which platform, are you cluster admin
  say "cluster"
  local kc=${KUBECONFIG:-$HOME/.kube/config} err
  if ! err=$(k get --raw /version 2>&1 >/dev/null); then
    # Say exactly why: no kubeconfig at all, or one that points to a cluster that does not answer.
    [ -n "${KUBECONFIG:-}" ] || [ -e "$HOME/.kube/config" ] ||
      die "no kubeconfig: KUBECONFIG is not set and $HOME/.kube/config does not exist. Log in (oc login), or: export KUBECONFIG=/path/to/kubeconfig"
    die "the cluster does not answer (kubeconfig $kc, context '$("$K" config current-context 2>/dev/null || echo none)'): ${err##*$'\n'}
       Log in (oc login), or pick the cluster: kubectl config use-context NAME, or export KUBECONFIG=/path/to/kubeconfig"
  fi
  ok "context $("$K" config current-context 2>/dev/null) · server $("$K" version -o json 2>/dev/null | sed -n 's/.*"gitVersion": "\([^"]*\)".*/\1/p' | tail -1)"
  # OpenShift is recognised by its Route API, which plain Kubernetes does not have.
  local plat=kubernetes; k api-resources --api-group=route.openshift.io -o name 2>/dev/null | grep -q . && plat=openshift
  ok "platform: $plat"; [ "${PLATFORM:-auto}" = auto ] || [ "$PLATFORM" = "$plat" ] || no "site.env says PLATFORM=$PLATFORM"
  k auth can-i '*' '*' --all-namespaces >/dev/null 2>&1 && ok "you are cluster admin" || no "you are not cluster admin: installing needs it"

  # --- Nodes: KMM builds one client image per distinct kernel, so the kernels matter
  say "nodes (OS and kernel: KMM builds one client image per kernel)"
  k get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.nodeInfo.osImage}{"\t"}{.status.nodeInfo.kernelVersion}{"\t"}{.status.nodeInfo.containerRuntimeVersion}{"\n"}{end}' | column -t -s $'\t' | sed 's/^/  /'

  # --- What is installed already (the kit reuses an existing COSI controller, cert-manager or KMM)
  say "already on the cluster"
  local c
  for c in "csidriver csi.vastdata.com:VAST CSI driver" "crd buckets.objectstorage.k8s.io:COSI CRDs" \
           "crd volumesnapshotclasses.snapshot.storage.k8s.io:snapshot CRDs" "crd certificates.cert-manager.io:cert-manager" \
           "crd modules.kmm.sigs.x-k8s.io:KMM"; do
    exists ${c%%:*} && ok "${c#*:}: present" || echo "  -     ${c#*:}: not installed"; done   # "KIND NAME:label"
  exists crd volumesnapshotclasses.snapshot.storage.k8s.io || [ -z "${SNAPSHOT_CLASS:-}" ] ||
    no "no snapshot CRDs, but SNAPSHOT_CLASS=$SNAPSHOT_CLASS: install the external-snapshotter, or set SNAPSHOT_CLASS= and generate again"
  if [ "$KMM" = yes ]; then
    k get nodes -o jsonpath='{.items[*].status.nodeInfo.kernelVersion}' | tr ' ' '\n' | sort -u | grep -q . &&
      ok "$(k get nodes -o jsonpath='{.items[*].status.nodeInfo.kernelVersion}' | tr ' ' '\n' | sort -u | wc -l | tr -d ' ') kernel version(s): one KMM build each"
    # On Kubernetes, KMM needs a registry to push the built image to and pull it from (OpenShift has its own).
    [ "$plat" = openshift ] || [ -n "${KMM_IMG_REPO:-}" ] || no "KMM on Kubernetes needs KMM_IMG_REPO: a registry every node can pull from"
    [ "$plat" = openshift ] || [ -z "${KMM_IMG_REPO:-}" ] || registry_check || true
  fi

  # --- VAST: only whether this computer reaches VMS; check-vast checks the settings themselves
  say "VAST"
  curl -s -m 10 -o /dev/null ${VMS_CA_FILE:+--cacert "$VMS_CA_FILE"} "https://$VMS_HOST/api/" && ok "this computer reaches https://$VMS_HOST" ||
    wa "this computer cannot reach https://$VMS_HOST (fine if only the cluster can; the drivers talk to VMS from the cluster)"
  echo; [ $BAD = 0 ] && echo "No problems found." || { echo "Fix the FAIL lines above first."; exit 1; }; }

# =====================================================================================================================
# 5b. check-vast: are the VAST settings right, and does every node reach VAST?
#   Part 1 reads VMS (read-only) and checks the tenant, VIP pool, view policies and COSI path (lib/vms_check.py).
#   Part 2 starts one short-lived pod per node that opens TCP connections to VMS and to every VIP of the pool.
# =====================================================================================================================
# Image of the per-node network test pod: pinned by digest, so it is always the same image.
NETIMG='amazon/aws-cli:2.43.1@sha256:2de590534d04800079d89d571cd7721f7e4b17112e8775e4f7f1fc68609de6cc'
# vms_get PATH: GET https://VMS/api/v8/PATH/ and print the JSON. The token is passed to curl as a config file on
# stdin (-K -), so it never appears in the process list.
vms_get(){
  local out code
  out=$( { printf 'header = "Authorization: Api-Token %s"\n' "$TOKEN"; [ -z "${VMS_CA_FILE:-}" ] || printf 'cacert = "%s"\n' "$VMS_CA_FILE"; } |
    curl -sS -m 30 -G -K - -w '\n%{http_code}' "https://$VMS_HOST/api/v8/$1/" --data-urlencode page_size=1000) ||
    die "cannot reach VMS at https://$VMS_HOST from this computer$([ -z "${VMS_CA_FILE:-}" ] && echo '. If VMS uses a private CA, set VMS_CA_FILE')"
  code=${out##*$'\n'}                    # curl appended the HTTP status as the last line
  [ "$code" = 200 ] || die "VMS answered HTTP $code for $1: check the token (a Tenant Admin of $TENANT) and its role (Logical realm: View)"
  printf '%s' "${out%$'\n'*}"; }
do_check_vast(){ local d ips ranges ports n nodes bad=0 made_ns=0
  command -v python3 >/dev/null || die "check-vast needs python3"

  # --- Part 1: the VAST settings, from the VMS API
  say "VAST settings on $VMS_HOST (read-only)"
  token; d=$(mktemp -d); trap "rm -rf '$d'" EXIT   # expanded now: d is local and gone when the trap runs
  vms_get vippools > "$d/vippools.json"; vms_get viewpolicies > "$d/viewpolicies.json"; vms_get views > "$d/views.json"
  # vms_check.py prints its ok/FAIL lines, then two lines for us: the pool's IPs, and the same IPs as VIP_RANGES.
  local res; res=$(python3 -I "$HERE/lib/vms_check.py" "$d" "$TENANT" "$VIP_POOL" "$NFS_POLICY" "$S3_POLICY" "$COSI_PATH" "${VIP_RANGES:-}") ||
    die "the VAST settings are not right: fix the FAIL lines above (in VAST or in site.env)"
  ips=$(sed -n 1p <<< "$res"); ranges=$(sed -n 2p <<< "$res"); [ -n "$ips" ] || die "the VIP pool has no IPs"
  [[ $ips =~ ^[0-9a-f.:\ ]+$ ]] || die "unexpected VIP list from VMS"   # only IPs go into the pod below
  echo "  info  VIP_RANGES for site.env, if you use the VAST NFS client: VIP_RANGES=$ranges"
  ports="2049 111 $([ "$S3_SCHEME" = https ] && echo 443 || echo 80)"   # NFS, portmapper, S3

  # --- Part 2: from every node, reach VMS on 443 and every VIP on the NFS and S3 ports
  say "VMS and every VIP from every node"
  nodes=$(k get nodes -o jsonpath='{.items[*].metadata.name}')   # every node: any of them may mount VAST volumes
  echo "  One pod per node in namespace $TEST_NAMESPACE (image amazon/aws-cli, pinned), deleted afterwards."
  echo "  It tests from the pod network; NFS mounts use the node's own network, which normally takes the same route."
  confirm "This creates namespace $TEST_NAMESPACE if needed (and deletes it afterwards), and $(echo $nodes | wc -w | tr -d ' ') short-lived pods." check
  exists ns "$TEST_NAMESPACE" || { k create ns "$TEST_NAMESPACE" >/dev/null; made_ns=1; }
  for n in $nodes; do
    k -n "$TEST_NAMESPACE" delete pod "vast-kit-net-$n" --ignore-not-found >/dev/null 2>&1 || true
    # The pod is pinned to node $n (nodeName) and tolerates every taint, so control-plane nodes are tested too.
    # t HOST PORT: open a TCP connection with bash's /dev/tcp, 3 tries of 5 seconds. Exit 0 only if all succeed.
    cat <<EOF | k apply -f - >/dev/null
apiVersion: v1
kind: Pod
metadata: {name: vast-kit-net-$n, namespace: $TEST_NAMESPACE, labels: {app: vast-kit-net}}
spec:
  nodeName: $n
  restartPolicy: Never
  tolerations: [{operator: Exists}]
  containers:
    - name: net
      image: $NETIMG
      command: ["bash", "-c"]
      args:
        - |
          t(){ for i in 1 2 3; do timeout 5 bash -c "exec 3<>/dev/tcp/\$1/\$2" 2>/dev/null && return 0; sleep 1; done; return 1; }
          b=0; t $VMS_HOST 443 && echo "ok    VMS $VMS_HOST:443" || { echo "FAIL  VMS $VMS_HOST:443"; b=1; }
          for v in $ips; do for p in $ports; do t \$v \$p || { echo "FAIL  \$v:\$p"; b=1; }; done; done
          [ \$b = 0 ] && echo "ok    every VIP on ports $ports"; exit \$b
EOF
  done
  # Collect each pod's result: wait until it finished (Succeeded or Failed), print its lines, note any failure.
  for n in $nodes; do
    k -n "$TEST_NAMESPACE" wait --for=jsonpath='{.status.phase}'=Succeeded pod/"vast-kit-net-$n" --timeout=180s >/dev/null 2>&1 ||
      [ "$(k -n "$TEST_NAMESPACE" get pod "vast-kit-net-$n" -o jsonpath='{.status.phase}')" = Failed ] || true
    echo "  $n:"; k -n "$TEST_NAMESPACE" logs "vast-kit-net-$n" 2>/dev/null | sed 's/^/    /' || echo "    FAIL  the pod did not run: kubectl -n $TEST_NAMESPACE describe pod vast-kit-net-$n"
    [ "$(k -n "$TEST_NAMESPACE" get pod "vast-kit-net-$n" -o jsonpath='{.status.phase}')" = Succeeded ] || bad=1
  done
  # Clean up: the pods always; the namespace only if this check created it (it may be the test namespace in use).
  k -n "$TEST_NAMESPACE" delete pod -l app=vast-kit-net --ignore-not-found >/dev/null
  [ $made_ns = 0 ] || k delete ns "$TEST_NAMESPACE" --wait=false >/dev/null   # only if this check created it
  echo; [ $bad = 0 ] && echo "VAST settings right, and every node reaches VMS and every VIP." ||
    { echo "Some nodes cannot reach VAST: open the ports above from the nodes to the VIPs, or check the routes."; exit 1; }; }

# =====================================================================================================================
# 5c. install: one function per part, run in this order by 'install' with no PART:
#     i_cosi_controller -> i_csi -> i_cosi -> i_kmm
# Each can be run again: Helm upgrades in place, secrets are replaced, existing components are reused.
# =====================================================================================================================

# --- COSI controller and CRDs: Kubernetes' generic object-storage API (BucketClaim, BucketAccess...), upstream
# v0.2.2. The VAST COSI driver plugs into it. If the CRDs exist already, the existing controller is used.
i_cosi_controller(){ say "COSI controller and CRDs"
  if exists crd buckets.objectstorage.k8s.io; then ok "COSI CRDs already installed: used as they are"; return; fi
  k create -f "$OUT/01-cosi-controller.yaml" >/dev/null; label_ours container-object-storage-system
  k -n container-object-storage-system rollout status deploy/container-object-storage-controller --timeout=300s
  ok "COSI controller v0.2.2"; }

# --- VAST CSI driver.
#   Kubernetes: secret vast-mgmt + Helm chart vastcsi with out/csi-values.yaml (it creates the storage classes).
#   OpenShift:  VAST CSI Operator from OperatorHub (manual approval), then its three custom resources:
#               VastCSIDriver (the driver pods), VastCluster (VMS address and token), VastStorage (storage classes).
i_csi(){ say "VAST CSI driver ($PLATFORM)"
  if [ -n "${SNAPSHOT_CLASS:-}" ] && ! exists crd volumesnapshotclasses.snapshot.storage.k8s.io; then
    die "the cluster has no snapshot CRDs, but SNAPSHOT_CLASS=$SNAPSHOT_CLASS. Install the external-snapshotter, or set SNAPSHOT_CLASS= and run ./generate-yaml.sh again"; fi
  k apply -f "$OUT/02-namespaces.yaml" >/dev/null
  if [ "$PLATFORM" = kubernetes ]; then mgmt_secret "$CSI_NAMESPACE"
    local c; c=$(chart vastcsi "$VASTCSI_SHA")
    helm upgrade --install vastcsi "$c" -n "$CSI_NAMESPACE" -f "$OUT/csi-values.yaml" --wait --timeout 10m
  else
    k apply -f "$OUT/03-csi-operator.yaml" >/dev/null; ok "subscription to $CSI_OPERATOR_CSV"
    # Approve the install plan for exactly the reviewed operator version (startingCSV), then wait for it.
    local ip='' i
    for i in $(seq 1 60); do ip=$(k -n "$CSI_NAMESPACE" get installplan -o jsonpath="{range .items[?(@.spec.approved==false)]}{.metadata.name} {.spec.clusterServiceVersionNames}{'\n'}{end}" 2>/dev/null | grep "$CSI_OPERATOR_CSV" | head -1 | cut -d' ' -f1 || true)
      [ -n "$ip" ] || exists -n "$CSI_NAMESPACE" csv "$CSI_OPERATOR_CSV" && break; sleep 5; done
    [ -z "$ip" ] || { k -n "$CSI_NAMESPACE" patch installplan "$ip" --type merge -p '{"spec":{"approved":true}}' >/dev/null; ok "approved install plan $ip"; }
    wait_csv "$CSI_NAMESPACE" "$CSI_OPERATOR_CSV"
    k apply -f "$OUT/04-csi-driver.yaml" >/dev/null; ok "VastCSIDriver"
    # VastCluster holds the token in its spec (the operator's design). The reviewed file has the placeholder
    # __VMS_TOKEN__; it is replaced in memory and piped to the cluster. patsub_replacement is turned off so an
    # '&' in the token is not treated as "the matched text" by bash 5.2+.
    token  # the token goes from memory into the cluster through a pipe, never into a file or a command line
    local y; y=$(cat "$OUT/05-csi-cluster.yaml"); shopt -u patsub_replacement 2>/dev/null || true
    printf '%s\n' "${y/__VMS_TOKEN__/$TOKEN}" | k apply -f - >/dev/null; ok "VastCluster (VMS $VMS_HOST)"
    k apply -f "$OUT/06-csi-storage.yaml" >/dev/null; ok "VastStorage"
  fi
  # Both paths end with the storage class appearing; wait up to 5 minutes for it.
  for i in $(seq 1 60); do exists storageclass "$STORAGE_CLASS" && break; sleep 5; done
  exists storageclass "$STORAGE_CLASS" && ok "storage class $STORAGE_CLASS" || die "storage class $STORAGE_CLASS did not appear: see ./vast-kit.sh verify"
  k -n "$CSI_NAMESPACE" get pods -o wide; }

# --- VAST COSI driver: secret vast-mgmt + Helm chart vastcosi (Helm on every platform: there is no COSI operator).
# On OpenShift its provisioner needs the anyuid SCC, because VAST's chart runs it as root (out/07-cosi-scc.yaml).
i_cosi(){ say "VAST COSI driver"
  exists crd buckets.objectstorage.k8s.io || die "install the COSI controller first: ./vast-kit.sh install cosi-controller"
  k apply -f "$OUT/02-namespaces.yaml" >/dev/null; mgmt_secret "$COSI_NAMESPACE"
  [ "$PLATFORM" = kubernetes ] || { k apply -f "$OUT/07-cosi-scc.yaml" >/dev/null; ok "anyuid SCC for the COSI provisioner"; }
  local c; c=$(chart vastcosi "$VASTCOSI_SHA")
  helm upgrade --install vastcosi "$c" -n "$COSI_NAMESPACE" -f "$OUT/cosi-values.yaml" --wait --timeout 10m
  ok "bucket class $BUCKET_CLASS"; k -n "$COSI_NAMESPACE" get pods; }

# --- VAST NFS client: registry check.
# Can the image registry store the VAST NFS client image? Starts an upload in KMM_IMG_REPO and cancels it at once
# (tried from this computer; KMM pushes from the build pod). Kubernetes only: OpenShift's internal registry is checked
# by OpenShift. A registry that cannot store images fails KMM's build within seconds, with no useful log.
# Uses the standard registry API: POST /v2/REPO/blobs/uploads/ answers 202 with a Location to DELETE.
registry_check(){ local host=${KMM_IMG_REPO%%/*} repo=${KMM_IMG_REPO#*/} sch code body loc
  for sch in https http; do              # try HTTPS first; a plain-HTTP registry answers on the second try
    body=$(curl -s -m 10 -k -X POST -D - -o - "$sch://$host/v2/$repo/blobs/uploads/" 2>/dev/null) || continue
    code=$(sed -n '1s/^HTTP[^ ]* \([0-9]*\).*/\1/p' <<< "$body"); [ -n "$code" ] || continue
    loc=$(sed -n 's/^[Ll]ocation: *\([^[:space:]]*\).*/\1/p' <<< "$body")
    case $code in
      202) # upload accepted: cancel it (the Location may be relative), and report
           case $loc in http*) ;; ?*) loc="$sch://$host$loc";; esac
           [ -z "$loc" ] || curl -s -m 10 -k -X DELETE -o /dev/null "$loc" 2>/dev/null || true
           ok "registry $sch://$host accepts uploads to $repo$([ $sch = http ] && echo ' (plain HTTP: every node needs it as an insecure registry or mirror)')"; return 0;;
      401|403) # needs a login: fine if a pull secret is configured (KMM uses it to push as well)
           [ -n "${KMM_PULL_SECRET:-}" ] && { ok "registry $sch://$host needs a login: KMM_PULL_SECRET=$KMM_PULL_SECRET is used"; return 0; }
           no "registry $sch://$host needs a login for $repo: create a pull secret and set KMM_PULL_SECRET (MANUAL.md 6.4)"; return 1;;
      *)   # anything else is the registry's own error (e.g. HTTP 500 "permission denied" on its storage)
           no "registry $sch://$host cannot store images (HTTP $code): $(tail -1 <<< "$body" | cut -c1-200)"; return 1;;
    esac
  done
  wa "registry $host does not answer from this computer: not checked (the build pod pushes from the cluster)"; }

# --- VAST NFS client (KMM): the multipath NFS client, built for each node kernel and loaded on the nodes.
#   OpenShift:  Red Hat's KMM operator from OperatorHub; VAST's package builds with the Driver Toolkit, into the
#               internal registry. Drain busy nodes first (the function lists them).
#   Kubernetes: cert-manager and upstream KMM (unless present); then VAST's package, in three Makefile steps:
#               build-only       build the client image for every node kernel and push it to KMM_IMG_REPO
#               prepare-workers  one node at a time: cordon, drain, unload the in-tree NFS client, load VAST's,
#                                verify, uncordon (VAST's script asks before it starts, and after a failed node)
#               install          create the KMM Module, which keeps the client loaded (also after reboots)
#   Then same_module compares what runs on the cluster with what you reviewed in out/kmm.
i_kmm(){ [ "$KMM" = yes ] || { echo "KMM=no in $SITE: skipping the VAST NFS client"; return; }
  say "VAST NFS client (KMM), $PLATFORM"
  for t in git make perl envsubst; do command -v $t >/dev/null || die "$t is needed for KMM (envsubst: package gettext)"; done
  if [ "$PLATFORM" = openshift ]; then
    if exists crd modules.kmm.sigs.x-k8s.io; then ok "KMM is already installed: used as it is"
    else k apply -f "$OUT/kmm/01-kmm-operator.yaml" >/dev/null; approve_first openshift-kmm kernel-module-management
      wait_csv openshift-kmm kernel-module-management; fi
    busy_nodes
    confirm "Next, VAST's package builds the client with the Driver Toolkit and loads it on $( [ -n "${KMM_NODE_SELECTOR:-}" ] && echo "the nodes with label $KMM_NODE_SELECTOR" || echo "every node, control plane included (set KMM_NODE_SELECTOR to narrow it)"). Drain nodes that have NFS mounts in use first (oc adm drain NODE --ignore-daemonsets --delete-emptydir-data)." install
  else
    # KMM's webhooks need cert-manager. Installed only if missing, and then labelled as ours (uninstall removes it).
    if exists crd certificates.cert-manager.io; then ok "cert-manager is already installed: used as it is"
    else k apply --server-side -f "$OUT/kmm/01-cert-manager.yaml" >/dev/null; label_ours cert-manager
      k -n cert-manager wait --for=condition=Available deploy --all --timeout=300s >/dev/null; fi
    webhook_wait
    if exists crd modules.kmm.sigs.x-k8s.io; then ok "KMM is already installed: used as it is"
    else k apply --server-side -f "$OUT/kmm/02-kmm-operator.yaml" >/dev/null; label_ours kmm-operator-system
      k -n kmm-operator-system wait --for=condition=Available deploy --all --timeout=300s >/dev/null; ok "KMM v2.7.0"; fi
    # Stop here, before any node is drained, if the build could not push its image.
    registry_check || die "fix the registry first: KMM's build would fail when it pushes the image"
    confirm "Next, VAST's package builds the client image, then drains each node in turn and unloads the in-tree NFS client (pods move to other nodes), then loads the VAST NFS client." prepare
    make_vast build-only
    make_vast prepare-workers
  fi
  make_vast install
  same_module
  echo; echo "Wait 1-2 minutes for KMM to load the client on every node, then: ./vast-kit.sh verify"; }

# VAST's 'make install' renders the Module the same way generate-yaml.sh does, then patches the node selector.
# Check that what runs is what you reviewed in out/kmm: the client image and the node selector.
# Differences are warnings, not failures: the Module is already running by now.
same_module(){ local f g live want
  f=$(ls "$OUT"/kmm/*-vastnfs.yaml); g=$(grep -m1 'containerImage:' "$f" | sed 's/.*containerImage: *//; s/"//g')
  live=$(k -n "$KMM_NAMESPACE" get module vastnfs -o jsonpath='{.spec.moduleLoader.container.kernelMappings[0].containerImage}' 2>/dev/null || true)
  [ "$live" = "$g" ] && ok "the Module on the cluster uses the reviewed image $g" || wa "the Module's image is '$live', the reviewed file has '$g'"
  want=${KMM_NODE_SELECTOR:-}; live=$(k -n "$KMM_NAMESPACE" get module vastnfs -o jsonpath='{.spec.selector}' 2>/dev/null || true)
  if [ -z "$want" ]; then [ "$live" = "{}" ] || [ -z "$live" ] && ok "the Module selects every node, as reviewed" || wa "the Module's node selector is $live"
  else case $live in *"\"${want%%=*}\""*) ok "the Module's node selector is $live, as reviewed";; *) wa "the Module's node selector is $live, the reviewed one is $want";; esac; fi; }

# busy_nodes: lists nodes running pods that use NFS-backed volumes. The NFS modules cannot be replaced while they
# are in use, so those nodes must be drained first (OpenShift; on Kubernetes VAST's prepare-workers drains them).
busy_nodes(){ local nfs pods
  # Claims ("namespace/name") of VAST CSI volumes and plain NFS volumes: both use the kernel's NFS modules
  nfs=$(k get pv -o jsonpath='{range .items[*]}{.spec.claimRef.namespace}/{.spec.claimRef.name} {.spec.csi.driver}|{.spec.nfs.server}{"\n"}{end}' 2>/dev/null |
    awk '{split($2,a,"|"); if (a[1]=="csi.vastdata.com" || a[2]!="") print $1}')
  [ -n "$nfs" ] || { ok "no NFS volumes in use"; return 0; }
  # Nodes of the pods that mount one of those claims, with a count per node
  pods=$(k get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace} {.spec.nodeName}{range .spec.volumes[*]} {.persistentVolumeClaim.claimName}{end}{"\n"}{end}' 2>/dev/null |
    awk -v list="$nfs" 'BEGIN{n=split(list,a,"\n"); for(i=1;i<=n;i++) v[a[i]]=1} {for(i=3;i<=NF;i++) if(($1 "/" $i) in v) print $2}' | sort | uniq -c)
  [ -z "$pods" ] && ok "no pod uses an NFS volume" || { wa "nodes with pods that use NFS volumes (drain them first):"; echo "$pods" | sed 's/^/          /'; }; }

# =====================================================================================================================
# 5d. verify (read-only): is everything installed and running?
# =====================================================================================================================
do_verify(){
  # --- The drivers: CSI registered, and every pod Running with all containers ready (READY a/b with a = b)
  say "drivers"
  exists csidriver csi.vastdata.com && ok "CSI driver csi.vastdata.com registered" || no "no CSI driver csi.vastdata.com"
  local ns p
  for ns in "$CSI_NAMESPACE" "$COSI_NAMESPACE" container-object-storage-system; do
    p=$(k -n "$ns" get pods --no-headers 2>/dev/null || true)
    [ -n "$p" ] || { no "no pods in $ns"; continue; }
    if echo "$p" | awk '{split($2,a,"/"); if ($3!="Running" || a[1]!=a[2]) bad=1} END{exit bad}'; then ok "$ns: $(echo "$p" | wc -l | tr -d ' ') pods, all Running and ready"
    else no "$ns: not all pods are ready"; echo "$p" | sed 's/^/        /'; fi; done

  # --- The classes that applications use (the multipath and snapshot classes only if configured)
  say "classes"
  local want=("storageclass $STORAGE_CLASS" "bucketclass $BUCKET_CLASS" "bucketaccessclass $BUCKET_ACCESS_CLASS") c
  [ -z "${VIP_RANGES:-}" ] || want+=("storageclass $MULTIPATH_CLASS")
  [ -z "${SNAPSHOT_CLASS:-}" ] || want+=("volumesnapshotclass $SNAPSHOT_CLASS")
  for c in "${want[@]}"; do
    # shellcheck disable=SC2086
    exists $c && ok "$c" || no "$c is missing"; done

  # --- The VAST NFS client: KMM's ready label must be on every node the Module selects
  if [ "$KMM" = yes ]; then say "VAST NFS client (KMM)"
    local n r; n=$(k get nodes -l "${KMM_NODE_SELECTOR:-kubernetes.io/os=linux}" -o name | wc -l | tr -d ' '); r=$(k get nodes -l "$READY" -o name | wc -l | tr -d ' ')
    [ "$r" -gt 0 ] && [ "$r" = "$n" ] && ok "loaded on $r of $n nodes (label $READY)" || no "loaded on $r of $n nodes (label $READY)"
    k -n "$KMM_NAMESPACE" get module,pods 2>/dev/null | sed 's/^/  /' || true
  fi
  echo; [ $BAD = 0 ] && echo "All good." || exit 1; }

# =====================================================================================================================
# 5e. test: out/test/test.yaml creates, in TEST_NAMESPACE, a 1 GiB volume claim, a bucket claim with access, and
# a pod with two containers: 'app' mounts the volume at /data, 's3' gets the bucket's keys at /cosi/BucketInfo.
# The test then writes a file to the volume and an object to the bucket. test-clean deletes it all.
# =====================================================================================================================
# Script run inside the 's3' container: reads the bucket's endpoint, name and keys from COSI's BucketInfo JSON,
# writes one object with the AWS CLI and lists it back. The keys stay inside the pod.
# --only-show-errors goes only on 'cp': 's3 ls' rejects it ("Unknown options").
# --no-verify-ssl: S3 VIP certificates often do not name the VIP address (MANUAL.md section 8 shows proper TLS).
S3SH='BI=$(cat /cosi/BucketInfo) || exit 2
get(){ printf "%s" "$BI" | sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" | head -1; }
export AWS_ACCESS_KEY_ID="$(get accessKeyID)" AWS_SECRET_ACCESS_KEY="$(get accessSecretKey)" AWS_DEFAULT_REGION=us-east-1 AWS_PAGER=""
EP=$(get endpoint); case "$EP" in http*) ;; *) EP="'"$S3_SCHEME"'://$EP";; esac; B=$(get bucketName)
A="aws --endpoint-url $EP --no-verify-ssl --cli-read-timeout 30"
E(){ grep -v -e InsecureRequestWarning -e "warnings.warn" -e "^ *$" >&2; }   # keep real errors, drop TLS-skip warnings
echo "hello from vast-kit $(date)" > /tmp/k.txt && $A s3 cp --only-show-errors /tmp/k.txt "s3://$B/vast-kit-test.txt" 2> >(E) &&
$A s3 ls "s3://$B/" 2> >(E) | grep -q vast-kit-test.txt && echo "bucket $B: object written and listed"'
do_test(){ local t=$TEST_NAMESPACE i pod
  confirm "This creates namespace $t with a 1 GiB volume and a bucket on VAST (tenant $TENANT)." create
  k apply -f "$OUT/test/test.yaml" >/dev/null; ok "applied test/test.yaml"

  # --- Volume: the claim becomes Bound once the CSI driver has created its view and quota on VAST (up to 3 min)
  say "volume"; for i in $(seq 1 60); do [ "$(k -n $t get pvc vast-test-pvc -o jsonpath='{.status.phase}')" = Bound ] && break; sleep 3; done
  [ "$(k -n $t get pvc vast-test-pvc -o jsonpath='{.status.phase}')" = Bound ] && ok "volume claim Bound: VAST made a view and quota under $CSI_PATH" || no "the volume claim is not Bound: kubectl -n $t describe pvc vast-test-pvc"

  # --- Bucket: the claim becomes ready, then the access is granted (the keys land in a secret)
  say "bucket"; for i in $(seq 1 60); do [ "$(k -n $t get bucketaccess vast-test-bucket-access -o jsonpath='{.status.accessGranted}' 2>/dev/null)" = true ] && break; sleep 3; done
  [ "$(k -n $t get bucketclaim vast-test-bucket -o jsonpath='{.status.bucketReady}')" = true ] && ok "bucket ready: VAST made an S3 bucket view under $COSI_PATH" || no "the bucket is not ready: kubectl -n $t describe bucketclaim vast-test-bucket"
  [ "$(k -n $t get bucketaccess vast-test-bucket-access -o jsonpath='{.status.accessGranted}' 2>/dev/null)" = true ] && ok "bucket access granted: keys in secret vast-test-bucket-creds" || no "bucket access not granted"

  # --- Pod: write and read a file on the volume
  say "pod"; k -n $t rollout status deploy/vast-test --timeout=300s >/dev/null 2>&1 && ok "pod running" || { no "the pod does not run: kubectl -n $t describe pod"; echo; exit 1; }
  pod=$(k -n $t get pod -l app=vast-test -o jsonpath='{.items[0].metadata.name}')
  k -n $t exec "$pod" -c app -- sh -c 'echo "hello from vast-kit $(date)" > /data/vast-kit-test.txt && cat /data/vast-kit-test.txt' >/dev/null &&
    ok "file written to and read from the VAST volume (/data)" || no "cannot write to /data"
  # Show how /data is mounted: the NFS server path, the NFS version, and the multipath options if any
  local m; m=$(k -n $t exec "$pod" -c app -- sh -c 'grep " /data " /proc/mounts' 2>/dev/null || true)
  echo "  mount: $(echo "$m" | cut -d' ' -f1) ($(echo "$m" | cut -d' ' -f4 | tr ',' '\n' | grep -E '^(vers|nconnect|remoteports)=' | xargs))"

  # --- Multipath (only with the VAST NFS client and a multipath class): the VAST client must be loaded on this
  # node (sunrpc reports nfs_bundle_version), and the mount must use remoteports= with more than one connection
  # ("xprt:" lines for /data in /proc/self/mountstats).
  if [ "$KMM" = yes ] && [ -n "${VIP_RANGES:-}" ]; then
    local v x; v=$(k -n $t exec "$pod" -c app -- cat /sys/module/sunrpc/parameters/nfs_bundle_version 2>/dev/null || true)
    x=$(k -n $t exec "$pod" -c app -- sh -c 'awk "/^device /{f=index(\$0,\" mounted on /data \")>0} f && \$1==\"xprt:\"" /proc/self/mountstats | wc -l' 2>/dev/null || echo 0)
    [ -n "$v" ] && ok "VAST NFS client $v on this node" || no "the in-tree NFS client is used on this node, not VAST NFS"
    echo "$m" | grep -q remoteports= && [ "${x:-0}" -gt 1 ] && ok "multipath: $x NFS connections over the VIPs of remoteports" || no "multipath is not active on /data"
  fi

  # --- S3: write and list an object in the bucket, from the 's3' container
  # bash (not sh) for the process substitution in S3SH; the AWS CLI's errors are shown, indented, if it fails
  k -n $t exec "$pod" -c s3 -- bash -c "$S3SH" 2> >(sed 's/^/        /' >&2) | sed 's/^/  ok    /' | grep . || no "cannot write to the bucket over S3 (the AWS CLI's error is above)"
  echo; [ $BAD = 0 ] && echo "Test passed. Remove it with: ./vast-kit.sh test-clean" || exit 1; }

# test-clean: deleting the namespace deletes the claims, and with them the volume's and bucket's data on VAST.
do_test_clean(){ exists ns "$TEST_NAMESPACE" || { echo "no test namespace"; return; }
  confirm "This deletes namespace $TEST_NAMESPACE, with its volume and bucket and their data on VAST." delete
  k delete ns "$TEST_NAMESPACE" --wait=true --timeout=300s; ok "test removed"; }

# =====================================================================================================================
# 5f. uninstall: removes the parts in reverse order (kmm -> cosi -> csi -> cosi-controller), only what the kit
# installed. It refuses first if any volume claim, snapshot or bucket claim still uses the VAST classes, because
# removing a driver would leave their data on VAST with nothing to manage or delete it.
# =====================================================================================================================
# snapshots / claims: "namespace/name" of each VolumeSnapshot / PVC that uses the VAST classes (one per line).
snapshots(){ [ -n "${SNAPSHOT_CLASS:-}" ] || return 0
  k get volumesnapshots -A -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name} {.spec.volumeSnapshotClassName}{"\n"}{end}' 2>/dev/null |
    awk -v c="$SNAPSHOT_CLASS" '$2==c {print $1}'; }
# Before removing anything: no claim or snapshot may still hold data on VAST.
nothing_on_vast(){ local c s b
  c=$(claims); s=$(snapshots); b=$(k get bucketclaims -A --no-headers 2>/dev/null | awk '{print $1"/"$2}')
  [ -z "$c$s$b" ] && { ok "no volume claims, snapshots or bucket claims use the VAST classes"; return 0; }
  [ -z "$c" ] || echo "  volume claims: $(echo $c | cut -c1-300)"
  [ -z "$s" ] || echo "  snapshots: $(echo $s | cut -c1-300)"
  [ -z "$b" ] || echo "  bucket claims: $(echo $b | cut -c1-300)"
  die "delete these first (each deletes its data on VAST), then run uninstall again. Nothing was removed"; }
claims(){ k get pvc -A -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name} {.spec.storageClassName}{"\n"}{end}' 2>/dev/null |
  awk -v a="$STORAGE_CLASS" -v b="${MULTIPATH_CLASS:-}" '$2==a || (b!="" && $2==b) {print $1}'; }

# --- VAST NFS client: VAST's graceful unload (make uninstall), then cert-manager and KMM only if the kit installed
# them (namespace label). On OpenShift, Red Hat's KMM operator is left for you to remove.
u_kmm(){ [ "$KMM" = yes ] || return 0; say "remove the VAST NFS client"
  confirm "This unloads the VAST NFS client from every node (VAST's graceful unload: nodes with NFS mounts in use are refused)." remove
  make_vast uninstall
  if [ "$PLATFORM" = kubernetes ]; then
    ours kmm-operator-system && { k delete -f "$OUT/kmm/02-kmm-operator.yaml" --ignore-not-found >/dev/null; ok "KMM removed"; } || ok "KMM was there before: kept"
    ours cert-manager && { k delete -f "$OUT/kmm/01-cert-manager.yaml" --ignore-not-found >/dev/null; ok "cert-manager removed"; } || ok "cert-manager was there before: kept"
  else ok "Red Hat's KMM operator is kept (remove it in OperatorHub if nothing else uses it)"; fi; }

# --- VAST COSI driver: Helm release, its secret, the anyuid binding (OpenShift), then its namespace.
u_cosi(){ say "remove the VAST COSI driver"
  local b; b=$(k get bucketclaims -A --no-headers 2>/dev/null | wc -l | tr -d ' ')
  [ "$b" = 0 ] || die "$b bucket claims still exist: delete them first (each deletes its bucket on VAST)"
  helm uninstall vastcosi -n "$COSI_NAMESPACE" --wait 2>/dev/null || true
  k -n "$COSI_NAMESPACE" delete secret vast-mgmt --ignore-not-found >/dev/null
  [ "$PLATFORM" = kubernetes ] || k delete -f "$OUT/07-cosi-scc.yaml" --ignore-not-found >/dev/null
  k delete ns "$COSI_NAMESPACE" --ignore-not-found --timeout=300s >/dev/null; ok "COSI driver removed"; }

# --- VAST CSI driver. Kubernetes: Helm release and secret. OpenShift: the custom resources in reverse order
# (storage classes, cluster with the token, driver), then the operator's subscription, CSV and operator group.
u_csi(){ say "remove the VAST CSI driver"
  local c; c=$(claims)$(snapshots); [ -z "$c" ] || die "volume claims or snapshots still use the VAST classes: $(echo $c | cut -c1-200). Delete them first (each deletes its data on VAST)"
  if [ "$PLATFORM" = kubernetes ]; then helm uninstall vastcsi -n "$CSI_NAMESPACE" --wait 2>/dev/null || true
    k -n "$CSI_NAMESPACE" delete secret vast-mgmt --ignore-not-found >/dev/null
  else
    k delete -f "$OUT/06-csi-storage.yaml" --ignore-not-found --wait=true >/dev/null
    k delete -f "$OUT/05-csi-cluster.yaml" --ignore-not-found >/dev/null; k delete -f "$OUT/04-csi-driver.yaml" --ignore-not-found --wait=true >/dev/null
    k -n "$CSI_NAMESPACE" delete subscription vast-csi-operator --ignore-not-found >/dev/null
    k -n "$CSI_NAMESPACE" delete csv -l operators.coreos.com/vast-csi-operator."$CSI_NAMESPACE" --ignore-not-found >/dev/null
    k -n "$CSI_NAMESPACE" delete operatorgroup vast-csi-operator --ignore-not-found >/dev/null
  fi
  k delete ns "$CSI_NAMESPACE" --ignore-not-found --timeout=300s >/dev/null; ok "CSI driver removed"; }

# --- COSI controller and CRDs: only if the kit installed them, and only when no bucket claim is left anywhere
# (other COSI drivers may use the same controller).
u_cosi_controller(){ say "remove the COSI controller"
  ours container-object-storage-system || { ok "the COSI controller was there before: kept"; return; }
  [ "$(k get bucketclaims -A --no-headers 2>/dev/null | wc -l | tr -d ' ')" = 0 ] || die "bucket claims still exist"
  k delete -f "$OUT/01-cosi-controller.yaml" --ignore-not-found >/dev/null; ok "COSI controller and CRDs removed"; }

# =====================================================================================================================
# 5g. cleanall: removes what the test setup of MANUAL.md 6.4 put on the cluster by hand, outside the kit:
#   - the test registry (namespace vast-registry, from manifests/test-registry.yaml)
#   - registries.yaml on the nodes, if it holds only the plain-HTTP entry for that registry (KMM_IMG_REPO)
# Run it after 'uninstall', for example before installing the VAST NFS client another way. Other tools refuse to
# reuse node port 30500 or to overwrite a registries.yaml they did not write.
# This is the one command that changes the nodes: one privileged pod per node (hostPID, nsenter into the host)
# removes the file and restarts rke2/k3s ten seconds later, so the change takes effect. One node at a time; the next
# node waits until the cluster answers and this node is Ready again. Running pods are not stopped by the restart.
# Never removed: a registries.yaml written by the web app (marker line), or one with any other entry.
# =====================================================================================================================
# The host-side script, run in the node's namespaces. H is the registry's HOST:PORT.
CLEANSH='for F in /etc/rancher/rke2/registries.yaml /etc/rancher/k3s/registries.yaml; do
  [ -e "$F" ] || continue
  if grep -qx "# vast-kmm: written by kmm.sh" "$F"; then echo "KEEP $F: written by the web app (kmm.sh)"; continue; fi
  if [ "$(grep -v "^[[:space:]]*#" "$F" | tr -d " \t\r\n\"'"'"'")" != "mirrors:$H:endpoint:-http://$H" ]; then
    echo "KEEP $F: it has entries other than http://$H, edit it by hand"; continue; fi
  rm -f "$F" || { echo "FAIL cannot remove $F"; exit 1; }
  echo "REMOVED $F"
  S=; for s in rke2-server rke2-agent k3s k3s-agent; do systemctl is-active -q $s && { S=$s; break; }; done
  if [ -n "$S" ]; then systemd-run --quiet --on-active=10 systemctl restart "$S" && echo "RESTART $S"; fi
done; echo DONE; exit 0'
do_cleanall(){ local host=${KMM_IMG_REPO%%/*} ns=$TEST_NAMESPACE made_ns=0 n log img i nodes
  [ -n "${KMM_IMG_REPO:-}" ] || die "KMM_IMG_REPO is empty in $SITE: cleanall needs it to recognise the test registry's entry in registries.yaml"
  say "what cleanall would remove"
  if exists ns vast-registry; then img=$(k -n vast-registry get deploy registry -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null || true)
    echo "  - namespace vast-registry: the test registry (${img:-no registry deployment})"; fi
  echo "  - on every node: /etc/rancher/rke2/registries.yaml (or k3s), only if it holds nothing but the entry for http://$host,"
  echo "    then a restart of rke2/k3s on that node, one node at a time"
  confirm "This removes the items above. Running pods keep running; each node's rke2/k3s restarts after its file is removed." clean

  # --- the test registry: only if it is the plain registry image of manifests/test-registry.yaml
  say "test registry"
  if ! exists ns vast-registry; then ok "no namespace vast-registry"
  else case ${img:-} in docker.io/library/registry:*|registry:*)
      k delete ns vast-registry --timeout=300s >/dev/null; ok "namespace vast-registry removed (node port ${host##*:} is free)";;
    *) wa "namespace vast-registry does not hold the kit's test registry (image '${img:-none}'): kept";; esac; fi

  # --- registries.yaml on each node: workers first, control plane last (its restart briefly stops the API server)
  say "registries.yaml on the nodes"
  exists ns "$ns" || { k create ns "$ns" >/dev/null; made_ns=1; }
  nodes="$(k get nodes -l '!node-role.kubernetes.io/control-plane' -o jsonpath='{.items[*].metadata.name}') $(k get nodes -l node-role.kubernetes.io/control-plane -o jsonpath='{.items[*].metadata.name}')"
  for n in $nodes; do
    k -n "$ns" delete pod "vast-kit-clean-$n" --ignore-not-found >/dev/null 2>&1 || true
    cat <<EOF | k apply -f - >/dev/null
apiVersion: v1
kind: Pod
metadata: {name: vast-kit-clean-$n, namespace: $ns, labels: {app: vast-kit-clean}}
spec:
  nodeName: $n
  hostPID: true
  restartPolicy: Never
  tolerations: [{operator: Exists}]
  containers:
    - name: clean
      image: busybox:1.36@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662
      securityContext: {privileged: true}
      env: [{name: H, value: "$host"}]
      command: ["nsenter", "-t", "1", "-m", "-u", "-i", "-n", "--", "sh", "-c"]
      args:
        - |
$(printf '%s\n' "$CLEANSH" | sed 's/^/          /')
EOF
    k -n "$ns" wait --for=jsonpath='{.status.phase}'=Succeeded pod/"vast-kit-clean-$n" --timeout=120s >/dev/null 2>&1 || true
    log=$(k -n "$ns" logs "vast-kit-clean-$n" 2>/dev/null || true)
    k -n "$ns" delete pod "vast-kit-clean-$n" --wait=false >/dev/null 2>&1 || true
    echo "  $n:"
    # The script ends with DONE; without it the pod did not run on the host (image, nsenter or scheduling problem).
    grep -qx DONE <<< "$log" || { no "the cleanup did not run on $n: ${log:-no output}"; continue; }
    grep -qE '^(REMOVED|KEEP|FAIL)' <<< "$log" || ok "no registries.yaml"
    while read -r w rest; do case $w in
      REMOVED) ok "removed $rest";; KEEP) wa "kept $rest";; FAIL) no "$rest";; RESTART) ok "restarting $rest in 10 s";;
      DONE) ;; *) echo "        $w $rest";; esac; done <<< "$log"
    # After a restart: wait for the API server (it restarts too on a server node), then for the node to be Ready.
    if grep -q '^RESTART' <<< "$log"; then sleep 30
      for i in $(seq 1 60); do k get --raw /readyz >/dev/null 2>&1 && break; sleep 5; done
      k wait --for=condition=Ready node/"$n" --timeout=300s >/dev/null && ok "$n is Ready again" || no "$n did not become Ready: kubectl describe node $n"
    fi
  done
  [ $made_ns = 0 ] || k delete ns "$ns" --wait=false >/dev/null
  echo; [ $BAD = 0 ] && echo "Clean." || { echo "Some steps failed: see the FAIL lines above."; exit 1; }; }

# =====================================================================================================================
# 6. Dispatch: run the command given on the command line
# =====================================================================================================================
case $CMD in
  check) do_check;;
  check-vast) do_check_vast;;
  verify) do_verify;;
  test) do_test;;
  test-clean) do_test_clean;;
  cleanall) do_cleanall;;
  kmm-prepare) [ "$PLATFORM" = kubernetes ] || die "kmm-prepare is for Kubernetes; on OpenShift, 'install kmm' does all"
    confirm "This drains each node in turn and unloads the in-tree NFS client (pods move to other nodes)." prepare; make_vast prepare-workers;;
  install) case $PART in
      '') i_cosi_controller; i_csi; i_cosi; i_kmm; echo; echo "Done. Next: ./vast-kit.sh verify, then ./vast-kit.sh test";;
      cosi-controller) i_cosi_controller;; csi) i_csi;; cosi) i_cosi;; kmm) i_kmm;; esac;;
  uninstall) case $PART in
      # All parts: check once for data on VAST, ask once, then remove without asking again per part (YES=1).
      '') say "before removing anything"; nothing_on_vast
          confirm "This removes the VAST NFS client, the COSI and CSI drivers and the COSI controller that this kit installed." remove
          YES=1; u_kmm; u_cosi; u_csi; u_cosi_controller;;
      cosi-controller|csi|cosi) confirm "This removes the $PART part that this kit installed (claims are checked first)." remove
          case $PART in cosi-controller) u_cosi_controller;; csi) u_csi;; cosi) u_cosi;; esac;;
      kmm) u_kmm;; esac;;
esac
