# VAST CSI + COSI on RKE2: the complete manual setup

This guide builds everything by hand, with every command:

1. Three VMs prepared for Kubernetes
2. An RKE2 cluster: one control plane, two workers
3. VAST prepared for Kubernetes: tenant objects, a Tenant Admin and its API token
4. The VAST CSI driver (NFS volumes) and COSI driver (S3 buckets), connected to the tenant
5. A pod that uses a VAST volume and a VAST bucket, files uploaded to both, and validation on both sides
6. Clean-up back to the starting point
7. Troubleshooting

**Scope.** This guide is for an RKE2 cluster on Rocky Linux 9 / RHEL 9 or Ubuntu VMs that it builds itself.

| You have | Do this |
|---|---|
| OpenShift, or another existing Kubernetes cluster | Use the kit in `vast-k8s-kit/` instead: [vast-k8s-kit/MANUAL.md](vast-k8s-kit/MANUAL.md) |
| An RKE2 cluster already | Skip sections 1, 2 and 3, and 13.5 to 13.7. Keep the idea of 2.6: `kubectl` must work, with `KUBECONFIG` pointing at your cluster |
| Nothing yet | Follow every section |

It does by hand what the scripts in this project (`rke2/rke2.sh`, `vast/vast.sh`, `k8s-manager/scripts/kmm/kmm.sh`) and the
k8s-manager app do automatically. Use one method or the other for a given cluster. Every YAML file it
applies is prepared for your site first, in one place: [Prepare your YAML files](#prepare-your-yaml-files).

## Contents

- [0. Before you start](#0-before-you-start)
  - [Prepare your YAML files](#prepare-your-yaml-files)
- [1. Prepare the VMs](#1-prepare-the-vms)
- [2. Install RKE2](#2-install-rke2)
- [3. kubectl on your computer](#3-kubectl-on-your-computer)
- [4. Prepare VAST](#4-prepare-vast)
- [5. Check the network from the nodes to VAST](#5-check-the-network-from-the-nodes-to-vast)
- [6. Install Helm](#6-install-helm)
- [7. Install the COSI controller](#7-install-the-cosi-controller)
- [8. Install the VAST CSI and COSI drivers](#8-install-the-vast-csi-and-cosi-drivers)
  - [8.5 Optional: the VAST NFS multipath client (KMM)](#85-optional-the-vast-nfs-multipath-client-kmm)
- [9. Connect the drivers to VAST](#9-connect-the-drivers-to-vast)
- [10. Create a pod with a VAST volume and bucket](#10-create-a-pod-with-a-vast-volume-and-bucket)
- [11. Upload files](#11-upload-files)
- [12. Validate](#12-validate)
- [13. Clean up](#13-clean-up)
- [14. Troubleshooting](#14-troubleshooting)
- [Appendix: versions, names and checksums](#appendix-versions-names-and-checksums)

---

## 0. Before you start

### Example values

Replace these with your own everywhere below.

| Item | Example |
|---|---|
| control-plane | `192.0.2.11` |
| worker-1 | `192.0.2.12` |
| worker-2 | `192.0.2.13` |
| SSH user (with sudo) | `k8sadmin` |
| VMS host | `vms.example.com` |
| VAST tenant | `my-tenant` |
| VIP pool | `my-pool` |
| NFS view policy | `my-nfs-policy` |
| S3 view policy | `my-s3-policy` |
| CSI path on VAST | `/k8s-demo` (volumes go under `/k8s-demo/csi`) |
| COSI path on VAST | `/k8s-demo-cosi` (buckets go under `/k8s-demo-cosi/cosi`) |
| Demo namespace | `k8sm-demo` |

### Where each command runs

Each block starts with one of these labels:

| Label | Means |
|---|---|
| **[computer]** | Your own computer (macOS or Linux) |
| **[all nodes]** | Each of the three VMs, as root: `ssh k8sadmin@IP`, then `sudo -i` |
| **[control plane]** | The control-plane VM, as root |
| **[workers]** | Each worker, as root |
| **[VMS UI]** | The VAST web UI |

### What you need

| Where | Requirement |
|---|---|
| VMs | 3 × Ubuntu 22.04/24.04 or Rocky Linux 9.5, x86_64 or aarch64, systemd |
| VMs | At least 2 vCPU, 4 GB RAM, 15 GB free on `/var/lib` each |
| VMs | One user with a password and `sudo` |
| Workers, only for the VAST NFS client ([8.5](#85-optional-the-vast-nfs-multipath-client-kmm)) | **Rocky Linux 9 / RHEL 9.** The build refuses other kernels. The cluster itself may run on Ubuntu, but then skip 8.5 and use the Linux NFS client |
| VMs | Internet access to `github.com`, `get.helm.sh`, Docker Hub, `registry.k8s.io` (and on Rocky, `rpm.rancher.io` and `dl.rockylinux.org`) |
| VMs | Reach the VMS on 443, and every VIP of the pool on 2049 and 111 (NFS) and 443 (S3) |
| Computer | `ssh`, `curl`, `kubectl`, Python 3 |
| VAST | Cluster 5.3.3 or later (this guide used 5.5), and an admin who can create roles, managers and tokens |

### Network ranges

RKE2 uses `10.42.0.0/16` for pods and `10.43.0.0/16` for services. **They must not overlap** the node,
VMS or VAST VIP networks. Choose other ranges in step 2 if they do.

### Ports between the nodes

| Port | Protocol | From → to | For |
|---|---|---|---|
| 6443 | TCP | all → control plane, and your computer → control plane | Kubernetes API |
| 9345 | TCP | workers → control plane | RKE2 node registration |
| 10250 | TCP | all ↔ all | kubelet |
| 2379, 2380 | TCP | control plane | etcd |
| 8472 | UDP | all ↔ all | Canal (VXLAN) |
| 9099 | TCP | all ↔ all | Canal health |

### Snapshots

If you can, take a hypervisor snapshot of every VM now. It is the only exact rollback. The steps below also
save a baseline so that [clean-up](#13-clean-up) can undo the changes without one.

### Prepare your YAML files

Every file this guide applies to Kubernetes is listed here, with the values you must change for your site.
You fill in one settings file, then generate all the files into a folder of your own, `my-yaml/`. Review
it, and keep it: it is the record of what you applied. Each later step names the file it uses.

You can do this now with the values you plan to use, and run it again after section 4 if a name changes.

**Values to change**

| Setting | Example | Goes into | Where to find it |
|---|---|---|---|
| Tenant | `my-tenant` | A comment in each claim file. The token's user decides the tenant | VMS UI > Tenants |
| VIP pool | `my-pool` | `csi/values.yaml`, `cosi/values.yaml` | Network Access > Virtual IP Pools ([4.1](#41-objects-in-the-tenant)) |
| NFS view policy | `my-nfs-policy` | `csi/values.yaml` | Element Store > View Policies ([4.1](#41-objects-in-the-tenant)) |
| S3 view policy | `my-s3-policy` | `cosi/values.yaml` | Element Store > View Policies ([4.1](#41-objects-in-the-tenant)) |
| CSI path | `/k8s-demo` | `csi/values.yaml`: volumes go under `/k8s-demo/csi` | Your choice ([4.2](#42-paths)) |
| COSI path | `/k8s-demo-cosi` | `cosi/values.yaml`: buckets go under `/k8s-demo-cosi/cosi`. Not inside an S3 view | Your choice ([4.2](#42-paths)) |
| S3 scheme | `https` | `cosi/values.yaml` | `https`, unless your S3 VIPs serve only plain HTTP |
| VIP ranges, only with the VAST NFS client | `172.16.0.10-172.16.0.13` | `csi/values.yaml`: `remoteports=` in the mount options. Ranges `A-B`, joined with `~` | The pool's IP ranges ([5](#5-check-the-network-from-the-nodes-to-vast)) |
| Control-plane IP, only for KMM | `192.0.2.11` | `kmm/module.yaml` (image address), `kmm/registries.yaml` | Your control-plane node |
| Registry port, only for KMM | `30500` | `kmm/registry.yaml`, `kmm/module.yaml`, `kmm/registries.yaml` | A free node port, 30000 to 32767 |
| VAST NFS version, only for KMM | `4.5.10.hf2` | `kmm/module.yaml` | `latest` in `https://vast-nfs.s3.amazonaws.com/meta.json` |

The VMS host and the API token are **not** in any file. They go into the cluster as a secret, with the token
typed at a hidden prompt ([9.1](#91-secrets-with-the-token)).

**The files**

| File in `my-yaml/` | Made from | What changes | Applied in |
|---|---|---|---|
| `cosi-v0.2.2.yaml` | `vast/cosi-v0.2.2.yaml` | Nothing: the upstream COSI controller and CRDs | [7](#7-install-the-cosi-controller) |
| `csi/values.yaml` | `k8s-manager/scripts/vast/templates/csi/values.yaml` | VIP pool, NFS policy, CSI path, mount options | [9.2](#92-classes) |
| `cosi/values.yaml` | `k8s-manager/scripts/vast/templates/cosi/values.yaml` | VIP pool, S3 policy, COSI path, S3 scheme | [9.2](#92-classes) |
| `csi/namespace.yaml`, `csi/pvc.yaml`, `csi/pod.yaml` | same folder | Names and size, if you like | Not used by this guide: starting points for your own applications, once [9](#9-connect-the-drivers-to-vast) is done |
| `cosi/namespace.yaml`, `cosi/bucketclaim.yaml`, `cosi/bucketaccess.yaml` | same folder | Names, if you like | Not used by this guide: starting points for your own applications, once [9](#9-connect-the-drivers-to-vast) is done |
| `kmm/cert-manager.yaml` | Downloaded in [8.5.2](#852-cert-manager) | Nothing | [8.5.2](#852-cert-manager) |
| `kmm/kmm-v2.7.0.yaml` | `k8s-manager/scripts/kmm/kmm-v2.7.0.yaml` | Nothing: KMM with its images pinned | [8.5.3](#853-the-kmm-operator) |
| `kmm/registry.yaml` | `k8s-manager/scripts/kmm/vastnfs/registry.yaml` | Registry image and port | [8.5.4](#854-the-registry) |
| `kmm/registries.yaml` | Written by the commands below | Control-plane IP and port | [8.5.5](#855-let-the-workers-pull-from-it), on each worker |
| `kmm/dockerfile.yaml` | `k8s-manager/scripts/kmm/vastnfs/dockerfile.yaml` | Nothing: how KMM builds the VAST NFS client | [8.5.6](#856-the-build-instructions-and-the-module) |
| `kmm/module.yaml` | `k8s-manager/scripts/kmm/vastnfs/module.yaml` | Image address and VAST NFS version | [8.5.6](#856-the-build-instructions-and-the-module) |

The demo pod of [section 10](#10-create-a-pod-with-a-vast-volume-and-bucket) has its own YAML in that section:
it needs no site values.

**[computer]** In the project folder, write the settings file, then change every value in it to yours:

```bash
cat > my-site.env <<'EOF'
TENANT=my-tenant
VIP_POOL=my-pool
NFS_POLICY=my-nfs-policy
S3_POLICY=my-s3-policy
CSI_PATH=/k8s-demo
COSI_PATH=/k8s-demo-cosi
S3_SCHEME=https
# Only with the VAST NFS client (8.5). Leave VIP_RANGES empty for the Linux NFS client.
VIP_RANGES=
CONTROL_PLANE_IP=192.0.2.11
REGISTRY_PORT=30500
VASTNFS_VERSION=4.5.10.hf2
EOF
```

Generate the files:

```bash
set -a; . ./my-site.env; set +a
T=k8s-manager/scripts/vast/templates; K=k8s-manager/scripts/kmm; OUT=my-yaml
if [ -n "$VIP_RANGES" ]; then
  MO="[\"nconnect=8\", \"noatime\", \"nodiratime\", \"rsize=1048576\", \"wsize=1048576\", \"tcp\", \"vers=3\", \"remoteports=$VIP_RANGES\"]"
else MO="[]"; fi
fill(){ sed -e "s|__TENANT__|$TENANT|g" -e "s|__VIP_POOL__|$VIP_POOL|g" \
  -e "s|__NFS_POLICY__|$NFS_POLICY|g" -e "s|__S3_POLICY__|$S3_POLICY|g" \
  -e "s|__PATH__/csi|$CSI_PATH/csi|g" -e "s|__PATH__/cosi|$COSI_PATH/cosi|g" \
  -e "s|__S3_SCHEME__|$S3_SCHEME|g" -e "s|__NFS_MOUNT_OPTIONS__|$MO|g" \
  -e "s|__REGISTRY_IMAGE__|docker.io/library/registry:3.1.2|g" -e "s|__PORT__|$REGISTRY_PORT|g" \
  -e "s|__VASTNFS_VERSION__|$VASTNFS_VERSION|g" \
  -e "s|__IMAGE__|$CONTROL_PLANE_IP:$REGISTRY_PORT/vast-kmm/vastnfs:\${KERNEL_FULL_VERSION}-vastnfs-$VASTNFS_VERSION|g" "$1"; }
mkdir -p $OUT/csi $OUT/cosi $OUT/kmm
for f in $T/csi/*.yaml; do fill "$f" > $OUT/csi/${f##*/}; done
for f in $T/cosi/*.yaml; do fill "$f" > $OUT/cosi/${f##*/}; done
for f in registry module dockerfile; do fill $K/vastnfs/$f.yaml > $OUT/kmm/$f.yaml; done
cp vast/cosi-v0.2.2.yaml $OUT/; cp $K/kmm-v2.7.0.yaml $OUT/kmm/
printf 'mirrors:\n  "%s:%s":\n    endpoint:\n      - "http://%s:%s"\n' \
  "$CONTROL_PLANE_IP" "$REGISTRY_PORT" "$CONTROL_PLANE_IP" "$REGISTRY_PORT" > $OUT/kmm/registries.yaml
grep -rn '__[A-Z_]*__' $OUT && echo "PLACEHOLDERS LEFT: check my-site.env" || echo "my-yaml is ready"
find $OUT -type f | sort
```

`${KERNEL_FULL_VERSION}` stays in `kmm/module.yaml` as it is: KMM fills it in for each node's kernel.

Then read the two files that matter most, and check each value against VAST:

```bash
cat my-yaml/csi/values.yaml my-yaml/cosi/values.yaml
```

The `storageClasses` and `bucketClasses` in them **cannot be changed after they are created** without
reinstalling the driver. Only `mountOptions` can be changed later.

---

## 1. Prepare the VMs

### 1.1 Check that each node is clean

**[all nodes]** The RKE2 uninstaller deletes these paths completely later, so **stop if this prints
anything**:

```bash
for p in /etc/rancher /var/lib/rancher /var/lib/kubelet /etc/cni /opt/cni /opt/rke2 /var/lib/cni \
  /var/log/pods /var/log/containers /var/log/calico /var/lib/calico /run/k3s /run/flannel /run/calico \
  /usr/local/bin/rke2 /usr/local/bin/rke2-killall.sh /usr/local/bin/rke2-uninstall.sh \
  /usr/local/share/rke2 /usr/bin/rke2 /usr/share/rke2 /etc/NetworkManager/conf.d/rke2-demo.conf /var/lib/rke2-demo; do
  [ -e "$p" ] && echo "FOUND $p"; done
ss -ltn | grep -E ':(6443|9345|10250|2379|2380) '        # must print nothing
for s in kubelet k3s fapolicyd nm-cloud-setup.service nm-cloud-setup.timer; do systemctl is-active --quiet $s && echo "RUNNING $s"; done
```

### 1.2 Check the basics

**[all nodes]**

```bash
. /etc/os-release; echo "$PRETTY_NAME $(uname -m)"
nproc                                                      # 2 or more
awk '/MemTotal/{print int($2/1024)" MB"}' /proc/meminfo     # about 4000 or more
df -Pm /var/lib | awk 'NR==2{print $4" MB free"}'          # 15000 or more
ip -o -4 addr | grep 192.0.2.11                            # this node's own IP must be on it
timedatectl | grep -i synchronized                         # should say yes
ip -4 route | grep -E '10\.4[23]\.'                        # must print nothing (no overlap)
for u in https://index.docker.io/v2/ https://registry.k8s.io/v2/ https://github.com; do
  curl -s -m 8 -o /dev/null -w "%{http_code} $u\n" $u; done # any HTTP code means reachable
```

### 1.3 NFS client and SELinux

**[all nodes]** The VAST CSI driver mounts volumes with NFS.

```bash
# Ubuntu
command -v mount.nfs || apt-get install -y nfs-common
# Rocky
command -v mount.nfs || dnf install -y nfs-utils
```

On Rocky (SELinux enforcing), pods may only use NFS volumes with `virt_use_nfs` on:

```bash
getenforce
getsebool virt_use_nfs                 # note the current value for clean-up
setsebool -P virt_use_nfs 1            # only if it was off
```

### 1.4 Docker, containerd, firewalls

RKE2 brings its own containerd. A running Docker or containerd, or an active firewall, conflicts with it.

**[all nodes]** Look first:

```bash
systemctl is-active docker containerd firewalld ufw
docker ps 2>/dev/null
for id in $(docker ps -q 2>/dev/null); do docker inspect -f '{{.Name}} rm={{.HostConfig.AutoRemove}}' $id; done
docker info --format 'swarm={{.Swarm.LocalNodeState}}' 2>/dev/null
```

Do not continue if you need those containers, if one was started with `--rm` (stopping deletes it), or if the
node is in a Swarm. The baseline in 2.1 records what runs, and section 2.1 shows how to stop it.

| Firewall | What to do |
|---|---|
| firewalld (Rocky) | It conflicts with RKE2's network. Turn it off in 2.1 and back on in clean-up |
| ufw (Ubuntu) | Open the ports in section 0 (`ufw allow 6443/tcp` and so on), or disable it yourself |

---

## 2. Install RKE2

Version used: **RKE2 v1.35.10+rke2r1**.

### 2.1 Save a baseline

**[all nodes]** This records the state before install, for clean-up.

```bash
mkdir -m 700 /var/lib/rke2-demo && cd /var/lib/rke2-demo
iptables-save > iptables 2>/dev/null; ip6tables-save > ip6tables 2>/dev/null
ip -o link | awk -F': ' '{print $2}' | sort > links
ip -4 route > routes
lsmod | awk 'NR>1{print $1}' | sort > modules
for s in net.ipv4.ip_forward net.ipv6.conf.all.forwarding net.ipv4.conf.all.forwarding \
  net.bridge.bridge-nf-call-iptables net.bridge.bridge-nf-call-ip6tables vm.overcommit_memory \
  vm.panic_on_oom kernel.panic kernel.panic_on_oops kernel.keys.root_maxkeys kernel.keys.root_maxbytes \
  net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_tcp_timeout_established \
  net.netfilter.nf_conntrack_tcp_timeout_close_wait; do
  v=$(sysctl -n $s 2>/dev/null) && echo "$s=$v"; done > sysctl
```

Ubuntu only:

```bash
cd /var/lib/rke2-demo
dpkg-query -W -f='${Package} ${Version}\n' | sort > packages
for d in /usr/local/lib/systemd/system /usr/local/lib/systemd /usr/local/lib /usr/local/share /usr/local/bin; do
  [ -d $d ] && echo $d; done > dirs
```

Rocky only:

```bash
cd /var/lib/rke2-demo
rpm -qa --qf '%{NAME} %{EPOCHNUM}:%{VERSION}-%{RELEASE} %{ARCH}\n' | LC_ALL=C sort > packages
semodule -lfull | LC_ALL=C sort > semodules
getsebool -a | LC_ALL=C sort > sebools
echo "$(systemctl is-enabled firewalld) $(systemctl is-active firewalld)" > firewalld
for d in /usr/local/lib/systemd/system /usr/local/lib/systemd /usr/local/lib /usr/local/share /usr/local/bin \
  /etc/fapolicyd/rules.d /etc/fapolicyd /usr/share/containers /usr/share/udica/templates /usr/share/udica \
  /usr/share/selinux/devel/include/contrib /usr/share/selinux/devel/include /usr/share/selinux/devel; do
  [ -d $d ] && echo $d; done > dirs
```

If Docker or containerd runs, record it, then stop it:

```bash
cd /var/lib/rke2-demo
docker ps -q --no-trunc > docker.running
for u in containerd.service docker.socket docker.service; do
  echo "$u $(systemctl is-enabled $u) $(systemctl is-active $u)"; done | tee docker.units
[ -s docker.running ] && docker stop $(cat docker.running)
systemctl stop docker.socket docker.service containerd.service
systemctl disable docker.socket docker.service containerd.service
```

### 2.2 Prepare the installer

**Ubuntu [all nodes]:** the official install script, checked against its checksum.

```bash
cd /var/lib/rke2-demo
curl -fsSL https://raw.githubusercontent.com/rancher/rke2/v1.35.10%2Brke2r1/install.sh -o install.sh
echo "2d24db2184dd6b1a5e281fa45cc9a8234c889394721746f89b5fe953fdaaf40a  install.sh" | sha256sum -c
```

**Rocky 9.5 [all nodes]:** do **not** use the install script. It uses the live Rocky repositories, which have
moved past 9.5, and would upgrade existing packages such as OpenSSL and RPM. Use the 9.5 vault instead, so
packages are only added:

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
# firewalld conflicts with RKE2's network. Only if it is active:
systemctl disable --now firewalld
# Keep NetworkManager away from the CNI interfaces
printf '[keyfile]\nunmanaged-devices+=interface-name:cali*;interface-name:flannel*;interface-name:tunl*;interface-name:vxlan.calico\n' \
  > /etc/NetworkManager/conf.d/rke2-demo.conf
systemctl reload NetworkManager
```

### 2.3 Create a cluster token

**[computer]** One token for all three nodes. Keep it private.

```bash
openssl rand -hex 24
```

### 2.4 Control plane

**[control plane]**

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
```

The taint keeps workloads, including the demo pod, off the control plane.

Ubuntu:

```bash
INSTALL_RKE2_METHOD=tar INSTALL_RKE2_TAR_PREFIX=/usr/local INSTALL_RKE2_TYPE=server \
  INSTALL_RKE2_VERSION=v1.35.10+rke2r1 sh /var/lib/rke2-demo/install.sh
systemctl enable --now rke2-server          # several minutes
```

Rocky (**answer `N` if dnf lists anything under Upgrading, Downgrading or Removing**):

```bash
ROLE=server
cd /var/lib/rke2-demo; D=$PWD
grep -q '^selinux:' /etc/rancher/rke2/config.yaml || echo 'selinux: true' >> /etc/rancher/rke2/config.yaml
dnf --setopt=reposdir=$D/repos --setopt=cachedir=$D/cache --setopt=persistdir=$D/persist --setopt=logdir=$D \
  --setopt=gpgcheck=1 --setopt=install_weak_deps=False install rke2-$ROLE-1.35.10~rke2r1
LC_ALL=C comm -13 packages <(rpm -qa --qf '%{NAME} %{EPOCHNUM}:%{VERSION}-%{RELEASE} %{ARCH}\n' | LC_ALL=C sort) | tee added
LC_ALL=C comm -13 semodules <(semodule -lfull | LC_ALL=C sort) | tee semadded
LC_ALL=C comm -23 sebools <(getsebool -a | LC_ALL=C sort) | tee sebools.restore
systemctl enable --now rke2-$ROLE
```

Watch it start: `journalctl -u rke2-server -f` (Ctrl-C to stop watching).

### 2.5 Workers, one at a time

**[workers]** On worker-2 use `node-name: worker-2` and `node-ip: 192.0.2.13`.

```bash
mkdir -p /etc/rancher/rke2
(umask 077; cat > /etc/rancher/rke2/config.yaml <<'EOF'
token: REPLACE_WITH_TOKEN
node-name: worker-1
node-ip: 192.0.2.12
server: https://192.0.2.11:9345
EOF
)
```

Ubuntu:

```bash
INSTALL_RKE2_METHOD=tar INSTALL_RKE2_TAR_PREFIX=/usr/local INSTALL_RKE2_TYPE=agent \
  INSTALL_RKE2_VERSION=v1.35.10+rke2r1 sh /var/lib/rke2-demo/install.sh
systemctl enable --now rke2-agent
```

Rocky: run the Rocky block of 2.4 with `ROLE=agent`.

### 2.6 Check the cluster

**[control plane]**

```bash
export KUBECONFIG=/etc/rancher/rke2/rke2.yaml PATH=$PATH:/var/lib/rancher/rke2/bin
export KUBECACHEDIR=/var/lib/rke2-demo/kubecache     # otherwise kubectl leaves /root/.kube behind
kubectl get nodes -o wide                           # 3 nodes, all Ready
kubectl -n kube-system rollout status deploy --timeout=300s
kubectl get pods -A                                 # all Running or Completed
```

RKE2 starts with the VMs. After a reboot, the API needs 1 to 3 minutes before it answers.

---

## 3. kubectl on your computer

**[computer]**

```bash
mkdir -p ~/k8s-demo && chmod 700 ~/k8s-demo
ssh k8sadmin@192.0.2.11 sudo cat /etc/rancher/rke2/rke2.yaml \
  | sed 's#https://127.0.0.1:6443#https://192.0.2.11:6443#' > ~/k8s-demo/kubeconfig
chmod 600 ~/k8s-demo/kubeconfig
export KUBECONFIG=~/k8s-demo/kubeconfig
kubectl get nodes
```

This file gives full admin access to the cluster: keep it private. All `kubectl` commands below run with
this `KUBECONFIG`, on your computer or on the control plane.

---

## 4. Prepare VAST

**VAST terms used below**

| Term | Means |
|---|---|
| VMS | VAST Management Service: the web UI and REST API that manage the VAST cluster |
| Tenant | An isolated part of the VAST cluster, with its own views, users and settings |
| Tenant Admin vs Cluster Admin | A Tenant Admin manages one tenant only. A Cluster Admin manages the whole cluster and every tenant |
| VIP pool | A set of virtual IPs that clients connect to. The **Protocols** role means it serves NFS and S3 data |
| View | A path on VAST exposed to clients over NFS, S3 or SMB |
| View policy | The access rules of a view: which hosts, which protocols, root squash and so on |
| Security flavor | The permission model of a view policy (for example NFS). **S3 native** is the flavor for S3 buckets |
| Realm | A group of permissions in a role. **Logical** covers views, quotas and policies. **Security** covers users and tokens |
| Trash folder access | A cluster setting that lets clients delete folders fast by moving them to a trash folder |
| Element Store | The VAST file and object namespace, and the VMS UI menu for views, policies and quotas |

**Who does this**

| Step | Done by |
|---|---|
| Tenant, VIP pool, view policies, Trash folder setting (4.1), role and manager (4.3) | A VAST **Cluster Admin** |
| API token (4.4) | The **Tenant Admin** (or a Cluster Admin) |

### 4.1 Objects in the tenant

**[VMS UI]**, as a Cluster Admin. All in the same tenant (`my-tenant`):

| Object | Where | Settings |
|---|---|---|
| VIP pool `my-pool` | Network Access > Virtual IP Pools | Tenant `my-tenant`, role Protocols, IPs reachable from all three nodes |
| View policy `my-nfs-policy` | Element Store > View Policies | Tenant `my-tenant`, NFS allowed for the node IPs, a security flavor that suits NFS (for example NFS) |
| View policy `my-s3-policy` | Element Store > View Policies | Tenant `my-tenant`, S3 native flavor |
| Trash folder access | Settings > Cluster > General | **On**. Needed by COSI, and by CSI to delete volumes |

The NFS view policy must allow the **worker node IPs** in its host-based access rules, or mounts fail. For the
demo, **root squash must be off** in it, or the pod cannot write `/data` as root (see 14.2, "permission denied
writing `/data`").

### 4.2 Paths

| Path | Rule |
|---|---|
| CSI `/k8s-demo` | Volumes are created under `/k8s-demo/csi` |
| COSI `/k8s-demo-cosi` | Buckets are created under `/k8s-demo-cosi/cosi`. **It must not be an S3 view or inside one**, such as a tenant's default view with S3 turned on: VAST then refuses the bucket with HTTP 400 |

The drivers create the folders under these paths. Data is only ever created under them.

### 4.3 Role and Tenant Admin

**[VMS UI]**

1. **Administrators > Roles > Create Role**: for tenant `my-tenant`, with **Create, View, Edit and Delete** on
   the **Logical** realm. **Do not use the built-in `csi` role.**
2. **Administrators > Managers > Create Manager**: user type **Tenant Admin**, tenant `my-tenant`, with that
   role. Call it, for example, `k8s-admin`.

**The drivers need a Tenant Admin, not a Cluster Admin**, for any tenant other than `default`. With a Cluster
Admin token, CSI may still work, but COSI creates the bucket owner in the wrong place and every bucket fails
with `404 ... user ... was not found`.

### 4.4 API token for the Tenant Admin

Creating a token needs **Create** on the **Security** realm. Either add it to the role, or let a Cluster
Admin create it.

**Option A [computer]**, as the Tenant Admin, with vastpy:

```bash
python3 -m venv ~/.vastpy && ~/.vastpy/bin/pip install vastpy
read -rsp 'Tenant Admin password: ' TA_PASS; echo       # bash; in zsh: read -rs "TA_PASS?Tenant Admin password: "; echo
~/.vastpy/bin/vastpy-cli --address vms.example.com --user k8s-admin \
  --password "$TA_PASS" --tenant-name my-tenant \
  post apitokens owner=k8s-admin name=k8s-drivers
unset TA_PASS
```

Give `--address` as a bare host name, without `https://`.

`--password` puts the password on the command line, so other users of the same machine can see it in the
process list while vastpy runs. Run this on a single-user computer, or use Option B.

vastpy prints the token once. Copy it into a password manager, not into a file.

**Option B**, a Cluster Admin in the VAST CLI (`vcli`). `vcli` runs on VAST itself: SSH to a CNode or to the VMS
management address as the VAST admin user, then run `vcli`:

```
vcli: admin> apitoken create --owner k8s-admin --name k8s-drivers
```

The token is shown **once**. Treat it like a password: do not put it in a file, a chat or a ticket. Below,
it is entered at a hidden prompt into the variable `VMS_TOKEN`.

### 4.5 Check the VAST settings from your computer

**[computer]** Read-only. The token goes to curl on its input, so it does not show in the process list.

**If VMS has a self-signed or internal-CA certificate**, the first curl fails with a certificate error. Get the
CA certificate from the VAST admin, save it (for example `~/k8s-demo/vms-ca.pem`), and add
`--cacert ~/k8s-demo/vms-ca.pem` to the `curl` inside the `vms()` function below. The drivers need the same CA:
see the `ssl_cert` key in [9.1](#91-secrets-with-the-token).

```bash
read -rsp 'VMS API token: ' VMS_TOKEN; echo              # bash; in zsh: read -rs "VMS_TOKEN?VMS API token: "; echo
vms(){ printf 'header = "Authorization: Api-Token %s"\n' "$VMS_TOKEN" |
  curl -sS -K - -G "https://vms.example.com/api/v8/$1/" --data-urlencode page_size=1000; }
# with an internal CA: curl -sS --cacert ~/k8s-demo/vms-ca.pem -K - -G ...

vms vippools | python3 -c 'import sys,json; d=json.load(sys.stdin); d=d.get("results",d) if isinstance(d,dict) else d
for p in d: print(p.get("tenant_name"), p["name"], p.get("ip_ranges"))'
vms viewpolicies | python3 -c 'import sys,json; d=json.load(sys.stdin); d=d.get("results",d) if isinstance(d,dict) else d
for p in d: print(p.get("tenant_name"), p["name"], p.get("flavor"))'
```

The `vms` function is used again in sections 5 and 12: run those in the same terminal.

Check:

- `my-pool`, `my-nfs-policy` and `my-s3-policy` are listed with tenant `my-tenant`
- **No other tenant appears.** If others do, the token belongs to a Cluster Admin: go back to 4.3

Check that the COSI path is not inside an S3 view. This must print nothing:

```bash
vms views | python3 -c 'import sys,json; d=json.load(sys.stdin); d=d.get("results",d) if isinstance(d,dict) else d
base="/k8s-demo-cosi/cosi"
for v in d:
    p=(v.get("path") or "").rstrip("/") or "/"
    s3=v.get("bucket") or any(str(x).upper() in ("S3","ENDPOINT") for x in v.get("protocols") or [])
    if s3 and (p=="/" or base==p or base.startswith(p+"/")): print("INSIDE S3 VIEW:", v["path"])'
```

---

## 5. Check the network from the nodes to VAST

**[computer]** Get the VIPs of the pool:

```bash
vms vippools | python3 -c 'import sys,json; d=json.load(sys.stdin); d=d.get("results",d) if isinstance(d,dict) else d
for p in d:
    if p["name"]=="my-pool":
        r=p.get("ip_ranges") or []
        print(r)
        print("VIP_RANGES=" + "~".join(str(x[0])+"-"+str(x[-1]) for x in r))'
```

The first line is the list from VMS: `[start, end]` pairs. The second line is the same ranges as `A-B~C-D`.
Put this in `VIP_RANGES` ([section 0](#prepare-your-yaml-files)) if you install the VAST NFS client.

**[all nodes]** Put the VIPs in `VIPS` and test every port:

```bash
VIPS="172.16.0.10 172.16.0.11"          # your pool's VIPs
t(){ timeout 5 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null && echo "ok   $1:$2" || echo "FAIL $1:$2"; }
getent ahostsv4 vms.example.com | head -1       # DNS must answer
t vms.example.com 443
for v in $VIPS; do t $v 2049; t $v 111; t $v 443; done
```

All lines must say `ok`. 2049 and 111 are NFS (CSI), and 443 is S3 (COSI; 80 if you use `http`).

---

## 6. Install Helm

**[control plane]** Helm 3.22.1, checked against its checksum.

```bash
ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/'); cd /tmp
curl -fsSLO https://get.helm.sh/helm-v3.22.1-linux-$ARCH.tar.gz
# amd64:
echo "896cf63684a42a723d61c980369d6e588330927deb13676ca0d85006dd6da0ea  helm-v3.22.1-linux-amd64.tar.gz" | sha256sum -c
# arm64:
# echo "4c29e286b279d170fa048ddfc3e4e83dcd069ca9c52102766ba672d7149e694d  helm-v3.22.1-linux-arm64.tar.gz" | sha256sum -c
tar xzf helm-v3.22.1-linux-$ARCH.tar.gz linux-$ARCH/helm
install -m 755 linux-$ARCH/helm /usr/local/bin/helm && rm -rf linux-$ARCH helm-v3.22.1-linux-$ARCH.tar.gz
helm version --short
```

Helm uses `KUBECONFIG` from 2.6.

---

## 7. Install the COSI controller

COSI (Container Object Storage Interface) is not part of Kubernetes: it needs its CRDs and a controller,
v0.2.2 (API `objectstorage.k8s.io/v1alpha1`). This project has the manifest in
[vast/cosi-v0.2.2.yaml](vast/cosi-v0.2.2.yaml): the upstream release of
`kubernetes-sigs/container-object-storage-interface` v0.2.2, with the released controller image
`registry.k8s.io/sig-storage/objectstorage-controller:v0.2.2`.

**[computer]** From the project folder. Check first that no COSI is installed:

```bash
kubectl get crd buckets.objectstorage.k8s.io      # must say NotFound
kubectl create -f my-yaml/cosi-v0.2.2.yaml        # prepared in section 0, the same as vast/cosi-v0.2.2.yaml
kubectl -n container-object-storage-system rollout status deploy/container-object-storage-controller --timeout=300s
kubectl get crd | grep objectstorage              # 5 CRDs
```

---

## 8. Install the VAST CSI and COSI drivers

Version **2.7.4** of both charts. Installing them does **not** contact VAST yet.

### 8.1 Download and check the charts

**[control plane]**

```bash
mkdir -p -m 700 /root/vast && cd /root/vast
curl -fsSLO https://github.com/vast-data/vast-csi/releases/download/helm-vastcsi-2.7.4/vastcsi-2.7.4.tgz
curl -fsSLO https://github.com/vast-data/vast-csi/releases/download/helm-vastcosi-2.7.4/vastcosi-2.7.4.tgz
sha256sum -c <<'EOF'
aa334cf78e9fd4a3eb174a448776031fe8ce700f8593ce7e235896baf3136d0a  vastcsi-2.7.4.tgz
16d217addd8ce284b95b2d44478f35ea6f9015a4205e1e0056ebe3ff2d435af5  vastcosi-2.7.4.tgz
EOF
```

### 8.2 Namespaces

```bash
kubectl create namespace vast-csi
kubectl create namespace vast-cosi
```

### 8.3 Install with base settings

The classes come in step 9, once the drivers can reach VAST.

```bash
cd /root/vast
printf 'verifySsl: true\nnode:\n  propagateHostMountOptions: false\n' > csi-values.yaml
printf 'verifySsl: true\n' > cosi-values.yaml
helm upgrade --install vastcsi vastcsi-2.7.4.tgz -n vast-csi -f csi-values.yaml --atomic --timeout 10m
helm upgrade --install vastcosi vastcosi-2.7.4.tgz -n vast-cosi -f cosi-values.yaml --atomic --timeout 10m
```

### 8.4 Check

```bash
helm list -A
kubectl get pods -n vast-csi -o wide       # one controller, and a node pod on each worker
kubectl get pods -n vast-cosi
kubectl get csidriver csi.vastdata.com
```

Every pod must be `Running`, with READY showing all containers (for example `3/3`). That includes the COSI
provisioner pod (`cosi-vast-provisioner-...`) in `vast-cosi`.

The node pods run on the two workers only, because the control plane is tainted.

### 8.5 Optional: the VAST NFS multipath client (KMM)

Skip this to use the Linux NFS client. With it, each volume uses several connections (`nconnect=8`) spread
over every VIP of the pool (`remoteports=`), instead of one connection to one VIP.

The VAST NFS client is a set of kernel modules that replace the in-tree NFS modules (`sunrpc`, `nfs`,
`nfsv3`, `nfsv4`, ...). **Kernel Module Management (KMM)** builds them for the workers' exact kernel inside
the cluster and loads them on each worker. This follows VAST's older KMM package for OpenShift,
[vast-data/openshift-vastnfs-kmm-operator](https://github.com/vast-data/openshift-vastnfs-kmm-operator),
adapted for RKE2. VAST has since merged it into
[vast-data/vastnfs-kmm-operator](https://github.com/vast-data/vastnfs-kmm-operator), which
[vast-k8s-kit/](vast-k8s-kit/MANUAL.md) uses for OpenShift and other Kubernetes
(docs: [VAST NFS Client Install / Upgrade Using KMM on OpenShift](https://docs.vastdata.com/develop/docs/vast-nfs-client-install-upgrade-using-kmm-on-openshift)).
On RKE2, these things differ from OpenShift:

| OpenShift | RKE2 here |
|---|---|
| KMM and NFD from OperatorHub | KMM v2.7.0 from `kubectl`, plus cert-manager, which it needs. NFD is not needed |
| The image is built from the Driver Toolkit (`DTK_AUTO`) | Built from Rocky Linux 9, with the node's exact kernel packages from the Rocky Linux archive, checked against Rocky's signing key |
| OpenShift builds the image | KMM builds it with kaniko, which does not export `PATH`; the Dockerfile sets it, because VAST's `download.sh` and `build.sh` need it |
| OpenShift's internal registry | A small registry on the control plane, reached on node port 30500 |
| SecurityContextConstraints for the service account | Not needed: namespace `vast-kmm` allows privileged pods |

The files are in this project, in `k8s-manager/scripts/kmm/`: `kmm-v2.7.0.yaml` (KMM with pinned images),
and `vastnfs/` (the Module, the Dockerfile and the registry). `vastnfs/README.md` lists each change from VAST's
files. `kmm.sh` in that folder does all of 8.5 and 13.4; the steps below are what it runs. The steps apply
the copies with your values in `my-yaml/kmm/` ([section 0](#prepare-your-yaml-files)).

**When:** after 8.4 and **before 9.2**, so that 9.2 can create the storage class with the multipath options.
If 9.2 is already done, change the class afterwards (see 9.2). **Nothing may use an NFS volume on the workers**
while the modules are swapped: delete pods with VAST volumes first.

The example control plane is `192.0.2.11`. Run the **[computer]** blocks from the project folder.

#### 8.5.1 Check the workers

**Rocky Linux 9 / RHEL 9 workers only.** The build refuses other kernels.

KMM builds one image per kernel. Run the same kernel on all workers, so it builds once.

**[workers]** A Rocky Linux / RHEL 9 kernel, the same on both, no Secure Boot, no NFS mounts:

```bash
uname -r                              # for example 5.14.0-503.14.1.el9_5.x86_64
[ -d /sys/firmware/efi ] && mokutil --sb-state || echo "BIOS boot: no Secure Boot"
findmnt -t nfs,nfs4                   # must print nothing
df -h /var/lib/rancher                # about 5 GB free for the build
```

With Secure Boot on, the modules must be signed: see VAST's `k8s/overlays/secure-boot`. That is not covered here.

The nodes download from `dl.rockylinux.org`, `vast-nfs.s3.amazonaws.com`, Docker Hub, `gcr.io` and `quay.io`.

#### 8.5.2 cert-manager

**[computer]** First check whether the cluster already has cert-manager:

```bash
kubectl get crd certificates.cert-manager.io       # NotFound: install it below
```

If the CRD is listed, cert-manager is already there: **do not apply our copy**. Run only `cd my-yaml/kmm` (the
KMM steps below run there), then the webhook wait loop below, then 8.5.3. Note that you did not install it, so that 13.4 leaves it in place.

**[computer]** Download it into `my-yaml/kmm`, check it, and apply it. `--server-side` also completes an earlier run that stopped halfway:

```bash
cd my-yaml/kmm                        # prepared in section 0; the KMM steps below run here
curl -fsSLO https://github.com/cert-manager/cert-manager/releases/download/v1.21.3/cert-manager.yaml
echo "c04a51295adda2b1a775146751f973e787190778c7f35180861d9678876e5c74  cert-manager.yaml" | shasum -a 256 -c
kubectl apply --server-side -f cert-manager.yaml
kubectl -n cert-manager wait --for=condition=Available deploy --all --timeout=300s
```

**Wait for its webhook.** cert-manager's pods are ready a little before its webhook has a trusted certificate.
Creating KMM in that window fails with `x509: certificate signed by unknown authority`. This loop test-creates
an Issuer (`--dry-run=server`, nothing is created) until the webhook accepts it:

```bash
for i in $(seq 1 36); do
  kubectl create --dry-run=server -f - >/dev/null 2>&1 <<'EOF' && { echo "webhook ready"; break; }
apiVersion: cert-manager.io/v1
kind: Issuer
metadata:
  name: probe
  namespace: cert-manager
spec:
  selfSigned: {}
EOF
  echo "waiting for cert-manager's webhook"; sleep 5
done
```

#### 8.5.3 The KMM operator

**[computer]** First check whether the cluster already has KMM:

```bash
kubectl get crd modules.kmm.sigs.x-k8s.io          # NotFound: install it below
```

If the CRD is listed, KMM is already there: **do not apply our copy**. Skip to 8.5.4, and note that you did
not install it, so that 13.4 leaves it in place. Otherwise, install it:

```bash
kubectl apply --server-side -f kmm-v2.7.0.yaml
kubectl -n kmm-operator-system wait --for=condition=Available deploy --all --timeout=300s
```

A warning about `node-role.kubernetes.io/master` is harmless. If this fails with the x509 error, the webhook was
not ready yet: run the loop of 8.5.2 again, then this block again.

#### 8.5.4 The registry

**[control plane]** The registry's folder:

```bash
mkdir -p /var/lib/vast-kmm/registry
chcon -R -t container_file_t /var/lib/vast-kmm/registry      # SELinux enforcing only
```

**[computer]**

```bash
kubectl create namespace vast-kmm
kubectl label namespace vast-kmm pod-security.kubernetes.io/enforce=privileged
kubectl apply -f registry.yaml               # your registry port is in it
kubectl -n vast-kmm rollout status deploy/vastnfs-registry
curl -s http://192.0.2.11:30500/v2/ && echo registry answers
```

In the `curl`, use your control-plane IP and `REGISTRY_PORT` (section 0) in place of `192.0.2.11:30500`.

`registry.yaml` pins the registry to the control plane with `nodeSelector: kubernetes.io/hostname: control-plane`.
`control-plane` is the control-plane node's name and must match `kubectl get nodes`. If yours differs, edit
`my-yaml/kmm/registry.yaml` before you apply it, or the registry pod stays Pending.

#### 8.5.5 Let the workers pull from it

containerd pulls from that registry over plain HTTP. **[computer]** Copy the prepared file to each worker:

```bash
for w in 192.0.2.12 192.0.2.13; do scp registries.yaml k8sadmin@$w:/tmp/registries.yaml; done
```

**[workers]** One worker at a time:

```bash
install -m 600 /tmp/registries.yaml /etc/rancher/rke2/registries.yaml && rm /tmp/registries.yaml
cat /etc/rancher/rke2/registries.yaml                 # your control-plane IP and port
systemctl restart rke2-agent
curl -s -o /dev/null -w '%{http_code}\n' http://192.0.2.11:30500/v2/     # 200
```

In the `curl`, use your control-plane IP and `REGISTRY_PORT`.

**[computer]** Before the next worker: `kubectl wait --for=condition=Ready node/worker-1 --timeout=180s`.
Use your node names (`kubectl get nodes`).

#### 8.5.6 The build instructions and the Module

**[computer]** `module.yaml` has your VAST NFS version and image address from section 0. Its
`${KERNEL_FULL_VERSION}` stays as it is: KMM fills it in.

```bash
grep -n 'containerImage' module.yaml      # your control-plane IP, port and VAST NFS version
kubectl apply -f dockerfile.yaml
kubectl apply -f module.yaml
cd -                                      # back to the project folder
```

If the Module is refused because KMM's webhook is not ready yet, wait 10 seconds and apply it again. It only
applies to nodes with the label `vast-demo/vastnfs=true`, so nothing happens yet.

#### 8.5.7 Free the in-tree NFS modules

**In production**, cordon and drain each worker before you swap its modules, and uncordon it after 8.5.9.
Every NFS user on the node is affected, not only VAST volumes. **[computer]**, with your node name:

```bash
kubectl drain NODE --ignore-daemonsets --delete-emptydir-data     # before 8.5.7 on that node
kubectl uncordon NODE                                             # after 8.5.9 on that node
```

**[workers]** As in VAST's `graceful_unload.sh`. KMM removes `rpcrdma` and `sunrpc` itself, so those two must be
loaded and otherwise unused:

```bash
for s in gssproxy rpc-gssd rpc-svcgssd nfs-idmapd rpc-statd nfs-blkmap; do
  systemctl is-active --quiet $s && systemctl stop $s && echo $s >> /root/nfs-stopped; done
for p in /var/lib/nfs/rpc_pipefs /run/rpc_pipefs; do grep -q " $p rpc_pipefs " /proc/mounts && umount $p; done
for m in nfsv4 nfsv3 nfs nfsd rpcsec_gss_krb5 auth_rpcgss nfs_acl lockd nfs_ssc compat_nfs_ssc; do
  [ -d /sys/module/$m ] && rmmod $m; done
modprobe sunrpc; modprobe rpcrdma
cat /sys/module/sunrpc/refcnt                     # 1: only rpcrdma uses it
```

#### 8.5.8 Build and load

**[computer]** Label the workers. KMM builds the image once per kernel (about 5 minutes on these VMs, up to 30),
pushes it to the registry, and starts a worker pod on each node that loads it. Use your node names
(`kubectl get nodes`):

```bash
kubectl label node worker-1 worker-2 vast-demo/vastnfs=true
kubectl -n vast-kmm get pods -w                   # vastnfs-build-..., then a worker pod per node; Ctrl-C when done
kubectl get nodes -L kmm.node.kubernetes.io/vast-kmm.vastnfs.ready
```

It is loaded when both workers have the label `kmm.node.kubernetes.io/vast-kmm.vastnfs.ready`.

**If the build pod fails**, read its log, fix the cause, and delete the pod. KMM keeps a failed build pod and does
not build again until it is gone:

```bash
kubectl -n vast-kmm logs $(kubectl -n vast-kmm get pods -o name | grep -- -build-) | tail -40
kubectl -n vast-kmm delete pod --field-selector=status.phase=Failed
```

#### 8.5.9 Check, and start the NFS services again

**[workers]**

```bash
cat /sys/module/sunrpc/parameters/nfs_bundle_version      # for example 4.5.10.hf2
[ -f /root/nfs-stopped ] && systemctl start $(cat /root/nfs-stopped) && rm /root/nfs-stopped
```

Next: 9.2 with the multipath mount options, and 12.5 to see a pod use them.

After a worker reboots, KMM loads the driver again. If its worker pod fails because NFS services hold the in-tree
modules, free them on that worker (8.5.7), then start the services again (8.5.9).
---

## 9. Connect the drivers to VAST

### 9.1 Secrets with the token

**[control plane]** Each driver reads the VMS address and the token from a secret named `vast-mgmt` in its
namespace.

**Do not put a tenant in the secret together with a token.** The token's user decides the tenant, and VMS
can answer HTTP 400 when both are given.

```bash
read -rsp 'VMS API token: ' VMS_TOKEN; echo              # bash; in zsh: read -rs "VMS_TOKEN?VMS API token: "; echo
for ns in vast-csi vast-cosi; do
  printf %s "$VMS_TOKEN" | kubectl -n $ns create secret generic vast-mgmt \
    --from-literal=endpoint=vms.example.com --from-file=token=/dev/stdin
done
unset VMS_TOKEN
```

Piping it with `printf %s` keeps the token off the command line and adds no newline to it. Check that both
secrets have the keys `endpoint` and `token`, without printing them:

```bash
kubectl -n vast-csi get secret vast-mgmt -o jsonpath='{.data}' | python3 -c 'import sys,json;print(list(json.load(sys.stdin)))'
```

If VMS does not have a publicly trusted certificate, add `--from-file=ssl_cert=/path/to/ca.pem` to each.

### 9.2 Classes

**Check every value before running this.** Kubernetes does not allow these classes to be changed later:
changing them means uninstalling the driver and installing it again.

**[computer]** **Check that the snapshot CRDs exist.** The `snapshotClasses:` block in `csi-values.yaml` needs them:

```bash
kubectl get crd volumesnapshotclasses.snapshot.storage.k8s.io
```

RKE2 ships them, so this lists the CRD. If it says `NotFound`, do one of these before the `helm` commands:

- Install the CRDs and the snapshot controller from [kubernetes-csi/external-snapshotter](https://github.com/kubernetes-csi/external-snapshotter)
- Or remove the `snapshotClasses:` block from `my-yaml/csi/values.yaml`. You then have no `vast-snapshot` class

**[computer]** Copy the two values files you prepared in section 0 to the control plane:

```bash
scp my-yaml/csi/values.yaml k8sadmin@192.0.2.11:/tmp/csi-values.yaml
scp my-yaml/cosi/values.yaml k8sadmin@192.0.2.11:/tmp/cosi-values.yaml
```

**[control plane]**

```bash
cd /root/vast
install -m 600 /tmp/csi-values.yaml csi-values.yaml && install -m 600 /tmp/cosi-values.yaml cosi-values.yaml
rm /tmp/csi-values.yaml /tmp/cosi-values.yaml
cat csi-values.yaml cosi-values.yaml          # your pool, policies and paths
helm upgrade --install vastcsi vastcsi-2.7.4.tgz -n vast-csi -f csi-values.yaml --atomic --timeout 10m
helm upgrade --install vastcosi vastcosi-2.7.4.tgz -n vast-cosi -f cosi-values.yaml --atomic --timeout 10m
```

With the example values, the two files read as follows. The lines marked `# yours` are the ones section 0
fills in:

```yaml
# csi-values.yaml
verifySsl: true
node:
  propagateHostMountOptions: false
storageClasses:
  vast-nfs:
    secretName: vast-mgmt
    secretNamespace: vast-csi
    vipPool: "my-pool"                      # yours
    viewPolicy: "my-nfs-policy"             # yours
    storagePath: "/k8s-demo/csi"            # yours: CSI_PATH/csi
    setDefaultStorageClass: false
    mountOptions: []                        # yours: the multipath options when VIP_RANGES is set
snapshotClasses:
  vast-snapshot:
    secretName: vast-mgmt
    secretNamespace: vast-csi
    setDefaultSnapshotClass: false
```

```yaml
# cosi-values.yaml
verifySsl: true
bucketClasses:
  vast-s3:
    secretName: vast-mgmt
    secretNamespace: vast-cosi
    vipPool: "my-pool"                      # yours
    viewPolicy: "my-s3-policy"              # yours
    storagePath: "/k8s-demo-cosi/cosi"      # yours: COSI_PATH/cosi
    scheme: "https"                         # yours
bucketAccessClasses:
  vast-s3-key: {}
```

| Class | Kind | Creates on VAST |
|---|---|---|
| `vast-nfs` | StorageClass | An NFS view with a quota per volume claim, under `/k8s-demo/csi` |
| `vast-snapshot` | VolumeSnapshotClass | A VAST snapshot per volume snapshot |
| `vast-s3` | BucketClass | An S3 bucket view per bucket claim, under `/k8s-demo-cosi/cosi` |
| `vast-s3-key` | BucketAccessClass | S3 keys for a bucket, put in a Kubernetes secret |

**Deleting a volume claim or bucket claim deletes its data on VAST.**

**With the VAST NFS client (8.5)**, `vast-nfs` needs VAST's multipath mount options instead of
`mountOptions: []`, with every VIP of the pool in `remoteports` (ranges `A-B`, joined with `~`). Set
`VIP_RANGES` in `my-site.env` and generate the files again (section 0); the line then reads:

```yaml
    mountOptions: ["nconnect=8", "noatime", "nodiratime", "rsize=1048576", "wsize=1048576", "tcp", "vers=3", "remoteports=172.16.0.10-172.16.0.13"]
```

The in-tree NFS client refuses these options: they work only on nodes that run the VAST NFS client. Use them
when both workers run it. If not every node runs it, give each pod that uses
`vast-nfs` a nodeSelector on the label KMM sets when the client is loaded:

```yaml
      nodeSelector: {kmm.node.kubernetes.io/vast-kmm.vastnfs.ready: ""}
```

Mount options are the one setting of a class that can be changed: generate the files again, copy
`csi/values.yaml` as above, and run the `helm upgrade` for `vastcsi` again. Volumes keep the options they were created with.

### 9.3 Check

```bash
kubectl get storageclass,volumesnapshotclass
kubectl get bucketclass,bucketaccessclass
kubectl get pods -n vast-csi
kubectl get pods -n vast-cosi
```

Good output: the classes `vast-nfs`, `vast-snapshot`, `vast-s3` and `vast-s3-key` are listed, and every pod
is `Running` with all containers ready. `vast-snapshot` is missing if you removed `snapshotClasses:` in 9.2.

To replace the token later: create the new token, replace both secrets
(`kubectl -n vast-csi delete secret vast-mgmt`, then 9.1 again for that namespace), restart the controllers,
test a claim, then revoke the old token in VMS:

```bash
kubectl rollout restart -n vast-csi deploy/csi-vast-controller
kubectl rollout restart -n vast-cosi deploy/cosi-vast-provisioner
```

---

## 10. Create a pod with a VAST volume and bucket

**[computer]** One namespace with:

| Object | Purpose |
|---|---|
| PersistentVolumeClaim `demo-data` | 1 GiB from `vast-nfs`: a VAST view with a quota |
| BucketClaim `demo-bucket` | A bucket from `vast-s3` |
| BucketAccess `demo-bucket-access` | S3 keys for it, in secret `demo-bucket-creds` |
| ConfigMap `demo-tools` | A small S3 helper that reads the keys from that secret |
| Deployment `vast-demo` | One pod: `shell` (busybox) with the volume at `/data`, `s3` (AWS CLI) for the bucket, both with the keys at `/cosi`, and `bench` (elbencho) with the volume at `/data` |

The S3 commands run inside the pod because the VAST S3 VIPs are often reachable from the cluster only.

```bash
cat > vast-demo.yaml <<'EOF'
apiVersion: v1
kind: Namespace
metadata:
  name: k8sm-demo
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: demo-data
  namespace: k8sm-demo
spec:
  accessModes: [ReadWriteMany]
  resources:
    requests:
      storage: 1Gi
  storageClassName: vast-nfs
---
apiVersion: objectstorage.k8s.io/v1alpha1
kind: BucketClaim
metadata:
  name: demo-bucket
  namespace: k8sm-demo
spec:
  bucketClassName: vast-s3
  protocols: [s3]
---
apiVersion: objectstorage.k8s.io/v1alpha1
kind: BucketAccess
metadata:
  name: demo-bucket-access
  namespace: k8sm-demo
spec:
  bucketClaimName: demo-bucket
  bucketAccessClassName: vast-s3-key
  credentialsSecretName: demo-bucket-creds
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: demo-tools
  namespace: k8sm-demo
data:
  s3.sh: |
    #!/bin/sh
    BI=$(cat /cosi/BucketInfo 2>/dev/null) || { echo "no bucket credentials at /cosi/BucketInfo yet" >&2; exit 2; }
    get(){ printf '%s' "$BI" | sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" | head -1; }
    export AWS_ACCESS_KEY_ID="$(get accessKeyID)" AWS_SECRET_ACCESS_KEY="$(get accessSecretKey)"
    R=$(get region); export AWS_DEFAULT_REGION="${R:-us-east-1}" AWS_PAGER=""
    EP=$(get endpoint); case "$EP" in http*) ;; *) EP="https://$EP";; esac
    B=$(get bucketName)
    [ -n "$B" ] && [ -n "$AWS_ACCESS_KEY_ID" ] || { echo "bucket credentials are incomplete" >&2; exit 2; }
    A="aws --endpoint-url $EP --no-verify-ssl --cli-connect-timeout 10 --cli-read-timeout 30"
    case "$1" in
      info) echo "bucket=$B"; echo "endpoint=$EP";;
      ls)   $A s3 ls "s3://$B/";;
      put)  $A s3 cp "/data/$2" "s3://$B/$2" --only-show-errors;;
      rmall) $A s3 rm "s3://$B/" --recursive;;
      *)    echo "usage: s3.sh info|ls|put NAME|rmall" >&2; exit 2;;
    esac
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: vast-demo
  namespace: k8sm-demo
spec:
  replicas: 1
  strategy: {type: Recreate}
  selector:
    matchLabels: {app: vast-demo}
  template:
    metadata:
      labels: {app: vast-demo}
    spec:
      terminationGracePeriodSeconds: 5
      containers:
        - name: shell
          image: busybox:1.36
          command: ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 3600 & wait; done"]
          volumeMounts:
            - {name: data, mountPath: /data}
            - {name: cosi, mountPath: /cosi, readOnly: true}
        - name: s3
          image: amazon/aws-cli:2.43.1
          command: ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 3600 & wait; done"]
          volumeMounts:
            - {name: data, mountPath: /data}
            - {name: cosi, mountPath: /cosi, readOnly: true}
            - {name: tools, mountPath: /opt/k8sm, readOnly: true}
        - name: bench
          image: breuner/elbencho:v3.4-1
          command: ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 3600 & wait; done"]
          volumeMounts:
            - {name: data, mountPath: /data}
      volumes:
        - name: data
          persistentVolumeClaim: {claimName: demo-data}
        - name: cosi
          secret: {secretName: demo-bucket-creds}
        - name: tools
          configMap: {name: demo-tools, defaultMode: 0555}
EOF
kubectl apply -f vast-demo.yaml
```

`--no-verify-ssl` in the S3 helper `s3.sh` is there because the S3 VIP's certificate is often not issued for
the VIP address. Remove it if your S3 endpoint has a valid certificate.

To measure the volume, run elbencho in the `bench` container. Write, then read with the same settings, then
delete the files. 4 threads × 2 files × 64 MiB = 512 MiB, which fits the 1 GiB demo volume:

```bash
P=$(kubectl -n k8sm-demo get pod -l app=vast-demo -o name | head -1)
kubectl -n k8sm-demo exec $P -c bench -- mkdir -p /data/elbencho      # elbencho needs the folder to exist
kubectl -n k8sm-demo exec $P -c bench -- elbencho -w -d -t 4 -n 1 -N 2 -s 64M -b 1M --direct --nolive /data/elbencho
kubectl -n k8sm-demo exec $P -c bench -- elbencho -r -t 4 -n 1 -N 2 -s 64M -b 1M --direct --nolive /data/elbencho
kubectl -n k8sm-demo exec $P -c shell -- rm -rf /data/elbencho
```

Wait for each part. Each takes seconds, except the first image pull, which can take minutes:

```bash
kubectl -n k8sm-demo wait pvc/demo-data --for=jsonpath='{.status.phase}'=Bound --timeout=180s
kubectl -n k8sm-demo wait bucketclaim/demo-bucket --for=jsonpath='{.status.bucketReady}'=true --timeout=180s
kubectl -n k8sm-demo wait bucketaccess/demo-bucket-access --for=jsonpath='{.status.accessGranted}'=true --timeout=180s
kubectl -n k8sm-demo rollout status deploy/vast-demo --timeout=600s
kubectl -n k8sm-demo get pods,pvc,bucketclaim,bucketaccess,secret
```

---

## 11. Upload files

**[computer]**

```bash
NS=k8sm-demo
POD=$(kubectl -n $NS get pods -l app=vast-demo --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}')
echo "Hello from $POD, $(date)" > hello-vast.txt
```

### 11.1 To the VAST volume (CSI)

```bash
kubectl -n $NS exec -i $POD -c shell -- sh -c 'cat > /data/hello-vast.txt' < hello-vast.txt
# or: kubectl -n $NS cp hello-vast.txt $POD:/data/hello-vast.txt -c shell
kubectl -n $NS exec $POD -c shell -- ls -la /data
```

### 11.2 To the VAST bucket (COSI)

```bash
kubectl -n $NS exec $POD -c s3 -- sh /opt/k8sm/s3.sh info
kubectl -n $NS exec $POD -c s3 -- sh /opt/k8sm/s3.sh put hello-vast.txt
kubectl -n $NS exec $POD -c s3 -- sh /opt/k8sm/s3.sh ls
```

`put` copies a file that is already in `/data` to the bucket. The AWS CLI prints a warning about
`--no-verify-ssl`; it is harmless.

### 11.3 From an application

Any S3 client can use the bucket with the values in the secret `demo-bucket-creds`, key `BucketInfo`:
`spec.bucketName`, `spec.secretS3.endpoint`, `accessKeyID` and `accessSecretKey`. To see the bucket and
endpoint without the keys:

```bash
kubectl -n $NS get secret demo-bucket-creds -o jsonpath='{.data.BucketInfo}' | base64 -d |
  python3 -c 'import sys,json; s=json.load(sys.stdin)["spec"]; print(s["bucketName"], s["secretS3"]["endpoint"])'
```

---

## 12. Validate

### 12.1 On Kubernetes

```bash
kubectl -n $NS get pvc demo-data                    # STATUS Bound
kubectl get pv                                      # its volume, driver csi.vastdata.com
kubectl -n $NS get bucketclaim demo-bucket -o jsonpath='{.status.bucketReady}{"\n"}'         # true
kubectl -n $NS get bucketaccess demo-bucket-access -o jsonpath='{.status.accessGranted}{"\n"}' # true
kubectl get buckets.objectstorage.k8s.io            # the bucket, with its VAST name
```

Where `/data` is mounted from, a VAST VIP and the view path:

```bash
kubectl -n $NS exec $POD -c shell -- sh -c "grep ' /data ' /proc/mounts; df -h /data"
# 172.16.0.10:/k8s-demo/csi/pvc-1234... /data nfs ...
```

### 12.2 On VAST

**[VMS UI]**

| Where | You should see |
|---|---|
| Element Store > Views | A view `/k8s-demo/csi/pvc-...` (NFS, policy `my-nfs-policy`), and a view `/k8s-demo-cosi/cosi/...` with S3 and a bucket name |
| Element Store > Quotas | A quota on the volume's view, 1 GiB, with the used space |
| User Management > Local Users | A user `bucket-...` that owns the bucket |

**[computer]** Or with the API (read-only):

```bash
PV=$(kubectl -n $NS get pvc demo-data -o jsonpath='{.spec.volumeName}')
BUCKET=$(kubectl -n $NS get bucketclaim demo-bucket -o jsonpath='{.status.bucketName}')
vms views | python3 -c 'import sys,json; d=json.load(sys.stdin); d=d.get("results",d) if isinstance(d,dict) else d
pv,b=sys.argv[1],sys.argv[2]
for v in d:
    if (v.get("path") or "").rstrip("/").endswith("/"+pv) or v.get("bucket")==b or (v.get("path") or "").endswith("/"+b):
        print(v["id"], v["path"], v.get("protocols"), v.get("bucket"))' "$PV" "$BUCKET"
vms quotas | python3 -c 'import sys,json; d=json.load(sys.stdin); d=d.get("results",d) if isinstance(d,dict) else d
for q in d:
    if (q.get("path") or "").endswith("/"+sys.argv[1]): print(q["path"], "limit", q.get("hard_limit"), "used", q.get("used_effective_capacity"))' "$PV"
```

### 12.3 Persistence

The data belongs to VAST, not to the pod. Delete the pod; the Deployment starts a new one, maybe on another
node:

```bash
kubectl -n $NS delete pod $POD --wait=true
kubectl -n $NS rollout status deploy/vast-demo
POD=$(kubectl -n $NS get pods -l app=vast-demo --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}')
kubectl -n $NS get pod $POD -o wide                       # new name, maybe another node
kubectl -n $NS exec $POD -c shell -- cat /data/hello-vast.txt
kubectl -n $NS exec $POD -c s3 -- sh /opt/k8sm/s3.sh ls
```

The file and the object are still there. Deleting or restarting a pod never deletes its VAST view.

### 12.4 Shared access (optional)

The volume is ReadWriteMany: pods on different nodes can use it at the same time. The node names below are
the examples: use your node names (`kubectl get nodes`).

```bash
kubectl -n $NS scale deploy/vast-demo --replicas=2
kubectl -n $NS get pods -o wide                          # on worker-1 and worker-2
for p in $(kubectl -n $NS get pods -l app=vast-demo -o name); do kubectl -n $NS exec $p -c shell -- ls /data; done
kubectl -n $NS scale deploy/vast-demo --replicas=1
```

### 12.5 Multipath (only after 8.5)

**[computer]** From inside the demo pod: the VAST NFS client version on its node, the mount options of `/data`,
and the number of NFS connections the kernel keeps for that mount.

```bash
kubectl -n $NS exec $POD -c shell -- cat /sys/module/sunrpc/parameters/nfs_bundle_version   # 4.5.10.hf2
kubectl -n $NS exec $POD -c shell -- sh -c "grep ' /data ' /proc/mounts | cut -d' ' -f4 | tr ',' '\n' | grep -E '^(vers|proto|nconnect|remoteports|addr)='"
kubectl -n $NS exec $POD -c shell -- sh -c "awk '/^device /{f=index(\$0,\" mounted on /data with fstype nfs\")>0} f && \$1==\"xprt:\"' /proc/self/mountstats | wc -l"
```

| You see | Means |
|---|---|
| a version, `nconnect=8`, `remoteports=` with the pool's VIPs, and 8 connections | Multipath works: the VAST client spreads the volume over every VIP |
| a version, but no `remoteports` | The VAST client is loaded, but the volume was created with plain options: set them in 9.2, then create the pod again (13.2, then 10) |
| no version | The in-tree Linux NFS client: one connection to one VIP |

---

## 13. Clean up

**Order matters**: files, then claims (while the drivers still run), then drivers, then the VAST NFS client if 8.5 was used, then RKE2. Uninstalling
RKE2 or the drivers never deletes anything on VAST, so claims left behind leave their views and data behind.

### 13.1 Delete the uploaded files

**[computer]**

```bash
kubectl -n $NS exec $POD -c shell -- sh -c 'cd /data && for f in * .[!.]*; do [ -f "$f" ] && rm -f -- "$f" && echo "deleted $f"; done; true'
kubectl -n $NS exec $POD -c s3 -- sh /opt/k8sm/s3.sh rmall
kubectl -n $NS exec $POD -c shell -- ls -la /data          # empty
kubectl -n $NS exec $POD -c s3 -- sh /opt/k8sm/s3.sh ls    # nothing
```

### 13.2 Delete the pod, bucket and volume

**This deletes the views, quota, bucket and data on VAST.**

```bash
PV=$(kubectl -n $NS get pvc demo-data -o jsonpath='{.spec.volumeName}')
kubectl -n $NS delete deploy vast-demo --wait=true
kubectl -n $NS wait pods --all --for=delete --timeout=180s
kubectl -n $NS delete bucketaccess demo-bucket-access --wait=true
kubectl -n $NS delete bucketclaim demo-bucket --wait=true --timeout=240s
kubectl -n $NS delete pvc demo-data --wait=true --timeout=240s
kubectl wait pv/$PV --for=delete --timeout=240s
kubectl delete namespace $NS --wait=true
```

Check that nothing is left. Each must say `No resources found`:

```bash
kubectl get pv
kubectl get bucketclaims,bucketaccesses -A
kubectl get buckets.objectstorage.k8s.io
```

On VAST, the views under `/k8s-demo/csi` and `/k8s-demo-cosi/cosi` and the volume's quota are gone (VMS UI,
or `vms views` from 4.5).

### 13.3 Remove the drivers

**[control plane]** Only when 13.2 left nothing.

```bash
helm uninstall vastcosi -n vast-cosi --wait
helm uninstall vastcsi -n vast-csi --wait
kubectl delete namespace vast-cosi vast-csi
rm -rf /root/vast
rm -f /usr/local/bin/helm      # only if section 6 installed Helm for this guide
```

Remove `/usr/local/bin/helm` only if you installed it in section 6 for this guide. If Helm was there before,
keep it.

**[computer]** From the project folder, remove the COSI controller and CRDs:

```bash
kubectl delete -f my-yaml/cosi-v0.2.2.yaml --ignore-not-found
```

On each worker the driver can leave an empty folder:

**[workers]**

```bash
d=/var/lib/kubelet/plugins/csi.vastdata.com
[ -S $d/csi-vastdata-com.sock ] && rm -f $d/csi-vastdata-com.sock; [ -d $d ] && rmdir $d
```

### 13.4 Remove the VAST NFS client (only after 8.5)

**[computer]** Only when no pod uses an NFS volume on the workers (13.2).

Do not rely on KMM to unload the client. KMM unloads with `modprobe -r sunrpc rpcrdma compat_nfs_ssc …`, with
sunrpc first. That always fails with "Module sunrpc is in use", because the other NFS modules still hold it. The
`kmm-worker-…` pods then crash-loop, and `kubectl delete module` waits forever on the Module's finalizer. So
unload the modules yourself first, then clear KMM's record of them.

**[workers]**, each: free the modules as in 8.5 (stop the services, unmount `rpc_pipefs`), then unload the
VAST modules. Holders go first and sunrpc goes last:

```bash
drop(){ [ -d /sys/module/$1 ] || return 0; for h in $(ls /sys/module/$1/holders); do drop $h || return 1; done; rmmod $1 && echo "unloaded $1"; }
drop sunrpc
for m in nfs_acl compat_nfs_ssc nfs_ssc; do [ -d /sys/module/$m ] && rmmod $m; done
cat /sys/module/sunrpc/parameters/nfs_bundle_version 2>/dev/null || echo "VAST NFS unloaded"
```

**[computer]** Delete the Module. When `spec` of each node's NodeModulesConfig no longer lists vastnfs, remove
the vastnfs entry from its `status`. Use the entry's index: 0 when it is the only module.

Use your node names (`kubectl get nodes`) in place of `worker-1` and `worker-2`. The last two lines delete
KMM and cert-manager: run each **only if section 8.5 installed it**. If either was there before (8.5.2, 8.5.3),
leave it, because other things on the cluster may use it.

```bash
kubectl -n vast-kmm delete module vastnfs --wait=false
kubectl get nmc worker-1 -o jsonpath='{.spec.modules[*].name} | {.status.modules[*].name}{"\n"}'   # " | vastnfs"
for n in worker-1 worker-2; do
  kubectl patch nmc $n --subresource=status --type=json \
    -p '[{"op":"test","path":"/status/modules/0/name","value":"vastnfs"},{"op":"remove","path":"/status/modules/0"}]'
done
kubectl -n vast-kmm delete pod kmm-worker-worker-1-vastnfs kmm-worker-worker-2-vastnfs --ignore-not-found
kubectl -n vast-kmm wait --for=delete module/vastnfs --timeout=180s
kubectl get nodes -L kmm.node.kubernetes.io/vast-kmm.vastnfs.ready       # the label is gone
kubectl label node worker-1 worker-2 vast-demo/vastnfs-
kubectl delete namespace vast-kmm
kubectl delete -f my-yaml/kmm/kmm-v2.7.0.yaml        # only if 8.5.3 installed KMM
kubectl delete -f my-yaml/kmm/cert-manager.yaml      # only if 8.5.2 installed cert-manager
```

**[workers]**, one at a time; then **[control plane]** the registry's folder:

```bash
[ -f /root/nfs-stopped ] && systemctl start $(cat /root/nfs-stopped) && rm /root/nfs-stopped
rm /etc/rancher/rke2/registries.yaml && systemctl restart rke2-agent
cat /sys/module/sunrpc/parameters/nfs_bundle_version 2>/dev/null || echo "in-tree NFS client"
```

```bash
rm -rf /var/lib/vast-kmm
```

The in-tree NFS modules load again at the next NFS mount. If `storageclass vast-nfs` still has the multipath
options, set `mountOptions: []` again (9.2) before creating new volumes.

### 13.5 Uninstall RKE2

**[all nodes]** First check that no NFS volume is still mounted. This must print nothing:

```bash
grep ' /var/lib/kubelet.* nfs' /proc/self/mounts
```

Uninstall **worker-2, then worker-1, then the control plane.**

Ubuntu:

```bash
/usr/local/bin/rke2-uninstall.sh 2>&1 | tee /root/rke2-uninstall.log
```

Rocky (do **not** run `rke2-uninstall.sh`: its `yum remove` can also remove packages that were there before):

```bash
cd /var/lib/rke2-demo
/usr/bin/rke2-killall.sh
systemctl disable rke2-server rke2-agent
rpm -e $(awk '$1=="gpg-pubkey"{sub(/^[0-9]*:/,"",$2); print $1"-"$2; next} {print $1"."$3}' added)
while read -r name _ value; do setsebool -P $name $value; done < sebools.restore
sort -rn semadded | while read -r prio name _; do
  semodule -lfull | awk -v p=$prio -v m=$name '$1==p && $2==m{f=1} END{exit !f}' && semodule -X $prio -r $name; done
rm -f /etc/NetworkManager/conf.d/rke2-demo.conf && systemctl reload NetworkManager
cat firewalld          # if it says "enabled active":  systemctl enable --now firewalld
```

Then on **all nodes**, remove what the uninstaller leaves:

```bash
systemctl is-active rke2-server rke2-agent                 # neither may be active
mountpoint -q /var/lib/kubelet && umount /var/lib/kubelet  # never use -l or -f
grep -E ' /(var/lib/(kubelet|rancher)|run/k3s)' /proc/self/mounts   # must print nothing; else reboot first
rm -rf --one-file-system /etc/rancher /var/lib/rancher /var/lib/kubelet /etc/cni /opt/cni /var/lib/cni \
  /var/log/pods /var/log/containers /var/log/calico /var/lib/calico /run/k3s /run/flannel /run/calico
for d in /usr/local/lib/systemd/system /usr/local/lib/systemd /usr/local/lib /usr/local/share /usr/local/bin; do
  grep -qxF $d /var/lib/rke2-demo/dirs || rmdir $d 2>/dev/null; done
ip -4 route show root 10.42.0.0/16 type blackhole           # remove each: ip route del blackhole RANGE
systemctl daemon-reload
while IFS='=' read -r k v; do sysctl -qw "$k=$v"; done < /var/lib/rke2-demo/sysctl
```

On Rocky, use the Rocky folder list from 2.1 in the `rmdir` loop.

### 13.6 Restore Docker and SELinux (optional)

**[all nodes]** If you stopped Docker in 2.1 and want it back as it was:

```bash
cd /var/lib/rke2-demo
while read -r u enabled active; do
  [ "$enabled" = enabled ] && systemctl enable $u
  [ "$active" = active ] && systemctl start $u; done < docker.units
[ -s docker.running ] && docker start $(cat docker.running)
```

If you turned `virt_use_nfs` on in 1.3 and it was off before: `setsebool -P virt_use_nfs 0`.

### 13.7 Compare with the baseline, then finish

**[all nodes]**

```bash
cd /var/lib/rke2-demo
diff packages <(dpkg-query -W -f='${Package} ${Version}\n' | sort) && echo packages same     # Ubuntu
diff packages <(rpm -qa --qf '%{NAME} %{EPOCHNUM}:%{VERSION}-%{RELEASE} %{ARCH}\n' | LC_ALL=C sort) && echo packages same   # Rocky
diff links <(ip -o link | awk -F': ' '{print $2}' | sort) && echo links same
diff routes <(ip -4 route) && echo routes same
diff <(grep '^-A' iptables | sort) <(iptables-save | grep '^-A' | sort) && echo iptables same
diff modules <(lsmod | awk 'NR>1{print $1}' | sort) && echo modules same
cd / && rm -rf /var/lib/rke2-demo
reboot
```

Network and module differences are in memory and clear on reboot.

### 13.8 On VAST and your computer

| Where | What |
|---|---|
| VMS UI > User Management > Local Users | Delete leftover `bucket-...` users of buckets that failed. Successful buckets remove theirs |
| VMS UI > Administrators > API Tokens | Revoke the token when you are done. For a replay, create a new one (4.4) |
| VMS UI | Keep the Tenant Admin, role, VIP pool and policies for a replay, or delete them |
| [computer] | `rm -rf ~/k8s-demo` (kubeconfig) and `rm -f vast-demo.yaml hello-vast.txt` |

---

## 14. Troubleshooting

### 14.1 Where to look

| Question | Command |
|---|---|
| Why is a pod not running? | `kubectl -n NS describe pod POD` (Events at the end) |
| Why is a volume claim Pending? | `kubectl -n NS describe pvc NAME` |
| What does the CSI driver say? | `kubectl -n vast-csi logs deploy/csi-vast-controller -c csi-vast-plugin --since=10m \| grep -i error` |
| What does the COSI driver say? | `kubectl -n vast-cosi logs deploy/cosi-vast-provisioner -c cosi-vast-plugin --since=10m \| grep -E 'ApiError\|HTTPError\|"detail"'` |
| Is a bucket ready? | `kubectl -n NS get bucketclaim NAME -o yaml` (status) |
| Does RKE2 run? | `systemctl status rke2-server` or `rke2-agent`; `journalctl -u rke2-server -n 100` |
| Are the nodes Ready? | `kubectl get nodes -o wide` |

### 14.2 Problems and fixes

| Problem | Cause | Fix |
|---|---|---|
| RKE2 install fails pulling `rke2-runtime` or other images | The node cannot reach Docker Hub reliably | Test with the `curl` loop in 1.2; fix DNS, proxy or firewall. Retry `systemctl restart rke2-agent` |
| `rke2-server` or `rke2-agent` will not start: port in use | Another Kubernetes or old files | Section 1.1 must print nothing; remove the other installation first |
| Node stays NotReady | CNI cannot start, often firewalld or ufw | Turn off firewalld (Rocky) or open the ports in section 0 |
| Docker or containerd running | Conflicts with RKE2's containerd | Stop and disable them as in 2.1 |
| `kubectl` from your computer: connection refused or EOF after a reboot | The API is still starting | Wait 1 to 3 minutes |
| `kubectl`: x509 certificate error | Kubeconfig points at the wrong address | Use the control plane IP that is in `tls-san` (section 3) |
| vastpy-cli: HTTP 401 | Wrong password, user or tenant, or an empty password variable | Check the login in the VMS UI; in bash use `read -rsp` |
| vastpy-cli: HTTP 403 when creating the token | Role lacks Create on Security | Add it, or use Option B in 4.4 |
| vastpy-cli: HTTP 405 | The VMS refused the call | Use Option B in 4.4 |
| 4.5 lists other tenants | The token is a Cluster Admin's | Create a token for a Tenant Admin (4.3, 4.4) |
| Network check: VIP ports closed | Routing or firewall between nodes and VIPs, or wrong pool | Check the pool's role and network; test again from every node |
| Network check: DNS slow or failing | The DNS server drops queries | Fix DNS, or use the VMS IP |
| Helm install fails or times out | Image pulls, or the COSI CRDs missing | `kubectl -n vast-csi get events`; install section 7 before the COSI chart |
| PVC Pending: permission or `403` in CSI logs | Role lacks a Logical permission | Give the role Create, View, Edit and Delete on Logical |
| PVC Pending: view policy or VIP pool not found | Name wrong, or in another tenant | Fix the names in 9.2 (reinstall the CSI driver, the class cannot change) |
| Pod stuck ContainerCreating: mount fails | NFS ports, NFS client, or the view policy does not allow the node IPs | Section 5 and 1.3; add the node IPs to the NFS policy |
| Pod: permission denied writing `/data` | The view policy squashes root | Use a policy without root squash, or run the container as a user the policy allows |
| Rocky: mount works but the pod cannot use it | SELinux | `setsebool -P virt_use_nfs 1` (1.3) |
| Bucket claim not ready: `400` about the bucket path | COSI path inside an S3 view | Choose another COSI path (4.2), reinstall the COSI driver |
| Bucket claim not ready: `404 ... user ... was not found` | The token is a Cluster Admin's | Delete the claim, delete the leftover `bucket-...` user in VAST, replace the token with a Tenant Admin's (9.3) |
| Bucket access not granted | Bucket not ready yet, or Trash folder access off | Fix the bucket first; turn on Trash folder access (4.1) |
| 8.5: `x509: certificate signed by unknown authority` from `webhook.cert-manager.io` | cert-manager's webhook was not ready yet | Run the wait loop of 8.5.2, then 8.5.3 again |
| 8.5: build log says `this script requires a Python interpreter` | An older Dockerfile without `ENV PATH`: kaniko does not export `PATH` | Use this project's `vastnfs/dockerfile.yaml`, apply it again, delete the failed build pod (8.5.8) |
| 8.5: no new build after a fix | KMM keeps the failed build pod | `kubectl -n vast-kmm delete pod --field-selector=status.phase=Failed` |
| 13.4: `kmm-worker-…` pods in CrashLoopBackOff, "Module sunrpc is in use"; `delete module` times out | KMM unloads with `modprobe -r sunrpc …` (sunrpc first), which cannot work | Unload the modules on the workers and clear the NodeModulesConfig status as in 13.4, or run `kmm.sh revert` again |
| 8.5: worker or pull pod in `ImagePullBackOff` | containerd does not use plain HTTP for the registry | Check `registries.yaml` on that worker and restart `rke2-agent` (8.5.5) |
| 8.5: worker pod fails, `could not remove in-tree modules` | NFS mounts, services or `rpc_pipefs` hold `sunrpc` | 8.5.7 on that worker |
| `kubectl delete pvc` hangs | A pod still uses it | Delete the pod or Deployment first (13.2 order) |
| `kubectl delete bucketclaim` hangs | A bucket access still uses it | Delete the bucket access first |
| Views remain on VAST after 13.2 | Claims were deleted after the driver was removed, or Trash folder access is off | Delete the views in the VMS UI; next time keep the 13 order |
| `helm uninstall` leaves pods | Finalizers or stuck pods | `kubectl -n vast-csi get pods`; delete them, then the namespace |
| S3: `SSL: CERTIFICATE_VERIFY_FAILED` | The S3 certificate does not match the VIP | Keep `--no-verify-ssl` for the demo, or use a valid certificate |
| S3: `could not connect to the endpoint URL` | Port 443 (or 80) to the VIP is closed | Section 5; check the scheme in 9.2 |

### 14.3 Start again after a failed bucket

```bash
kubectl -n k8sm-demo delete bucketaccess demo-bucket-access --ignore-not-found
kubectl -n k8sm-demo delete bucketclaim demo-bucket --ignore-not-found
```

Then in the VMS UI, delete the leftover `bucket-...` user (Local Users) if it has no access keys, fix the
cause, and apply `vast-demo.yaml` again.

---

## Appendix: versions, names and checksums

### Versions

| Component | Version |
|---|---|
| RKE2 | v1.35.10+rke2r1 |
| Helm | v3.22.1 |
| VAST CSI and COSI charts | 2.7.4 |
| COSI CRDs and controller | v0.2.2 (`objectstorage.k8s.io/v1alpha1`) |
| Demo images | `busybox:1.36`, `amazon/aws-cli:2.43.1`, `breuner/elbencho:v3.4-1` |
| VAST NFS client (8.5, optional) | 4.5.10.hf2, from VAST's KMM package @ `ff40714` |
| KMM / cert-manager | v2.7.0 (images `v20260812-v2.7.0`, kaniko `v1.24.0`) / v1.21.3 |
| Build and registry images | `rockylinux/rockylinux:9.9`, `9.9-minimal`, `registry:3.1.2` |

### Checksums (SHA-256)

| File | SHA-256 |
|---|---|
| RKE2 `install.sh` at v1.35.10+rke2r1 | `2d24db2184dd6b1a5e281fa45cc9a8234c889394721746f89b5fe953fdaaf40a` |
| `helm-v3.22.1-linux-amd64.tar.gz` | `896cf63684a42a723d61c980369d6e588330927deb13676ca0d85006dd6da0ea` |
| `helm-v3.22.1-linux-arm64.tar.gz` | `4c29e286b279d170fa048ddfc3e4e83dcd069ca9c52102766ba672d7149e694d` |
| `vastcsi-2.7.4.tgz` | `aa334cf78e9fd4a3eb174a448776031fe8ce700f8593ce7e235896baf3136d0a` |
| `vastcosi-2.7.4.tgz` | `16d217addd8ce284b95b2d44478f35ea6f9015a4205e1e0056ebe3ff2d435af5` |
| `cert-manager.yaml` v1.21.3 | `c04a51295adda2b1a775146751f973e787190778c7f35180861d9678876e5c74` |

### Names used in the cluster

| Kind | Name | Namespace |
|---|---|---|
| Helm release | `vastcsi` | `vast-csi` |
| Helm release | `vastcosi` | `vast-cosi` |
| Secret (VMS address and token) | `vast-mgmt` | `vast-csi`, `vast-cosi` |
| CSI driver | `csi.vastdata.com` | – |
| StorageClass / VolumeSnapshotClass | `vast-nfs` / `vast-snapshot` | – |
| BucketClass / BucketAccessClass | `vast-s3` / `vast-s3-key` | – |
| COSI controller | `container-object-storage-controller` | `container-object-storage-system` |
| Demo objects | `demo-data`, `demo-bucket`, `demo-bucket-access`, `demo-bucket-creds`, `demo-tools`, `vast-demo` | `k8sm-demo` |
| VAST NFS client (8.5) | Module `vastnfs`, Deployment and Service `vastnfs-registry`, ConfigMap `vastnfs-kmm-build-dockerfile` | `vast-kmm` |
| KMM operator / cert-manager | `kmm-operator-controller`, `kmm-operator-webhook` / `cert-manager*` | `kmm-operator-system` / `cert-manager` |

### Related documents

| Document | For |
|---|---|
| [LAB-GUIDE.md](LAB-GUIDE.md) | The scripts that automate sections 1 to 9 and their revert |
| [rke2/MANUAL.md](rke2/MANUAL.md) | RKE2 setup and revert by hand, in more detail |
| [k8s-and-vast-demo-app-readme.md](k8s-and-vast-demo-app-readme.md) | The k8s-manager app, which runs all of this from a web page |
| [VAST CSI Driver documentation](https://docs.vastdata.com/develop/docs/csi-driver) | The drivers' full reference |
