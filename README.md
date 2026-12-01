# Set up RKE2 Kubernetes on three VMs

This guide takes you from three clean VMs to a working RKE2 cluster, then back again.
You run everything from your own computer. The `rke2.sh` script connects to the VMs over SSH.

| Node | Role |
|---|---|
| control-plane | Runs the Kubernetes API and etcd. Regular pods are not scheduled here. |
| worker-1, worker-2 | Run your workloads |

Version: RKE2 v1.35.10+rke2r1 with the Canal network. The built-in ingress controller is turned off.
There is one control plane, so this is for demos and testing, not production.

To type every command on the VMs yourself instead, follow [MANUAL.md](rke2/MANUAL.md).
Use one method or the other for a given install.

## Step 1. Prepare the VMs

Each VM needs:

- Ubuntu 22.04, Ubuntu 24.04 or Rocky Linux 9.5 (exactly 9.5). You can mix them.
- At least 2 vCPU, 4 GB RAM and 15 GB free on `/var/lib`
- x86_64 or ARM64 CPU
- A fixed IPv4 address, different on each VM
- The same SSH user and password on all three, with `sudo` rights
- No other Kubernetes, and no leftovers from one
- Docker and containerd not running, or turned off by the script (see Step 5)
- Internet access to:
  - GitHub (Ubuntu), or `rpm.rancher.io` and `dl.rockylinux.org` (Rocky)
  - Docker Hub, for container images

`10.42.0.0/16` (pods) and `10.43.0.0/16` (services) must not overlap your node, VMS or VAST VIP networks.
To use other ranges, change them in Step 3.

If a network firewall sits between the VMs, allow:

| Port | From | To | Used for |
|---|---|---|---|
| 22/TCP | Your computer | All nodes | SSH |
| 6443/TCP | Your computer and all nodes | control-plane | Kubernetes API |
| 9345/TCP | Workers | control-plane | Joining the cluster |
| 10250/TCP | All nodes | All nodes | kubelet |
| 8472/UDP | All nodes | All nodes | Pod network (VXLAN) |

**Take a hypervisor snapshot of each VM now.** The revert command undoes the install,
but only a snapshot is an exact rollback.

## Step 2. Prepare your computer

You need macOS or Linux with `bash`, `ssh` (OpenSSH 8.4 or later), `curl` and `openssl`.
`kubectl` is optional, but Steps 7 and 8 use it.

Get this project, open its folder in a terminal, then run:

```bash
cd rke2
chmod +x rke2.sh
```

## Step 3. Check the settings

The defaults are in [config.env](rke2/config.env). To change any of them, create `config.local.env` in the
same folder with just the lines you want to change. Git ignores that file. For example:

```bash
echo 'SSH_USER=your-ssh-user' > config.local.env
```

| Setting | Default | Meaning |
|---|---|---|
| `SSH_USER` | `k8sadmin` | SSH user on all three VMs |
| `SSH_PORT` | `22` | SSH port |
| `CLUSTER_CIDR` | `10.42.0.0/16` | Pod network |
| `SERVICE_CIDR` | `10.43.0.0/16` | Service network |

Leave the RKE2 version and checksum as they are. Do not put passwords in either file.

## Step 4. Set your IP addresses

Replace the example addresses with yours:

```bash
NODES=(--control-plane 192.0.2.11 --worker-1 192.0.2.12 --worker-2 192.0.2.13)
```

This lasts until you close the terminal. The script asks for the SSH password each time it runs.

## Step 5. Run the checks

This changes nothing on the VMs.

```bash
./rke2.sh preflight "${NODES[@]}"
```

