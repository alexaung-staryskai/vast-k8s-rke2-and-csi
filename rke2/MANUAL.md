# RKE2 setup and revert by hand

Three nodes, RKE2 v1.35.10+rke2r1, on Ubuntu 22.04/24.04 or Rocky Linux 9.5. A mix is fine.

On **Rocky 9.5**, follow the same steps, but where a step says so, use the block in
[Rocky Linux 9.5](#rocky-linux-95) at the end instead.

| Node | IP | Role |
|---|---|---|
| control-plane | 192.0.2.11 | server |
| worker-1 | 192.0.2.12 | agent |
| worker-2 | 192.0.2.13 | agent |

These IPs are examples: replace them with your own everywhere below. (`rke2.sh` takes them as parameters.)

Run each block as root (`ssh k8sadmin@IP`, then `sudo -i`).
If you can, take a hypervisor snapshot of every VM first. It is the only exact rollback.

The steps below match what `rke2.sh` does. Use one method or the other for a given install.

## What gets changed

| Change | Undone by |
|---|---|
| RKE2 binaries and services under `/usr/local` | revert |
| `/etc/rancher`, `/var/lib/rancher`, `/var/lib/kubelet` | revert |
| `/etc/cni`, `/opt/cni`, `/var/lib/cni`, `/var/lib/calico`, `/var/log/{pods,containers,calico}` | revert |
| Kernel settings (sysctl, in memory) | revert, from the saved baseline |
| iptables rules, network interfaces, routes (in memory) | revert, remainder by reboot |
| Kernel modules (in memory) | reboot |
| Baseline in `/var/lib/rke2-demo` | revert |
| Docker and containerd, only if you turn them off | optional revert step |

On Rocky 9.5 only: added RPM packages, SELinux policy modules and booleans, firewalld (if you turn it off)
and one NetworkManager file. Revert undoes these too. SELinux stays enforcing.

Not changed: existing packages, hostname, swap, `/etc/hosts`, `/etc/fstab`, users, SSH settings, shell profiles.

## Setup

### 1. Check that each node is clean (all nodes)

The RKE2 uninstaller deletes these paths completely, so stop if this prints anything.

```bash
for p in /etc/rancher /var/lib/rancher /var/lib/kubelet /etc/cni /opt/cni /opt/rke2 /var/lib/cni \
  /var/log/pods /var/log/containers /var/log/calico /var/lib/calico /run/k3s /run/flannel /run/calico \
  /usr/local/bin/rke2 /usr/local/bin/rke2-killall.sh /usr/local/bin/rke2-uninstall.sh \
  /usr/local/share/rke2 /usr/bin/rke2 /usr/share/rke2 /etc/NetworkManager/conf.d/rke2-demo.conf /var/lib/rke2-demo; do
  [ -e "$p" ] && echo "FOUND $p"; done
ufw status; systemctl is-active firewalld docker containerd
ss -ltn | grep -E ':(6443|9345|10250|2379|2380) '
```

If Docker or containerd is active, first see what would stop. Do not continue if you need any of it,
or if a container was started with `--rm` (stopping deletes it) or the node is in a Swarm.

```bash
docker ps
for id in $(docker ps -q); do docker inspect -f '{{.Name}} rm={{.HostConfig.AutoRemove}}' $id; done
docker info --format 'swarm={{.Swarm.LocalNodeState}}'
```

Also confirm `10.42.0.0/16` and `10.43.0.0/16` do not overlap your node, VMS or VAST VIP networks.

### 2. Save a baseline (all nodes)

Rocky: use block R1 instead.

```bash
mkdir -m 700 /var/lib/rke2-demo && cd /var/lib/rke2-demo
iptables-save > iptables
ip6tables-save > ip6tables
ip -o link | awk -F': ' '{print $2}' | sort > links
ip -4 route > routes
lsmod | awk 'NR>1{print $1}' | sort > modules
dpkg-query -W -f='${Package} ${Version}\n' | sort > packages
for d in /usr/local/lib/systemd/system /usr/local/lib/systemd /usr/local/lib /usr/local/share /usr/local/bin; do
  [ -d $d ] && echo $d; done > dirs
for s in net.ipv4.ip_forward net.ipv6.conf.all.forwarding net.ipv4.conf.all.forwarding \
  net.bridge.bridge-nf-call-iptables net.bridge.bridge-nf-call-ip6tables vm.overcommit_memory \
  vm.panic_on_oom kernel.panic kernel.panic_on_oops kernel.keys.root_maxkeys kernel.keys.root_maxbytes \
  net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_tcp_timeout_established \
  net.netfilter.nf_conntrack_tcp_timeout_close_wait; do
  v=$(sysctl -n $s 2>/dev/null) && echo "$s=$v"; done > sysctl
```

If Docker or containerd is active, record its state in the same folder, then turn it off:

```bash
cd /var/lib/rke2-demo
docker ps -q --no-trunc > docker.running
for u in containerd.service docker.socket docker.service; do
  echo "$u $(systemctl is-enabled $u) $(systemctl is-active $u)"; done | tee docker.units
[ -s docker.running ] && docker stop $(cat docker.running)
systemctl stop docker.socket docker.service containerd.service
systemctl disable docker.socket docker.service containerd.service
```

### 3. Download the installer (Ubuntu nodes)

Rocky: run block R2 instead. Do **not** use the RKE2 install script on Rocky 9.5.

```bash
cd /var/lib/rke2-demo
curl -fsSL https://raw.githubusercontent.com/rancher/rke2/v1.35.10%2Brke2r1/install.sh -o install.sh
echo "2d24db2184dd6b1a5e281fa45cc9a8234c889394721746f89b5fe953fdaaf40a  install.sh" | sha256sum -c
```

### 4. Control plane

Generate one token with `openssl rand -hex 24` and use it on all three nodes.

```bash
mkdir -p /etc/rancher/rke2
(umask 077; cat > /etc/rancher/rke2/config.yaml <<'EOF'
token: REPLACE_WITH_TOKEN
node-name: control-plane
node-ip: 192.0.2.11
tls-san:
  - 192.0.2.11
cluster-cidr: 10.42.0.0/16
service-cidr: 10.43.0.0/16
write-kubeconfig-mode: "0600"
node-taint:
  - node-role.kubernetes.io/control-plane:NoSchedule
disable:
  - rke2-ingress-nginx
EOF
)
# Rocky: run block R3 in place of the next two lines
INSTALL_RKE2_METHOD=tar INSTALL_RKE2_TAR_PREFIX=/usr/local INSTALL_RKE2_TYPE=server \
  INSTALL_RKE2_VERSION=v1.35.10+rke2r1 sh /var/lib/rke2-demo/install.sh
systemctl enable --now rke2-server      # can take several minutes
```

### 5. Workers, one at a time

On worker-2, use `node-name: worker-2` and `node-ip: 192.0.2.13`.

```bash
mkdir -p /etc/rancher/rke2
(umask 077; cat > /etc/rancher/rke2/config.yaml <<'EOF'
token: REPLACE_WITH_TOKEN
node-name: worker-1
node-ip: 192.0.2.12
server: https://192.0.2.11:9345
EOF
)
# Rocky: run block R3 in place of the next two lines
INSTALL_RKE2_METHOD=tar INSTALL_RKE2_TAR_PREFIX=/usr/local INSTALL_RKE2_TYPE=agent \
  INSTALL_RKE2_VERSION=v1.35.10+rke2r1 sh /var/lib/rke2-demo/install.sh
systemctl enable --now rke2-agent
```

### 6. Verify (control plane)

```bash
export KUBECACHEDIR=/var/lib/rke2-demo/kubecache   # otherwise kubectl leaves /root/.kube behind
export KUBECONFIG=/etc/rancher/rke2/rke2.yaml PATH=$PATH:/var/lib/rancher/rke2/bin
kubectl get nodes -o wide
kubectl get pods -A
```

## Revert

Order matters: volumes first, then workers, then the control plane.

### 1. Remove VAST volumes (control plane)

Uninstalling RKE2 does not delete anything on VAST. Delete PVCs while the CSI driver still works.

```bash
kubectl get pv        # must be empty before you go on
```

### 2. Check for mounted NFS volumes (all nodes)

```bash
grep ' /var/lib/kubelet.* nfs' /proc/self/mounts && echo "STOP: volumes still mounted"
```

### 3. Uninstall (worker-2, worker-1, then control-plane)

Rocky: use block R4 instead, then continue with step 4.

Copy the uninstaller log. The script deletes itself when it exits, even after a failure.

```bash
/usr/local/bin/rke2-uninstall.sh 2>&1 | tee /root/rke2-uninstall.log
```

### 4. Remove what the uninstaller leaves (all nodes)

Only run this if step 1 of Setup found none of these paths.

```bash
systemctl is-active rke2-server rke2-agent      # neither may be active
mountpoint -q /var/lib/kubelet && umount /var/lib/kubelet   # RKE2 may leave this bind mount; never use -l or -f
grep -E ' /(var/lib/(kubelet|rancher)|run/k3s)' /proc/self/mounts    # must print nothing; else reboot
rm -rf --one-file-system /etc/rancher /var/lib/rancher /var/lib/kubelet /etc/cni /opt/cni /var/lib/cni \
  /var/log/pods /var/log/containers /var/log/calico /var/lib/calico /run/k3s /run/flannel /run/calico
for d in /usr/local/lib/systemd/system /usr/local/lib/systemd /usr/local/lib /usr/local/share /usr/local/bin; do
  grep -qxF $d /var/lib/rke2-demo/dirs || rmdir $d 2>/dev/null; done
ip -4 route show root 10.42.0.0/16 type blackhole    # remove each: ip route del blackhole RANGE
systemctl daemon-reload
while IFS='=' read -r k v; do sysctl -qw "$k=$v"; done < /var/lib/rke2-demo/sysctl
```

### 5. Compare with the baseline (all nodes)

`rke2.sh revert` leaves Docker and containerd stopped, so skip this block to match it. If you want them
back as they were, run it now. On Rocky, do this after restoring firewalld in R4.

```bash
cd /var/lib/rke2-demo
while read -r u enabled active; do
  [ "$enabled" = enabled ] && systemctl enable $u
  [ "$active" = active ] && systemctl start $u; done < docker.units
[ -s docker.running ] && docker start $(cat docker.running)
```

Then compare:

```bash
cd /var/lib/rke2-demo
# Rocky: use the diff lines in R4 for packages
diff packages <(dpkg-query -W -f='${Package} ${Version}\n' | sort) && echo packages same
diff links <(ip -o link | awk -F': ' '{print $2}' | sort) && echo links same
diff routes <(ip -4 route) && echo routes same
diff <(grep '^-A' iptables | sort) <(iptables-save | grep '^-A' | sort) && echo iptables same
diff modules <(lsmod | awk 'NR>1{print $1}' | sort) && echo modules same
```

Network and module differences are in memory and clear on reboot.

### 6. Finish (all nodes)

```bash
cd / && rm -rf /var/lib/rke2-demo
reboot
```

## Rocky Linux 9.5

Why this differs: the RKE2 install script uses the live Rocky repos, which have moved past 9.5.
It would upgrade existing packages such as OpenSSL and RPM, and that cannot be undone cleanly.
These blocks take dependencies from the Rocky 9.5 vault instead, so packages are only added.

### R1. Baseline

Run the Setup step 2 block without its `dpkg-query` line, replacing the `dirs` line with this list, then the rest:

```bash
cd /var/lib/rke2-demo
for d in /usr/local/lib/systemd/system /usr/local/lib/systemd /usr/local/lib /usr/local/share /usr/local/bin \
  /etc/fapolicyd/rules.d /etc/fapolicyd /usr/share/containers /usr/share/udica/templates /usr/share/udica \
  /usr/share/selinux/devel/include/contrib /usr/share/selinux/devel/include /usr/share/selinux/devel; do
  [ -d $d ] && echo $d; done > dirs
rpm -qa --qf '%{NAME} %{EPOCHNUM}:%{VERSION}-%{RELEASE} %{ARCH}\n' | LC_ALL=C sort > packages
semodule -lfull | LC_ALL=C sort > semodules
getsebool -a | LC_ALL=C sort > sebools
echo "$(systemctl is-enabled firewalld) $(systemctl is-active firewalld)" | tee firewalld
```

### R2. Prepare

```bash
cd /var/lib/rke2-demo && mkdir -p repos
cat > repos/rke2-demo.repo <<'EOF'
[demo-baseos]
name=Rocky 9.5 BaseOS
baseurl=https://dl.rockylinux.org/vault/rocky/9.5/BaseOS/$basearch/os/
gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-Rocky-9
[demo-appstream]
name=Rocky 9.5 AppStream
baseurl=https://dl.rockylinux.org/vault/rocky/9.5/AppStream/$basearch/os/
gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-Rocky-9
[demo-rke2-common]
name=RKE2 common
baseurl=https://rpm.rancher.io/rke2/stable/common/centos/9/noarch
gpgkey=https://rpm.rancher.io/public.key
[demo-rke2]
name=RKE2
baseurl=https://rpm.rancher.io/rke2/stable/1.35/centos/9/$basearch
gpgkey=https://rpm.rancher.io/public.key
EOF

# firewalld conflicts with RKE2's default network. Only if it is active:
systemctl disable --now firewalld

# Keep NetworkManager away from CNI interfaces
printf '[keyfile]\nunmanaged-devices+=interface-name:cali*;interface-name:flannel*;interface-name:tunl*;interface-name:vxlan.calico\n' \
  > /etc/NetworkManager/conf.d/rke2-demo.conf
systemctl reload NetworkManager
```

### R3. Install

Use `ROLE=server` on the control plane and `ROLE=agent` on workers.
**Answer `N` to dnf if it lists anything under Upgrading, Downgrading or Removing.**

```bash
ROLE=server
cd /var/lib/rke2-demo; D=$PWD
grep -q '^selinux:' /etc/rancher/rke2/config.yaml || echo 'selinux: true' >> /etc/rancher/rke2/config.yaml
dnf --setopt=reposdir=$D/repos --setopt=cachedir=$D/cache --setopt=persistdir=$D/persist --setopt=logdir=$D \
  --setopt=gpgcheck=1 --setopt=install_weak_deps=False install rke2-$ROLE-1.35.10~rke2r1
# Record what was added, straight away
LC_ALL=C comm -13 packages <(rpm -qa --qf '%{NAME} %{EPOCHNUM}:%{VERSION}-%{RELEASE} %{ARCH}\n' | LC_ALL=C sort) | tee added
LC_ALL=C comm -13 semodules <(semodule -lfull | LC_ALL=C sort) | tee semadded
LC_ALL=C comm -23 sebools <(getsebool -a | LC_ALL=C sort) | tee sebools.restore
systemctl enable --now rke2-$ROLE
```

### R4. Uninstall

Do not run `rke2-uninstall.sh` on Rocky: its `yum remove` can also take packages that were there before.

```bash
cd /var/lib/rke2-demo
/usr/bin/rke2-killall.sh
systemctl disable rke2-server rke2-agent
rpm -e $(awk '$1=="gpg-pubkey"{sub(/^[0-9]*:/,"",$2); print $1"-"$2; next} {print $1"."$3}' added)
while read -r name _ value; do setsebool -P $name $value; done < sebools.restore
# Remove policy modules the package scripts left behind
sort -rn semadded | while read -r prio name _; do
  semodule -lfull | awk -v p=$prio -v m=$name '$1==p && $2==m{f=1} END{exit !f}' && semodule -X $prio -r $name; done
rm -f /etc/NetworkManager/conf.d/rke2-demo.conf && systemctl reload NetworkManager
cat firewalld      # if it says "enabled active":  systemctl enable --now firewalld
diff packages <(rpm -qa --qf '%{NAME} %{EPOCHNUM}:%{VERSION}-%{RELEASE} %{ARCH}\n' | LC_ALL=C sort) && echo packages same
diff semodules <(semodule -lfull | LC_ALL=C sort) && echo SELinux modules same
diff sebools <(getsebool -a | LC_ALL=C sort) && echo SELinux booleans same
```

In Revert step 4, use the R1 directory list in the `rmdir` loop.
