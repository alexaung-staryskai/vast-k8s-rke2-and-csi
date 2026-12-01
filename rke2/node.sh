#!/usr/bin/env bash
# Runs ON a node, as root. Called by rke2.sh; can also be run by hand.
# usage: node.sh preflight|baseline|install|status|guard|revert
# Supports Ubuntu 22.04/24.04 (tarball install) and Rocky Linux 9.5 (RPM install, SELinux kept on).
#   preflight: NODE_IP= [SERVER_IP=] CLUSTER_CIDR= SERVICE_CIDR= RKE2_VERSION= [FIREWALLD=disable] [DOCKER=disable]
#   guard, revert: [RESTORE_DOCKER=1]   (default: leave Docker and containerd stopped)
#   install:   ROLE=server|agent RKE2_VERSION= [CLUSTER_CIDR=] [FIREWALLD=disable] [DOCKER=disable]  (needs $STATE/install.sh and $STATE/config.yaml)
set -uo pipefail
STATE=/var/lib/rke2-demo          # marker and baseline; its presence means "we installed this"
PREFIX=/usr/local
# The RKE2 uninstaller deletes these wholesale, so they must not exist beforehand.
OWNED="/etc/rancher /var/lib/rancher /var/lib/kubelet /etc/cni /opt/cni /opt/rke2 /var/lib/cni
/var/log/pods /var/log/containers /var/log/calico /var/lib/calico /run/k3s /run/flannel /run/calico
/usr/bin/rke2 /usr/bin/rke2-killall.sh /usr/bin/rke2-uninstall.sh /usr/share/rke2
/etc/NetworkManager/conf.d/rke2-demo.conf
$PREFIX/bin/rke2 $PREFIX/bin/rke2-killall.sh $PREFIX/bin/rke2-uninstall.sh $PREFIX/share/rke2"
# Directories the tarball may create; removed at revert only if new AND empty.
DIRS="$PREFIX/lib/systemd/system $PREFIX/lib/systemd $PREFIX/lib $PREFIX/share $PREFIX/bin
/etc/fapolicyd/rules.d /etc/fapolicyd /usr/share/containers /usr/share/udica/templates /usr/share/udica
/usr/share/selinux/devel/include/contrib /usr/share/selinux/devel/include /usr/share/selinux/devel"
SYSCTLS="net.ipv4.ip_forward net.ipv6.conf.all.forwarding net.ipv4.conf.all.forwarding
net.bridge.bridge-nf-call-iptables net.bridge.bridge-nf-call-ip6tables vm.overcommit_memory
vm.panic_on_oom kernel.panic kernel.panic_on_oops kernel.keys.root_maxkeys kernel.keys.root_maxbytes
net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_tcp_timeout_established
net.netfilter.nf_conntrack_tcp_timeout_close_wait"
die(){ echo "ERROR: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root (sudo)"
active(){ systemctl is-active --quiet "$1"; }
nfs_mounts(){ awk '$3 ~ /^nfs/ && $2 ~ /^\/var\/lib\/kubelet/ {print $2}' /proc/self/mounts; }
sebools(){ getsebool -a 2>/dev/null | sort; }
NMCONF=/etc/NetworkManager/conf.d/rke2-demo.conf
rocky(){ ( . /etc/os-release; [ "$ID" = rocky ] ); }
pkgs(){ if rocky; then rpm -qa --qf '%{NAME} %{EPOCHNUM}:%{VERSION}-%{RELEASE} %{ARCH}\n'; else dpkg-query -W -f='${Package} ${Version}\n'; fi | LC_ALL=C sort; }
semods(){ if command -v semodule >/dev/null; then semodule -lfull 2>/dev/null | sort; fi; }
# dnf with its own repos, cache, history and logs, so nothing is left in the system's.
# Rocky is pinned to the 9.5 vault: the live repos would upgrade existing packages, which cannot be undone.
pdnf(){ local d=$1 v=${RKE2_VERSION#v} b; shift; b=${v%.*}; mkdir -p "$d/repos"
  cat > "$d/repos/rke2-demo.repo" <<R
[demo-baseos]
name=Rocky 9.5 BaseOS
baseurl=https://dl.rockylinux.org/vault/rocky/9.5/BaseOS/\$basearch/os/
gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-Rocky-9
[demo-appstream]
name=Rocky 9.5 AppStream
baseurl=https://dl.rockylinux.org/vault/rocky/9.5/AppStream/\$basearch/os/
gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-Rocky-9
[demo-rke2-common]
name=RKE2 common
baseurl=https://rpm.rancher.io/rke2/stable/common/centos/9/noarch
gpgkey=https://rpm.rancher.io/public.key
[demo-rke2]
name=RKE2
baseurl=https://rpm.rancher.io/rke2/stable/$(echo "$b" | cut -d. -f1,2)/centos/9/\$basearch
gpgkey=https://rpm.rancher.io/public.key
R
  LC_ALL=C dnf --setopt=reposdir="$d/repos" --setopt=cachedir="$d/cache" --setopt=persistdir="$d/persist" --setopt=logdir="$d" \
    --setopt=gpgcheck=1 --setopt=install_weak_deps=False "$@" </dev/null; }
rpmver(){ echo "${RKE2_VERSION#v}" | tr '+' '~'; }
# Dry run: succeeds only if dnf resolves AND would not upgrade, downgrade, remove or replace anything.
plan_ok(){ local out; out=$(pdnf "$1" --assumeno install "rke2-$2-$(rpmver)" 2>&1)
  if echo "$out" | grep -qE '^(Upgrading|Downgrading|Removing|Reinstalling|Obsoleting)|^ +replacing '; then echo "$out" | grep -vE '^$'; return 1; fi
  echo "$out" | grep -q '^Operation aborted' || { echo "$out" | tail -8; return 1; }; }
# Docker. The order is the start order; it is stopped in reverse.
DUNITS="containerd.service docker.socket docker.service"
docker_on(){ local u; for u in $DUNITS; do active $u && return 0; done; return 1; }
unit_state(){ echo "$(systemctl is-enabled "$1" 2>/dev/null | head -1) $(systemctl is-active "$1" 2>/dev/null | head -1)"; }
# Prints every reason why stopping Docker could not be undone. No output means it is safe.
docker_blockers(){ local u d ns id
  for u in $DUNITS; do for d in $(systemctl show -p RequiredBy -p BoundBy -p RequisiteOf --value $u 2>/dev/null); do
    case " $DUNITS " in *" $d "*) continue;; esac
    active "$d" && echo "service $d depends on $u and would stop with it"; done; done
  if active docker.service; then
    docker info >/dev/null 2>&1 || { echo "Docker is running but does not answer 'docker info'"; return; }
    [ "$(docker info --format '{{.Swarm.LocalNodeState}}' 2>/dev/null)" = inactive ] || echo "this node is in a Docker Swarm"
    for id in $(docker ps -q --no-trunc); do
      [ "$(docker inspect -f '{{.HostConfig.AutoRemove}}' "$id")" = false ] ||
        echo "container $(docker inspect -f '{{.Name}}' "$id") was started with --rm and would be deleted when stopped"
      [ "$(docker inspect -f '{{.State.Paused}}' "$id")" = false ] || echo "container $(docker inspect -f '{{.Name}}' "$id") is paused"
    done
  fi
  # Containers started without Docker (nerdctl, ctr). Docker's own live in the moby namespace.
  if active containerd.service; then
    if ! command -v ctr >/dev/null || ! d=$(ctr namespaces ls -q 2>/dev/null); then echo "containerd is running but 'ctr' cannot list its containers"; return; fi
    for ns in $d; do [ "$ns" = moby ] && continue
      [ -z "$(ctr -n "$ns" tasks ls -q 2>/dev/null)" ] || echo "containerd namespace '$ns' has running containers"; done
  fi; }
# "docker_stop norecord" stops without replacing what install recorded.
docker_stop(){ local u r ids
  r=$(docker_blockers); [ -z "$r" ] || { echo "$r"; die "stopping Docker could not be undone"; }
  ids=; if active docker.service; then ids=$(docker ps -q --no-trunc) || die "cannot list Docker containers"; fi
  [ "${1:-}" = norecord ] || { echo "$ids" > $STATE/docker.running
  for u in $DUNITS; do echo "$u $(unit_state $u)"; done > $STATE/docker.units.tmp && mv $STATE/docker.units.tmp $STATE/docker.units || die "cannot record the Docker state"; }
  echo "stopping Docker and containerd"
  [ -z "$ids" ] || docker stop $ids </dev/null >/dev/null || die "cannot stop the running containers"
  # Together, so that the socket cannot start Docker again in between.
  local on=() en=()
  for u in docker.socket docker.service containerd.service; do active $u && on+=("$u"); case "$(unit_state $u)" in "enabled "*) en+=("$u");; esac; done
  [ ${#on[@]} = 0 ] || systemctl stop "${on[@]}" </dev/null || die "cannot stop Docker"
  [ ${#en[@]} = 0 ] || systemctl disable "${en[@]}" </dev/null 2>&1 || die "cannot disable Docker"
  docker_on && die "Docker or containerd is still running"
  return 0; }
docker_restore(){ local u en ac id rc=0
  [ -f $STATE/docker.units ] || return 0
  echo "restoring Docker and containerd"
  while read -r u en ac; do
    systemctl cat "$u" >/dev/null 2>&1 || { [ "$ac" = active ] && echo "  $u is no longer installed; skipped"; continue; }
    if [ "$en" = enabled ]; then systemctl enable "$u" </dev/null >/dev/null 2>&1 || rc=1; fi
    if [ "$ac" = active ]; then systemctl start "$u" </dev/null || rc=1; fi
    [ "$(unit_state "$u")" = "$en $ac" ] && echo "  same  $u ($en, $ac)" || { echo "  DIFF  $u is '$(unit_state "$u")', was '$en $ac'"; rc=1; }
  done < $STATE/docker.units
  for id in $(cat $STATE/docker.running); do
    active docker.service || break
    docker inspect "$id" >/dev/null 2>&1 || { echo "  container $id no longer exists; skipped"; continue; }
    docker start "$id" </dev/null >/dev/null && echo "  started container $(docker inspect -f '{{.Name}}' "$id")" ||
      { echo "  container $id did not start"; rc=1; }
  done
  return $rc; }
# containerd creates an empty /etc/cni/net.d whenever it starts, so empty directories there do not count.
leftovers(){ for p in $OWNED; do
  [ "$p" = /etc/cni ] && [ -d "$p" ] && [ -z "$(find "$p" ! -type d)" ] && continue
  [ -e "$p" ] && echo "$p"; done; return 0; }

# Tries five times. 5 good: ok. 3 or 4: warn (install retries). Fewer: fail. Prints the attempts that really failed.
REACH_N=5
reach(){ local i out rc good=0 why=
  for i in $(seq 1 $REACH_N); do
    out=$(curl -sS -m 8 -o /dev/null -w ' [%{remote_ip} dns=%{time_namelookup} connect=%{time_connect} tls=%{time_appconnect} total=%{time_total}]' "$1" 2>&1); rc=$?
    [ $rc = 0 ] && good=$((good+1)) || why="$why
          try $i: $(echo "$out" | xargs)"
  done
  if [ $good = $REACH_N ]; then ok "reaches $1"
  elif [ $good -ge 3 ]; then wa "unreliable: $1 answered $good of $REACH_N times$why"
  else no "cannot reach $1: answered $good of $REACH_N times$why"; fi; }

preflight(){
  local bad=0 v
  no(){ echo "  FAIL  $*"; bad=1; }; ok(){ echo "  ok    $*"; }; wa(){ echo "  warn  $*"; }
  . /etc/os-release
  case "$ID-$VERSION_ID" in ubuntu-22.04|ubuntu-24.04|rocky-9.5) ok "$PRETTY_NAME, kernel $(uname -r)";; *) no "$PRETTY_NAME: supported: Ubuntu 22.04/24.04, Rocky Linux 9.5";; esac
  case "$(uname -m)" in x86_64|aarch64) ok "$(uname -m)";; *) no "unsupported CPU $(uname -m)";; esac
  [ -d /run/systemd/system ] && ok systemd || no "systemd is not running"
  v=$(nproc); [ "$v" -ge 2 ] && ok "$v vCPU" || no "$v vCPU, need 2"
  v=$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo); [ "$v" -ge 3500 ] && ok "$v MB RAM" || no "$v MB RAM, need about 4 GB"
  v=$(df -Pm /var/lib | awk 'NR==2{print $4}'); [ "$v" -ge 15000 ] && ok "$v MB free on /var/lib" || no "$v MB free on /var/lib, need 15 GB"
  for v in curl ip ss ps awk diff sha256sum mountpoint $(rocky && echo dnf rpm || echo tar iptables-save iptables-restore); do command -v $v >/dev/null || no "missing command: $v"; done
  ip -o -4 addr | grep -qwF "inet $NODE_IP" && ok "has IP $NODE_IP" || no "$NODE_IP is not on this machine (wrong VM?)"
  rocky || { mountpoint -q $PREFIX && no "$PREFIX is a separate mount"; }
  v=$(leftovers | xargs); [ -z "$v" ] && ok "no earlier Kubernetes files" || no "not a clean node, found: $v"
  [ -e $STATE ] && no "$STATE exists from an earlier run: revert first"
  if docker_on; then
    if [ "${DOCKER:-}" = disable ]; then
      wa "Docker/containerd is on: install will turn it off, and only revert --restore-docker turns it back on"
      if active docker.service; then while read -r v; do [ -z "$v" ] || wa "running container will be STOPPED: $v"; done < <(docker ps --format '{{.Names}} ({{.Image}})' 2>/dev/null); fi
      while read -r v; do [ -z "$v" ] || no "$v"; done < <(docker_blockers)
    else no "Docker or containerd is running: stop it yourself, or use --disable-docker"; fi
  fi
  for v in kubelet k3s snap.microk8s.daemon-kubelite; do active $v && no "service $v is running"; done
  for v in fapolicyd nm-cloud-setup.service nm-cloud-setup.timer; do active $v && no "$v is running and conflicts with RKE2"; done
  if active firewalld; then
    [ "${FIREWALLD:-}" = disable ] && wa "firewalld is on: install will turn it off and revert will turn it back on" ||
      no "firewalld is on and conflicts with Canal: disable it yourself, or use --disable-firewalld (revert restores it)"
  fi
  if active ufw && grep -q '^ENABLED=yes' /etc/ufw/ufw.conf 2>/dev/null; then no "ufw is on: open the RKE2 ports or disable it yourself first"; fi
  active NetworkManager && ok "NetworkManager is running; install will tell it to ignore CNI interfaces"
  for v in 6443 9345 10250 2379 2380; do ss -Hltn "sport = :$v" | grep -q . && no "port $v is in use"; done
  for v in $CLUSTER_CIDR $SERVICE_CIDR; do
    [ -z "$(ip -4 route show root "$v"; ip -4 route show match "$v" | grep -v '^default')" ] && ok "no route conflicts with $v" || no "$v overlaps an existing route"
  done
  rocky && ok "SELinux: $(getenforce 2>/dev/null || echo unavailable)"
  for v in $(rocky && echo https://rpm.rancher.io/public.key https://dl.rockylinux.org/vault/rocky/9.5/ || echo https://github.com) https://index.docker.io/v2/ https://registry-1.docker.io/v2/ https://auth.docker.io/token; do
    reach "$v"
  done
  [ -z "${SERVER_IP:-}" ] || { ping -c1 -W2 "$SERVER_IP" >/dev/null 2>&1 && ok "pings $SERVER_IP" || wa "cannot ping $SERVER_IP (ICMP may be blocked)"; }
  if rocky; then
    v=$(mktemp -d /tmp/rke2-demo-dnf.XXXXXX); local plan
    if plan=$(plan_ok "$v" server); then ok "package plan adds packages only, changes none"; else no "package plan is not cleanly reversible:"; echo "$plan" | sed 's/^/        /'; fi
    rm -rf "$v"
  fi
  return $bad
}

