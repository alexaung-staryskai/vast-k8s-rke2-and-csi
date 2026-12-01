#!/usr/bin/env bash
# Tests DNS and pod networking: one web pod per worker, reached from a check pod. Cleans up after itself.
# usage: ./test-workload.sh [--keep]
#   --keep  leave the test namespace in place, to look at it
# Uses $KUBECONFIG if set, otherwise state/kubeconfig.
# First waits for the cluster to be really up, for example after a reboot: WAIT=300 (seconds), 0 = do not wait.
# TIMEOUT=300 (seconds) limits each later step.
set -euo pipefail
cd "$(dirname "$0")"
NS=demo-test KEEP=0 MADE=0 TIMEOUT=${TIMEOUT:-300} WAIT=${WAIT:-300} SETTLE=${SETTLE:-40}
die(){ echo "FAILED: $*" >&2; exit 1; }
case "${1:-}" in '') ;; --keep) KEEP=1;; -h|--help) sed -n '2,7s/^# //p' test-workload.sh; exit 0;; *) die "unknown argument: $1";; esac
[ $# -le 1 ] || die "too many arguments"
[ -n "${KUBECONFIG:-}" ] || export KUBECONFIG="$PWD/state/kubeconfig"
command -v kubectl >/dev/null || die "kubectl is not installed on this computer"
k(){ kubectl -n $NS "$@"; }
cleanup(){ local rc=$?; trap - EXIT
  if [ $MADE = 1 ]; then
    if [ $rc != 0 ]; then echo; echo "== details"; k get pods -o wide || true
      k get events --sort-by=.lastTimestamp 2>/dev/null | grep Warning | tail -8 || true; fi
    if [ $KEEP = 1 ]; then echo "Kept. Remove it with: kubectl delete namespace $NS"
    else echo; echo "== cleaning up"; kubectl delete namespace $NS --timeout=120s || echo "Remove it yourself: kubectl delete namespace $NS"; fi
  fi; exit $rc; }
trap cleanup EXIT; trap 'exit 130' INT TERM

for v in "$TIMEOUT" "$WAIT" "$SETTLE"; do case $v in ''|*[!0-9]*) die "TIMEOUT, WAIT and SETTLE must be whole numbers of seconds";; esac; done
case "$KUBECONFIG" in *:*) ;; *) [ -r "$KUBECONFIG" ] || die "kubeconfig not found: $KUBECONFIG";; esac

# Right after a reboot the API may not answer yet, and nodes still show the Ready status from before it.
# So wait until the API is ready and every node is Ready AND has sent a new heartbeat. Heartbeats are
# only compared with each other, so the clocks of this computer and the nodes do not matter.
kq(){ kubectl --request-timeout=10s "$@" 2>&1; }
beats(){ kq get lease -n kube-node-lease -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.spec.renewTime}{"\n"}{end}'; }
WHY='' FIRST=''
cluster_up(){ local out n nodes now bad=
  out=$(kq get --raw /readyz) || { WHY="API not ready: $(echo "$out" | tail -1 | cut -c1-160)"
    case "$out" in *Unauthorized*|*x509*|*"must be logged in"*|*Forbidden*|*forbidden*|*"no configuration"*) die "the cluster refused this kubeconfig ($KUBECONFIG): $(echo "$out" | tail -1)";; esac; return 1; }
  nodes=$(kq get nodes --no-headers) || { WHY="cannot list nodes"; return 1; }
  now=$(beats) || { WHY="cannot read heartbeats"; return 1; }
  [ -n "$FIRST" ] || FIRST=$now
  for n in $(echo "$nodes" | awk '{print $1}'); do
    if [ "$(echo "$nodes" | awk -v n="$n" '$1==n{split($2,a,","); print a[1]}')" != Ready ]; then bad="$bad $n (not Ready)"
    elif [ -z "$(echo "$now" | awk -v n="$n" '$1==n{print $2}')" ] ||
         [ "$(echo "$now" | awk -v n="$n" '$1==n{print $2}')" = "$(echo "$FIRST" | awk -v n="$n" '$1==n{print $2}')" ]; then bad="$bad $n (no new heartbeat yet)"; fi
  done
  [ -z "$bad" ] || { WHY="nodes not up:$bad"; return 1; }; }
