# VAST CSI, COSI and NFS multipath on Kubernetes, by hand

This guide connects an existing Kubernetes cluster to a VAST cluster using only `kubectl`, `helm`, `curl` and
shell commands on the nodes. No scripts are needed.

| Part | Gives your applications |
|---|---|
| **VAST CSI driver** | Persistent volumes on VAST over NFS. Each volume claim becomes a VAST view with a quota |
| **VAST COSI driver** | S3 buckets on VAST. Each bucket claim becomes a bucket view, and its keys land in a secret |
| **VAST NFS client** (optional) | Faster NFS. Each volume opens several connections spread over every VIP of the pool (multipath). It replaces the Linux NFS modules on the nodes and is loaded by Kernel Module Management (KMM) |

Every step shows the exact commands and every YAML file in full, so you can see what each one does before you
run it. Copy the YAML into your GitOps repository if you prefer. The steps are written once per node where
needed. **Repeat them for each node**, one node at a time.

**What has been tested.** The VAST CSI and COSI drivers and the VAST NFS client ran end to end with these
versions on RKE2 1.35, three nodes, Rocky Linux 9.5 with SELinux enforcing.

The commands here are the same operations, written out by hand. Two parts were not run exactly as written:

- **The per-node loading of the VAST NFS client** (section 7.7).
- **The OpenShift variant of the CSI driver** (section 9).

Other distributions are covered from their documentation, not from a run: try them on a test cluster first.

## Contents