baseline(){
  [ ! -e $STATE ] || die "$STATE already exists; refusing to overwrite the baseline"
  [ -z "$(leftovers)" ] || die "not a clean node: $(leftovers | xargs)"
  local tmp=$STATE.tmp; rm -rf $tmp; mkdir -m 700 $tmp || die "cannot create $tmp"
  iptables-save > $tmp/iptables 2>/dev/null
  ip6tables-save > $tmp/ip6tables 2>/dev/null
  ip -o link | awk -F': ' '{print $2}' | sort > $tmp/links
  ip -4 route > $tmp/routes
  lsmod | awk 'NR>1{print $1}' | sort > $tmp/modules
  pkgs > $tmp/packages
  semods > $tmp/semodules
  sebools > $tmp/sebools
  echo "$(systemctl is-enabled firewalld 2>/dev/null) $(systemctl is-active firewalld 2>/dev/null)" > $tmp/firewalld
  for s in $SYSCTLS; do v=$(sysctl -n "$s" 2>/dev/null) && echo "$s=$v"; done > $tmp/sysctl
  for d in $DIRS; do [ -d "$d" ] && echo "$d"; done > $tmp/dirs
  mv $tmp $STATE || die "cannot save baseline"
  echo "baseline saved in $STATE"
}

install(){
  [ -f $STATE/sysctl ] || die "no baseline: run baseline first"
  [ -f $STATE/install.sh ] && [ -f $STATE/config.yaml ] || die "install.sh or config.yaml is missing from $STATE"
  active "rke2-$ROLE" && { echo "rke2-$ROLE is already running"; return 0; }
  echo "${CLUSTER_CIDR:-10.42.0.0/16}" > $STATE/cidr
  if active firewalld; then
    [ "${FIREWALLD:-}" = disable ] || die "firewalld is on"
    touch $STATE/firewalld.off; systemctl disable --now firewalld </dev/null || die "cannot stop firewalld"
  fi
  if docker_on; then
    [ "${DOCKER:-}" = disable ] || die "Docker or containerd is running"
    docker_stop
  fi
  if active NetworkManager; then
    printf '[keyfile]\nunmanaged-devices+=interface-name:cali*;interface-name:flannel*;interface-name:tunl*;interface-name:vxlan.calico\n' > $NMCONF
    systemctl reload NetworkManager || die "cannot reload NetworkManager"
  fi
  if rocky; then
    plan_ok $STATE/dnf "$ROLE" || die "package plan is not cleanly reversible"
    touch $STATE/rpm.pending
    pdnf $STATE/dnf -y install "rke2-$ROLE-$(rpmver)" || die "package install failed"
    # Remember exactly what we added, so packages you install later are never removed.
    LC_ALL=C comm -13 $STATE/packages <(pkgs) > $STATE/added.tmp && mv $STATE/added.tmp $STATE/added
    LC_ALL=C comm -13 <(LC_ALL=C sort $STATE/semodules) <(semods | LC_ALL=C sort) > $STATE/semadded
    sebools > $STATE/sebools.after
    rm -rf $STATE/dnf/cache
  fi
  mkdir -p /etc/rancher/rke2
  command install -m 600 $STATE/config.yaml /etc/rancher/rke2/config.yaml || die "cannot write config"
  if command -v getenforce >/dev/null && [ "$(getenforce)" != Disabled ] && rocky; then
    echo "selinux: true" >> /etc/rancher/rke2/config.yaml
  fi
  rocky ||
  INSTALL_RKE2_METHOD=tar INSTALL_RKE2_TAR_PREFIX=$PREFIX INSTALL_RKE2_TYPE=$ROLE \
    INSTALL_RKE2_VERSION=$RKE2_VERSION sh $STATE/install.sh </dev/null || die "RKE2 installer failed"
  systemctl enable "rke2-$ROLE" </dev/null || die "cannot enable rke2-$ROLE"
  echo "starting rke2-$ROLE (this can take several minutes)"
  start_rke2 || { journalctl -u "rke2-$ROLE" -n 30 --no-pager; die "rke2-$ROLE did not start after $TRIES tries"; }
}

