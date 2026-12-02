#!/usr/bin/env bash
# Sets up and fully reverts a 3-node RKE2 cluster over SSH. Works with macOS bash 3.2.
set -euo pipefail
cd "$(dirname "$0")"; HERE=$PWD
CP_IP='' W1_IP='' W2_IP=''
. "${CONFIG:-./config.env}"
# Your own overrides, not in git. Ignored when CONFIG names another file.
if [ -z "${CONFIG:-}" ] && [ -f ./config.local.env ]; then . ./config.local.env; fi
usage(){ cat <<'U'
usage: ./rke2.sh COMMAND --control-plane IP --worker-1 IP --worker-2 IP [options]

node addresses (IPv4; each is the address the node itself has):
  --control-plane IP   --worker-1 IP   --worker-2 IP
  Install remembers them in state/cluster.env, so later commands can omit them.

commands:
  preflight [--disable-firewalld] [--disable-docker]
                         check all nodes; changes nothing
  install [--yes] [--disable-firewalld] [--disable-docker]
                         preflight, save baselines, install RKE2
                         --disable-docker: stop Docker and containerd, and any running
                         containers (back on only with revert --restore-docker)
                         --disable-firewalld: stop firewalld until revert
  status                 show node and cluster state; changes nothing
  kubeconfig             save the admin kubeconfig to state/kubeconfig
  revert [worker-1|worker-2] [--yes] [--force] [--restore-docker]
                         undo everything, or just one worker. Docker and containerd
                         are left stopped and disabled, unless you use --restore-docker
                         --restore-docker: put them, and the containers install stopped,
                         back as they were before install
                         --force: proceed even if the cluster cannot be asked about volumes
The password is prompted for, or read from SSH_PASS.
U
exit "${1:-1}"; }
die(){ echo "ERROR: $*" >&2; exit 1; }
say(){ printf '\n== %s\n' "$*"; }
CMD=${1:-}; [ $# -gt 0 ] && shift
YES=0 FORCE=0 NODE=all FW= RD=
F_CP='' F_W1='' F_W2=''
while [ $# -gt 0 ]; do case "$1" in
  --control-plane|--worker-1|--worker-2)
    case "${2:-}" in ''|-*) die "$1 needs an IP address";; esac
    case "$1" in --control-plane) F_CP=$2;; --worker-1) F_W1=$2;; --worker-2) F_W2=$2;; esac; shift;;
  --control-plane=*) F_CP=${1#*=};; --worker-1=*) F_W1=${1#*=};; --worker-2=*) F_W2=${1#*=};;
  --yes) YES=1;; --force) FORCE=1;; --disable-firewalld) FW="$FW FIREWALLD=disable";; --disable-docker) FW="$FW DOCKER=disable";; --restore-docker) RD="RESTORE_DOCKER=1";;
  -h|--help) usage 0;; worker-1|worker-2) NODE=$1;;
  *) echo "unknown argument: $1" >&2; usage;; esac; shift; done
[ -z "$RD" ] || [ "$CMD" = revert ] || die "--restore-docker only applies to revert"
case "$CMD" in preflight|install|status|kubeconfig) [ "$NODE" = all ] || usage;; revert);; -h|--help|help) usage 0;; *) usage;; esac
NODES="control-plane worker-1 worker-2"
ip_of(){ case "$1" in control-plane) echo "$CP_IP";; worker-1) echo "$W1_IP";; worker-2) echo "$W2_IP";; esac; }

