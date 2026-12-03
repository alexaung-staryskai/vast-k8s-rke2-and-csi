# VAST Data for OpenShift and Kubernetes: CSI, COSI and NFS multipath

This repository connects Kubernetes clusters to a VAST cluster:

- **VAST CSI driver**: persistent volumes on VAST over NFS
- **VAST COSI driver**: S3 buckets on VAST
- **VAST NFS multipath client**, optional: kernel modules loaded by Kernel Module Management (KMM), so each
  volume uses several connections over every VIP of the pool

## Start here

| You are | Go to |
|---|---|
| **A customer with OpenShift or Kubernetes** that you already run | **[vast-k8s-kit/](vast-k8s-kit/README.md)**: generate every YAML file for your site, then install, verify and test. Read its [MANUAL.md](vast-k8s-kit/MANUAL.md) and [FAQ.md](vast-k8s-kit/FAQ.md) |
| Learning by hand on a lab cluster that you build from three VMs | [all-manual-guide.md](all-manual-guide.md): RKE2, VAST, the drivers and KMM, every command typed by hand |
| VAST, preparing a demo or a lab | [LAB-GUIDE.md](LAB-GUIDE.md): scripts that build RKE2 on three VMs and install the drivers; [k8s-and-vast-demo-app-readme.md](k8s-and-vast-demo-app-readme.md): the k8s-manager demo app |

## What is in each folder

| Folder or file | For | What it is |
|---|---|---|
| [vast-k8s-kit/](vast-k8s-kit/README.md) | **Customers** | `generate-yaml.sh` (all YAML for OpenShift or Kubernetes), `vast-kit.sh` (check, install, verify, test, uninstall), manual and FAQ |
| [all-manual-guide.md](all-manual-guide.md) | Learning, labs | The whole setup by hand on a 3-VM RKE2 cluster |
| [LAB-GUIDE.md](LAB-GUIDE.md), [rke2/](rke2/MANUAL.md), [vast/](vast/vast.sh) | VAST labs | Scripts that build an RKE2 cluster on three VMs over SSH and install the drivers on it |
| [k8s-manager/](k8s-manager/README.md), [k8s-and-vast-demo-app-readme.md](k8s-and-vast-demo-app-readme.md) | VAST demos | A local web app that runs the lab scripts step by step and shows the result. Internal: not for production |

The lab scripts and the demo app log in to the VMs over SSH and change them; they are made for disposable
lab VMs. The kit never logs in to the nodes: it works through the Kubernetes API with `kubectl`, `oc` and `helm`.

## The kit in one minute

Before you start, have these ready:

