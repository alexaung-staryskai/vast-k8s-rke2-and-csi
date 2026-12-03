# vast-k8s-kit: questions and answers

The questions customers ask VAST before and during setup. Where an answer depends on your VAST release or
your contract, it says so: ask your VAST SE. VAST's own documentation is at `docs.vastdata.com/develop`
(*Deploy VAST CSI Driver*, *Deploy VAST COSI Driver*).

- [VAST settings](#vast-settings)
- [Tokens and security](#tokens-and-security)
- [OpenShift](#openshift)
- [The VAST NFS client (KMM)](#the-vast-nfs-client-kmm)
- [Versions and upgrades](#versions-and-upgrades)
- [Support](#support)

## VAST settings

**Who sets up VAST, and is there a checklist?**
A VAST Cluster Admin, following [MANUAL.md section 2](MANUAL.md#2-prepare-vast): seven steps in the VMS UI.
Then `./vast-kit.sh check-vast` confirms each one from the VMS API and from every node, before anything is
installed.

**Why a dedicated tenant?** VAST recommends it (VAST 5.3.3 or later): the drivers' user can then change only
that tenant, not the rest of the cluster.

**Why not the built-in `csi` role?** VAST's CSI documentation says not to use it, and to create a role with
**Create, View, Edit, Delete** on the **Logical** realm instead.

**Can the Tenant Admin create its own token?** Yes, on VAST 5.3.3 or later, with `vastpy-cli` (VAST's
documented method):

```bash
pip install vastpy
vastpy-cli --address vms.example.com --user TENANT_ADMIN --password 'PASSWORD' --tenant-name TENANT \
  post apitokens owner=TENANT_ADMIN name=k8s-drivers
```

The password is then on that command line: run it on a single-user computer. A Cluster Admin can instead
create it in the VAST CLI: `apitoken create`.

**Why must root squash be off in the NFS view policy?** Only so that containers running as **root** can write
to their volumes, as the kit's test pod does on Kubernetes. With root squash on, root in a container is mapped
to an anonymous user and writes fail with `Permission denied`. If your pods run as non-root users (the default
on OpenShift), root squash can stay on, as long as the volume's folder permissions let those users write. Ask
your VAST SE for the policy that suits your workloads.

**What does "Trash folder access" change?** It lets clients delete a folder quickly by moving it to a trash
folder that VAST empties in the background. The drivers use it to delete a volume's or bucket's data when the
claim is deleted. It is a cluster setting. Without it, the CSI driver needs extra settings (a dedicated
deletion VIP pool and view policy: *Deploy VAST CSI Driver*, "Extra configuration steps"), which this kit
does not set.

**Why must `COSI_PATH` not be inside an S3 view?** VAST refuses to create a bucket view on or inside another
S3 view (HTTP 400). A tenant's default view with S3 turned on is the usual cause. `check-vast` catches it.

**Which VIPs go into `VIP_RANGES`?** All the VIPs of `VIP_POOL`, as ranges `A-B` joined with `~`.
`check-vast` prints the exact line from VMS.

## Tokens and security

**Where does the token end up?**

| Platform | Stored in | Readable by |
|---|---|---|
| Kubernetes | Secret `vast-mgmt` in `vast-csi` and in `vast-cosi` | Anyone who can read secrets in those namespaces |
| OpenShift | The `VastCluster` object in `vast-csi` (the VAST CSI Operator's design), and secret `vast-mgmt` in `vast-cosi` | Anyone who can read `VastCluster` objects or secrets there |

It is never written to a file by the kit, and never put on a command line. Keep those namespaces' access
limited to cluster administrators.

**Which permissions does the token need, and does it expire?** The token acts as its Tenant Admin, with that
user's role: Create, View, Edit, Delete on the Logical realm, in one tenant. An expiry can be set when it is
created; when it expires, provisioning stops until you replace it. Ask your VAST SE about your release's
token options.

**How do I rotate the token?**

1. Create a new token for the same Tenant Admin.
2. Run `./vast-kit.sh install csi` and `./vast-kit.sh install cosi` again with the new token: they replace
   the secret (and, on OpenShift, the `VastCluster`) and leave everything else as it is.
3. Restart the controllers so they read it at once:
   `kubectl -n vast-csi rollout restart deploy` and `kubectl -n vast-cosi rollout restart deploy`.
4. Test with `./vast-kit.sh test`, then revoke the old token in the VMS UI.

**What does the kit change on the cluster?** Only what `out/README.txt` lists:

- namespaces
- the COSI CRDs and controller
- the VAST drivers
- on OpenShift, a RoleBinding to the `anyuid` SCC for the COSI provisioner
- with KMM: cert-manager and upstream KMM (Kubernetes) or Red Hat's KMM operator (OpenShift), and VAST's Module

It needs cluster admin. It never logs in to nodes. `uninstall` removes only what it installed.

**Why is the CSI namespace privileged?** The CSI node pods mount NFS volumes on the node, which needs
privileges. This is how every CSI driver works. On OpenShift, the operator applies the matching SCCs
(`applySecurityContextConstraints: true`).

**Why does the COSI provisioner run as root?** VAST's COSI chart sets `runAsUser: 0` for it. On OpenShift that
needs the `anyuid` SCC, for that one service account only (`out/07-cosi-scc.yaml`). Ask your VAST SE whether a
non-root option exists for your release.

**The test uses `--no-verify-ssl` for S3. How do I check S3 TLS properly?** The S3 VIPs often have a
certificate that does not name the VIP address, so the test skips the check to prove the data path. For your
applications: give the VIPs a DNS name in the certificate, then point clients at that name with
`--ca-bundle CA.pem` (AWS CLI) or your SDK's equivalent.

## OpenShift

**Which OpenShift versions?** VAST CSI Operator 2.7.4 is published for OpenShift 4.18 and later (its bundle
says 4.18 to 5.0, the range Red Hat lets it install on). Check Red Hat's catalog for your version:
`oc get packagemanifest vast-csi-operator -n openshift-marketplace`.

**Has this kit been run on OpenShift?** Not yet. See [MANUAL.md section 11](MANUAL.md#11-versions-sources-and-test-status)
for what has been run where. Every OpenShift step uses VAST's operator and package and Red Hat's KMM operator
as their documentation describes, and the generated resources pass the operator's schemas. Run it on a test
cluster first, and tell VAST what you find.

**Is there an operator for COSI?** Not today: VAST ships COSI as a Helm chart only, on every platform.

**Disconnected or proxied clusters?** The kit needs, from your computer: GitHub (charts, VAST's KMM package,
cert-manager). From the cluster: OperatorHub's catalogs, the driver images on Docker Hub (`vastdataorg/...`),
and for KMM, Red Hat's registries and `vast-nfs.s3.amazonaws.com`. For a disconnected cluster, mirror those
first: operators with `oc-mirror`, images to your registry, and the VAST NFS source with VAST's
`VASTNFS_SOURCE_URL`. The kit does not do the mirroring.

**SELinux and MachineConfigs?** The VAST CSI Operator is Red Hat certified, which means it runs on OpenShift's
defaults, SELinux enforcing included; it applies the SCCs it needs. The VAST NFS client is loaded by KMM at run
time and needs no MachineConfig.

## The VAST NFS client (KMM)

**Do I need it?** No. Without it, the Linux NFS client is used: one connection to one VIP per volume. With it,
each volume spreads over `nconnect` connections and every VIP of the pool, for more throughput.

**OpenShift: the internal registry is disabled.** It is often `Removed` on bare metal. Either enable it (Red
Hat: *Configuring the registry for bare metal*), or set `KMM_IMG_REPO` to a registry of yours that the nodes
can pull from (and `KMM_PULL_SECRET` if it needs a login).

**Which nodes get it?** By default every node, control plane included: VAST's Module selects all nodes. Set
`KMM_NODE_SELECTOR`, for example `node-role.kubernetes.io/worker=`, to limit it.

**What happens when an upgrade changes the kernel?** KMM sees the new kernel when the node restarts, builds
the client for it (OpenShift: with the Driver Toolkit for that kernel), and loads it. Until then that node uses
the Linux NFS client, and pods using the multipath class wait to be scheduled there: their `nodeSelector` needs
the ready label. Plan the first upgrade on a test cluster.

**Rollback if it fails to load?** Nothing breaks: the node keeps the Linux NFS client. `vast-kit.sh uninstall
kmm` (VAST's graceful unload) removes the Module. Check why with `kubectl -n vastnfs-kmm get pods` and the
logs of the build and worker pods.

**Secure Boot?** VAST's package supports it (`make install-secure-boot` in `vendor/vastnfs-kmm-operator`,
see its `docs/`). This kit does not automate it.

**Ubuntu and other distributions?** On Kubernetes, VAST's package builds for Ubuntu, Debian, RHEL, Rocky,
Alma, Fedora, SUSE, Photon, Flatcar and Talos (it detects the OS, or set `BUILD_IMAGE`). The lab guide's own
KMM build (`../all-manual-guide.md` 8.5) is Rocky Linux / RHEL 9 only; the kit does not have that limit.

**Does the kit change VAST's package?** On Kubernetes, `generate-yaml.sh` adds six steps to VAST's build and node preparation so the
client builds and loads on Rocky Linux and RHEL nodes: a `PATH` for the image builder, the node's exact `kernel-devel` from the
Rocky Linux archive when the current repositories lack it, the `/lib/modules/KERNEL/build` link, going on
when SELinux denies VAST's optional copy of the node's `/lib/modules`, and the SELinux label that lets the kernel
load the modules VAST's preparation copies to the node's `/tmp`, and checks that recognise VAST NFS 4.5 as loaded. VAST's own
steps are unchanged; [MANUAL.md 6.4](MANUAL.md#64-vast-nfs-multipath-client-kmm-optional) lists them. Nothing else
in VAST's package is changed.

**Which `VASTNFS_VERSION`?** The `latest` in `https://vast-nfs.s3.amazonaws.com/meta.json` is the newest. Ask
your VAST SE which version is qualified with your VAST release.

## Versions and upgrades

**Which versions does the kit use?** `versions.env`, listed in [MANUAL.md section 11](MANUAL.md#11-versions-sources-and-test-status):
VAST CSI and COSI 2.7.4, VAST CSI Operator 2.7.4, COSI controller v0.2.2, `vastnfs-kmm-operator` at a pinned
commit, VAST NFS 4.5.10.hf2 by default. Which driver versions go with which VAST releases is in VAST's release
notes (*CSI Driver Release Notes*, *COSI Driver Release Notes*); ask your VAST SE for your release.

**How do I upgrade?**

| Part | How |
|---|---|
| CSI, COSI (Kubernetes) | Change `DRIVER_VERSION` and the two checksums in `versions.env`, then `./generate-yaml.sh` and `./vast-kit.sh install csi` / `install cosi` (Helm upgrades in place). Read VAST's *Upgrade VAST CSI Driver* first |
| CSI (OpenShift) | The operator's next version waits for your approval: `oc -n vast-csi get installplan`, then approve it |
| VAST NFS client | Change `VASTNFS_VERSION`, `./generate-yaml.sh`, `./vast-kit.sh install kmm`: VAST's package unloads the old client gracefully, then loads the new one |

## Support

The drivers, the VAST CSI Operator and VAST's `vastnfs-kmm-operator` package are VAST software, supported by
VAST under your agreement. This kit and its guides are a convenience for installing and testing them; they
are not a VAST product with its own support. If something fails inside `vast-kit.sh`, the manual shows the
plain `kubectl`/`oc`/`helm` command behind each step. Run that command and send its output, with
`./vast-kit.sh verify`, to your VAST contact.
