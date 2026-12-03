#!/usr/bin/env bash
# Runs as root on one node, sent by kmm.sh over SSH. Usage: node.sh MODE [ARGS]
#   check REGISTRY     read-only checks before install
#   version            print the VAST NFS version that is loaded, or nothing
#   mounts             list the NFS mounts with their options
#   registry-dir       control plane: create the registry folder
#   mirror REGISTRY    worker: let containerd pull from http://REGISTRY, then restart rke2-agent
#   unmirror           worker: remove that again, then restart rke2-agent
#   unhold             stop NFS helper services and unmount rpc_pipefs, so the NFS modules can be swapped
#   intree             after unhold: unload the in-tree NFS modules except sunrpc and rpcrdma, which KMM removes
#   unload             after unhold: unload the VAST NFS modules, holders first and sunrpc last
#   rehold             start the services that unhold stopped
#   cleanup            remove /var/lib/vast-kmm
set -uo pipefail
ST=/var/lib/vast-kmm REG=/etc/rancher/rke2/registries.yaml MARK="# vast-kmm: written by kmm.sh"
bad=0; ok(){ echo "  ok    $*"; }; no(){ echo "  FAIL  $*"; bad=1; }; wa(){ echo "  warn  $*"; }
SERVICES="gssproxy rpc-gssd rpc-svcgssd nfs-idmapd rpc-statd nfs-blkmap"
# Unload order, from VAST's graceful_unload.sh.
NFSMODS="nfsv4 nfsv3 nfs nfsd rpcsec_gss_krb5 auth_rpcgss nfs_acl lockd nfs_ssc compat_nfs_ssc"
vastver(){ cat /sys/module/sunrpc/parameters/nfs_bundle_version 2>/dev/null || cat /sys/module/sunrpc/parameters/nfs_bundle_git_version 2>/dev/null || true; }
nfsmounts(){ findmnt -rn -t nfs,nfs4 -o TARGET 2>/dev/null; }

case "${1:-}" in
check)
  k=$(uname -r)
  [[ $k =~ \.el9(_[0-9]+)?\. ]] && ok "kernel $k (Rocky Linux / RHEL 9)" || no "kernel $k: the build supports Rocky Linux / RHEL 9 kernels only"
  if [ -d /sys/firmware/efi ]; then
    if mokutil --sb-state 2>/dev/null | grep -qi enabled; then no "Secure Boot is on: unsigned modules would be refused (VAST's secure-boot overlay is not set up here)"
    else ok "UEFI boot, Secure Boot off"; fi
  else ok "BIOS boot: no Secure Boot"; fi
  v=$(vastver); [ -z "$v" ] && ok "in-tree NFS client loaded now (VAST NFS not yet)" || ok "VAST NFS $v already loaded"
  m=$(nfsmounts); if [ -z "$m" ]; then ok "no NFS mounts"
  else no "NFS mounts in use: $(echo "$m" | head -3 | xargs)$( [ "$(echo "$m" | wc -l)" -gt 3 ] && echo " …"). Delete the pods that use VAST volumes first (step 11.2, or the demo pod)"; fi
  if [ -e "$REG" ]; then grep -qx "$MARK" "$REG" && ok "registries.yaml is ours" || no "$REG exists and was not written by kmm.sh; it is not changed"
  else ok "no registries.yaml yet"; fi
  f=$(df -Pm /var/lib/rancher 2>/dev/null | awk 'NR==2{print $4}'); f=${f:-0}
  if [ "$f" -ge 10000 ]; then ok "$f MB free on /var/lib/rancher"; elif [ "$f" -ge 5000 ]; then wa "$f MB free on /var/lib/rancher; the build needs about 5 GB"; else no "$f MB free on /var/lib/rancher, need 5 GB for the build"; fi
  for u in https://dl.rockylinux.org/vault/rocky/ https://vast-nfs.s3.amazonaws.com/meta.json https://index.docker.io/v2/ https://gcr.io/v2/ https://quay.io/v2/; do
    curl -s -m 10 -o /dev/null "$u" && ok "reaches ${u%/*}/" || no "cannot reach $u"; done
  if [ -n "${2:-}" ]; then curl -s -m 5 -o /dev/null "http://$2/v2/" && ok "registry http://$2 answers" || echo "  note  registry http://$2 is not running yet (install starts it)"; fi
  exit $bad;;
version) vastver;;
mounts) m=$(nfsmounts); [ -n "$m" ] && grep -E ' nfs4? ' /proc/mounts | awk '{print "  " $1 " on " $2 "\n    " $4}' || echo "  no NFS mounts";;
registry-dir)
  mkdir -p -m 700 $ST; mkdir -p $ST/registry
  if command -v selinuxenabled >/dev/null && selinuxenabled; then chcon -R -t container_file_t $ST/registry; fi
  ok "registry folder $ST/registry";;
