# VAST CSI, COSI and NFS multipath on OpenShift and Kubernetes

This kit connects an existing **OpenShift** or **Kubernetes** cluster to a VAST cluster:

| Part | Gives your applications | How it is installed |
|---|---|---|
| **VAST CSI driver** | Persistent volumes on VAST over NFS: one VAST view with a quota per volume claim | OpenShift: the Red Hat certified **VAST CSI Operator**. Kubernetes: VAST's **Helm chart** |
| **VAST COSI driver** | S3 buckets on VAST: one bucket view per bucket claim, and its keys in a secret | VAST's Helm chart, on both |
| **VAST NFS client**, optional | Faster NFS: each volume uses several connections spread over every VIP of the pool (multipath) | **Kernel Module Management (KMM)** builds and loads it on the nodes, with VAST's own `vastnfs-kmm-operator` package |

Everything runs from your computer with `kubectl` (or `oc`) and `helm`. Nothing logs in to the nodes.

Two scripts do the work, and every step also shows the plain commands, so you can run them by hand or put
the generated files in your GitOps repository:

- `generate-yaml.sh` writes **every YAML file** for your site into `out/`, from one settings file. It applies nothing.
- `vast-kit.sh` checks the cluster, installs, verifies, tests and uninstalls, from those files.

For a lab RKE2 cluster built from scratch on three VMs, see `../all-manual-guide.md` instead. Questions that
come up before or during setup (VAST settings, OpenShift, KMM, tokens, support) are answered in
[FAQ.md](FAQ.md).

## Contents