0. [How to read this guide](#0-how-to-read-this-guide)
1. [Assumptions](#1-assumptions)
2. [What you need](#2-what-you-need)
3. [Prepare VAST](#3-prepare-vast)
4. [Your values](#4-your-values)
5. [Check the cluster](#5-check-the-cluster)
6. [Check VAST, and the network from every node](#6-check-vast-and-the-network-from-every-node)
7. [Optional: the VAST NFS multipath client (KMM)](#7-optional-the-vast-nfs-multipath-client-kmm)
8. [COSI controller](#8-cosi-controller)
9. [VAST CSI driver](#9-vast-csi-driver)
10. [VAST COSI driver](#10-vast-cosi-driver)
11. [Verify](#11-verify)
12. [Test with a volume, a bucket and a pod](#12-test-with-a-volume-a-bucket-and-a-pod)
13. [Use it in your applications](#13-use-it-in-your-applications)
14. [Uninstall](#14-uninstall)
15. [Troubleshooting](#15-troubleshooting)
16. [Kubernetes distributions and Enterprise Linux flavors](#16-kubernetes-distributions-and-enterprise-linux-flavors)
17. [Versions and sources](#17-versions-and-sources)

---

## 0. How to read this guide

Each command block starts with where it runs:

| Marker | Runs on | As |
|---|---|---|
| **[computer]** | Your computer, or any admin host with `kubectl` pointing at the cluster | Your user |
| **[node]** | One cluster node, over SSH or the console | `root` (or `sudo -i`) |
| **[VMS UI]** | The VAST web UI | A VAST admin |

**No SSH to the nodes?** `kubectl debug node/NODE -it --profile=sysadmin --image=registry.access.redhat.com/ubi9/ubi -- chroot /host`
gives a root shell on the node. It needs kubectl 1.30 or later for `--profile=sysadmin`.

**Values in capitals** (`$VMS_HOST`, `$TENANT`...) are shell variables you set once in [section 4](#4-your-values).
The commands and YAML files below use them, so run them in the same shell, or set them again.

**Secrets.** The VMS API token is typed at a hidden prompt and goes from memory into the cluster through a
pipe. It is never written to a file, never put on a command line, and never printed.

**Waiting.** Commands such as `kubectl wait`, `kubectl rollout status` and `kubectl get -w` wait for you, with a timeout.
`-w` (watch) runs until you press Ctrl-C.

---

## 1. Assumptions

The guide relies on these. If one is not true for you, check its row in
[section 16](#16-kubernetes-distributions-and-enterprise-linux-flavors) or [section 15](#15-troubleshooting)
before you start.

1. **An existing, healthy Kubernetes cluster**, version 1.25 or later. This guide does not build the cluster.
   OpenShift 4.18 or later is covered for the CSI and COSI drivers.
2. **You are cluster admin**: `kubectl auth can-i '*' '*' -A` answers `yes`.
3. **Linux nodes on x86_64**, with a container runtime that implements CRI (containerd or CRI-O).
4. **The nodes can reach VAST**: VMS on TCP 443, and every VIP of the pool on TCP 2049 and 111 (NFS) and on 443 for S3
   (or 80 with plain HTTP). Section 6 checks this from every node.
5. **The kubelet folder is `/var/lib/kubelet`**, unless you change `KUBELET_PATH` (k0s and microk8s differ).
6. **Pod Security Admission** may be enforced. The driver namespaces are labelled `privileged`, because the CSI
   node pods mount NFS on the host.
7. **The VMS certificate is trusted by public CAs**, or you have its CA certificate as a PEM file (`VMS_CA_FILE`).
8. **A VAST cluster 5.3.3 or later**, and a VAST Cluster Admin who prepares the tenant (section 3).
9. **A dedicated tenant user**: the drivers use a **Tenant Admin's API token**. A Cluster Admin token does not work for
   COSI buckets outside the `default` tenant.
10. **Internet access from your computer**, to download the charts and manifests from GitHub. Air-gapped
    sites: download them elsewhere, check the checksums, and mirror the images.
11. **For the VAST NFS client only:**
    - **Registry.** A container registry that every node can pull from, and that the cluster can push to.
    - **Node access.** Root access to each node: SSH, the console, or `kubectl debug`.
    - **Internet from the build pods.** They reach `vast-nfs.s3.amazonaws.com`, Docker Hub, the build image's
      package mirrors, and, on Rocky/RHEL, `dl.rockylinux.org`.
    - **Drains.** Each node can be drained in turn: its pods move to other nodes.
    - **No Secure Boot** on those nodes. Unsigned modules do not load with Secure Boot on: see VAST's package for
      signing.
    - **No other NFS use on the node during the switch.** That means no NFS mounts made outside Kubernetes, and no
      NFS server on the node (`nfsd`).

---

## 2. What you need

**[computer]**

| Tool | Version | Used for |
|---|---|---|
| `kubectl` | 1.25 or later (1.30 or later for `kubectl debug --profile`) | Everything. Its built-in kustomize renders VAST's KMM package |
| `helm` | 3 or 4 | The VAST CSI and COSI charts |
| `curl`, `sha256sum` (macOS: `shasum -a 256`) | any | Downloads and their checksums; the VMS API checks |
| `jq` | 1.6 or later | Reading VMS API answers in section 6 |
| `git`, `envsubst` (package `gettext`; macOS: `brew install gettext`) | any | Only for the VAST NFS client |

**[node]**, only for the VAST NFS client: `systemctl`, `rmmod`, `lsmod`, `findmnt`. All are part of a standard
Enterprise Linux, Ubuntu or SUSE install.

---

## 3. Prepare VAST

A VAST **Cluster Admin** does steps 1 to 6. The **Tenant Admin** does step 7.

| # | [VMS UI] | Settings |
|---|---|---|
| 1 | Tenants | A tenant for Kubernetes, for example `my-tenant` |
| 2 | Network Access > Virtual IP Pools | A VIP pool in that tenant, role **Protocols**, with IPs every node can reach |
| 3 | Element Store > View Policies | An **NFS** view policy in that tenant: NFS allowed for the nodes' IPs (host rules), **root squash off** |
| 4 | Element Store > View Policies | An **S3** view policy in that tenant, security flavor **S3 native** |
| 5 | Settings > Cluster > General | **Trash folder access: on**. It lets the drivers delete a volume's data quickly |
| 6 | Administrators > Roles, then Managers | A role with **Create, View, Edit, Delete** on the **Logical** realm (not the built-in `csi` role), and a **Tenant Admin** manager in the tenant with that role |
| 7 | Administrators > API Tokens, logged in as that Tenant Admin | An API token. It is shown **once**: keep it in a password manager, never in a file or a chat |

Choose two folders on VAST: one for volumes (for example `/k8s/csi`) and one for buckets (for example
`/k8s-cosi/cosi`). **The bucket folder must not be an S3 view, or inside one.** A tenant's default view with S3 on
counts. Otherwise VAST refuses every bucket with HTTP 400.

---

## 4. Your values

**[computer]** Set these in your shell. Change every value marked `CHANGE`. Nothing here is secret.

```bash
# ---- VAST (section 3)
export VMS_HOST=vms.example.com            # CHANGE: VMS address, no https://
export VMS_CA_FILE=                        # path to the VMS CA (PEM), only if VMS is not publicly trusted
export TENANT=my-tenant                    # CHANGE
export VIP_POOL=my-pool                    # CHANGE
export VIPS="172.16.0.10 172.16.0.11 172.16.0.12 172.16.0.13"   # CHANGE: every IP of VIP_POOL, separated by spaces
export NFS_POLICY=my-nfs-policy            # CHANGE
export S3_POLICY=my-s3-policy              # CHANGE
export CSI_PATH=/k8s/csi                   # CHANGE: folder for volumes
export COSI_PATH=/k8s-cosi/cosi            # CHANGE: folder for buckets, not inside an S3 view
export S3_SCHEME=https                     # http only if your S3 VIPs serve plain HTTP

# ---- Kubernetes names (the defaults are fine)
export CSI_NS=vast-csi COSI_NS=vast-cosi
export STORAGE_CLASS=vast-nfs BUCKET_CLASS=vast-s3 BUCKET_ACCESS_CLASS=vast-s3-key
export SNAPSHOT_CLASS=vast-snapshot        # empty if the cluster has no snapshot CRDs (section 5)
export KUBELET_PATH=/var/lib/kubelet       # k0s: /var/lib/k0s/kubelet  microk8s: /var/snap/microk8s/common/var/lib/kubelet

# ---- Pinned versions (change them together, after testing)
export DRIVER_VERSION=2.7.4
export VASTCSI_SHA=aa334cf78e9fd4a3eb174a448776031fe8ce700f8593ce7e235896baf3136d0a
export VASTCOSI_SHA=16d217addd8ce284b95b2d44478f35ea6f9015a4205e1e0056ebe3ff2d435af5

# ---- Only for the VAST NFS client (section 7)
export VASTNFS_VERSION=4.5.10.hf2          # "latest" in https://vast-nfs.s3.amazonaws.com/meta.json
export KMM_NS=vastnfs-kmm
export KMM_IMG_REPO=registry.example.com:5000/vast/vastnfs   # CHANGE: a repository every node can pull from
export MULTIPATH_CLASS=vast-nfs-multipath
```

Write the VIP list as single addresses: a range such as `172.16.0.10-13` must be written out in full. The VMS UI
lists the pool's ranges, and section 6 reads them from the VMS API.

**Storage classes and bucket classes cannot be changed once created**, except their mount options. Changing a
value later means deleting the class and creating it again.

---

## 5. Check the cluster

Read-only. **[computer]**

```bash
kubectl version                                  # client and server answer
kubectl auth can-i '*' '*' -A                    # yes
kubectl get nodes -o wide                        # every node Ready; note OS image, kernel, runtime
kubectl api-resources --api-group=route.openshift.io -o name | head -1   # any output: this is OpenShift
```

What is installed already? A component that is there already is **used as it is**. Skip its install step, and
never remove it in section 14.

```bash
kubectl get csidriver csi.vastdata.com                            # VAST CSI driver
kubectl get crd buckets.objectstorage.k8s.io                      # COSI CRDs (section 8)
kubectl get crd volumesnapshotclasses.snapshot.storage.k8s.io     # snapshot CRDs
kubectl get crd certificates.cert-manager.io                      # cert-manager (section 7.3)
kubectl get crd modules.kmm.sigs.x-k8s.io                         # KMM (section 7.4)
```

**Snapshot CRDs missing?** Either install the
[external-snapshotter](https://github.com/kubernetes-csi/external-snapshotter) CRDs and controller, or run
`export SNAPSHOT_CLASS=` so that no snapshot class is created.

---

## 6. Check VAST, and the network from every node

### 6.1 The VAST settings, through the VMS API

Read-only `GET` requests. **[computer]** First, the token at a hidden prompt:

```bash
read -rsp 'VMS API token of the Tenant Admin: ' VMS_TOKEN; echo      # zsh: read -rs "VMS_TOKEN?Token: "; echo
```

Each request passes the token to `curl` as a config file on its standard input (`-K -`), so the token never
appears in the process list:

```bash
vms(){ printf 'header = "Authorization: Api-Token %s"\n' "$VMS_TOKEN" |
       curl -sS -K - ${VMS_CA_FILE:+--cacert "$VMS_CA_FILE"} "https://$VMS_HOST/api/v8/$1"; }

vms "vippools/?name=$VIP_POOL"      | jq '(.results? // .)[] | {name, tenant_name, role, enabled, ip_ranges}'
vms "viewpolicies/?name=$NFS_POLICY" | jq '(.results? // .)[] | {name, tenant_name, flavor}'
vms "viewpolicies/?name=$S3_POLICY"  | jq '(.results? // .)[] | {name, tenant_name, flavor}'
vms "vippools/"                      | jq -r '(.results? // .)[].tenant_name' | sort -u
vms "views/"                         | jq -r '(.results? // .)[] | select((.bucket // "") != "" or ((.protocols // []) | map(ascii_upcase) | index("S3"))) | .path'
```

| Check | Good |
|---|---|
| VIP pool | `tenant_name` is your tenant, `enabled: true`, role Protocols. `ip_ranges` lists every IP you put in `VIPS` |
| NFS and S3 policies | Both in your tenant. The S3 policy's flavor is S3 native |
| Tenants this token sees (4th command) | **Only your tenant.** More than one means a Cluster Admin token: COSI buckets will fail with `404 ... user ... was not found` |
| S3 views (last command) | None of these paths is `COSI_PATH` or a parent folder of it |

An HTTP 401 or 403 answer means a wrong token, or a role without View on the Logical realm. `curl: (60)` means
VMS uses a private CA: set `VMS_CA_FILE`.

### 6.2 VMS and every VIP, from every node

A DaemonSet runs one small pod on **every node**, whatever their number, control plane included. It opens a TCP
connection to VMS on 443 and to each VIP on 2049, 111 and the S3 port, then waits so you can read its log.

**[computer]**

```bash
S3_PORT=$([ "$S3_SCHEME" = https ] && echo 443 || echo 80)
kubectl create namespace vast-netcheck
cat <<EOF | kubectl apply -f -
apiVersion: apps/v1
kind: DaemonSet
metadata: {name: vast-netcheck, namespace: vast-netcheck}
spec:
  selector: {matchLabels: {app: vast-netcheck}}
  template:
    metadata: {labels: {app: vast-netcheck}}
    spec:
      tolerations: [{operator: Exists}]
      containers:
        - name: net
          image: amazon/aws-cli:2.43.1@sha256:2de590534d04800079d89d571cd7721f7e4b17112e8775e4f7f1fc68609de6cc
          env:
            - {name: NODE, valueFrom: {fieldRef: {fieldPath: spec.nodeName}}}
            - {name: VMS_HOST, value: "$VMS_HOST"}
            - {name: VIPS, value: "$VIPS"}
            - {name: S3_PORT, value: "$S3_PORT"}
          command: ["bash", "-c"]
          args:
            - |
              t(){ timeout 5 bash -c "exec 3<>/dev/tcp/\$1/\$2" 2>/dev/null && echo "ok    \$NODE -> \$1:\$2" || echo "FAIL  \$NODE -> \$1:\$2"; }
              export -f t
              t "\$VMS_HOST" 443
              printf '%s\n' \$VIPS | xargs -I{} bash -c 't {} 2049; t {} 111; t {} \$S3_PORT'
              echo "done \$NODE"; sleep infinity
EOF
kubectl -n vast-netcheck rollout status ds/vast-netcheck --timeout=300s
kubectl -n vast-netcheck logs -l app=vast-netcheck --tail=-1 | grep -c FAIL     # 0 is good
kubectl -n vast-netcheck logs -l app=vast-netcheck --tail=-1 | grep FAIL        # what failed, per node
kubectl delete namespace vast-netcheck
```

The DaemonSet covers every node, and `xargs` covers every VIP in `VIPS`. The pods test from the pod network. NFS mounts use the node's own network, which normally takes the same route. If a node fails
here, open TCP 2049, 111 and 443 (or 80) from that node to every VIP, and TCP 443 to VMS.

---

## 7. Optional: the VAST NFS multipath client (KMM)

Skip this section if the Linux NFS client is enough for you. The CSI and COSI drivers work without it.

**Do it before the CSI driver** (section 9) on a new cluster. The CSI node pods run NFS helper services
(`csi-nfs-services`) that keep the in-tree NFS modules busy, and the switch needs those modules free. On a
cluster that already runs the VAST CSI driver, see [section 15](#15-troubleshooting), row "rmmod: Module sunrpc is in use".

**How it works.** KMM (Kernel Module Management) builds the VAST NFS client for each kernel that your nodes run.
It uses VAST's `vastnfs-kmm-operator` package, pushes the image to your registry, and loads it on the nodes that
carry the label `vast-nfs-client=true`. It keeps the client loaded after a reboot too. You free the in-tree NFS modules on each node
by hand, one node at a time, then add the label.

This section covers plain Kubernetes. **On OpenShift**, use VAST's package directly: Red Hat's KMM operator and the
Driver Toolkit. See `docs/` in [vastnfs-kmm-operator](https://github.com/vast-data/vastnfs-kmm-operator).

### 7.1 A registry

KMM pushes the built image to `KMM_IMG_REPO`, and every node that loads the client pulls it from there. Use your
registry (Harbor, Quay, a cloud registry...). If it needs a login, create a pull secret now:

```bash
# [computer] the password is typed at the login prompt, not on the command line
kubectl create namespace $KMM_NS
docker login registry.example.com:5000          # or: podman login --authfile ./auth.json registry.example.com:5000
kubectl -n $KMM_NS create secret docker-registry vastnfs-pull --from-file=.dockerconfigjson=$HOME/.docker/config.json
export KMM_PULL_SECRET=vastnfs-pull
```

The secret holds every login in that file, so use a file with only this registry's login. With podman, use
`./auth.json`, then delete it.

**No registry, only a test?** This one runs in the cluster with plain HTTP, no login and no persistent storage.
Its images are lost when its pod restarts, and KMM builds them again. **Not for production.**

```bash
# [computer]
cat <<'EOF' | sed "s/NODE_NAME/$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')/" | kubectl apply -f -
apiVersion: v1
kind: Namespace
metadata: {name: vast-registry}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: registry, namespace: vast-registry}
spec:
  replicas: 1
  strategy: {type: Recreate}
  selector: {matchLabels: {app: registry}}
  template:
    metadata: {labels: {app: registry}}
    spec:
      nodeSelector: {kubernetes.io/hostname: NODE_NAME}
      tolerations: [{key: node-role.kubernetes.io/control-plane, operator: Exists, effect: NoSchedule}]
      containers:
        - name: registry
          image: docker.io/library/registry:3.1.2
          ports: [{containerPort: 5000}]
          env: [{name: REGISTRY_STORAGE_DELETE_ENABLED, value: "true"}]
          volumeMounts: [{name: data, mountPath: /var/lib/registry}]
          readinessProbe: {httpGet: {path: /v2/, port: 5000}, periodSeconds: 5}
      volumes:
        - name: data
          emptyDir: {}     # not a hostPath: on Rocky/RHEL, SELinux stops the container writing to a host folder
---
apiVersion: v1
kind: Service
metadata: {name: registry, namespace: vast-registry}
spec:
  type: NodePort
  selector: {app: registry}
  ports: [{port: 5000, targetPort: 5000, nodePort: 30500}]
EOF
kubectl -n vast-registry rollout status deploy/registry --timeout=300s
kubectl -n vast-registry get pod -o wide                 # note the node's IP: REGISTRY_IP
```

The `sed` runs it on the first node in `kubectl get nodes`. To use another node, put that node's name in place of
the `$(kubectl ...)` part. Then:
`export KMM_IMG_REPO=REGISTRY_IP:30500/vast/vastnfs`.

**Can the registry store images?** Start an upload and cancel it. Use `http://` for a plain-HTTP registry, and add
`-u USER` if it needs a login:

```bash
# [computer]
H=${KMM_IMG_REPO%%/*}; R=${KMM_IMG_REPO#*/}
curl -s -o /dev/null -w '%{http_code}\n' -X POST "http://$H/v2/$R/blobs/uploads/"     # 202 is good
```

An answer of `500` means the registry cannot write its storage. `401` means it needs a login (pull secret).

### 7.2 Let every node pull from a plain-HTTP registry

Skip this step for an HTTPS registry whose certificate the nodes already trust. Container runtimes pull over
HTTPS only, unless told otherwise. KMM's build pushes over plain HTTP already, because VAST's Module allows it.

Do this on **every node that will get the client**, one node at a time. Replace `REGISTRY_IP` with the registry's
address. If the file exists already, add the entry to it rather than replacing it.

| Runtime / distribution | File on the node | Then |
|---|---|---|
| RKE2 | `/etc/rancher/rke2/registries.yaml` | `systemctl restart rke2-agent` (`rke2-server` on server nodes) |
| k3s | `/etc/rancher/k3s/registries.yaml` | `systemctl restart k3s-agent` (`k3s` on server nodes) |
| containerd 2.x (kubeadm and others) | `/etc/containerd/certs.d/REGISTRY_IP:30500/hosts.toml` | Nothing: containerd 2 reads `/etc/containerd/certs.d` already |
| containerd 1.x | Same `hosts.toml`, and in `/etc/containerd/config.toml`: `[plugins."io.containerd.grpc.v1.cri".registry]` `config_path = "/etc/containerd/certs.d"` | `systemctl restart containerd` |
| CRI-O | `/etc/containers/registries.conf.d/50-vast-registry.conf` | `systemctl restart crio` |

RKE2 and k3s, `registries.yaml`:

```yaml
mirrors:
  "REGISTRY_IP:30500":
    endpoint:
      - "http://REGISTRY_IP:30500"
```

containerd, `hosts.toml`:

```toml
server = "http://REGISTRY_IP:30500"
[host."http://REGISTRY_IP:30500"]
  capabilities = ["pull", "resolve"]
```

CRI-O, `50-vast-registry.conf`:

```toml
[[registry]]
location = "REGISTRY_IP:30500"
insecure = true
```

Restarting these services leaves running containers alone. Without this setting, KMM's pods fail with
`ImagePullBackOff` and `http: server gave HTTP response to HTTPS client`.

### 7.3 cert-manager

KMM's webhooks need cert-manager. Skip this step if section 5 found it.

```bash
# [computer]
curl -fsSLO https://github.com/cert-manager/cert-manager/releases/download/v1.21.3/cert-manager.yaml
sha256sum cert-manager.yaml   # macOS: shasum -a 256. Must be c04a51295adda2b1a775146751f973e787190778c7f35180861d9678876e5c74
kubectl apply --server-side -f cert-manager.yaml
kubectl -n cert-manager wait --for=condition=Available deploy --all --timeout=300s
```

cert-manager's pods report ready before its webhook serves a trusted certificate. Check with a dry run, which
creates nothing:

```bash
printf 'apiVersion: cert-manager.io/v1\nkind: Issuer\nmetadata: {name: probe, namespace: cert-manager}\nspec: {selfSigned: {}}\n' |
  kubectl create --dry-run=server -f -
```

`issuer.cert-manager.io/probe created (server dry run)` means it is ready. An `x509` or `connection refused`
error means wait a minute and run it again.

### 7.4 KMM

Upstream KMM v2.7.0. Its install files use `:latest` image tags. The five `sed` lines pin each image to the v2.7.0
release build by digest, so exactly the reviewed image runs. Skip this step if section 5 found KMM.

```bash
# [computer]
kubectl kustomize "https://github.com/kubernetes-sigs/kernel-module-management/config/default?ref=v2.7.0" > kmm.yaml
sed -i.bak \
 -e 's#kernel-module-management-worker:latest#kernel-module-management-worker:v20260812-v2.7.0@sha256:5237c1d570525c0f5de0ca2dcb0f4dda7dfd838b71a02830e821992255af5678#' \
 -e 's#kaniko-project/executor:latest#kaniko-project/executor:v1.24.0@sha256:4e7a52dd1f14872430652bb3b027405b8dfd17c4538751c620ac005741ef9698#' \
 -e 's#kernel-module-management-signimage:latest#kernel-module-management-signimage:v20260812-v2.7.0@sha256:62aa54725ee70c3407f4eef54b9a0b55e8dbd423d728c521460efe2fca8508a9#' \
 -e 's#kernel-module-management-operator:latest#kernel-module-management-operator:v20260812-v2.7.0@sha256:d01bf7e55bc69c98b99c0f2c6bd59cf2ded91c83d638ffbaaba3c81d0c940870#' \
 -e 's#kernel-module-management-webhook-server:latest#kernel-module-management-webhook-server:v20260812-v2.7.0@sha256:0b45af84b0b316f71cd2ddfce772b85516899962fa5fb68d565ee4396d0b5a98#' \
 kmm.yaml
grep -c ':latest' kmm.yaml                     # 0
kubectl apply --server-side -f kmm.yaml
kubectl -n kmm-operator-system wait --for=condition=Available deploy --all --timeout=300s
```

### 7.5 VAST's package, with five changes

VAST's `vastnfs-kmm-operator` holds the Module and the build instructions. Get it at the commit this guide was
tested with:

```bash
# [computer]
git clone https://github.com/vast-data/vastnfs-kmm-operator.git
cd vastnfs-kmm-operator
git checkout 913061199270d108092b1031408bbabcdbcbcd56
```

Then apply the five changes below:

- **Four fix the build** on Rocky Linux 9.5 with SELinux enforcing. Each was found because the build failed
  without it.
- **The fifth makes the Module select only labelled nodes.**

Each added line is marked `vast-k8s-kit`.

| Change | Why |
|---|---|
| `ENV PATH=...` in the build | KMM's image builder (kaniko) does not pass `PATH` to the build's commands. VAST's `download.sh` then stops with "this script requires a Python interpreter" |
| The node's exact `kernel-devel` from the Rocky Linux archive, checked against Rocky's signing key | The build image has only the current Rocky point release. For an older kernel, such as `5.14.0-503.14.1.el9_5`, VAST's `dnf install kernel-devel-KERNEL` finds nothing. Runs only when that install fails |
| The link `/lib/modules/KERNEL/build` to `/usr/src/kernels/KERNEL` | VAST's `build.sh` requires it, and `kernel-devel` installed in a container does not create it |
| Going on when the copy of the node's `/lib/modules` is denied | With SELinux enforcing, the build pod cannot read the node's module tree (`cp: cannot stat ... Permission denied`), and VAST's step fails the build. The copy is optional: the headers come from `kernel-devel` |
| Module `selector: {vast-nfs-client: "true"}` | VAST's Module selects every node (`selector: {}`), control plane included, as soon as it is applied. With a label you choose the nodes, one at a time |

Save the patch with the copy button, so it is pasted exactly:

```bash
# [computer], in vastnfs-kmm-operator/
cat > vast-guide.patch <<'PATCH'
diff --git a/k8s/overlays/vanilla/base/vastnfs-kmm-build-dockerfile.cm.yaml b/k8s/overlays/vanilla/base/vastnfs-kmm-build-dockerfile.cm.yaml
index 1c10d7e..304518a 100644
--- a/k8s/overlays/vanilla/base/vastnfs-kmm-build-dockerfile.cm.yaml
+++ b/k8s/overlays/vanilla/base/vastnfs-kmm-build-dockerfile.cm.yaml
@@ -22,2 +22,4 @@ data:
     ARG VASTNFS_VERSION
+    # vast-k8s-kit: kaniko does not pass PATH to RUN commands
+    ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
     ARG VASTNFS_SOURCE_URL=
@@ -221,2 +223,12 @@ data:
             (dnf install -y kernel-devel-${KERNEL_FULL_VERSION} || \
+             (K=${KERNEL_FULL_VERSION}; A=${K##*.}; R=$(echo "$K" | sed -n 's/.*\.el\([0-9]*\)_\([0-9]*\)\..*/\1.\2/p'); B=; \
+              echo "vast-k8s-kit: kernel-devel-$K is not in the build image's repositories; trying the Rocky Linux $R archive"; \
+              [ -n "$R" ] && for b in https://dl.rockylinux.org/vault/rocky/$R https://dl.rockylinux.org/pub/rocky/$R; do \
+                if curl -fsI "$b/AppStream/$A/os/Packages/k/kernel-devel-$K.rpm" >/dev/null; then B=$b; break; fi; done; \
+              [ -n "$B" ] && echo "vast-k8s-kit: kernel-devel-$K from $B" && \
+              curl -fsSL -o "/tmp/kernel-devel-$K.rpm" "$B/AppStream/$A/os/Packages/k/kernel-devel-$K.rpm" && \
+              (rpm --import "/etc/pki/rpm-gpg/RPM-GPG-KEY-Rocky-${R%%.*}" 2>/dev/null || rpm --import /etc/pki/rpm-gpg/RPM-GPG-KEY-rockyofficial) && \
+              rpm -K "/tmp/kernel-devel-$K.rpm" && \
+              dnf install -y "/tmp/kernel-devel-$K.rpm" && rm -f "/tmp/kernel-devel-$K.rpm") || \
+
              echo "WARNING: Exact kernel headers package not found: kernel-devel-${KERNEL_FULL_VERSION}") && \
@@ -279,3 +291,3 @@ data:
             if [ ! -e "/lib/modules/${KERNEL_FULL_VERSION}" ]; then \
-                cp -a "/host/lib/modules/${KERNEL_FULL_VERSION}" "/lib/modules/${KERNEL_FULL_VERSION}"; \
+                cp -a "/host/lib/modules/${KERNEL_FULL_VERSION}" "/lib/modules/${KERNEL_FULL_VERSION}" 2>/dev/null || { echo "vast-k8s-kit: the host module tree is not readable (SELinux); going on without it"; rm -rf "/lib/modules/${KERNEL_FULL_VERSION}"; }; \
             fi; \
@@ -379,2 +391,6 @@ data:
     # Build VAST NFS
+    # vast-k8s-kit: VAST's build.sh needs /lib/modules/KERNEL/build; kernel-devel in a container does not create it
+    RUN K=${KERNEL_FULL_VERSION}; if [ -d "/usr/src/kernels/$K" ] && [ ! -e "/lib/modules/$K/build" ]; then \
+          mkdir -p "/lib/modules/$K" && ln -s "/usr/src/kernels/$K" "/lib/modules/$K/build" && echo "vast-k8s-kit: linked /lib/modules/$K/build"; fi
+
     RUN echo "=== Building VAST NFS source ===" && \
diff --git a/k8s/overlays/vanilla/base/vastnfs.module.yaml b/k8s/overlays/vanilla/base/vastnfs.module.yaml
index 36bdc1f..bd4fa73 100644
--- a/k8s/overlays/vanilla/base/vastnfs.module.yaml
+++ b/k8s/overlays/vanilla/base/vastnfs.module.yaml
@@ -5,3 +5,4 @@ metadata:
 spec:
-  selector: {}  # Empty selector - deploys to all nodes
+  selector:  # vast-nfs-client: only nodes with this label get the VAST NFS client
+    vast-nfs-client: "true"
   moduleLoader:

PATCH
git apply vast-guide.patch && git diff --stat      # 2 files changed
```

### 7.6 Render, review, apply

The kustomize overlay plus `envsubst` produces what VAST's `make build-installer` produces. Only the six variables
listed are replaced. `${KERNEL_FULL_VERSION}` stays, and KMM fills it in for each node's kernel.

**`BUILD_IMAGE`** is the image used to build for kernels that are not Enterprise Linux:

- **Rocky, RHEL, Alma, Fedora and SUSE kernels** always build in VAST's matching image (`rockylinux:9`,
  `rockylinux:8`, `fedora`, `opensuse/leap`), so for them the value does not matter.
- **Ubuntu or Debian nodes:** set it to the nodes' release, for example `ubuntu:22.04` or `debian:12`.

```bash
# [computer], in vastnfs-kmm-operator/
export BUILD_IMAGE=rockylinux:9
export NAMESPACE=$KMM_NS VASTNFS_SOURCE_URL='""'
export KMM_IMG="$KMM_IMG_REPO:\${KERNEL_FULL_VERSION}-vastnfs-$VASTNFS_VERSION"
OVL=k8s/overlays/vanilla/base; [ -z "${KMM_PULL_SECRET:-}" ] || OVL=k8s/overlays/vanilla/with-pull-secret
kubectl kustomize $OVL |
  envsubst '$VASTNFS_VERSION $VASTNFS_SOURCE_URL $KMM_IMG $NAMESPACE $KMM_PULL_SECRET $BUILD_IMAGE' > vastnfs.yaml
grep -n 'vast-nfs-client\|containerImage' vastnfs.yaml | head -3
```

Review `vastnfs.yaml`. It holds the namespace (privileged Pod Security labels), a service account, the build
instructions (a ConfigMap), a small kernel-headers DaemonSet that VAST's build can fall back to, and the
`Module`. The Module's selector must be `vast-nfs-client: "true"`, and the image must be your repository. Apply it:

```bash
kubectl apply -f vastnfs.yaml
kubectl -n $KMM_NS get module vastnfs
```

No node has the label yet, so nothing is built or loaded.

### 7.7 Load the client, one node at a time

**Repeat 7.7 for each node** that should get the client, one node at a time. Its pods move to other nodes while
you work on it. The first node of each kernel version also waits for the build, which takes about 5 to 15
minutes. Later nodes with the same kernel reuse the image.

**Step 1: pick the node and drain it.** **[computer]**

```bash
NODE=worker-1                                   # CHANGE for each node
kubectl cordon $NODE
kubectl drain $NODE --ignore-daemonsets --delete-emptydir-data --timeout=600s
```

**Step 2: free the in-tree NFS modules.** **[node]** as root, on that node:

```bash
findmnt -t nfs,nfs4                     # must print nothing; unmount anything listed first
systemctl stop nfs-client.target rpc-gssd rpc-statd rpc-statd-notify nfs-idmapd rpcbind.socket rpcbind 2>/dev/null
umount /var/lib/nfs/rpc_pipefs /run/rpc_pipefs 2>/dev/null
rmmod nfsv4 nfsv3 nfs nfsd rpcsec_gss_krb5 auth_rpcgss nfs_acl lockd nfs_ssc compat_nfs_ssc rpcrdma sunrpc
lsmod | grep -wE '^(sunrpc|nfs|lockd)'  # must print nothing
```

Messages such as `Module nfsd is not currently loaded` are fine: those modules were not in use. `Module sunrpc is
in use` means something still holds NFS: see [section 15](#15-troubleshooting).

**Step 3: label the node.** KMM builds the image for this kernel if your registry lacks it, then loads the client.
**[computer]**

```bash
kubectl label node $NODE vast-nfs-client=true
kubectl -n $KMM_NS get pods -o wide -w          # a -build- pod (first node of a kernel), then a worker pod on $NODE; Ctrl-C when done
kubectl get nodes -l kmm.node.kubernetes.io/$KMM_NS.vastnfs.ready    # $NODE is listed: loaded
```

**Step 4: start the NFS helper services and check.** **[node]**

```bash
systemctl start rpcbind.socket rpc-statd nfs-client.target 2>/dev/null
cat /sys/module/sunrpc/parameters/nfs_bundle_version     # the VAST NFS version, e.g. 4.5.10.hf2
lsmod | grep -wE '^(sunrpc|nfs|nfsv3|nfsv4|lockd)'
```

The in-tree `sunrpc` module has no `nfs_bundle_version`, so a version there proves that VAST's client is loaded.

**Step 5: put the node back in service.** **[computer]**

```bash
kubectl uncordon $NODE
```

Then go back to step 1 with the next node.

**After a node reboots**, KMM loads the client again, and the node gets its `...vastnfs.ready` label back. If the
label does not come back within a few minutes, the in-tree NFS modules were loaded first at boot. Repeat steps 2
and 4 on that node, and KMM then loads the client.

---

## 8. COSI controller

COSI (Container Object Storage Interface) adds the bucket API to Kubernetes: `BucketClaim`, `BucketAccess` and
their classes. It is installed once per cluster. Skip this section if section 5 found its CRDs.

Upstream v0.2.2. Its install files use a staging controller image; the `sed` line uses the released v0.2.2 image.

```bash
# [computer]
kubectl kustomize "https://github.com/kubernetes-sigs/container-object-storage-interface/?ref=v0.2.2" > cosi-controller.yaml
sed -i.bak 's#gcr.io/k8s-staging-sig-storage/objectstorage-controller:.*#registry.k8s.io/sig-storage/objectstorage-controller:v0.2.2#' cosi-controller.yaml
grep -n 'image:' cosi-controller.yaml           # registry.k8s.io/sig-storage/objectstorage-controller:v0.2.2
kubectl create -f cosi-controller.yaml
kubectl -n container-object-storage-system rollout status deploy/container-object-storage-controller --timeout=300s
```

---

## 9. VAST CSI driver

### 9.1 Namespaces

The CSI node pods are privileged, so their namespaces allow it under Pod Security Admission. **[computer]**

```bash
cat <<EOF | kubectl apply -f -
apiVersion: v1
kind: Namespace
metadata:
  name: $CSI_NS
  labels: {pod-security.kubernetes.io/enforce: privileged, pod-security.kubernetes.io/audit: privileged, pod-security.kubernetes.io/warn: privileged}
---
apiVersion: v1
kind: Namespace
metadata:
  name: $COSI_NS
  labels: {pod-security.kubernetes.io/enforce: privileged, pod-security.kubernetes.io/audit: privileged, pod-security.kubernetes.io/warn: privileged}
EOF
```

### 9.2 The charts, checked

```bash
# [computer]
curl -fsSLO https://github.com/vast-data/vast-csi/releases/download/helm-vastcsi-$DRIVER_VERSION/vastcsi-$DRIVER_VERSION.tgz
curl -fsSLO https://github.com/vast-data/vast-csi/releases/download/helm-vastcosi-$DRIVER_VERSION/vastcosi-$DRIVER_VERSION.tgz
echo "$VASTCSI_SHA  vastcsi-$DRIVER_VERSION.tgz"   | sha256sum -c     # macOS: shasum -a 256 -c
echo "$VASTCOSI_SHA  vastcosi-$DRIVER_VERSION.tgz" | sha256sum -c
```

Both must say `OK`. Delete any file that does not, and download it again.

### 9.3 The management secret

The charts read the VMS address and token from a secret named `vast-mgmt`. Use the token from section 6, or read
it again with the same `read -rsp` line. The secret is created with `create`, not `apply`: `apply` would copy the
token into an annotation.

```bash
# [computer]
printf %s "$VMS_TOKEN" | kubectl -n $CSI_NS create secret generic vast-mgmt \
  --from-literal=endpoint=$VMS_HOST --from-file=token=/dev/stdin ${VMS_CA_FILE:+--from-file=ssl_cert=$VMS_CA_FILE}
```

### 9.4 Values and install

`csi-values.yaml` defines the storage class, plus the multipath class if you did section 7 and the snapshot class
if `SNAPSHOT_CLASS` is set:

```bash
# [computer]
cat > csi-values.yaml <<EOF
verifySsl: true
kubeletPath: "$KUBELET_PATH"
node:
  propagateHostMountOptions: false
storageClasses:
  $STORAGE_CLASS:
    secretName: vast-mgmt
    secretNamespace: $CSI_NS
    vipPool: "$VIP_POOL"
    viewPolicy: "$NFS_POLICY"
    storagePath: "$CSI_PATH"
    setDefaultStorageClass: false
    mountOptions: []
EOF
```

Only with the VAST NFS client (section 7), add the multipath class. Its mount options open eight connections
spread over every VIP. The `remoteports=` value is your VIPs as ranges `A-B` joined with `~`, exactly as in the pool:

```bash
cat >> csi-values.yaml <<EOF
  $MULTIPATH_CLASS:
    secretName: vast-mgmt
    secretNamespace: $CSI_NS
    vipPool: "$VIP_POOL"
    viewPolicy: "$NFS_POLICY"
    storagePath: "$CSI_PATH"
    setDefaultStorageClass: false
    mountOptions: ["nconnect=8", "noatime", "nodiratime", "rsize=1048576", "wsize=1048576", "tcp", "vers=3", "remoteports=172.16.0.10-172.16.0.13"]
EOF
```

Change `remoteports=` to your pool's ranges before you run it.

Only if `SNAPSHOT_CLASS` is set:

```bash
cat >> csi-values.yaml <<EOF
snapshotClasses:
  $SNAPSHOT_CLASS:
    secretName: vast-mgmt
    secretNamespace: $CSI_NS
    setDefaultSnapshotClass: false
EOF
```

Review the file, then install:

```bash
helm upgrade --install vastcsi vastcsi-$DRIVER_VERSION.tgz -n $CSI_NS -f csi-values.yaml --wait --timeout 10m
kubectl get storageclass                        # vast-nfs (and vast-nfs-multipath)
kubectl -n $CSI_NS get pods -o wide             # csi-vast-controller, and csi-vast-node on every node
```

### 9.5 OpenShift instead: the VAST CSI Operator

**Not run on OpenShift yet.** It was built from VAST's and Red Hat's documentation; try it on a test cluster first.
The operator is Red Hat certified. Use the namespace YAML of 9.1 without the `labels:` lines (OpenShift uses
SCCs), then:

```bash
# [computer]
cat <<EOF | oc apply -f -
apiVersion: operators.coreos.com/v1
kind: OperatorGroup
metadata: {name: vast-csi-operator, namespace: $CSI_NS}
spec: {targetNamespaces: [$CSI_NS]}
---
apiVersion: operators.coreos.com/v1alpha1
kind: Subscription
metadata: {name: vast-csi-operator, namespace: $CSI_NS}
spec:
  channel: stable
  name: vast-csi-operator
  source: certified-operators
  sourceNamespace: openshift-marketplace
  installPlanApproval: Manual
  startingCSV: vast-csi-operator.v$DRIVER_VERSION
EOF
oc -n $CSI_NS get installplan -w                # Ctrl-C when one appears for vast-csi-operator.v2.7.4
oc -n $CSI_NS patch installplan INSTALLPLAN_NAME --type merge -p '{"spec":{"approved":true}}'
oc -n $CSI_NS get csv -w                        # Ctrl-C at Succeeded
```

The three resources: the driver, the VMS connection (the token goes in through a pipe), and the storage class:

```bash
cat <<EOF | oc apply -f -
apiVersion: storage.vastdata.com/v1
kind: VastCSIDriver
metadata: {name: csi.vastdata.com, namespace: $CSI_NS}
spec: {driverType: nfs, verifySsl: true, applySecurityContextConstraints: true}
EOF
printf 'apiVersion: storage.vastdata.com/v1\nkind: VastCluster\nmetadata: {name: vast-cluster, namespace: %s}\nspec:\n  endpoint: "%s"\n  token: "%s"\n' \
  "$CSI_NS" "$VMS_HOST" "$VMS_TOKEN" | oc apply -f -
cat <<EOF | oc apply -f -
apiVersion: storage.vastdata.com/v1
kind: VastStorage
metadata: {name: $STORAGE_CLASS, namespace: $CSI_NS}
spec:
  driverType: nfs
  provisioner: csi.vastdata.com
  secretName: vast-cluster
  secretNamespace: $CSI_NS
  vipPool: "$VIP_POOL"
  viewPolicy: "$NFS_POLICY"
  storagePath: "$CSI_PATH"
  allowVolumeExpansion: true
  reclaimPolicy: Delete
  setDefaultStorageClass: false
  mountOptions: []
  createSnapshotClass: true
EOF
```

`printf` is a shell built-in, so the token does not appear in the process list. With a private VMS CA, add
`sslCert:` with the PEM to the `VastCluster` spec. The token lives in the `VastCluster` object: keep read access
to that namespace tight.

---

## 10. VAST COSI driver

Helm on every platform. It needs its own copy of the management secret. **[computer]**

```bash
printf %s "$VMS_TOKEN" | kubectl -n $COSI_NS create secret generic vast-mgmt \
  --from-literal=endpoint=$VMS_HOST --from-file=token=/dev/stdin ${VMS_CA_FILE:+--from-file=ssl_cert=$VMS_CA_FILE}
cat > cosi-values.yaml <<EOF
verifySsl: true
bucketClasses:
  $BUCKET_CLASS:
    secretName: vast-mgmt
    secretNamespace: $COSI_NS
    vipPool: "$VIP_POOL"
    viewPolicy: "$S3_POLICY"
    storagePath: "$COSI_PATH"
    scheme: "$S3_SCHEME"
bucketAccessClasses:
  $BUCKET_ACCESS_CLASS: {}
EOF
helm upgrade --install vastcosi vastcosi-$DRIVER_VERSION.tgz -n $COSI_NS -f cosi-values.yaml --wait --timeout 10m
kubectl get bucketclass,bucketaccessclass
unset VMS_TOKEN                                 # the token is now only in the cluster
```

**OpenShift:** the COSI provisioner runs as root, which the default SCC refuses. Before `helm`, run:

```bash
oc -n $COSI_NS create rolebinding vastcosi-anyuid --clusterrole=system:openshift:scc:anyuid \
  --serviceaccount=$COSI_NS:vastcosi-objectstorage-provisioner-sa
```

---

## 11. Verify

Read-only. **[computer]**

```bash
kubectl get csidriver csi.vastdata.com
kubectl -n $CSI_NS get pods                               # all Running, READY n/n
kubectl -n $COSI_NS get pods
kubectl -n container-object-storage-system get pods
kubectl get storageclass,volumesnapshotclass,bucketclass,bucketaccessclass
kubectl get nodes -l kmm.node.kubernetes.io/$KMM_NS.vastnfs.ready   # with the VAST NFS client: every labelled node
```

---

## 12. Test with a volume, a bucket and a pod

This creates namespace `vast-test` with a 1 GiB volume, a bucket and a pod with two containers: `app` mounts the
volume at `/data`, and `s3` gets the bucket's keys at `/cosi/BucketInfo`. **Deleting it later deletes their data
on VAST.**

To test multipath (section 7), set `TCLASS=$MULTIPATH_CLASS` and keep the `nodeSelector` line. Otherwise use
`TCLASS=$STORAGE_CLASS` and delete the two `nodeSelector` lines.

```bash
# [computer]
TCLASS=$STORAGE_CLASS
cat <<EOF | kubectl apply -f -
apiVersion: v1
kind: Namespace
metadata: {name: vast-test}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: vast-test-pvc, namespace: vast-test}
spec:
  accessModes: [ReadWriteMany]
  resources: {requests: {storage: 1Gi}}
  storageClassName: $TCLASS
---
apiVersion: objectstorage.k8s.io/v1alpha1
kind: BucketClaim
metadata: {name: vast-test-bucket, namespace: vast-test}
spec: {bucketClassName: $BUCKET_CLASS, protocols: [s3]}
---
apiVersion: objectstorage.k8s.io/v1alpha1
kind: BucketAccess
metadata: {name: vast-test-bucket-access, namespace: vast-test}
spec: {bucketClaimName: vast-test-bucket, bucketAccessClassName: $BUCKET_ACCESS_CLASS, credentialsSecretName: vast-test-bucket-creds}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: vast-test, namespace: vast-test}
spec:
  replicas: 1
  selector: {matchLabels: {app: vast-test}}
  template:
    metadata: {labels: {app: vast-test}}
    spec:
      nodeSelector:
        kmm.node.kubernetes.io/$KMM_NS.vastnfs.ready: ""
      containers:
        - name: app
          image: busybox:1.36@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662
          command: ["sh", "-c", "trap 'exit 0' TERM; sleep infinity & wait"]
          volumeMounts: [{name: data, mountPath: /data}, {name: cosi, mountPath: /cosi, readOnly: true}]
        - name: s3
          image: amazon/aws-cli:2.43.1@sha256:2de590534d04800079d89d571cd7721f7e4b17112e8775e4f7f1fc68609de6cc
          command: ["sh", "-c", "trap 'exit 0' TERM; sleep infinity & wait"]
          volumeMounts: [{name: cosi, mountPath: /cosi, readOnly: true}]
      volumes:
        - {name: data, persistentVolumeClaim: {claimName: vast-test-pvc}}
        - {name: cosi, secret: {secretName: vast-test-bucket-creds}}
EOF
```

**The volume, the bucket and the pod:**

```bash
kubectl -n vast-test wait pvc/vast-test-pvc --for=jsonpath='{.status.phase}'=Bound --timeout=180s
kubectl -n vast-test wait bucketclaim/vast-test-bucket --for=jsonpath='{.status.bucketReady}'=true --timeout=180s
kubectl -n vast-test wait bucketaccess/vast-test-bucket-access --for=jsonpath='{.status.accessGranted}'=true --timeout=180s
kubectl -n vast-test rollout status deploy/vast-test --timeout=300s
```

**A file on the volume:**

```bash
kubectl -n vast-test exec deploy/vast-test -c app -- sh -c 'echo hello > /data/test.txt && cat /data/test.txt'
kubectl -n vast-test exec deploy/vast-test -c app -- grep ' /data ' /proc/mounts     # VIP:/k8s/csi/... nfs vers=3 ...
```

**Multipath, with the VAST NFS client only:**

```bash
kubectl -n vast-test exec deploy/vast-test -c app -- cat /sys/module/sunrpc/parameters/nfs_bundle_version
kubectl -n vast-test exec deploy/vast-test -c app -- sh -c \
  'awk "/^device /{f=index(\$0,\" mounted on /data \")>0} f && \$1==\"xprt:\"" /proc/self/mountstats | wc -l'
```

The first command prints the VAST NFS version. The second counts the NFS connections of `/data`: more than 1 means
multipath (8 with `nconnect=8`).

**An object in the bucket** (`--no-verify-ssl`: S3 VIP certificates often do not name the VIP address):

```bash
kubectl -n vast-test exec deploy/vast-test -c s3 -- bash -c '
BI=$(cat /cosi/BucketInfo)
get(){ printf "%s" "$BI" | sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" | head -1; }
export AWS_ACCESS_KEY_ID=$(get accessKeyID) AWS_SECRET_ACCESS_KEY=$(get accessSecretKey) AWS_DEFAULT_REGION=us-east-1
EP=$(get endpoint); case "$EP" in http*) ;; *) EP="https://$EP";; esac
echo hello > /tmp/t.txt
aws --endpoint-url "$EP" --no-verify-ssl s3 cp /tmp/t.txt "s3://$(get bucketName)/t.txt" 2>/dev/null &&
aws --endpoint-url "$EP" --no-verify-ssl s3 ls "s3://$(get bucketName)/" 2>/dev/null'
```

It lists `t.txt`. With `S3_SCHEME=http`, change `https://` to `http://`. The keys stay inside the pod. On VAST, the
VMS UI shows the new view under `CSI_PATH` and the bucket under `COSI_PATH`.

**Remove the test.** This deletes the volume and the bucket, and their data on VAST:

```bash
kubectl delete namespace vast-test --timeout=300s
```

---

## 13. Use it in your applications

A volume. Many pods may share it (`ReadWriteMany`), and the requested size becomes the quota on VAST:

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: my-data, namespace: my-app}
spec:
  accessModes: [ReadWriteMany]
  resources: {requests: {storage: 100Gi}}
  storageClassName: vast-nfs
```

A bucket and its keys. Mount the secret `my-bucket-creds`: its `BucketInfo` key holds the endpoint, the bucket name
and the keys.

```yaml
apiVersion: objectstorage.k8s.io/v1alpha1
kind: BucketClaim
metadata: {name: my-bucket, namespace: my-app}
spec: {bucketClassName: vast-s3, protocols: [s3]}
---
apiVersion: objectstorage.k8s.io/v1alpha1
kind: BucketAccess
metadata: {name: my-bucket-access, namespace: my-app}
spec: {bucketClaimName: my-bucket, bucketAccessClassName: vast-s3-key, credentialsSecretName: my-bucket-creds}
```

**The multipath class** works only on nodes that run the VAST NFS client. The Linux NFS client refuses its mount
options, so keep those pods on the right nodes with
`nodeSelector: {kmm.node.kubernetes.io/vastnfs-kmm.vastnfs.ready: ""}`.

**Deleting a claim deletes its data on VAST.**

---

## 14. Uninstall

The reverse order of the install. **Remove only what you installed.** A cert-manager, KMM or COSI controller that
was there before (section 5) stays.

**Step 1: nothing may still hold data on VAST.** Each of these lists must be empty. Delete what they show, which
deletes its data on VAST:

```bash
# [computer]
kubectl get pvc -A | grep -E " ($STORAGE_CLASS|$MULTIPATH_CLASS) "
kubectl get volumesnapshot -A
kubectl get bucketclaim -A
```

**Step 2: the drivers.**

```bash
helm uninstall vastcosi -n $COSI_NS --wait
kubectl -n $COSI_NS delete secret vast-mgmt
helm uninstall vastcsi -n $CSI_NS --wait
kubectl -n $CSI_NS delete secret vast-mgmt
kubectl delete namespace $COSI_NS $CSI_NS
```

**OpenShift**, in place of `helm uninstall vastcsi`:

```bash
oc -n $CSI_NS delete vaststorage --all
oc -n $CSI_NS delete vastcluster --all
oc -n $CSI_NS delete vastcsidriver --all
oc -n $CSI_NS delete subscription vast-csi-operator
oc -n $CSI_NS delete csv -l operators.coreos.com/vast-csi-operator.$CSI_NS
oc -n $CSI_NS delete operatorgroup vast-csi-operator
```

Also delete the `vastcosi-anyuid` role binding.

**Step 3: the COSI controller**, if you installed it in section 8. Other COSI drivers may use it too:

```bash
kubectl delete -f cosi-controller.yaml
```

**Step 4: the VAST NFS client**, if you did section 7. **Repeat for each labelled node**, one at a time.

[computer]:

```bash
NODE=worker-1                                   # CHANGE for each node
kubectl cordon $NODE
kubectl drain $NODE --ignore-daemonsets --delete-emptydir-data --timeout=600s
```

[node], as root. This unloads VAST's client in a dependency-safe order:

```bash
findmnt -t nfs,nfs4                     # must print nothing
systemctl stop nfs-client.target rpc-gssd rpc-statd rpc-statd-notify nfs-idmapd rpcbind.socket rpcbind 2>/dev/null
umount /var/lib/nfs/rpc_pipefs /run/rpc_pipefs 2>/dev/null
rmmod nfsv4 nfsv3 nfs nfsd rpcsec_gss_krb5 auth_rpcgss nfs_acl lockd nfs_ssc compat_nfs_ssc rpcrdma sunrpc
lsmod | grep -wE '^(sunrpc|nfs|lockd)'  # must print nothing
```

[computer]. KMM then removes the node's `...vastnfs.ready` label:

```bash
kubectl label node $NODE vast-nfs-client-
```

[node]. The in-tree client loads again with the services, or at the next NFS mount:

```bash
systemctl start rpcbind.socket rpc-statd nfs-client.target 2>/dev/null
modprobe nfs
cat /sys/module/sunrpc/parameters/nfs_bundle_version 2>&1    # "No such file": the in-tree client
```

[computer]:

```bash
kubectl uncordon $NODE
```

After the last node:

```bash
# [computer], in vastnfs-kmm-operator/
kubectl delete -f vastnfs.yaml --timeout=120s
kubectl delete -f ../kmm.yaml                   # only if you installed KMM in 7.4
kubectl delete -f ../cert-manager.yaml          # only if you installed cert-manager in 7.3
kubectl delete namespace vast-registry          # only if you ran the test registry
```

Also undo the plain-HTTP registry setting of 7.2 on each node, if the registry is gone.

**Step 5: on VAST.** Revoke the API token when you no longer need it: [VMS UI] Administrators > API Tokens.

---

## 15. Troubleshooting

Start with the commands of the layer that fails:

| Layer | Look at |
|---|---|
| A claim | `kubectl describe pvc NAME` / `kubectl describe bucketclaim NAME`: the Events at the end |
| CSI controller | `kubectl -n vast-csi logs deploy/csi-vast-controller -c csi-vast-plugin` |
| CSI on a node | `kubectl -n vast-csi logs POD_ON_THAT_NODE -c csi-vast-plugin` (pods of `ds/csi-vast-node`; `kubectl get pods -o wide` shows the node) |
| COSI | `kubectl -n vast-cosi logs deploy/cosi-vast-provisioner -c cosi-vast-plugin`, and `-c objectstorage-provisioner` |
| KMM | `kubectl -n vastnfs-kmm get pods,module`, `kubectl -n vastnfs-kmm logs POD`, `kubectl -n kmm-operator-system logs deploy/kmm-operator-controller` |
| A node | `journalctl -k --since -10min` (kernel: NFS, modules, SELinux), `ausearch -m avc -ts recent` (SELinux) |

### Drivers and claims

| Problem | Cause | Fix |
|---|---|---|
| Volume claim stays `Pending` | Wrong pool, policy or path, or the token's user is not in the tenant | The CSI controller's log names the VMS error. Check the values against section 6.1 |
| Pod stuck `ContainerCreating`, mount error | The node cannot reach the VIPs on 2049/111, or the NFS policy does not allow the node's IP | Run section 6.2 again. Check the policy's host rules |
| `Permission denied` writing to a volume | Root squash on the NFS view policy | Turn root squash off in the policy (section 3) |
| Rocky/RHEL: mount works, but the pod gets `Permission denied` | SELinux | `ausearch -m avc -ts recent` on the node. Denials on `nfs_t` for containers: `setsebool -P virt_use_nfs 1` |
| Bucket fails with `HTTP 400` | `COSI_PATH` is an S3 view or inside one | Choose a folder outside any S3 view, then install COSI again with the new value |
| Bucket fails with `404 ... user ... was not found` | A Cluster Admin's token | Replace secret `vast-mgmt` in `vast-cosi` with the Tenant Admin's token, then `kubectl -n vast-cosi rollout restart deploy` |
| `x509: certificate signed by unknown authority` from VMS | VMS uses a private CA | Recreate `vast-mgmt` with `--from-file=ssl_cert=CA.pem` (both namespaces) |
| `helm install vastcsi`: `no matches for kind VolumeSnapshotClass` | No snapshot CRDs | Install the external-snapshotter, or remove `snapshotClasses` from `csi-values.yaml` |
| CSI node pods `CreateContainerError`, or volumes never mount on k0s or microk8s | Wrong kubelet folder | Set `kubeletPath` in `csi-values.yaml` (section 4), then `helm upgrade` |
| Namespace pods refused: `violates PodSecurity "restricted"` | Pod Security labels missing | Apply the namespaces of 9.1 |
| OpenShift: COSI provisioner pod not created | SCC: it runs as root | The `anyuid` role binding of section 10, then `oc -n vast-cosi rollout restart deploy` |
| OpenShift: operator stays `UpgradePending` | Manual install plan not approved | `oc -n vast-csi get installplan`, approve it |

### The VAST NFS client (KMM)

| Problem | Cause | Fix |
|---|---|---|
| `kubectl apply -f kmm.yaml`: `x509: certificate signed by unknown authority` | cert-manager's webhook not ready yet | The dry run of 7.3, then apply again |
| Nothing happens after `kubectl label node` | No KMM, or the Module's selector differs | `kubectl -n vastnfs-kmm get module vastnfs -o yaml`: selector `vast-nfs-client: "true"` |
| Build pod fails within seconds | The registry refuses the push | The upload test of 7.1. `500`: registry storage (a hostPath on SELinux nodes). `401`: pull secret |
| Build: `this script requires a Python interpreter` | The PATH fix of 7.5 is missing | `git diff --stat` in `vastnfs-kmm-operator`, apply the patch, render and apply again |
| Build: `kernel-devel ... not found`, then `No package ... in the archive` | The node's kernel is not a Rocky Linux build, and the build image's repositories lack it | See section 16 for your flavor. CentOS Stream and Oracle UEK kernels are not covered: ask your VAST SE |
| Build: `Some dependencies are missing: kernel-devel` | The `/lib/modules/KERNEL/build` link fix is missing | The patch of 7.5 |
| Build: `cp: cannot stat '/host/lib/modules/...': Permission denied` | The SELinux fix is missing | The patch of 7.5 |
| The build pod disappears before you read its log | KMM deletes it when the build fails | Follow it while it runs: `kubectl -n vastnfs-kmm logs -f POD` |
| Worker pod `ImagePullBackOff`, `http: server gave HTTP response to HTTPS client` | The node pulls over HTTPS | 7.2 on that node |
| Worker pod `ImagePullBackOff`, `unauthorized` or `x509` | Registry login, or the node does not trust the registry's CA | The pull secret of 7.1, or install the registry's CA on the node |
| `rmmod: ERROR: Module sunrpc is in use` | Something still uses NFS on the node: a mount, the rpc services, or a VAST CSI node pod (`csi-nfs-services`) | `findmnt -t nfs,nfs4`, `systemctl list-units 'rpc*' 'nfs*'`. On a cluster that already runs the VAST CSI driver, delete that node's `csi-vast-node` pod and run the `rmmod` line at once, before the DaemonSet starts the pod again |
| Worker pod fails with `modprobe: ERROR: could not insert 'sunrpc': Permission denied` | Secure Boot, or SELinux | `mokutil --sb-state` on the node: with Secure Boot on, the module must be signed (VAST's package). Otherwise `ausearch -m avc -ts recent` |
| After a reboot the node's `...vastnfs.ready` label does not return | The in-tree NFS modules loaded first at boot | Steps 2 and 4 of 7.7 on that node |
| Multipath class: mount fails with `unknown option remoteports` | The pod landed on a node without the VAST NFS client | Use the `nodeSelector` of section 13 |
| Multipath: only 1 connection | `remoteports=` lists fewer VIPs, or the node cannot reach some VIPs | Check the class's `remoteports=` against the pool, and run 6.2 again |

---

## 16. Kubernetes distributions and Enterprise Linux flavors

### Kubernetes distributions

| Distribution | Kubelet folder (`KUBELET_PATH`) | Plain-HTTP registry setting (7.2) | Notes |
|---|---|---|---|
| kubeadm, vanilla | `/var/lib/kubelet` | containerd `hosts.toml`, or CRI-O | Workers have no role label. This guide's own label `vast-nfs-client` avoids needing one |
| RKE2 | `/var/lib/kubelet` | `/etc/rancher/rke2/registries.yaml` | **Tested** (1.35). Kubeconfig: `/etc/rancher/rke2/rke2.yaml` on a server node, with its `server:` address changed from 127.0.0.1 |
| k3s | `/var/lib/kubelet` | `/etc/rancher/k3s/registries.yaml` | Kubeconfig: `/etc/rancher/k3s/k3s.yaml` |
| k0s | `/var/lib/k0s/kubelet` | k0s's containerd drop-in folder: see k0s's private registry documentation | Not run |
| microk8s | `/var/snap/microk8s/common/var/lib/kubelet` | `/var/snap/microk8s/current/args/certs.d/HOST:PORT/hosts.toml` | Not run |
| OpenShift 4.18+ | Managed by the operator | Not needed: the internal registry | CSI by the operator (9.5). VAST NFS client: VAST's package and its OpenShift guide, not section 7 |
| EKS, AKS, GKE | `/var/lib/kubelet` | Use the cloud registry (HTTPS) | CSI and COSI as above. VAST NFS client: only on node images with a standard kernel and root access (no Bottlerocket or Container-Optimized OS). Not run |

### Enterprise Linux flavors (nodes)

These matter for the VAST NFS client only. CSI and COSI need nothing on the node beyond reaching VAST.

| Node OS | Kernel example | Builds in | `kernel-devel` for the build | Notes |
|---|---|---|---|---|
| Rocky Linux 9.x | `5.14.0-503.14.1.el9_5.x86_64` | `rockylinux:9` | The image's repositories, else the Rocky archive (7.5) | **Tested on 9.5**, SELinux enforcing |
| Rocky Linux 8.x | `4.18.0-553.el8_10.x86_64` | `rockylinux:8` | Same | Not run |
| RHEL 8 / 9 | `5.14.0-503.14.1.el9_5.x86_64` | `rockylinux:8` / `:9` | Rocky's package of the same version. Rocky rebuilds RHEL's kernels with the same version, usually | Check that the archive has your exact kernel: `curl -fsI https://dl.rockylinux.org/vault/rocky/9.5/AppStream/x86_64/os/Packages/k/kernel-devel-$(uname -r).rpm`, with your release in place of `9.5`. Not run |
| AlmaLinux 8 / 9 | as RHEL | `rockylinux:8` / `:9` | Same as RHEL | Not run |
| Oracle Linux 8 / 9, RHCK kernel | as RHEL | `rockylinux:8` / `:9` | Same as RHEL | Not run |
| Oracle Linux, UEK kernel | `5.15.0-...el9uek.x86_64` | `rockylinux:9` | **Not found**: Rocky has no UEK packages | Not covered. Boot the RHCK kernel, or ask your VAST SE |
| CentOS Stream 9 | `5.14.0-NNN.el9.x86_64` | `rockylinux:9` | **Not found**: Stream kernels are not in Rocky's repositories | Not covered. Ask your VAST SE |
| Rocky / RHEL 10 | `6.12.0-...el10_0.x86_64` | `BUILD_IMAGE` (VAST's mapping knows el8 and el9 only) | Set `BUILD_IMAGE=rockylinux:10` in 7.6 | Not run |
| Ubuntu, Debian | `5.15.0-91-generic` | `BUILD_IMAGE`: the nodes' release, e.g. `ubuntu:22.04` | `linux-headers-KERNEL` from the release's repositories | Not run. Mixed releases need one Module per release |
| SUSE / openSUSE | `5.14.21-150500.55-default` | `opensuse/leap` | `kernel-devel` of the same version | Not run |

**All flavors:**

- **SELinux.** Enforcing works for the build with the fixes of 7.5. Loading from KMM's pod is what KMM normally does
  under SELinux (for example on OpenShift).
- **Mixed kernels.** KMM builds one image per distinct kernel version, so mixed kernels are fine. Each distinct
  kernel costs one build.
- **Secure Boot.** Unsigned modules do not load. Check with `mokutil --sb-state`.
- **Firewalls.** `firewalld` or `ufw` on the nodes rarely blocks outgoing traffic. If 6.2 fails only on some nodes,
  check them.

---

## 17. Versions and sources

| Part | Version | Source |
|---|---|---|
| VAST CSI and COSI Helm charts | 2.7.4 | `github.com/vast-data/vast-csi` releases, checked by SHA-256 (section 4) |
| VAST CSI Operator (OpenShift) | 2.7.4, channel `stable` | Red Hat certified operators, package `vast-csi-operator` |
| COSI controller and CRDs | v0.2.2 | `github.com/kubernetes-sigs/container-object-storage-interface` |
| KMM | v2.7.0, images pinned by digest | `github.com/kubernetes-sigs/kernel-module-management` |
| cert-manager | v1.21.3, checked by SHA-256 | `github.com/cert-manager/cert-manager` |
| VAST NFS client packaging | `vastnfs-kmm-operator` @ `913061199270` | `github.com/vast-data/vastnfs-kmm-operator` |
| VAST NFS client | 4.5.10.hf2 | `vast-nfs.s3.amazonaws.com` |
| Test images | `busybox:1.36`, `amazon/aws-cli:2.43.1`, `registry:3.1.2`, pinned by digest except the registry | Docker Hub |

**Test status.** This was run end to end on RKE2 1.35 with three nodes on Rocky Linux 9.5, SELinux enforcing:

- **Checks:** VMS and all five VIPs reachable from every node.
- **CSI:** the volume was bound and written.
- **COSI:** the bucket was created, access was granted, and an object was written and listed.
- **VAST NFS client:** version 4.5.10.hf2, with 8 connections over every VIP.

The client's build ran with the same fixes as 7.5. Two steps were not run as written here:

- **The node switch (7.7) and its reverse (section 14, step 4).** The tested run used VAST's own node-preparation
  script for them. That script does the same thing: it unloads the in-tree modules, then loads VAST's.
- **Applying the Module.** The tested run applied it with VAST's `make install`.

Try them on one node first.

Related VAST documentation: *Deploy VAST CSI Driver* and *Deploy VAST COSI Driver* on `docs.vastdata.com`, and
`docs/` in `vastnfs-kmm-operator`.