umask 077; mkdir -p state
# Parameters win over CONFIG, which wins over the addresses saved by install.
SAVED=state/cluster.env S_CP='' S_W1='' S_W2=''
if [ -f $SAVED ]; then read -r S_CP S_W1 S_W2 < $SAVED || die "$SAVED is damaged"; fi
CP_IP=${F_CP:-${CP_IP:-$S_CP}} W1_IP=${F_W1:-${W1_IP:-$S_W1}} W2_IP=${F_W2:-${W2_IP:-$S_W2}}
check_ip(){ local o
  [ -n "$2" ] || die "missing $1 IP. See ./rke2.sh --help"
  [[ $2 =~ ^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$ ]] || die "$1: '$2' is not an IPv4 address"
  for o in ${2//./ }; do [ "$o" -le 255 ] || die "$1: '$2' is not an IPv4 address"; done; }
check_ip --control-plane "$CP_IP"; check_ip --worker-1 "$W1_IP"; check_ip --worker-2 "$W2_IP"
{ [ "$CP_IP" != "$W1_IP" ] && [ "$CP_IP" != "$W2_IP" ] && [ "$W1_IP" != "$W2_IP" ]; } || die "the three IPs must be different"
if [ -f $SAVED ] && [ "$CP_IP $W1_IP $W2_IP" != "$S_CP $S_W1 $S_W2" ]; then
  die "these IPs differ from the cluster this folder installed ($S_CP $S_W1 $S_W2). Revert that one first, or use a separate copy of this folder"
fi
echo "control-plane=$CP_IP  worker-1=$W1_IP  worker-2=$W2_IP"
if [ -z "${SSH_PASS:-}" ]; then read -rsp "SSH/sudo password for $SSH_USER: " SSH_PASS; echo; fi
export SSH_PASS
TMP=$(mktemp -d /tmp/rke2.XXXXXX)
printf '#!/bin/sh\nprintf "%%s\\n" "$SSH_PASS"\n' > "$TMP/askpass"; chmod 700 "$TMP/askpass"
export SSH_ASKPASS="$TMP/askpass" SSH_ASKPASS_REQUIRE=force DISPLAY="${DISPLAY:-:0}"
SSH_OPTS=(-p "$SSH_PORT" -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=\"$HERE/state/known_hosts\"" -o ConnectTimeout=10
  -o NumberOfPasswordPrompts=1 -o ControlMaster=auto -o ControlPath="$TMP/%C" -o ControlPersist=60 -o ServerAliveInterval=15 -o LogLevel=ERROR)
on(){ local n=$1; shift; ssh "${SSH_OPTS[@]}" "$SSH_USER@$(ip_of "$n")" "$@"; }
# The sudo password travels on stdin, never in a command line.
root(){ local n=$1; shift; printf '%s\n' "$SSH_PASS" | on "$n" "sudo -k -S -p '' $*"; }
cleanup(){ for n in $NODES; do on "$n" "rm -rf /tmp/rke2-demo-$$" </dev/null 2>/dev/null || true
  ssh "${SSH_OPTS[@]}" -O exit "$SSH_USER@$(ip_of "$n")" 2>/dev/null || true; done; rm -rf "$TMP"; }
trap cleanup EXIT; trap 'exit 130' INT TERM PIPE
put(){ on "$1" "umask 077; mkdir -p /tmp/rke2-demo-$$; cat > /tmp/rke2-demo-$$/$3" < "$2"; }
node(){ local n=$1 c=$2; shift 2; root "$n" "env $* bash /tmp/rke2-demo-$$/node.sh $c"; }
connect(){ local n; for n in $NODES; do
  put "$n" node.sh node.sh || die "cannot log in to $n ($(ip_of "$n"))"
  root "$n" true || die "sudo failed on $n"; done; }
kc(){ root control-plane "/var/lib/rancher/rke2/bin/kubectl --kubeconfig /etc/rancher/rke2/rke2.yaml --cache-dir=/var/lib/rke2-demo/kubecache --request-timeout=20s $*"; }
confirm(){ [ $YES = 1 ] && return; local r; read -rp "$1 Type '$2' to continue: " r; [ "$r" = "$2" ] || die "cancelled"; }

preflight(){ local n bad=0 s; for n in $NODES; do say "preflight $n ($(ip_of "$n"))"; s=; [ "$n" = control-plane ] || s="SERVER_IP=$CP_IP"
  node "$n" preflight "NODE_IP=$(ip_of "$n") CLUSTER_CIDR=$CLUSTER_CIDR SERVICE_CIDR=$SERVICE_CIDR RKE2_VERSION=$RKE2_VERSION $FW $s" || bad=1; done
  [ $bad = 0 ] || die "preflight failed; nothing was changed"; }

kubeconfig(){ root control-plane cat /etc/rancher/rke2/rke2.yaml | sed "s#https://127.0.0.1:6443#https://$CP_IP:6443#" > state/kubeconfig.new
  grep -q '^kind: Config' state/kubeconfig.new || die "could not read the kubeconfig"
  mv state/kubeconfig.new state/kubeconfig; echo "saved $HERE/state/kubeconfig"; }

do_install(){
  local n role sha tok ready i
  say "fetching the RKE2 installer for $RKE2_VERSION"
  curl -fsSL "https://raw.githubusercontent.com/rancher/rke2/${RKE2_VERSION/+/%2B}/install.sh" -o state/install.sh
  sha=$( (sha256sum state/install.sh 2>/dev/null || shasum -a 256 state/install.sh) | cut -d' ' -f1)
  [ "$sha" = "$INSTALLER_SHA256" ] || die "installer checksum mismatch; nothing was changed"
  preflight
  case "$FW" in *DOCKER*) echo; echo "Docker, containerd and their running containers will be STOPPED on all nodes. Only 'revert --restore-docker' turns them back on.";; esac
  confirm "Take hypervisor snapshots now if you can. RKE2 will be installed on $CP_IP, $W1_IP and $W2_IP." install
  tok=$(openssl rand -hex 24)
  echo "$CP_IP $W1_IP $W2_IP" > $SAVED
  for n in $NODES; do say "baseline $n"; node "$n" baseline; done
  for n in $NODES; do
    say "install $n"
    { echo "token: $tok"; echo "node-name: $n"; echo "node-ip: $(ip_of "$n")"
      if [ "$n" = control-plane ]; then role=server
        printf 'tls-san:\n  - %s\ncluster-cidr: %s\nservice-cidr: %s\nwrite-kubeconfig-mode: "0600"\n' "$CP_IP" "$CLUSTER_CIDR" "$SERVICE_CIDR"
        printf 'node-taint:\n  - node-role.kubernetes.io/control-plane:NoSchedule\ndisable:\n  - rke2-ingress-nginx\n'
      else role=agent; echo "server: https://$CP_IP:9345"; fi; } > "$TMP/config.yaml"
    put "$n" "$TMP/config.yaml" config.yaml; put "$n" state/install.sh install.sh
    root "$n" "cp /tmp/rke2-demo-$$/config.yaml /tmp/rke2-demo-$$/install.sh /var/lib/rke2-demo/"
    node "$n" install "ROLE=$role CLUSTER_CIDR=$CLUSTER_CIDR RKE2_VERSION=$RKE2_VERSION $FW" || die "install failed on $n. Undo with: ./rke2.sh revert"
  done
  say "waiting for 3 Ready nodes"
  ready=0; for i in $(seq 1 60); do ready=$(kc get nodes --no-headers 2>/dev/null | awk '$2=="Ready"' | wc -l | tr -d ' ') || true
    [ "$ready" = 3 ] && break; sleep 10; done
  [ "$ready" = 3 ] || die "only $ready of 3 nodes are Ready. See ./rke2.sh status"
  kc -n kube-system rollout status deploy --timeout=300s --request-timeout=0 || die "system deployments are not ready. See ./rke2.sh status"
  kc get nodes -o wide; kubeconfig
  printf '\nDone. Next:\n  export KUBECONFIG="%s/state/kubeconfig"\n  kubectl get nodes\n' "$HERE"
}

status(){ local n; for n in $NODES; do say "$n ($(ip_of "$n"))"; node "$n" status || true; done
  say cluster; kc get nodes -o wide || echo "  API not available"; kc get pods -A || true; }

revert(){
  local n list pv
  if [ "$NODE" = all ]; then list="worker-1 worker-2 control-plane"; else list=$NODE; fi
  say "checking that reverting is safe"
  for n in $list; do echo "$n:"; node "$n" guard "$RD" || die "nothing was changed"; done
  if root control-plane systemctl is-active --quiet rke2-server; then
    if pv=$(kc get pv -o name 2>/dev/null); then
      if [ "$NODE" = all ] && [ -n "$pv" ]; then echo "$pv"; die "these volumes still exist. Delete their PVCs first, otherwise their data and views stay behind on VAST"; fi
    elif [ $FORCE = 0 ]; then die "the cluster did not answer the volume check. Use --force only if no VAST volumes exist"; fi
  elif root control-plane test -e /var/lib/rancher/rke2/server/db && [ $FORCE = 0 ]; then
    die "rke2-server is stopped, so volumes cannot be checked. Start it, or use --force if no VAST volumes exist"
  fi
  if [ "$NODE" = all ] && [ $FORCE = 0 ]; then
    pv=$(root control-plane "sh -c 'test -e /var/lib/vast-demo && echo yes || echo no'") || die "cannot check for the VAST drivers; nothing was changed"
    [ "$pv" = no ] || die "the VAST drivers are still installed. Run vast/vast.sh revert first, so that no buckets or volumes are left behind on VAST"
  fi
  confirm "This removes RKE2 and everything in it from: $list.$( [ -n "$RD" ] || echo " Docker and containerd will be left stopped there.")" revert
  if [ "$NODE" != all ]; then
    say "draining $NODE"
    [ -z "$(kc get node "$NODE" --ignore-not-found -o name)" ] ||
    kc drain "$NODE" --ignore-daemonsets --delete-emptydir-data --timeout=180s --request-timeout=0 || [ $FORCE = 1 ] || die "drain failed; the node is cordoned but still installed"
    node "$NODE" guard "$RD" || die "stopped before uninstalling"
    kc delete node "$NODE" --ignore-not-found || true
    kc -n kube-system delete secret "$NODE.node-password.rke2" --ignore-not-found || true
  fi
  for n in $list; do say "revert $n"; node "$n" revert "$RD" || die "revert stopped on $n; it is safe to run again"; done
  [ "$NODE" != all ] || rm -f state/kubeconfig state/install.sh $SAVED
  say "revert complete. Reboot the VMs when convenient to clear in-memory network state."
}

connect
case "$CMD" in preflight) preflight; echo; echo "All checks passed.";; install) do_install;; status) status;; kubeconfig) kubeconfig;; revert) revert;; esac