# RKE2 exits when an image pull fails, so one network hiccup must not fail the whole install.
TRIES=6 PAUSE=20
start_rke2(){ local i
  for i in $(seq 1 $TRIES); do
    systemctl start "rke2-$ROLE" </dev/null && return 0
    echo "try $i of $TRIES failed: $(journalctl -u "rke2-$ROLE" -n 40 --no-pager -o cat | grep -E 'level=(error|fatal)' | tail -1 | cut -c1-300)"
    [ "$i" = $TRIES ] || { sleep $PAUSE; systemctl reset-failed "rke2-$ROLE" 2>/dev/null; }
  done; return 1; }

status(){
  [ -f $STATE/sysctl ] && echo "  baseline: yes" || echo "  baseline: no"
  for s in server agent; do echo "  rke2-$s: $(systemctl is-active rke2-$s 2>/dev/null)"; done
  echo "  files: $(leftovers | xargs)"
  echo "  NFS volumes mounted: $(nfs_mounts | wc -l)"
}

guard(){
  [ -f $STATE/sysctl ] || { [ -z "$(leftovers)" ] && { echo "nothing to revert"; return 0; }
    die "no baseline in $STATE, so this install is not ours. Not touching it."; }
  [ -z "$(nfs_mounts)" ] || die "NFS volumes are still mounted; delete the pods using them first: $(nfs_mounts | xargs)"
  if [ "${RESTORE_DOCKER:-}" != 1 ] && docker_on; then
    local r v; r=$(docker_blockers)
    [ -z "$r" ] || { echo "$r"; die "Docker is running and cannot be stopped safely. Fix the above, or use --restore-docker"; }
    echo "  warn  Docker/containerd is on and will be stopped"
    if active docker.service; then while read -r v; do [ -z "$v" ] || echo "  warn  running container will be STOPPED: $v"; done < <(docker ps --format '{{.Names}} ({{.Image}})' 2>/dev/null); fi
  fi
  return 0
}

