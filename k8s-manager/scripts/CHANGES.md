# Changes in these copies

These are copies of `rke2/` and `vast/` from the project root, made for k8s-manager.
The originals are not changed and keep working on their own.

Both copies install and revert exactly the same things on the VMs as the originals: the node baselines
(`/var/lib/rke2-demo`) and driver state (`/var/lib/vast-demo`) are on the VMs. So a cluster installed with
one set of scripts can be reverted with the other.

## rke2/rke2.sh

| Change | Why |
|---|---|
| State folder comes from `K8SM_STATE` (default: `state/` next to the script, as before) | One state folder per k8s-manager profile |
| Settings file from `K8SM_PROFILE_ENV`, read after `config.env`, instead of `config.local.env` | The profile sets the SSH user and port |
| New command `login` | Checks SSH login and sudo on all nodes. Changes nothing |
| New command `adopt` | Takes over a cluster that the original `rke2/rke2.sh` installed: checks that all nodes have the install baseline and the API answers, then saves the IPs and kubeconfig in this profile |
| New command `reboot` | Reboots the three nodes after a revert. Needs `--yes` or typing `reboot` |
| `revert` refuses while `/var/lib/vast-kmm` exists on a node (`--force` skips this) | The VAST NFS client must be removed with `kmm/kmm.sh revert` first |

## vast/vast.sh

| Change | Why |
|---|---|
| Cluster state from `K8SM_STATE` (default: `../rke2/state`, as before) | Same profile folder as rke2.sh |
| Settings file from `K8SM_PROFILE_ENV` | Same as rke2.sh |
| Generated files go to `K8SM_GENERATED` (default: `generated/`, as before) | One folder per profile |
| New option `--nfs-multipath auto\|on\|off` for `configure csi`, and `mountOptions: __NFS_MOUNT_OPTIONS__` in `templates/csi/values.yaml` | With the VAST NFS client on both workers (`auto`, the default, checks), the storage class gets VAST's multipath options: `nconnect=8`, `noatime`, `nodiratime`, `rsize`/`wsize=1048576`, `tcp`, `vers=3` and `remoteports=` with every VIP of the pool. Otherwise `[]`, as before. A class's mount options can be changed, so configure can be run again |

## kmm/ (new, only here)

`kmm.sh` installs VAST's multipath NFS client on the workers with Kernel Module Management: cert-manager
v1.21.3, KMM v2.7.0 (`kmm-v2.7.0.yaml`, images pinned), a registry on the control plane, and the Module.
`vastnfs/` holds the Module, the Dockerfile and the registry, derived from VAST's KMM package for OpenShift;
`vastnfs/README.md` lists every change for RKE2. On the nodes it writes only `/var/lib/vast-kmm` and
`/etc/rancher/rke2/registries.yaml` (workers, marked as its own), and `revert` removes both.

`revert` does not rely on KMM to unload the client. KMM unloads with `modprobe -r sunrpc rpcrdma …`, sunrpc
first, which always fails with "Module sunrpc is in use": its unload pods crash-loop and the Module never goes.
So `revert` unloads the modules on each worker itself (`node.sh unload`: holders first, sunrpc last). Then it
deletes the Module and removes the vastnfs entry from each node's NodeModulesConfig status, so KMM has nothing
left to unload. A revert that stopped on this error can be run again.

`node.sh`, `config.env`, `netcheck.sh`, `vast.env`, `cosi-v0.2.2.yaml` and `templates/` (except `csi/values.yaml`) are unchanged copies.
