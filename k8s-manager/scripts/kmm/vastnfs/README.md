# VAST NFS client for KMM on RKE2

These files come from VAST's KMM package for OpenShift,
[vast-data/openshift-vastnfs-kmm-operator](https://github.com/vast-data/openshift-vastnfs-kmm-operator),
at commit `ff40714c1148887373ecc6a70de0c62e06ca2405`:

| File here | From | Changed for RKE2 |
|---|---|---|
| `module.yaml` | `k8s/base/vastnfs.module.yaml` | The module names, loading order, unload arguments and in-tree modules to remove are VAST's, unchanged. Changed: runs only on nodes labelled `vast-demo/vastnfs=true` (the workers), not on every node. No service account, because OpenShift's SecurityContextConstraints do not exist on RKE2. The image is in the cluster's own registry, so `registryTLS.insecure: true` lets KMM push and check it over plain HTTP. |
| `dockerfile.yaml` | `k8s/base/vastnfs-kmm-build-dockerfile.cm.yaml` | The build steps are VAST's: `download.sh --source --version`, `build.sh bin --no-ofed`, the modules in `/opt/lib/modules/KERNEL/`, `depmod -b /opt`. Changed: Rocky Linux 9 instead of OpenShift's Driver Toolkit (`DTK_AUTO`) and `registry.redhat.io/ubi9`, which do not exist outside OpenShift. The node's exact kernel packages come from the Rocky Linux archive and are checked against Rocky's signing key. In-tree modules with the same name as a VAST module are left out of the image, so `modprobe` cannot pick the wrong one. |
| `registry.yaml` | new | A small registry (`registry:3`) on the control plane. It replaces OpenShift's internal image registry. |

The unload procedure in `../node.sh` (`unhold`, `unload`) follows VAST's `scripts/graceful_unload.sh`. KMM's own
unload (`modprobe -r` with the loading order, sunrpc first) fails while the other modules hold sunrpc, so
`kmm.sh revert` unloads the modules itself and then clears KMM's NodeModulesConfig status. The version check
follows `scripts/verify_deployment.sh` (`/sys/module/sunrpc/parameters/nfs_bundle_version`).

Placeholders `__NAME__` are filled in by `../kmm.sh`.