mirror)
  [ -n "${2:-}" ] || { echo "registry missing"; exit 1; }
  if [ -e "$REG" ] && ! grep -qx "$MARK" "$REG"; then no "$REG exists and is not ours"; exit 1; fi
  mkdir -p -m 700 $ST; touch $ST/mirror
  new=$(printf '%s\nmirrors:\n  "%s":\n    endpoint:\n      - "http://%s"\n' "$MARK" "$2" "$2")
  if [ -e "$REG" ] && [ "$(cat "$REG")" = "$new" ]; then ok "registries.yaml already lets containerd pull from http://$2"; exit 0; fi
  printf '%s\n' "$new" > "$REG.new" && chmod 600 "$REG.new" && mv "$REG.new" "$REG" || { no "cannot write $REG"; exit 1; }
  ok "registries.yaml: containerd pulls $2 over plain HTTP"
  systemctl restart rke2-agent && ok "rke2-agent restarted" || { no "rke2-agent did not restart"; exit 1; };;
unmirror)
  if [ -e "$REG" ] && grep -qx "$MARK" "$REG"; then rm -f "$REG"; ok "registries.yaml removed"
    systemctl restart rke2-agent && ok "rke2-agent restarted" || { no "rke2-agent did not restart"; exit 1; }
  else ok "no registries.yaml of ours"; fi
  rm -f $ST/mirror;;
unhold)
  m=$(nfsmounts); [ -z "$m" ] || { no "NFS mounts in use: $(echo "$m" | head -3 | xargs). Delete the pods that use VAST volumes first"; exit 1; }
  mkdir -p -m 700 $ST; touch $ST/stopped
  for s in $SERVICES; do if systemctl is-active --quiet "$s"; then
    systemctl stop "$s" && { grep -qx "$s" $ST/stopped || echo "$s" >> $ST/stopped; ok "stopped $s"; } || no "cannot stop $s"; fi; done
  for p in /var/lib/nfs/rpc_pipefs /run/rpc_pipefs; do
    if grep -q " $p rpc_pipefs " /proc/mounts; then umount "$p" && ok "unmounted $p" || no "cannot unmount $p"; fi; done
  exit $bad;;
intree)
  [ -z "$(vastver)" ] || { ok "VAST NFS is already loaded"; exit 0; }
  for m in $NFSMODS; do [ -d /sys/module/$m ] || continue; rmmod $m 2>/dev/null && ok "unloaded in-tree $m" || no "cannot unload $m (used by: $(ls /sys/module/$m/holders 2>/dev/null | xargs))"; done
  # KMM removes exactly these two (VAST's inTreeModulesToRemove); modprobe -r fails on a module that is not loaded.
  for m in sunrpc rpcrdma; do [ -d /sys/module/$m ] || modprobe $m || no "cannot load in-tree $m, which KMM expects to remove"; done
  r=$(cat /sys/module/sunrpc/refcnt 2>/dev/null || echo ?)
  [ "$r" = 1 ] && ok "in-tree sunrpc is held only by rpcrdma: KMM can replace them" ||
    { [ "$r" = 0 ] && ok "in-tree sunrpc is free" || no "in-tree sunrpc is still in use ($r references; holders: $(ls /sys/module/sunrpc/holders | xargs))"; }
  exit $bad;;
unload)
  # KMM's own unload runs 'modprobe -r sunrpc rpcrdma ...' with sunrpc first, which fails while the others hold it.
  [ -n "$(vastver)" ] || { ok "VAST NFS is not loaded"; exit 0; }
  m=$(nfsmounts); [ -z "$m" ] || { no "NFS mounts in use: $(echo "$m" | head -3 | xargs). Delete the pods that use VAST volumes first"; exit 1; }
  drop(){ local x=$1 y; [ -d /sys/module/$x ] || return 0
    for y in $(ls /sys/module/$x/holders 2>/dev/null); do drop "$y" || return 1; done
    rmmod "$x" && ok "unloaded $x" || { no "cannot unload $x (in use: refcnt $(cat /sys/module/$x/refcnt 2>/dev/null))"; return 1; }; }
  drop sunrpc
  for x in $NFSMODS; do if [ -d /sys/module/$x ]; then rmmod $x && ok "unloaded $x" || wa "could not unload $x"; fi; done
  [ -z "$(vastver)" ] && ok "VAST NFS unloaded" || no "VAST NFS is still loaded"
  exit $bad;;
rehold)
  [ -f $ST/stopped ] || { ok "nothing to restart"; exit 0; }
  for s in $(cat $ST/stopped); do systemctl start "$s" && ok "started $s" || wa "could not start $s"; done
  rm -f $ST/stopped;;
cleanup) rm -rf --one-file-system $ST && ok "removed $ST";;
*) echo "unknown mode: ${1:-}"; exit 2;;
esac
exit $bad