revert(){
  local ipt4="" ipt6="" ipt_seen=0 rt
  local un=$PREFIX/bin/rke2-uninstall.sh log=/var/log/rke2-demo-revert.log bad=0 k v p
  guard || exit 1
  [ -f $STATE/sysctl ] || return 0
  if rocky; then
    # Not the stock uninstaller: its "yum remove" can also remove packages that were here before.
    if [ -x /usr/bin/rke2-killall.sh ]; then
      echo "stopping RKE2 (log: $log)"; sh /usr/bin/rke2-killall.sh >"$log" 2>&1 </dev/null || true
      systemctl disable rke2-server rke2-agent >>"$log" 2>&1 || true
    fi
    # Read the rules now: removing the packages may remove iptables-save itself.
    if command -v iptables-save >/dev/null; then ipt4=$(iptables-save 2>/dev/null); ipt6=$(ip6tables-save 2>/dev/null); ipt_seen=1; fi
    if [ ! -f $STATE/added ] && [ -f $STATE/rpm.pending ]; then LC_ALL=C comm -13 $STATE/packages <(pkgs) > $STATE/added; fi
    if [ -s $STATE/added ]; then
      local gone=() name evr arch
      while read -r name evr arch; do
        case "$name" in gpg-pubkey) gone+=("$name-${evr#*:}");; *) gone+=("$name.$arch");; esac
      done < <(LC_ALL=C comm -12 $STATE/added <(pkgs))
      [ ${#gone[@]} = 0 ] || { echo "removing ${#gone[@]} packages that install added"
        rpm -e "${gone[@]}" >>"$log" 2>&1 </dev/null || { tail -8 "$log"; die "packages not removed; baseline kept in $STATE"; }; }
    fi
    # container-selinux switches some booleans on and leaves them on. Put back only what it changed.
    if [ -s $STATE/sebools.after ]; then
      local b x was
      while read -r b x was; do
        [ "$(getsebool "$b" 2>/dev/null | awk '{print $3}')" = "$(awk -v b="$b" '$1==b{print $3}' $STATE/sebools.after)" ] || continue
        echo "restoring SELinux boolean $b=$was"; setsebool -P "$b" "$was" </dev/null || bad=1
      done < <(LC_ALL=C comm -23 <(LC_ALL=C sort $STATE/sebools) <(LC_ALL=C sort $STATE/sebools.after))
    fi
    # Package scripts skip policy removal when SELinux is disabled, so finish it here.
    local prio mod rest
    if [ -f $STATE/semadded ]; then while read -r prio mod rest; do
      semods | awk -v p="$prio" -v m="$mod" '$1==p && $2==m{f=1} END{exit !f}' || continue
      echo "removing SELinux module $mod"; semodule -X "$prio" -r "$mod" >>"$log" 2>&1 </dev/null || { tail -5 "$log"; die "SELinux module $mod not removed; baseline kept in $STATE"; }
    done < <(LC_ALL=C sort -rn $STATE/semadded); fi
  elif [ -x $un ]; then
    echo "running $un (log: $log)"
    sh $un >"$log" 2>&1 </dev/null || { tail -20 "$log"; die "uninstaller failed; baseline kept in $STATE, see $log"; }
  elif [ -n "$(leftovers)" ]; then
    echo "no uninstaller present (installation stopped early); removing known files"
  fi
  systemctl list-units --all --plain --no-legend 'rke2-*' | grep -qw running && die "an RKE2 service is still running"
  # RKE2 may bind-mount /var/lib/kubelet onto itself and its uninstaller leaves that behind.
  # Plain umount (never lazy): it fails safely if anything is still mounted underneath.
  while mountpoint -q /var/lib/kubelet; do umount /var/lib/kubelet || break; done
  awk '$2 ~ /^\/(var\/lib\/(kubelet|rancher)|run\/k3s)/{print $2}' /proc/self/mounts | grep . && die "mounts remain (above); reboot, then run revert again"
  # Everything here was proven absent by the baseline step.
  for p in $OWNED; do rm -rf --one-file-system -- "$p"; done
  for p in $DIRS; do grep -qxF "$p" $STATE/dirs || rmdir "$p" 2>/dev/null; done
  systemctl daemon-reload
  # Canal leaves a blackhole route for the node's pod range. Only touch ones inside our pod network.
  if [ -f $STATE/cidr ]; then
    ip -4 route show root "$(cat $STATE/cidr)" type blackhole | awk '{print ($1=="blackhole")?$2:$1}' | while read -r rt; do
      grep -qE "^blackhole ${rt//./\\.}( |\$)" $STATE/routes || ip route del blackhole "$rt"; done
  fi
  systemctl reset-failed rke2-server rke2-agent 2>/dev/null
  if active NetworkManager; then systemctl reload NetworkManager || bad=1; fi
  while IFS='=' read -r k v; do [ "$(sysctl -n "$k" 2>/dev/null)" = "$v" ] || sysctl -qw "$k=$v" || bad=1; done < $STATE/sysctl
  if [ -f $STATE/firewalld.off ]; then
    echo "restoring firewalld"
    case "$(cat $STATE/firewalld)" in "enabled "*) systemctl enable firewalld </dev/null || bad=1;; esac
    case "$(cat $STATE/firewalld)" in *" active") systemctl start firewalld </dev/null || bad=1;; esac
    same_fw="$(systemctl is-enabled firewalld) $(systemctl is-active firewalld)"
    [ "$same_fw" = "$(cat $STATE/firewalld)" ] || { echo "firewalld is '$same_fw'"; bad=1; }
  fi
  # After firewalld, because Docker adds its rules on top of it.
  if [ "${RESTORE_DOCKER:-}" != 1 ]; then
    if docker_on; then docker_stop norecord; fi
    if [ -f $STATE/docker.units ]; then
      echo "Docker and containerd stay stopped and disabled. Before install they were:"
      awk 'NF==3{print "  "$1" ("$2", "$3")"}' $STATE/docker.units
      [ -z "$(xargs < $STATE/docker.running)" ] || echo "  containers that were running: $(cut -c1-12 $STATE/docker.running | xargs)"
    fi
  elif [ -f $STATE/docker.units ]; then
    docker_restore || bad=1
    if command -v iptables-save >/dev/null; then ipt4=$(iptables-save 2>/dev/null); ipt6=$(ip6tables-save 2>/dev/null); ipt_seen=1; fi
  fi
  echo "comparing with the baseline:"
  same(){ if diff <(printf '%s\n' "$2") <(printf '%s\n' "$3") >/tmp/rke2-demo.diff; then echo "  same  $1"; else echo "  DIFF  $1"; sed 's/^/        /' /tmp/rke2-demo.diff | head -15; [ "${4:-}" = soft ] || bad=1; fi; rm -f /tmp/rke2-demo.diff; }
  [ $ipt_seen = 1 ] || { ipt4=$(iptables-save 2>/dev/null); ipt6=$(ip6tables-save 2>/dev/null); }
  rules(){ grep '^-A' | sort; }
  same "files"          "" "$(leftovers)"
  same "packages"       "$(cat $STATE/packages)" "$(pkgs)" soft
  if [ -f $STATE/added ] && [ -n "$(LC_ALL=C comm -12 $STATE/added <(pkgs))" ]; then echo "  some added packages are still installed"; bad=1; fi
  same "SELinux modules" "$(cat $STATE/semodules)" "$(semods)"
  same "SELinux booleans" "$(cat $STATE/sebools)" "$(sebools)" soft
  same "iptables rules" "$(rules <$STATE/iptables)" "$(echo "$ipt4" | rules)" soft
  same "ip6tables rules" "$(rules <$STATE/ip6tables)" "$(echo "$ipt6" | rules)" soft
  same "interfaces"     "$(cat $STATE/links)" "$(ip -o link | awk -F': ' '{print $2}' | sort)" soft
  same "routes"         "$(cat $STATE/routes)" "$(ip -4 route)" soft
  same "kernel modules" "$(cat $STATE/modules)" "$(lsmod | awk 'NR>1{print $1}' | sort)" soft
  [ $bad = 0 ] || die "something above could not be restored; baseline kept in $STATE. Fix it and run revert again"
  rm -rf $STATE "$log"
  echo "reverted. Network and module lines shown as DIFF are in memory only (a reboot clears them); package DIFFs are your own changes."
}

case "${1:-}" in preflight|baseline|install|status|guard|revert) "$1";; *) die "usage: node.sh preflight|baseline|install|status|guard|revert";; esac