Continue when it ends with `All checks passed.` Otherwise fix each `FAIL` line
(see [Troubleshooting](#troubleshooting)) and run it again. `warn` lines do not block the install.

**If it reports that firewalld is on** (common on Rocky), either turn it off yourself or add
`--disable-firewalld` to both this command and the install command. The nodes then have no
firewalld until you revert, so use it only on a trusted lab network.

**If it reports that Docker or containerd is running**, either stop them yourself or add
`--disable-docker` to both this command and the install command:

```bash
./rke2.sh preflight "${NODES[@]}" --disable-docker
./rke2.sh install "${NODES[@]}" --disable-docker
```

**Running containers on all three VMs are stopped, and stay stopped after a revert** unless you use
`revert --restore-docker`. Preflight lists each one. Nothing is deleted: images, volumes and
containers stay on disk.

Preflight refuses if stopping Docker could not be undone: a container started with `--rm`,
a paused container, Docker Swarm, another service that depends on Docker, or containers started
directly in containerd.

## Step 6. Install

```bash
./rke2.sh install "${NODES[@]}"
```

Type `install` when asked. The script then:

1. Saves a baseline of every node, used later by revert
2. Installs the control plane, then each worker
3. Waits for three `Ready` nodes and the system deployments
4. Saves the admin kubeconfig to `state/kubeconfig`

Success ends with `Done.` The IPs are remembered, so later commands do not need them.

Keep the `state/` folder private. Its kubeconfig gives full control of the cluster.

## Step 7. Check the cluster

```bash
./rke2.sh status

export KUBECONFIG="$PWD/state/kubeconfig"
kubectl get nodes -o wide
kubectl get pods -A
```

Expect three `Ready` nodes, and every pod `Running` or `Completed`.

No `kubectl` on your computer? `./rke2.sh status` shows the same nodes and pods.

## Step 8. Run a test workload

[test-workload.sh](rke2/test-workload.sh) proves that DNS and pod networking work. It needs `kubectl` on
your computer. Run it from the `rke2` folder:

```bash
./test-workload.sh
```

It uses the cluster in `KUBECONFIG`, which you set in Step 7. If that is not set, it uses `state/kubeconfig`.

The script:

1. Checks that the cluster answers and every node is `Ready`
2. Starts one web pod on each worker, in a new namespace called `demo-test`
3. From a check pod, reaches the web service by name (DNS) and each web pod by IP
4. Deletes `demo-test`, even if a check fails or you press Ctrl-C

With two workers, success looks like this (your IPs will differ):

```text
web OK
10.42.1.5 OK
10.42.2.5 OK

PASSED: DNS and pod networking work on all 2 workers.
```

The cluster is ready.

### Options

| Command | What it does |
|---|---|
| `./test-workload.sh --keep` | Leaves the test workload running so you can look at it. Remove it with `kubectl delete namespace demo-test` |
| `TIMEOUT=600 ./test-workload.sh` | Waits up to 600 seconds at each step instead of 300, for slow downloads |
| `./test-workload.sh --help` | Shows the usage |

The exit code is 0 on success and non-zero on failure, so you can use it in automation.

### If it fails

The script prints `FAILED` with the reason. If it had already started the test workload, it also shows
the pods and their warnings.

| Result | What to do |
|---|---|
| `kubectl is not installed on this computer` | Install `kubectl`, or use `./rke2.sh status` for a basic check |
| `cannot reach the cluster` | Check that `KUBECONFIG` is the right file and that port 6443 on the control plane is open |
| `nodes not Ready` | See [Troubleshooting](#troubleshooting) |
| `namespace demo-test already exists` | If it is left from an earlier test, run `kubectl delete namespace demo-test` |
| `the web pods did not start` | If the warnings mention image pulls, the nodes cannot download from Docker Hub. Otherwise try a longer `TIMEOUT` |
| `the check pod did not finish` | Same as above, for the `busybox` image |
| `web FAILED`, but the IPs are `OK` | DNS problem. Look at CoreDNS: `kubectl get pods -n kube-system` |
| An IP is `FAILED` | Pod network problem. Check that 8472/UDP is open between the nodes |

### Run the steps by hand

These commands run the same test without the script:

```bash
kubectl create namespace demo-test
kubectl apply -n demo-test -f - <<'YAML'
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: web
spec:
  selector:
    matchLabels: {app: web}
  template:
    metadata:
      labels: {app: web}
    spec:
      containers:
        - name: web
          image: nginx:1.28-alpine
---
apiVersion: v1
kind: Service
metadata:
  name: web
spec:
  selector: {app: web}
  ports:
    - port: 80
YAML
kubectl rollout status -n demo-test daemonset/web --timeout=180s
kubectl get pods -n demo-test -o wide

IPS=$(kubectl get pods -n demo-test -l app=web -o jsonpath='{.items[*].status.podIP}')
kubectl run check -n demo-test --image=busybox:1.36 --restart=Never --command -- \
  sh -c "for h in web $IPS; do wget -qO /dev/null -T 5 http://\$h && echo \"\$h OK\" || echo \"\$h FAILED\"; done"
kubectl wait -n demo-test --for=jsonpath='{.status.phase}'=Succeeded pod/check --timeout=120s
kubectl logs -n demo-test check
```

Expect three `OK` lines: `web` and one IP per worker. Then clean up:

```bash
kubectl delete namespace demo-test
```

## Revert

### Remove everything

1. Delete any workloads and PVCs that use VAST, while the CSI driver is still installed.
   Uninstalling RKE2 does not delete anything on VAST.
2. Check that `kubectl get pv` lists nothing.
3. Run the revert and type `revert` when asked:

   ```bash
   ./rke2.sh revert
   ```

   **Docker and containerd are left stopped and disabled.** If you started them again after the
   install, revert stops them, including their running containers. To put Docker and the containers
   that install stopped back as they were before the install, run this instead:

   ```bash
   ./rke2.sh revert --restore-docker
   ```

   Choose now: the record of what was running is deleted when revert succeeds.

4. Reboot the VMs to clear kernel modules and network state held in memory.

Revert refuses to continue if volumes still exist, NFS volumes are still mounted, or it cannot ask
the cluster. Use `--force` only if you are sure no VAST volumes exist.

Small harmless traces can remain, such as system caches and a `booleans.local` file on Rocky.
For an exact rollback, restore the snapshots.

### Remove one worker

```bash
./rke2.sh revert worker-1
```

Docker is left stopped on that worker too, unless you add `--restore-docker`.

This drains and removes that worker only (use `worker-2` for the other one). To add it back, revert everything and install again.

## Command summary

| Command | What it does |
|---|---|
| `./rke2.sh preflight` | Checks all nodes, changes nothing |
| `./rke2.sh install` | Runs the checks, saves baselines, installs RKE2 |
| `./rke2.sh status` | Shows node and cluster state, changes nothing |
| `./rke2.sh kubeconfig` | Saves the admin kubeconfig again |
| `./rke2.sh revert` | Removes RKE2 from all nodes, leaves Docker and containerd stopped |
| `./rke2.sh revert --restore-docker` | Removes RKE2 and puts Docker back as it was |
| `./rke2.sh revert worker-1` | Removes one worker |
| `./test-workload.sh` | Tests DNS and pod networking, then cleans up |

Add the three IP options to any `rke2.sh` command until install has saved them.
`--disable-docker` and `--disable-firewalld` (preflight and install) are explained in Step 5.
`--yes` skips the confirmation. To avoid the password prompt, set `SSH_PASS` without
putting it in your shell history:

```bash
read -rs SSH_PASS && export SSH_PASS
```

Run `unset SSH_PASS` when you finish.

## Troubleshooting

| Message or symptom | What to do |
|---|---|
| `cannot log in to ...` | Check the IP, SSH user and password, and that the VM allows SSH password login |
| `sudo failed on ...` | Give the SSH user `sudo` rights, using the same password |
| Login fails after a VM was rebuilt | Its SSH host key changed. If you expected that, delete `state/known_hosts` |
| `... is not on this machine (wrong VM?)` | Use the address the VM itself has (`ip -4 addr`), not a NAT address |
| `not a clean node, found: ...` | Kubernetes files are already there. Use a clean VM or restore a snapshot |
| `/var/lib/rke2-demo exists from an earlier run` | Run `./rke2.sh revert` first |
| `Docker or containerd is running` | See Step 5 |
| `firewalld is on` | See Step 5 |
| `Docker is running and cannot be stopped safely` (revert) | Fix the listed reason, or use `--restore-docker` |
| `ufw is on` | Open the ports in Step 1, or turn ufw off yourself |
| `... overlaps an existing route` | Choose other ranges in `config.local.env` |
| `cannot reach https://...` | Fewer than 3 of 5 tries worked. Fix DNS or internet access on that VM |
| `unreliable: https://...` | 3 or 4 of 5 tries worked. Install can go on because it retries, but image downloads may be slow or fail |
| `failed to get runtime image` | The VM could not download from Docker Hub. The script tries 6 times. If it still fails, check DNS and internet access on that VM, then revert and install again |
| `package plan is not cleanly reversible` | The Rocky VM has packages newer than 9.5. Use a VM with stock 9.5 packages |
| `these IPs differ from the cluster this folder installed` | Revert that cluster first, or use a separate copy of this folder |
| Install stopped part way | Run `./rke2.sh revert`, fix the cause, then install again |
| A node is not `Ready` | On that VM: `sudo journalctl -u rke2-server -n 50` (control plane) or `rke2-agent` (workers) |

## Restarting the cluster

**RKE2 starts with the VM.** Install enables its service on every node, so after a reboot the cluster
comes back without any command from you. If install turned Docker off, it stays off.

| Node | Service |
|---|---|
| control-plane | `rke2-server` |
| worker-1, worker-2 | `rke2-agent` |

This applies once `install` has finished on all three nodes. A reboot with RKE2 installed has not been
tested with this script yet, so try one before you rely on it.

The IP addresses below are examples. Replace them, and the SSH user `k8sadmin`, with yours.

### Restart the VMs

1. **If pods use VAST volumes**, stop those workloads first so that they unmount cleanly.
   Scale their Deployments or StatefulSets to 0.
2. **Shut down the workers, then the control plane.**
3. **Start the control plane first, then the workers.** If they all start together, the workers keep
   retrying until the control plane is up.
4. **Wait a few minutes, then check** from the `rke2` folder on your computer:

   ```bash
   export KUBECONFIG="$PWD/state/kubeconfig"
   kubectl get nodes
   kubectl get pods -A
   ```

   Expect three `Ready` nodes, and every pod `Running` or `Completed`. Some pods may restart a few
   times first.

5. **Scale your workloads back up.**

The VMs must keep the **same IP addresses**, because the cluster settings use them. If they use DHCP,
reserve those addresses. Images already on the nodes are normally reused, so a reboot should not
depend much on Docker Hub.

### If it does not start by itself

Start the services by hand, control plane first. Each command asks for the password and can take
several minutes:

```bash
ssh -t k8sadmin@192.0.2.11 'sudo systemctl start rke2-server'
ssh -t k8sadmin@192.0.2.12 'sudo systemctl start rke2-agent'
ssh -t k8sadmin@192.0.2.13 'sudo systemctl start rke2-agent'
```

Check that autostart is on, where `enabled` is the right answer:

```bash
ssh k8sadmin@192.0.2.11 'systemctl is-enabled rke2-server'
ssh k8sadmin@192.0.2.12 'systemctl is-enabled rke2-agent'
ssh k8sadmin@192.0.2.13 'systemctl is-enabled rke2-agent'
```

If one is not enabled, run `sudo systemctl enable rke2-server` (or `rke2-agent` on a worker) on that VM.

If a service will not start, read its log (use `rke2-agent` on a worker):

```bash
ssh -t k8sadmin@192.0.2.11 'sudo journalctl -u rke2-server -n 50 --no-pager'
```

### Restart RKE2 without rebooting

Use `restart` in place of `start` in the commands above, in the same order. `systemctl stop` stops the
RKE2 service but **leaves your pods' containers running**, so to stop everything on a node, shut down
the VM.

With one control plane, `kubectl` does not work while it is down, and nothing is rescheduled.
Pods already running on the workers generally keep running.
