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

## vast/vast.sh

| Change | Why |
|---|---|
| Cluster state from `K8SM_STATE` (default: `../rke2/state`, as before) | Same profile folder as rke2.sh |
| Settings file from `K8SM_PROFILE_ENV` | Same as rke2.sh |
| Generated files go to `K8SM_GENERATED` (default: `generated/`, as before) | One folder per profile |

`node.sh`, `config.env`, `netcheck.sh`, `vast.env`, `cosi-v0.2.2.yaml` and `templates/` are unchanged copies.
