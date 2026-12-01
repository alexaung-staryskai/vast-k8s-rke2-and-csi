#!/usr/bin/env bash
# Tests DNS and pod networking: one web pod per worker, reached from a check pod. Cleans up after itself.
# usage: ./test-workload.sh [--keep]
#   --keep  leave the test namespace in place, to look at it
# Uses $KUBECONFIG if set, otherwise state/kubeconfig. TIMEOUT=300 (seconds) limits each wait.
set -euo pipefail
cd "$(dirname "$0")"
NS=demo-test KEEP=0 MADE=0 TIMEOUT=${TIMEOUT:-300}
die(){ echo "FAILED: $*" >&2; exit 1; }
case "${1:-}" in '') ;; --keep) KEEP=1;; -h|--help) sed -n '2,5s/^# //p' test-workload.sh; exit 0;; *) die "unknown argument: $1";; esac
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

echo "== cluster"
kubectl --request-timeout=20s get nodes -o wide || die "cannot reach the cluster (kubeconfig: $KUBECONFIG)"
BAD=$(kubectl get nodes --no-headers | awk '$2!="Ready"{print $1" ("$2")"}' | xargs)
[ -z "$BAD" ] || die "nodes not Ready: $BAD"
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
  "for h in web $IPS; do n=0; until wget -qO /dev/null -T 5 http://\$h; do n=\$((n+1)); [ \$n -ge 3 ] && break; sleep 2; done 2>/dev/null; [ \$n -lt 3 ] && echo \"\$h OK\" || echo \"\$h FAILED\"; done"
k wait --for=jsonpath='{.status.phase}'=Succeeded pod/check --timeout="${TIMEOUT}s" || die "the check pod did not finish"
OUT=$(k logs check); echo "$OUT"
[ "$(echo "$OUT" | grep -c ' OK$')" = $((WORKERS+1)) ] || die "some checks did not pass"
echo; echo "PASSED: DNS and pod networking work on all $WORKERS workers."