1. [What you need](#1-what-you-need)
2. [Prepare VAST](#2-prepare-vast)
3. [Your settings](#3-your-settings)
4. [Generate the YAML files](#4-generate-the-yaml-files)
5. [Check the cluster](#5-check-the-cluster)
6. [Install](#6-install)
7. [Verify and test](#7-verify-and-test)
8. [Use it in your applications](#8-use-it-in-your-applications)
9. [Uninstall](#9-uninstall)
10. [Troubleshooting](#10-troubleshooting)
11. [Versions, sources and test status](#11-versions-sources-and-test-status)

---

## 1. What you need

| Where | Requirement |
|---|---|
| Cluster | OpenShift 4.18 or later (the VAST CSI Operator 2.7.4 supports 4.18 to 5.0), or Kubernetes 1.25 or later |
| Cluster | You are **cluster admin** (`kubectl auth can-i '*' '*' -A` says yes), and `kubectl` points at this cluster: `oc login`, `kubectl config use-context NAME`, or `export KUBECONFIG=/path/to/kubeconfig` (RKE2: `/etc/rancher/rke2/rke2.yaml` on a server node, with its `server:` address changed from 127.0.0.1) |
| Cluster | Snapshot support, for the optional snapshot class: OpenShift has it. Other clusters need the [external-snapshotter](https://github.com/kubernetes-csi/external-snapshotter) CRDs and controller, or set `SNAPSHOT_CLASS=` |
| Nodes | Reach the VMS on TCP 443, and **every VIP of the pool** on TCP 2049 and 111 (NFS) and 443 (S3, or 80 with `http`) |
| Computer | `bash`, `curl`, `kubectl` 1.25+ (also on OpenShift: `generate-yaml.sh` uses its built-in kustomize; `oc` is optional), `helm` 3 or 4 |
| Computer, for `vast-kit.sh check-vast` | `python3` |
| Computer, only for the VAST NFS client | `git`, `make`, `perl`, `envsubst` (package `gettext`; macOS: `brew install gettext`) |
| VAST | Cluster 5.3.3 or later, and a VAST Cluster Admin to do section 2 |

**The VAST NFS client** replaces the Linux NFS modules in the node's kernel. Plan for it:

| | OpenShift | Kubernetes |
|---|---|---|
| Node OS | Red Hat CoreOS | Ubuntu, Debian, RHEL, Rocky, Alma, Fedora, SUSE, Flatcar, Talos and more (VAST's package detects it) |
| Where the built image goes | The cluster's internal registry, which must be enabled (`oc get configs.imageregistry.operator.openshift.io cluster -o jsonpath='{.spec.managementState}'` says `Managed`; it is often `Removed` on bare metal), or your registry in `KMM_IMG_REPO` | **Your registry**, which every node can pull from (`KMM_IMG_REPO`). None yet? A test one is in 6.4 |
| Which nodes | Every node, control plane included, unless you set `KMM_NODE_SELECTOR` (for example `node-role.kubernetes.io/worker=`) | Same; RKE2, k3s and kubeadm do not label workers, so label them first (6.4, step 3) |
| Secure Boot | Supported by VAST's package (`make install-secure-boot`), not by this kit | Same |
| Nodes during install | Nodes with NFS mounts in use can fail to load it: drain them first | `vast-kit.sh` drains each node in turn |
| Internet from the nodes | Red Hat's registries (the Driver Toolkit) and `vast-nfs.s3.amazonaws.com` | The build image's package mirrors and `vast-nfs.s3.amazonaws.com` |

---

## 2. Prepare VAST

**VAST terms used here**

| Term | Means |
|---|---|
| VMS | VAST Management Service: the VAST web UI and REST API, at the VMS address |
| Tenant | An isolated part of the VAST cluster with its own users, VIP pools and data |
| Cluster Admin / Tenant Admin | Cluster Admin manages the whole VAST cluster. A Tenant Admin manages one tenant: the drivers use one |
| VIP pool | Virtual IPs that serve data. Role **Protocols** serves NFS and S3 |
| View | A folder on VAST exported over NFS and/or S3. The drivers create one per volume and per bucket |
| View policy | Who may use a view and how: allowed hosts, root squash, security flavor (NFS, or **S3 native** for buckets) |
| Trash folder access | Lets the drivers delete a view's data quickly when a claim is deleted |

**Who does what.** A VAST **Cluster Admin** does steps 1 to 6. The **Tenant Admin** creates the token (step 7).

| # | In the VMS UI | Settings |
|---|---|---|
| 1 | Tenants | A tenant for Kubernetes, for example `my-tenant` |
| 2 | Network Access > Virtual IP Pools | A VIP pool in that tenant, role **Protocols**, with IPs every node can reach |
| 3 | Element Store > View Policies | An **NFS** view policy in that tenant: NFS allowed for the nodes' IPs (host rules), **root squash off** |
| 4 | Element Store > View Policies | An **S3** view policy in that tenant, security flavor **S3 native** |
| 5 | Settings > Cluster > General | **Trash folder access: on** |
| 6 | Administrators > Roles, then Managers | A role for the tenant with **Create, View, Edit, Delete** on the **Logical** realm (not the built-in `csi` role), and a **Tenant Admin** manager with that role |
| 7 | Administrators > API Tokens, as that Tenant Admin | An API token for the Tenant Admin. It is shown **once**: keep it in a password manager, not in a file or chat |

Choose two folders on VAST, for example `/k8s/csi` for volumes and `/k8s-cosi/cosi` for buckets. **The bucket
folder must not be an S3 view or inside one** (such as a tenant's default view with S3 on): VAST then refuses
every bucket with HTTP 400.

**A Cluster Admin token does not work for COSI** in a tenant other than `default`: buckets fail with
`404 ... user ... was not found`. Use the Tenant Admin's token.

---

## 3. Your settings

```bash
cp site.env.example site.env
```

Edit `site.env`. It holds no secrets. The values you must change:

| Setting | Example | Where to find it |
|---|---|---|
| `PLATFORM` | `auto` | `openshift`, `kubernetes`, or `auto` to ask the cluster |
| `VMS_HOST` | `vms.example.com` | The VMS address, without `https://` |
| `VMS_CA_FILE` | `/path/vms-ca.pem` | Only if VMS uses a self-signed or company CA certificate: ask the VAST admin for the CA |
| `TENANT`, `VIP_POOL`, `NFS_POLICY`, `S3_POLICY` | `my-tenant`, `my-pool`, ... | Section 2, steps 1 to 4 |
| `CSI_PATH`, `COSI_PATH` | `/k8s/csi`, `/k8s-cosi/cosi` | The two folders you chose in section 2 |
| `S3_SCHEME` | `https` | `http` only if your S3 VIPs serve plain HTTP |
| `KMM` | `no` | `yes` to install the VAST NFS client |
| `VIP_RANGES` | `172.16.0.10-172.16.0.13~172.16.0.20` | With the VAST NFS client: every VIP of the pool, ranges `A-B` joined with `~` (VMS UI > Virtual IP Pools) |
| `KMM_IMG_REPO` | `harbor.example.com/vast/vastnfs` | Kubernetes with the VAST NFS client: a repository in your registry. OpenShift: leave empty |
| `KMM_PULL_SECRET` | `vastnfs-pull` | Only if that registry needs a login (see 6.4) |
| `KMM_NODE_SELECTOR` | `node-role.kubernetes.io/worker=` | Nodes that get the VAST NFS client. Empty: all nodes |

The rest (namespaces, class names, versions) has working defaults. `versions.env` pins every version and
checksum; change it only when moving to a new release.

### What the scripts ask you while they run

`generate-yaml.sh` asks nothing: every value comes from `site.env`. `vast-kit.sh` reads the same values, through the
files in `out/`, and asks for **one parameter** only:

| Asked for | When | Instead of typing it |
|---|---|---|
| **VMS API token** of the Tenant Admin of `TENANT`, at a hidden prompt (`VMS API token of the Tenant Admin of my-tenant:`) | `install` (csi, cosi or all), `check-vast` | Set the environment variable `VMS_TOKEN`. It is then visible to other processes of your shell user: use it for automation only |

Every other question is a **confirmation** before a step that changes something: the command says what it will
do, and you type the word shown to go on. Anything else cancels, and nothing more is done.

| Command | It says | Type |
|---|---|---|
| `check-vast` | It creates namespace `TEST_NAMESPACE` (deleted afterwards if it created it) and one short-lived pod per node | `check` |
| `install kmm`, OpenShift | It builds the VAST NFS client and loads it on the nodes (which ones), and lists nodes to drain first | `install` |
| `install kmm`, Kubernetes | It builds the client, then drains each node in turn and unloads the in-tree NFS client | `prepare` |
| `kmm-prepare` | It drains each node in turn and unloads the in-tree NFS client | `prepare` |
| `test` | It creates a namespace with a 1 GiB volume and a bucket on VAST | `create` |
| `test-clean` | It deletes the test namespace, volume and bucket, and their data on VAST | `delete` |
| `uninstall kmm` | It unloads the VAST NFS client from every node | `remove` |
| `uninstall csi`, `cosi` or `cosi-controller` | It removes that part | `remove` |
| `uninstall` (all) | It removes the VAST NFS client, both drivers and the COSI controller that the kit installed | `remove` |
| `cleanall` | It removes the test registry and the nodes' plain-HTTP `registries.yaml` of 6.4 | `clean` |

`--yes` answers every confirmation for you, for automation. The token is still asked for, unless `VMS_TOKEN`
is set. `install` of the COSI controller, CSI and COSI asks no confirmation: it only adds to the cluster, and run
again it updates in place. `uninstall` always refuses, with or without `--yes`, while volume claims, snapshots or bucket claims
still use the VAST classes.

---

## 4. Generate the YAML files

```bash
./generate-yaml.sh           # or: ./generate-yaml.sh --platform openshift   (without a cluster at hand)
```

It writes everything into `out/` and lists the files in apply order. It **applies nothing**, but it may read
and download:

| When | It | From |
|---|---|---|
| `PLATFORM=auto` | Asks the cluster whether it is OpenShift (read-only) | Your cluster |
| `KMM=yes` | Fetches VAST's `vastnfs-kmm-operator` at the pinned commit into `vendor/` | github.com |
| `KMM=yes`, Kubernetes | Downloads cert-manager and checks its SHA-256 | github.com |
| `KMM=yes`, Kubernetes, `BUILD_IMAGE` empty | Runs VAST's `scripts/detect_build_image.sh`, which reads the nodes' OS (`kubectl get nodes`) | Your cluster |

| File in `out/` | OpenShift | Kubernetes | What it is |
|---|:-:|:-:|---|
| `01-cosi-controller.yaml` | ✓ | ✓ | COSI CRDs and controller, upstream v0.2.2 |
| `02-namespaces.yaml` | ✓ | ✓ | `vast-csi` and `vast-cosi` (privileged Pod Security labels on Kubernetes) |
| `03-csi-operator.yaml` | ✓ | | VAST CSI Operator subscription, pinned to 2.7.4, manual approval |
| `04-csi-driver.yaml` | ✓ | | `VastCSIDriver`: the CSI controller and node pods |
| `05-csi-cluster.yaml` | ✓ | | `VastCluster`: the VMS address. Its token is the placeholder `__VMS_TOKEN__` |
| `06-csi-storage.yaml` | ✓ | | `VastStorage`: the storage class (and the multipath class) |
| `07-cosi-scc.yaml` | ✓ | | Lets the COSI provisioner run as root (`anyuid` SCC), which its chart needs |
| `csi-values.yaml` | | ✓ | Helm values for the CSI driver: storage classes and snapshot class |
| `cosi-values.yaml` | ✓ | ✓ | Helm values for the COSI driver: bucket class and bucket access class |
| `kmm/01-kmm-operator.yaml` | ✓ | | Red Hat's KMM operator from OperatorHub |
| `kmm/01-cert-manager.yaml`, `kmm/02-kmm-operator.yaml` | | ✓ | cert-manager v1.21.3 (checksum checked) and upstream KMM v2.7.0 |
| `kmm/0N-vastnfs.yaml` | ✓ | ✓ | VAST's `Module`, build instructions and service account, for your version, registry and nodes |
| `test/test.yaml` | ✓ | ✓ | A test volume, bucket and pod (images pinned by digest) |
| `resolved.env`, `site.env.used`, `README.txt` | ✓ | ✓ | The record: settings used, values worked out, file list |

**Review before installing.** Check your pool, policies and folders in `csi-values.yaml` (or
`06-csi-storage.yaml`) and `cosi-values.yaml`. **Storage classes and bucket classes cannot be changed once
created**, except their mount options; changing them means deleting and creating them again.

The VMS token is in no file. `vast-kit.sh` asks for it at a hidden prompt and puts it only into the cluster.

Run `./generate-yaml.sh` again whenever you change `site.env`: `vast-kit.sh` refuses files older than `site.env`.

---

## 5. Check the cluster

```bash
./vast-kit.sh check
```

Read-only. It checks your tools, that you are cluster admin, the platform, each node's OS and kernel, what
is already installed (VAST CSI, COSI, snapshot CRDs, cert-manager, KMM), and whether this computer reaches
VMS. Fix every `FAIL` line first.

Anything already installed is **used as it is and never removed** by `vast-kit.sh uninstall`: for example
your own cert-manager or KMM, or a COSI controller that another driver installed.

```bash
./vast-kit.sh check-vast
```

Checks the VAST side before you install anything, and prints `VIP_RANGES` for `site.env`:

| Check | How |
|---|---|
| The token is a Tenant Admin token of `TENANT` | VMS API, read-only (`GET` of VIP pools, view policies and views) |
| `VIP_POOL`, `NFS_POLICY`, `S3_POLICY` exist in that tenant; the pool is enabled, role Protocols | Same |
| `COSI_PATH` is not inside an S3 view | Same |
| `VIP_RANGES` matches the pool | Same |
| **Every node** reaches VMS on 443 and every VIP on 2049, 111 and 443 (or 80) | One short-lived pod per node in `TEST_NAMESPACE` (image `amazon/aws-cli`, pinned by digest), deleted afterwards. It asks first |

The pods test from the pod network; NFS mounts use the node's own network, which normally takes the same route.

**Options of `vast-kit.sh`:** `--site FILE` and `--out DIR` choose other files; `--yes` skips the questions (for
automation; each step still says what it does); the environment variable `VMS_TOKEN` gives the token without a
prompt (for automation; it is then visible to your shell's other processes).

---

## 6. Install

All at once, in the right order:

```bash
./vast-kit.sh install          # cosi-controller, csi, cosi, then kmm if KMM=yes
```

Or one part at a time: `./vast-kit.sh install cosi-controller`, `csi`, `cosi`, `kmm`. Each part below also
shows the plain commands.

### 6.1 COSI controller

COSI is not part of Kubernetes or OpenShift: it needs its CRDs and controller once per cluster.

```bash
kubectl get crd buckets.objectstorage.k8s.io || kubectl create -f out/01-cosi-controller.yaml
kubectl -n container-object-storage-system rollout status deploy/container-object-storage-controller
```

### 6.2 CSI driver

**OpenShift**, with the VAST CSI Operator. `vast-kit.sh` approves the first install plan, then waits for the
operator, then creates the three resources. Later operator upgrades wait for your approval
(`oc get installplan -n vast-csi`).

```bash
oc apply -f out/02-namespaces.yaml -f out/03-csi-operator.yaml
oc -n vast-csi get installplan                                # approve the one for vast-csi-operator.v2.7.4:
oc -n vast-csi patch installplan NAME --type merge -p '{"spec":{"approved":true}}'
oc -n vast-csi get csv                                        # wait for Succeeded
oc apply -f out/04-csi-driver.yaml
read -rsp 'VMS API token: ' T; echo                           # zsh: read -rs "T?VMS API token: "; echo
Y=$(cat out/05-csi-cluster.yaml); printf '%s\n' "${Y/__VMS_TOKEN__/$T}" | oc apply -f -
unset T Y
oc apply -f out/06-csi-storage.yaml
oc get storageclass                                           # vast-nfs appears
```

The token goes from the prompt into the cluster through a pipe, never into a file or the process list. It
then lives in the `VastCluster` object: anyone who can read `VastCluster` objects in `vast-csi` can read it,
so keep that namespace's access tight.

**Kubernetes**, with Helm. The chart comes from VAST's GitHub releases; check it against `versions.env`:

```bash
curl -fsSLO https://github.com/vast-data/vast-csi/releases/download/helm-vastcsi-2.7.4/vastcsi-2.7.4.tgz
curl -fsSLO https://github.com/vast-data/vast-csi/releases/download/helm-vastcosi-2.7.4/vastcosi-2.7.4.tgz
shasum -a 256 vastcsi-2.7.4.tgz vastcosi-2.7.4.tgz       # compare with VASTCSI_SHA and VASTCOSI_SHA
kubectl apply -f out/02-namespaces.yaml
read -rsp 'VMS API token: ' T; echo
printf %s "$T" | kubectl -n vast-csi create secret generic vast-mgmt \
  --from-literal=endpoint=vms.example.com --from-file=token=/dev/stdin    # add --from-file=ssl_cert=CA.pem if needed
unset T
helm upgrade --install vastcsi vastcsi-2.7.4.tgz -n vast-csi -f out/csi-values.yaml --wait --timeout 10m
```

**Other kubelet folders.** Some distributions keep the kubelet elsewhere (k0s, microk8s): set `KUBELET_PATH`
in `site.env`, or the CSI node pods cannot mount volumes.

### 6.3 COSI driver

Helm on both platforms, with its own copy of the `vast-mgmt` secret:

```bash
kubectl -n vast-cosi create secret generic vast-mgmt ...      # as for CSI, in vast-cosi
oc apply -f out/07-cosi-scc.yaml                              # OpenShift only
helm upgrade --install vastcosi vastcosi-2.7.4.tgz -n vast-cosi -f out/cosi-values.yaml --wait --timeout 10m
```

### 6.4 VAST NFS multipath client (KMM), optional

`vast-kit.sh install kmm` uses **VAST's own `vastnfs-kmm-operator` package** (in `vendor/`, at the commit in
`versions.env`) through its Makefile, with your settings. VAST maintains it for OpenShift and for many
Kubernetes distributions; its `docs/` folder has the full details.

On Kubernetes, `generate-yaml.sh` makes **six additions to VAST's package**, so that the client builds and loads on Rocky
Linux and RHEL nodes (SELinux enforcing) as the lab build does. VAST's own steps are unchanged, and each added line
says `vast-k8s-kit` (the build ones are in `out/kmm/03-vastnfs.yaml`; all are in `git -C vendor/vastnfs-kmm-operator
diff`; the reasons are in `lib/patch-vast-build.pl`):

| Addition | Why |
|---|---|
| `ENV PATH=...` in the build | KMM's image builder (kaniko) does not pass `PATH` to the build's commands, and VAST's `download.sh` then stops with "this script requires a Python interpreter" |
| The node's exact `kernel-devel` from the Rocky Linux archive (`dl.rockylinux.org/vault`), checked against Rocky's signing key | The build image has only the current Rocky point release. For an older kernel, such as `5.14.0-503.14.1.el9_5`, VAST's `dnf install kernel-devel-KERNEL` finds nothing. Runs only when that install fails |
| The link `/lib/modules/KERNEL/build` to `/usr/src/kernels/KERNEL` | VAST's `build.sh` requires it, and `kernel-devel` installed in a container does not create it |
| Going on when the copy of the node's `/lib/modules` is denied | KMM mounts the node's `/lib/modules` into the build, and VAST's build copies it when it can. With SELinux enforcing (the Rocky/RHEL default) the copy is denied (`cp: cannot stat ... Permission denied`) and VAST's step fails the build. The copy is optional: the headers come from `kernel-devel` |
| Node preparation: label the copied modules `modules_object_t` | `prepare-workers` copies the client's modules to the node's `/tmp/vastnfs-opt` and loads them from there. SELinux denies loading kernel modules from `/tmp` files (`avc: denied { module_load } ... tmp_t`), so the load failed with `Permission denied` after the in-tree NFS client was already unloaded, leaving the node with no NFS client |
| Node preparation: "is VAST's client loaded" checks | VAST's checks look for `vastdata` in `/sys/module/sunrpc/parameters/nfs_bundle_version`, but VAST NFS 4.5 reports only the version (`4.5.10.hf2`). The check then reported `VASTNFS_NOT_LOADED:4.5.10.hf2` on a node running VAST's client and left it cordoned. The in-tree `sunrpc` has no such parameter, so the kit accepts any value |

The build pod needs to reach `dl.rockylinux.org` (and `vast-nfs.s3.amazonaws.com`, Docker Hub) on HTTPS.

**OpenShift**:

1. Red Hat's KMM operator from OperatorHub (`out/kmm/01-kmm-operator.yaml`), unless KMM is installed already.
2. VAST's package builds the client with the **Driver Toolkit** for each node kernel, stores it in the
   **internal registry**, and loads it on the nodes (`make install`).

```bash
oc apply -f out/kmm/01-kmm-operator.yaml
oc -n openshift-kmm get installplan                           # approve the first one (manual approval):
oc -n openshift-kmm patch installplan NAME --type merge -p '{"spec":{"approved":true}}'
oc -n openshift-kmm get csv                                   # wait for Succeeded
make -C vendor/vastnfs-kmm-operator install PLATFORM=openshift KUBE_CMD=oc VASTNFS_VERSION=4.5.10.hf2 \
  NAMESPACE=vastnfs-kmm KMM_IMG_REPO=image-registry.openshift-image-registry.svc:5000/vastnfs-kmm/vastnfs \
  KUSTOMIZE=$PWD/bin/kustomize           # add NODE_SELECTOR=node-role.kubernetes.io/worker= to skip the control plane
```

Before this, `vast-kit.sh` lists the nodes that run pods with NFS volumes, and asks.

**Drain nodes with NFS mounts in use before this** (`oc adm drain NODE --ignore-daemonsets
--delete-emptydir-data`, then `oc adm uncordon NODE`): VAST notes that on OpenShift the client cannot load
while the in-tree NFS modules are busy.

**Kubernetes**:

Before you install, three things on the cluster side (steps 1 to 3). `vast-kit.sh check` and `install kmm` test
the registry with a short upload that they cancel at once, and stop before any node is drained if it cannot
store images.

1. **A registry.** KMM pushes the built image there and every node that loads the client pulls it from there.
   Set `KMM_IMG_REPO` in `site.env` to a repository in it, for example `harbor.example.com/vast/vastnfs`.

   **No registry yet?** For a test, `manifests/test-registry.yaml` runs a small one in the cluster: plain HTTP,
   no login, images kept only while its pod runs (KMM builds them again after a restart). Not for production.
   ```bash
   # edit the nodeSelector (the node it runs on) and, if 30500 is taken, the nodePort first
   kubectl apply -f manifests/test-registry.yaml
   kubectl -n vast-registry rollout status deploy/registry
   curl -s http://NODE_IP:30500/v2/_catalog            # {"repositories":[]}
   ```
   Then `KMM_IMG_REPO=NODE_IP:30500/vastnfs-kmm/vastnfs`, with `NODE_IP` the IP of that node. Do not keep its
   data in a host folder (`hostPath`) on Rocky or RHEL: SELinux stops the container writing there, and every
   upload fails with `HTTP 500 ... mkdir /var/lib/registry/docker: permission denied`.

2. **A plain-HTTP registry: let the nodes pull from it.** Container runtimes pull over HTTPS only, unless told
   otherwise. KMM's build already pushes over plain HTTP (VAST's Module sets `registryTLS: insecure: true`); the
   **nodes** need this setting, on every node that will load the client. Skip this step for an HTTPS registry
   whose certificate the nodes trust.

   | Distribution | File on each node | Then |
   |---|---|---|
   | RKE2 | `/etc/rancher/rke2/registries.yaml` | `systemctl restart rke2-agent` (`rke2-server` on server nodes) |
   | k3s | `/etc/rancher/k3s/registries.yaml` | `systemctl restart k3s-agent` (`k3s` on server nodes) |
   | containerd (kubeadm and others) | `/etc/containerd/certs.d/HOST:PORT/hosts.toml` (needs `config_path = "/etc/containerd/certs.d"` in containerd's registry settings; the default in containerd 2) | no restart needed once `config_path` is set |

   RKE2 and k3s, `registries.yaml` (if the file exists already, add the entry to it rather than replacing it):
   ```yaml
   mirrors:
     "NODE_IP:30500":
       endpoint:
         - "http://NODE_IP:30500"
   ```
   containerd, `hosts.toml`:
   ```toml
   server = "http://NODE_IP:30500"
   [host."http://NODE_IP:30500"]
     capabilities = ["pull", "resolve"]
   ```
   Restarting `rke2-agent` or `k3s-agent` does not stop running pods, but do one node at a time. Without this
   setting, KMM's pods on the node fail with `ImagePullBackOff` (`http: server gave HTTP response to HTTPS client`).

3. **Labels for `KMM_NODE_SELECTOR`.** VAST's Module selects every node, control plane included, unless
   `KMM_NODE_SELECTOR` is set. The usual choice, `node-role.kubernetes.io/worker=`, only works if the workers
   have that label: **RKE2, k3s and kubeadm do not set it** (`kubectl get nodes` shows their role as `<none>`),
   and then the client is loaded nowhere. Label them first:
   ```bash
   kubectl get nodes --show-labels | grep -c node-role.kubernetes.io/worker   # 0: not labelled
   kubectl label node WORKER1 WORKER2 node-role.kubernetes.io/worker=
   ```
   Any other label works too (for example `vast/nfs-client=yes`), as long as `KMM_NODE_SELECTOR` matches it.

4. **A registry login, if your registry needs one.** Create the pull secret first:
   ```bash
   docker login harbor.example.com        # or: podman login harbor.example.com --authfile ./auth.json
   kubectl create namespace vastnfs-kmm
   kubectl -n vastnfs-kmm create secret docker-registry vastnfs-pull --from-file=.dockerconfigjson=$HOME/.docker/config.json
   ```
   (with podman, use `--from-file=.dockerconfigjson=./auth.json`, then delete `auth.json`). The password is
   typed at the login prompt, not on the command line. Then set `KMM_PULL_SECRET=vastnfs-pull` in `site.env`.
   The secret holds every registry login in that file: use a file with only this registry's login.
Then `vast-kit.sh install kmm` does the rest:

5. cert-manager and upstream KMM, unless installed already. `vast-kit.sh` waits for cert-manager's webhook
   before creating KMM (otherwise KMM fails with `x509: certificate signed by unknown authority`).
6. VAST's package, in three steps (`vast-kit.sh` asks before the second; VAST's script asks again before the
   first node, and after any node that fails):

| Step | `make` target | Does |
|---|---|---|
| Build | `build-only` | Builds the client image for every node kernel and pushes it to your registry |
| Prepare | `prepare-workers` | **One node at a time:** cordon, drain, unload the in-tree NFS modules, load the VAST NFS client, check it is loaded, uncordon. Pods move to other nodes |
| Install | `install` | Creates the KMM Module, which keeps the client loaded on the selected nodes, also after a restart |

If a node fails during Prepare, VAST's script leaves it **cordoned** and asks whether to go on with the next one:
answer `N`, fix the cause (section 10), and run `vast-kit.sh install kmm` again. The image is not rebuilt, and a
node that already runs the VAST NFS client is recognised and only uncordoned.

```bash
kubectl apply --server-side -f out/kmm/01-cert-manager.yaml
kubectl apply --server-side -f out/kmm/02-kmm-operator.yaml
M="make -C vendor/vastnfs-kmm-operator PLATFORM=vanilla VASTNFS_VERSION=4.5.10.hf2 NAMESPACE=vastnfs-kmm \
   KMM_IMG_REPO=harbor.example.com/vast/vastnfs BUILD_IMAGE=rockylinux:9 KUSTOMIZE=$PWD/bin/kustomize"
$M build-only && $M prepare-workers && $M install
```

`bin/kustomize` lets VAST's Makefile use the kustomize built into `kubectl` instead of downloading one.

**What `install kmm` applies.** It runs VAST's `make install`, which renders the same overlay with the same values
as `generate-yaml.sh`, applies it, then sets the node selector; for upgrades it also unloads the old client
gracefully. So the Module on the cluster matches `out/kmm/0N-vastnfs.yaml`; `vast-kit.sh` compares the image
and node selector afterwards and warns if they differ. To apply the reviewed file yourself instead (GitOps),
`kubectl apply -f out/kmm/0N-vastnfs.yaml` does the same for a first install.

**After it loads, the multipath class.** With `VIP_RANGES` set, `generate-yaml.sh` made a second storage class,
`vast-nfs-multipath`, with VAST's multipath mount options (`nconnect=8`, `remoteports=` over every VIP).
Install it with the CSI driver (6.2): it is in `csi-values.yaml` or `06-csi-storage.yaml`.

---

## 7. Verify and test

```bash
./vast-kit.sh verify
```

Good output: the CSI driver registered; every pod in `vast-csi`, `vast-cosi` and
`container-object-storage-system` Running and ready; the classes listed; with the VAST NFS client,
`loaded on N of N nodes`.

```bash
./vast-kit.sh test
```

It creates namespace `vast-kit-test` with a 1 GiB volume, a bucket and a pod, then proves:

| Check | Good |
|---|---|
| Volume claim | `Bound`: VAST made a view with a quota under `CSI_PATH` |
| Bucket claim and access | Ready, and the keys are in secret `vast-test-bucket-creds` |
| Pod | Writes and reads a file on `/data`, the VAST volume |
| S3 | Writes an object to the bucket and lists it |
| Multipath, with the VAST NFS client | The node reports the VAST NFS version, and `/data` has `remoteports=` and several NFS connections |

On VAST, the VMS UI shows the new view under `CSI_PATH` and the bucket under `COSI_PATH`.

```bash
./vast-kit.sh test-clean      # deletes the test namespace, volume and bucket, and their data on VAST
```

---

## 8. Use it in your applications

A volume (many pods may share it: `ReadWriteMany`):

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: my-data, namespace: my-app}
spec:
  accessModes: [ReadWriteMany]
  resources: {requests: {storage: 100Gi}}       # becomes the quota on VAST
  storageClassName: vast-nfs
```

A bucket and its keys:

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

Mount the secret `my-bucket-creds` in your pod: its `BucketInfo` key holds the endpoint, bucket name and keys.

**Use the multipath class** only for pods on nodes that run the VAST NFS client. The Linux NFS client refuses
its mount options, so keep those pods on the right nodes:

```yaml
spec:
  storageClassName: vast-nfs-multipath          # in the claim
---
  nodeSelector:                                 # in the pod
    kmm.node.kubernetes.io/vastnfs-kmm.vastnfs.ready: ""
```

**Deleting a claim deletes its data on VAST.**

---

## 9. Uninstall

```bash
./vast-kit.sh uninstall          # or one part: kmm, cosi, csi, cosi-controller
```

First it checks that **no volume claim, volume snapshot or bucket claim** still uses the VAST classes, and
stops before removing anything if one does: delete them first, which deletes their data on VAST. Then, in
this order: the VAST NFS client (VAST's graceful unload; nodes with NFS mounts in use are refused), the COSI
driver, the CSI driver, the COSI controller. It removes only what it installed: your own
cert-manager, KMM or COSI controller stay. On OpenShift, Red Hat's KMM operator stays; remove it in
OperatorHub if nothing else uses it.

**The test registry of 6.4** is not removed by `uninstall`, because you set it up yourself. Remove it, and the
plain-HTTP `registries.yaml` on the nodes, with:

```bash
./vast-kit.sh cleanall
```

| It removes | Only if |
|---|---|
| Namespace `vast-registry` (frees node port 30500) | It holds the test registry: the `registry` image of `manifests/test-registry.yaml` |
| `/etc/rancher/rke2/registries.yaml` (or k3s) on each node, then restarts `rke2`/`k3s` on that node | The file holds nothing but the entry for `KMM_IMG_REPO`'s host. A file with other entries, or one written by the lab web app's `kmm.sh`, is kept and reported |

**How `cleanall` changes the nodes.** It works through one short-lived privileged pod per node, the only kit
command that changes the nodes. It goes one node at a time, workers first, and waits for each node to be `Ready`
before the next. Running pods keep running during the restart. On a server node the API server restarts too, for
a minute or so. Run it when other tools refuse port 30500 or a `registries.yaml` they did not write.

Then, on VAST: revoke the API token (VMS UI > API Tokens) when you no longer need it.

---

## 10. Troubleshooting

| Problem | Cause | Fix |
|---|---|---|
| Volume claim stays `Pending` | Wrong pool, policy or path, or the token's user is not in the tenant | `kubectl describe pvc NAME`, and the CSI controller's log: `kubectl -n vast-csi logs deploy/csi-vast-controller -c csi-vast-plugin` |
| Pod stuck `ContainerCreating`, mount error | Nodes cannot reach the VIPs on 2049/111, or the NFS policy does not allow the node IPs | Test from a node: `nc -zv VIP 2049`; check the policy's host rules |
| `Permission denied` writing to a volume | Root squash on the NFS view policy | Turn root squash off in the policy (section 2) |
| Bucket fails with `HTTP 400` | `COSI_PATH` is inside an S3 view | Choose a folder outside any S3 view, generate again, reinstall COSI |
| Bucket fails with `404 ... user ... was not found` | Token of a Cluster Admin | Use the Tenant Admin's token: `vast-kit.sh install cosi` asks again |
| `x509: certificate signed by unknown authority` from VMS | VMS uses a private CA | Set `VMS_CA_FILE`, generate again, install again |
| CSI install: `no matches for kind VolumeSnapshotClass` | No snapshot CRDs on this cluster | Install the external-snapshotter, or `SNAPSHOT_CLASS=` |
| OpenShift: COSI provisioner pod not created | SCC: it runs as root | `oc apply -f out/07-cosi-scc.yaml`, then `oc -n vast-cosi rollout restart deploy` |
| OpenShift: operator stays `UpgradePending` | Manual install plan not approved | `oc -n vast-csi get installplan`, approve it |
| KMM build fails within seconds | The registry refuses the push (kaniko checks it first) | `vast-kit.sh check` and `install kmm` try an upload to `KMM_IMG_REPO` and show the registry's answer. A self-hosted registry on Rocky/RHEL with a host folder: SELinux blocks it (`chcon -t container_file_t` on the folder, or other storage) |
| KMM build fails | Kernel headers or build image | `kubectl -n vastnfs-kmm logs` of the `-build-` pod: VAST's script deletes it when the build fails, so watch it with `kubectl -n vastnfs-kmm logs -f` while `install kmm` runs. Rocky/RHEL/Alma/Fedora kernels always build in VAST's matching image; `BUILD_IMAGE` applies to the other kernels only. "kernel-devel ... not found" plus "No package ... in the archive": the kernel is not a Rocky Linux build, ask your VAST SE |
| KMM: nodes cannot pull the image | Registry login or TLS | `http: server gave HTTP response to HTTPS client`: the nodes need the plain-HTTP setting (6.4, step 2). `unauthorized`: the pull secret (6.4, step 4). `x509`: the nodes must trust the registry's CA |
| KMM: no node gets the client, nothing happens | `KMM_NODE_SELECTOR` matches no node | `kubectl get nodes -l "$KMM_NODE_SELECTOR"` lists nothing: label the nodes (6.4, step 3) |
| KMM: a node stays cordoned after `install kmm` | VAST's Prepare step failed on it | Find the cause in the node's lines of the output and in the rows of this table, fix it, then run `install kmm` again: it picks up where it stopped |
| Multipath class: mount fails with `unknown option remoteports` | The pod landed on a node without the VAST NFS client | Use the `nodeSelector` of section 8 |
| VAST NFS client will not load or unload | In-tree NFS modules busy | Drain the node; VAST's package: `make graceful-unload` |

---

## 11. Versions, sources and test status

| Part | Version | Source |
|---|---|---|
| VAST CSI and COSI charts | 2.7.4 | `github.com/vast-data/vast-csi` releases, checked by SHA-256 |
| VAST CSI Operator (OpenShift) | 2.7.4, channel `stable` | Red Hat certified operators, package `vast-csi-operator` |
| COSI controller and CRDs | v0.2.2 | `kubernetes-sigs/container-object-storage-interface` |
| VAST NFS client packaging | `vastnfs-kmm-operator` @ `9130611` (0.2.1) | `github.com/vast-data/vastnfs-kmm-operator` |
| VAST NFS client | 4.5.10.hf2 by default (`VASTNFS_VERSION`) | `vast-nfs.s3.amazonaws.com` |
| KMM (Kubernetes) / cert-manager | v2.7.0 / v1.21.3 | `kubernetes-sigs/kernel-module-management`, `cert-manager/cert-manager` |
| KMM (OpenShift) | Red Hat's, channel `stable`, manual approval | OperatorHub, package `kernel-module-management` |
| Images the kit adds | Upstream KMM, kaniko, the test and check pods: pinned by tag **and digest** | `manifests/kmm-upstream-v2.7.0.yaml`, `generate-yaml.sh`, `vast-kit.sh` |

**Test status, so you know what has been run where:**

| Path | Status |
|---|---|
| Kubernetes: CSI and COSI | **Run end to end with the kit** on RKE2 1.35 (three nodes, Rocky Linux 9.5): `check`, `check-vast` (Tenant Admin token, every node to VMS and all five VIPs), `install`, `verify`, `test` (volume bound and written; bucket created, access granted, object written and listed) |
| Kubernetes: the VAST NFS client | **Run end to end with the kit** on the same cluster, kernel `5.14.0-503.14.1.el9_5`, two workers, the test registry of 6.4: build (15 modules), `prepare-workers` on both workers, `install`, `verify` (loaded on 2 of 2 nodes), `test` (VAST NFS 4.5.10.hf2 on the node; the multipath volume used `nconnect=8` with 8 connections over `remoteports` across all five VIPs). This needed the kit's six additions to VAST's package (6.4); each was found in this run, and without it the step failed. Other distributions (Ubuntu, SUSE...) and Secure Boot: not run |
| OpenShift | Built from VAST's documentation, the operator's 2.7.4 bundle (the generated resources pass its CRD schemas) and Red Hat's documentation. **Not yet run on an OpenShift cluster**: try it on a test cluster first |

Related VAST documentation: *Deploy VAST CSI Driver* and *Deploy VAST COSI Driver*
(`docs.vastdata.com/develop`), and `vendor/vastnfs-kmm-operator/docs/` (OpenShift and vanilla guides).