echo "== waiting for the cluster (up to ${WAIT}s)"
# Heartbeats come every 10 seconds, so up to 25 seconds is normal. Longer means something was starting:
# then also require SETTLE seconds without a problem, because nodes can still drop out briefly.
LATE=0 OKSINCE='' SHOWN='' SECONDS=0
while :; do
  if cluster_up; then
    [ -n "$OKSINCE" ] || OKSINCE=$SECONDS
    if [ $LATE = 0 ] || [ $((SECONDS-OKSINCE)) -ge "$SETTLE" ]; then break; fi
    WHY="nodes are up, checking that they stay up for ${SETTLE}s"
  else
    OKSINCE=
    case "$WHY" in "nodes not up:"*"not Ready"*|API*|cannot*) LATE=1;; *) [ $SECONDS -le 25 ] || LATE=1;; esac
    if [ "$WAIT" = 0 ]; then case "$WHY" in *"not Ready"*|API*|cannot*) ;; *) break;; esac; fi
  fi
  [ "$SECONDS" -lt "$WAIT" ] || { [ -n "$OKSINCE" ] && die "the cluster only just came up. Run this again, or use a longer WAIT"
    die "the cluster is not up after ${WAIT}s. $WHY (kubeconfig: $KUBECONFIG)"; }
  if [ "$WHY" != "$SHOWN" ]; then echo "   ${SECONDS}s: $WHY"; SHOWN=$WHY; fi
  sleep 3
done
kubectl get nodes -o wide
for d in $(kubectl -n kube-system get daemonsets,deployments -o name); do
  kubectl -n kube-system rollout status "$d" --timeout="${TIMEOUT}s" >/dev/null || die "$d in kube-system is not ready"; done
echo "Cluster is up (${SECONDS}s)."
WORKERS=$(kubectl get nodes --no-headers -l '!node-role.kubernetes.io/control-plane' -o name | wc -l | tr -d ' ')
[ "$WORKERS" -ge 1 ] || die "no worker nodes"
# Never touch a namespace this run did not create.
[ -z "$(kubectl get namespace $NS --ignore-not-found -o name)" ] || die "namespace $NS already exists. Remove it first: kubectl delete namespace $NS"

echo; echo "== starting one web pod on each of $WORKERS workers"
kubectl create namespace $NS; MADE=1
k apply -f - <<'YAML'
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: web
spec:
  selector:
    matchLabels: {app: web}
  template:
    metadata:
      labels: {app: web}
    spec:
      containers:
        - name: web
          image: nginx:1.28-alpine
---
apiVersion: v1
kind: Service
metadata:
  name: web
spec:
  selector: {app: web}
  ports:
    - port: 80
YAML
k rollout status daemonset/web --timeout="${TIMEOUT}s" || die "the web pods did not start"
k get pods -o wide
IPS=$(k get pods -l app=web -o jsonpath='{.items[*].status.podIP}')
[ "$(echo $IPS | wc -w | tr -d ' ')" = "$WORKERS" ] || die "expected $WORKERS web pods, got IPs: $IPS"

echo; echo "== checking DNS (web) and each pod"
k run check --image=busybox:1.36 --restart=Never --command -- sh -c \
  "for h in web $IPS; do n=0; until wget -qO /dev/null -T 5 http://\$h; do n=\$((n+1)); [ \$n -ge 5 ] && break; sleep 2; done 2>/dev/null; [ \$n -lt 5 ] && echo \"\$h OK\" || echo \"\$h FAILED\"; done"
k wait --for=jsonpath='{.status.phase}'=Succeeded pod/check --timeout="${TIMEOUT}s" || die "the check pod did not finish"
OUT=$(k logs check); echo "$OUT"
[ "$(echo "$OUT" | grep -c ' OK$')" = $((WORKERS+1)) ] || die "some checks did not pass"
echo; echo "PASSED: DNS and pod networking work on all $WORKERS workers."