| Where | What | Details |
|---|---|---|
| Your computer | `bash`, `curl`, `kubectl` 1.25+, `helm` 3 or 4, `python3` | For the VAST NFS client also `git`, `make`, `perl` and `envsubst` (package `gettext`). `oc` is optional |
| Your cluster | OpenShift 4.18+ or Kubernetes 1.25+, and you are logged in as **cluster admin** | `kubectl auth can-i '*' '*' -A` says `yes` |
| Your cluster | Nodes reach the VMS on TCP 443 and every VIP of the pool on TCP 2049, 111 and 443 | `check-vast` tests this from every node |
| VAST | A tenant, a VIP pool, an NFS and an S3 view policy, a Tenant Admin, and **its API token** | Set up by a VAST Cluster Admin: [MANUAL.md section 2](vast-k8s-kit/MANUAL.md#2-prepare-vast) |
| VAST, optional | For the VAST NFS client on Kubernetes: a container registry that every node can pull from | OpenShift uses its internal registry, if it is enabled. For a test, the kit has one: [MANUAL.md 6.4](vast-k8s-kit/MANUAL.md#64-vast-nfs-multipath-client-kmm-optional) |

`site.env` holds the names of those VAST objects (no secrets). `vast-kit.sh` asks only for the API token, at a
hidden prompt; everything else it reads from `site.env`. The other questions are confirmations before
steps that change something: [what the scripts ask](vast-k8s-kit/MANUAL.md#what-the-scripts-ask-you-while-they-run).

```bash
cd vast-k8s-kit
cp site.env.example site.env       # your VAST and cluster values; no secrets
./generate-yaml.sh                 # every YAML file into out/, for review. Applies nothing
./vast-kit.sh check                # read-only: tools, cluster, what is installed
./vast-kit.sh check-vast           # read-only: the VAST settings, and VMS and the VIPs from the nodes
./vast-kit.sh install              # COSI controller, CSI, COSI, then KMM if you chose it
./vast-kit.sh verify && ./vast-kit.sh test
```

| Platform | CSI | COSI | VAST NFS client |
|---|---|---|---|
| OpenShift | VAST CSI Operator (Red Hat certified) | VAST Helm chart | VAST's `vastnfs-kmm-operator` with Red Hat's KMM |
| Kubernetes | VAST Helm chart | VAST Helm chart | VAST's `vastnfs-kmm-operator` with upstream KMM |

## FAQ

More questions and answers, about VAST settings, tokens, OpenShift, KMM and upgrades, are in
[vast-k8s-kit/FAQ.md](vast-k8s-kit/FAQ.md). Where an answer depends on your VAST release or your contract, ask
your VAST SE.

**VAST setup**

- [Does `check-vast`'s `/api/v8/` work on our VAST release?](#does-check-vasts-apiv8-work-on-our-vast-release)
- [Should the NFS host rules allow node IPs only, or the pod network too?](#should-the-nfs-host-rules-allow-node-ips-only-or-the-pod-network-too)
- [Root squash: off or on for production?](#root-squash-off-or-on-for-production)

**OpenShift**

- [Will VAST run the kit on OpenShift before we do?](#will-vast-run-the-kit-on-openshift-before-we-do)
- [Will `test` work with OpenShift's non-root pods?](#will-test-work-with-openshifts-non-root-pods)
- [The exact image list for a disconnected install?](#the-exact-image-list-for-a-disconnected-install)
- [A non-root COSI option?](#a-non-root-cosi-option)

**KMM**

- [Does it also replace the NFS client for non-VAST mounts on the node?](#does-it-also-replace-the-nfs-client-for-non-vast-mounts-on-the-node)
- [Will Red Hat support a node with this module loaded?](#will-red-hat-support-a-node-with-this-module-loaded)
- [Which VAST NFS version is qualified for our release?](#which-vast-nfs-version-is-qualified-for-our-release)
- [Are KMM's staging images acceptable for production?](#are-kmms-staging-images-acceptable-for-production)
- [The Secure Boot procedure?](#the-secure-boot-procedure)

**Security**

- [Can the token be scoped narrower than Tenant Admin?](#can-the-token-be-scoped-narrower-than-tenant-admin)
- [Can the OpenShift token live in a Secret or Vault instead of the `VastCluster` object?](#can-the-openshift-token-live-in-a-secret-or-vault-instead-of-the-vastcluster-object)
- [What is the default token expiry?](#what-is-the-default-token-expiry)

**Maintenance and license**

- [Who maintains the repository, and where do issues go?](#who-maintains-the-repository-and-where-do-issues-go)
- [There is no LICENSE file.](#there-is-no-license-file)

### VAST setup

#### Does `check-vast`'s `/api/v8/` work on our VAST release?

`v8` is the API version in VAST's 5.5 documentation. VAST keeps older API versions working in newer releases,
so it works on 5.5 and later. On an older release, run `./vast-kit.sh check-vast`: if VMS answers
`HTTP 404`, your release does not have `v8` yet; ask your VAST SE. The drivers themselves do not use this
path. Only `check-vast` does.

#### Should the NFS host rules allow node IPs only, or the pod network too?

Node IPs only. The kubelet and the CSI node pod mount volumes in the node's own network, so VAST sees the
node's IP, never a pod IP. Allow every node that can run pods with VAST volumes. `check-vast`'s pod-network
test is a reachability check only: it does not need the pod network in the host rules.

#### Root squash: off or on for production?

On is the safer default, if your applications run as non-root users, as OpenShift does by default. In the lab,
a new VAST volume's top folder was writable by every user (`drwxrwxrwx`), so non-root pods could write to it
with root squash on. Turn it off only for applications that must write as root (`uid 0`). Then root in a
container is root on that view, so use a dedicated view policy for them. Ask your VAST SE for the policy
your workloads need.

### OpenShift

#### Will VAST run the kit on OpenShift before we do?

Not yet. [MANUAL.md section 11](vast-k8s-kit/MANUAL.md#11-versions-sources-and-test-status) shows what has
been run where. The OpenShift path uses VAST's certified operator and VAST's KMM package as their documentation
describes, but this kit has not been run on an OpenShift cluster yet. Run it on a test cluster first; your
results and fixes are welcome (see Support).

#### Will `test` work with OpenShift's non-root pods?

It is designed to. The test pod sets no user, so OpenShift runs it as a random non-root user. It writes to
`/data` (world-writable top folder, as above), and the S3 container writes only to `/tmp`. Not yet run on
OpenShift. If the write to `/data` fails with `Permission denied`, the view policy's root squash or folder
permissions are the cause.

#### The exact image list for a disconnected install?

Mirror these (versions as pinned in `versions.env`):

| For | Images |
|---|---|
| CSI on OpenShift (VAST CSI Operator 2.7.4, by digest) | `registry.connect.redhat.com/vastdataorg/csi-operator`, `registry.connect.redhat.com/vastdataorg/csi`, `docker.io/vastdataorg/csi`, `registry.k8s.io/sig-storage/csi-provisioner`, `csi-attacher`, `csi-resizer`, `csi-snapshotter`, `csi-node-driver-registrar`, `quay.io/csiaddons/k8s-sidecar`, `quay.io/csiaddons/k8s-controller`, `quay.io/brancz/kube-rbac-proxy`: `oc-mirror` copies them from the operator's bundle |
| CSI on Kubernetes (Helm 2.7.4) | `vastdataorg/csi:v2.7.4`, `registry.k8s.io/sig-storage/csi-provisioner:v5.0.1`, `csi-attacher:v4.5.0`, `csi-resizer:v1.10.0`, `csi-snapshotter:v8.6.0`, `csi-node-driver-registrar:v2.10.0` |
| COSI (Helm 2.7.4) | `vastdataorg/csi:v2.7.4`, `vastdataorg/csi:v2.7.4-extensions`, `registry.k8s.io/sig-storage/objectstorage-sidecar:v0.2.2` |
| COSI controller | `registry.k8s.io/sig-storage/objectstorage-controller:v0.2.2` |
| KMM on OpenShift | Red Hat's KMM operator (from the `redhat-operators` catalog, with `oc-mirror`), the Driver Toolkit image of your OpenShift release (in its release payload), `registry.redhat.io/ubi9/ubi-minimal:latest` |
| KMM on Kubernetes | `quay.io/jetstack/cert-manager-controller`, `-cainjector`, `-webhook` `:v1.21.3`; `gcr.io/k8s-staging-kmm/kernel-module-management-operator`, `-webhook-server`, `-worker`, `-signimage` `:v20260812-v2.7.0`; `gcr.io/kaniko-project/executor:v1.24.0` (digests in `manifests/kmm-upstream-v2.7.0.yaml`); `python:3-alpine`, `alpine:latest`, and your `BUILD_IMAGE` (for example `ubuntu:24.04` or `rockylinux:9`) |
| `vast-kit.sh test` and `check-vast` | `busybox:1.36`, `amazon/aws-cli:2.43.1` (digests in `generate-yaml.sh` and `vast-kit.sh`) |

Two more things need mirroring for the VAST NFS client:
- The VAST NFS source from `vast-nfs.s3.amazonaws.com`: host it inside and set `VASTNFS_SOURCE_URL` in VAST's
  package.
- On Kubernetes, the build image's package mirrors, for the kernel headers.

The kit itself downloads the Helm charts and VAST's KMM package from GitHub on your computer.

#### A non-root COSI option?

Not in COSI 2.7.4. VAST's chart runs the provisioner's sidecar as root (`runAsUser: 0`, set in the chart's
template, not in its values), because it must reach a socket that the VAST plugin creates as root. Hence the
`anyuid` SCC on OpenShift, for that one service account only. Ask your VAST SE whether a later release
changes this.

### KMM

#### Does it also replace the NFS client for non-VAST mounts on the node?

Yes. The VAST NFS client replaces the kernel's NFS modules (`sunrpc`, `nfs`, `nfsv3`, `nfsv4`, ...) on the
node, so every NFS mount on that node uses it, VAST or not. It is the upstream Linux NFS client (a backport of
the 5.15 LTS code) with VAST's additions, so other NFS servers keep working. Still, test the other NFS
servers you rely on, and use `KMM_NODE_SELECTOR` to keep it off nodes that mount them.

#### Will Red Hat support a node with this module loaded?

A third-party kernel module "taints" the kernel. Red Hat's policy for tainted kernels is to support the rest
of the system, and it may ask you to reproduce a problem without the third-party module. Problems in the
module itself go to its vendor, VAST. The module is loaded through Red Hat's own KMM operator, which Red Hat
supports. Confirm the details for your subscription with Red Hat and with your VAST SE.

#### Which VAST NFS version is qualified for our release?

Ask your VAST SE. `VASTNFS_VERSION` in `site.env` sets it (default 4.5.10.hf2). The newest is `latest` in
`https://vast-nfs.s3.amazonaws.com/meta.json`, and the VAST NFS documentation is at `vastnfs.vastdata.com`.

#### Are KMM's staging images acceptable for production?

On OpenShift this does not apply: the kit uses Red Hat's KMM operator from the `redhat-operators` catalog.
On Kubernetes, upstream KMM (a `kubernetes-sigs` project) publishes its release images only to
`gcr.io/k8s-staging-kmm`, and its own install files use them. The kit pins each one by digest, so exactly the
reviewed image runs. It is open-source software without a vendor's support. If your policy needs it, mirror
and scan the images into your registry and point the manifest at them.

#### The Secure Boot procedure?

With Secure Boot on, nodes load only signed modules. VAST's package handles it; this kit does not automate it.
In `vendor/vastnfs-kmm-operator` (fetched by `generate-yaml.sh` with `KMM=yes`):

1. Run `make install-secure-boot VASTNFS_VERSION=...`. It generates signing keys, or uses yours with
   `PRIVATE_KEY_FILE=` and `PUBLIC_CERT_FILE=`, and builds signed modules. On Kubernetes, add
   `PLATFORM=vanilla KMM_IMG_REPO=...`.
2. If the nodes do not trust the key yet, add `MOK_PASSWORD_FILE=`. It stages the key for enrollment and
   stops with instructions.
3. Reboot each listed node and confirm the enrollment in its console (MokManager).
4. Run the same command again. It resumes and deploys.

Details: `vendor/vastnfs-kmm-operator/docs/openshift.md` and `docs/vanilla.md`, "Secure Boot".

### Security

#### Can the token be scoped narrower than Tenant Admin?

Not much. For a tenant other than `default`, VAST requires the drivers' user to be a Tenant Admin of that
tenant. Its role needs only **Create, View, Edit, Delete on the Logical realm** (VAST's documentation), and it
reaches nothing outside that tenant. Two further limits:
- Give CSI and COSI **separate tokens**: run `./vast-kit.sh install csi` and `install cosi` separately, and
  type a different token each time. You can then revoke one without the other.
- Give each token an expiry (next answer).

#### Can the OpenShift token live in a Secret or Vault instead of the `VastCluster` object?

On Kubernetes it already does: the Helm charts read the plain Secret `vast-mgmt` (keys `endpoint`, `token`).
External Secrets Operator or Vault can manage that Secret instead of `vast-kit.sh`. On OpenShift, VAST's
documentation puts the token in `VastCluster`. The `VastStorage` resource also has a `secretName` field
("the name of VMS Secret object"), so pointing it at a Secret that External Secrets or Vault keeps up to date
may work, but this has not been tried. Ask your VAST SE before relying on it.

#### What is the default token expiry?

It follows VMS's password expiry setting: the default and maximum token lifetime is the password expiration
timeout (`vms modify_pwd_settings --pwd-expiration-timeout`). If password expiry is off, tokens **do not
expire** unless you set one. Set one when you create the token: `apitoken create ... --expiry-date 180D` in
the VAST CLI (VAST 5.5 CLI reference, `apitoken create`). Plan the rotation before it expires
([vast-k8s-kit/FAQ.md](vast-k8s-kit/FAQ.md#tokens-and-security)).

### Maintenance and license

#### Who maintains the repository, and where do issues go?

It is open source: use it, change it and adapt it to your environment freely. Report problems and send
changes through the repository's issues and pull requests. The VAST software it installs (the drivers, the
VAST CSI Operator and `vastnfs-kmm-operator`) is supported by VAST under your agreement.

#### There is no LICENSE file.

Not yet. The repository is shared as open source, and a LICENSE file will state the terms formally.

## Support

The VAST CSI and COSI drivers, the VAST CSI Operator and VAST's `vastnfs-kmm-operator` package are VAST
software. The scripts and guides in this repository help you install and test them; they are not themselves
a supported VAST product. See [vast-k8s-kit/FAQ.md](vast-k8s-kit/FAQ.md#support) for what that means and
what has been tested where.
