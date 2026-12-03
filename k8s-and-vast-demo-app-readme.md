# k8s-manager user manual

k8s-manager prepares and presents a demo of VAST storage on Kubernetes. Starting from three empty VMs, it
builds an RKE2 cluster, installs the VAST CSI driver (NFS volumes) and COSI driver (S3 buckets), connects
them to a VAST tenant, and runs a pod that uses both. It then removes everything again, so the demo can be
replayed.

It is a web page that runs on your own computer. Each step shows what it is doing, what it proves, and the
exact command behind it.

For how it is built, see [k8s-manager/README.md](k8s-manager/README.md).

## Contents

- [Before you start](#before-you-start)
- [Start, stop and restart](#start-stop-and-restart)
- [The screen](#the-screen)
- [Profiles and secrets](#profiles-and-secrets)
- [The steps](#the-steps)
- [Log tab](#log-tab)
- [Architecture tab](#architecture-tab)
- [Start-to-end script](#start-to-end-script)
- [Presenting the demo](#presenting-the-demo)
- [Questions](#questions)
- [Troubleshooting](#troubleshooting)

## Before you start

### On your computer

- macOS or Linux, with Python 3.10 or later
- `kubectl`, for the start-to-end script only
- Network access to the three VMs (SSH, and port 6443 once Kubernetes runs) and to the VAST VMS (HTTPS)

### The VMs

- Three VMs, Rocky Linux 9.5 or Ubuntu 22.04/24.04: one control plane and two workers
- One user that can log in with a password over SSH and use `sudo`
- Internet access for the container images

### On VAST

Ask your VAST administrator for these, all in the same tenant:

| Item | Used for |
|---|---|
| A VIP pool, reachable from all three VMs | NFS and S3 traffic |
| A view policy for NFS | CSI volumes |
| A view policy for S3 | COSI buckets |
| **Trash folder access** turned on (cluster setting) | COSI |
| A role with Create, View, Edit and Delete on **Logical** (not the built-in `csi` role) | The drivers |
| A manager of type **Tenant Admin** for the tenant, with that role | The drivers |
| An API token of that Tenant Admin | You enter it in the app |

**The token must belong to a Tenant Admin.** A Cluster Admin token makes COSI create its bucket owners in
the wrong place, and buckets then fail. The app checks this in step 7.

Also choose two folders (paths) on VAST:

| Path | Example | Rule |
|---|---|---|
| CSI path | `/k8s-demo` | Volumes are created under `PATH/csi` |
| COSI path | `/k8s-demo-cosi` | Buckets are created under `PATH/cosi`. **It must not be an S3 view or inside one**, such as a tenant's default view with S3 turned on |

## Start, stop and restart

From the project folder:

```bash
./k8s-manager/run.sh
```

Open **http://127.0.0.1:58080**. The first start installs its Python packages, which takes a minute. To use
another port: `PORT=9090 ./k8s-manager/run.sh`.

| To | Do |
|---|---|
| Stop | Press Ctrl-C in the terminal |
| Restart, for example after an update | Click **⟳ Restart app** in the top bar. A 5 second countdown runs and the page reloads |

Stopping or restarting forgets the SSH password and VMS token. Profiles, clusters and logs are kept.
**Restart app** waits until no task is running.

## The screen

```
┌ top bar: profile · 🔒 secrets · Aa · ⟳ Restart app · running task ┐
│ steps 1–11, Log │  the selected step                               │
│                 │                                                  │
│                 ├──────────────────────────────────────────────────┤
│                 │  console: output of the running task             │
└─────────────────┴──────────────────────────────────────────────────┘
```

**Top bar**

| Control | What it does |
|---|---|
| Profile | Switches between demo environments, or creates a new one |
| 🔒 SSH ✓ · VMS token ✓ | Shows whether the secrets are entered. Click to enter, change or forget them |
| Aa | Presenter mode: larger text for a projector |
| ⟳ Restart app | Restarts k8s-manager |
| Running task | Appears while a task runs, with a spinner and the time. Click to show the console |

**Step list.** ✓ means done, 🔒 means not possible yet (hover to see why), and a spinner marks the step
whose task is running. The ticks come from the real state of the cluster, so they are right even after a
restart or a change made outside the app.

**Each step page** has:

- **What this shows**: one sentence to say to the audience
- Buttons for its actions. Next to each, its last result (`ok`, `failed`, or a spinning `running`) and
  **Show result**, which opens its output
- Actions that install or delete ask you to type a word, such as `install` or `delete`, to confirm

**Console.** Opens at the bottom when a task starts:

| Part | Meaning |
|---|---|
| Moving bar, spinner, timer | The task is running |
| `✓` green, `⚠` yellow, `✗` red | Passed, warning, failed |
| Blue `== ...` lines | The part it is working on |
| Bottom line | What it is working on, and "no new output for 30 s, still running" during long waits |
| Full log | Also shows the detailed output, which is hidden by default |
| ⧉ Copy | Copies the whole output |
| Show command | The exact script command that runs |
| Cancel | Stops the task. The scripts clean up after themselves, which can take up to 10 seconds |

Only one task runs at a time. Other action buttons are disabled until it ends.

## Profiles and secrets

A **profile** is one demo environment: the three VM IPs, the SSH user, the VAST settings and the demo
namespace. It is saved in `k8s-manager/profiles/NAME/` together with that environment's kubeconfig,
generated files and logs. **It never contains a password or token.**

The **SSH password** and the **VMS API token** are entered in the page, through 🔒 in the top bar or when an
action needs them. They are:

- kept in memory only, never written to disk
- hidden as `****` in every output and log
- forgotten when the app stops or restarts

The app accepts connections from this computer only.

## The steps

### 1. Targets

Fill in the profile name, SSH user and port, the three node IPs, and the demo namespace (default
`k8sm-demo`), then **Save profile**.

| Option | Use when |
|---|---|
| Stop Docker and containerd on install | Docker is running on the VMs. It is stopped during install and restored on uninstall if you choose |
| Stop firewalld on install | firewalld blocks the cluster ports |

Once a cluster exists, the IPs of the profile cannot be changed until it is cleaned up. For another
environment, use **New profile**.

Here you can also download the [start-to-end script](#start-to-end-script).

### 2. Reach the VMs

**Ping all three** checks from your computer that each VM answers ping, that its SSH port is open, and, for
the control plane, whether the Kubernetes API (6443) answers. 6443 opens only after step 4.

**Check login and sudo** logs in to each VM with your password and runs `sudo`. It changes nothing.

### 3. RKE2 preflight

Read-only checks on every VM: operating system, CPU, memory, disk, ports, time, SELinux, firewall, Docker
and network ranges. Nothing is installed until every node passes.

### 4. Install RKE2

**Install RKE2** saves a baseline of each VM, then installs one control plane and two workers. It takes 5 to
10 minutes. The baseline lets step 11 return the VMs to how they were.

| Button | Use when |
|---|---|
| Install RKE2 | The VMs have no cluster yet |
| Adopt the existing cluster | The cluster was installed with `rke2/rke2.sh` from the project folder. The app checks it and takes it over, and step 11 can still remove it |
| Fetch the kubeconfig again | The app lost the cluster's access file |

### 5. Cluster status

The three nodes with their state, roles, IPs and versions, and a health card per namespace.
**Open the pod manager** goes to step 8. **Detailed RKE2 status** shows each node's services.

### 6. Install CSI + COSI

| Button | What it does |
|---|---|
| Driver preflight | Checks the NFS client, SELinux, disk space, image registries and that no other VAST driver is installed |
| Install the drivers | Installs Helm and both drivers, version 2.7.4. **Does not contact VAST** |
| Driver status | Shows what is installed |

### 6.1 VAST NFS client (optional)

Replaces the Linux NFS client on the two workers with VAST's multipath NFS client. With the in-tree client, a
volume uses one TCP connection to one VIP. With the VAST client, it uses several connections (`nconnect=8`)
spread over every VIP of the pool (`remoteports=`), for more throughput and no single VIP in the data path.

It is installed with **Kernel Module Management (KMM)**, following VAST's KMM package for OpenShift
([vast-data/openshift-vastnfs-kmm-operator](https://github.com/vast-data/openshift-vastnfs-kmm-operator)),
adapted for RKE2:

1. cert-manager and the KMM operator (v2.7.0) are installed in the cluster.
2. A small image registry starts on the control plane (node port 30500). The workers get an RKE2 mirror entry
   so they can pull from it over HTTP, and `rke2-agent` restarts once on each.
3. KMM reads the workers' kernel (`uname -r`), builds the VAST NFS client from VAST's source for exactly that
   kernel inside the cluster, and pushes the image to the registry. The first build takes 10 to 30 minutes.
4. A KMM worker pod on each worker unloads the in-tree NFS modules and loads VAST's. The page shows **VAST NFS
   loaded** per worker.

| Button | What it does |
|---|---|
| Preflight | Read-only: kernel (Rocky Linux / RHEL 9), Secure Boot off, no NFS mounts on the workers, disk space, the download sites, node port 30500 free |
| Install the VAST NFS client | Everything above. Locked while the demo pod exists, because its mounted volume blocks swapping the NFS modules |
| Verify | VAST NFS version on each worker, the storage class mount options, and the NFS mounts with their options |
| Status | The Module, the KMM pods, the operator and cert-manager |
| Revert: remove the VAST NFS client | Unloads it from the workers and removes everything install added, the same as step 11.4. Locked while the demo pod exists |

**▾ Collapse all cards** folds the diagrams, the KMM flow and the status card down to their titles, so the
buttons fit on the screen. **▸ Expand all cards** opens them again. The app remembers the choice.

Install it **before step 7**, or run **Configure CSI** again afterwards: configure adds the multipath mount
options to the storage class only when both workers run the VAST client. Volumes keep the options they were
created with, so create the demo pod after that. In the demo pod's Shell tab, `grep nfs /proc/mounts` shows
`nconnect=8` and `remoteports=`.

After a worker reboots, click **Install** again to load the driver again. It is removed in step 11.4.

### 7. Connect to VAST

Fill in the VAST settings and click **Save settings**:

| Field | Example |
|---|---|
| VMS host | `vms.example.com`, without `https://` |
| Tenant | `my-tenant` |
| VIP pool | `my-pool` |
| NFS view policy (CSI) | `my-nfs-policy` |
| S3 view policy (COSI) | `my-s3-policy` |
| CSI path / COSI path | `/k8s-demo` / `/k8s-demo-cosi` |
| CA file | Only if VMS has no publicly trusted certificate |
| S3 scheme | `https` |

Enter the **VMS token** with **Enter token**, or create one with **🔑 Get API token**:

1. Enter the Tenant Admin's user name and password. The tenant and VMS come from the settings above, which
   are saved first.
2. Keep or change the token name, for example `k8s-manager-demo-20261202`.
3. **Create token** logs in to VMS as that Tenant Admin and creates an API token for it (`POST /api/apitokens`,
   the same as `vastpy-cli post apitokens`). **This creates a token on VAST.**
4. The token is shown once, with **⧉ Copy**. With **Use it as this profile's VMS token** ticked (the default),
   it also becomes the profile's VMS token, kept in memory only.

The password is used for that one call: it is not saved, logged or sent anywhere else. The Log tab records
that a token was created, with its name and owner, but not its value. If VMS refuses: 401 means a wrong user,
password or tenant; 403 means the user's role needs Create on **Security**; 405 means this VMS does not allow
it, so create the token in the VMS UI (Administrators > API Tokens) or with `vcli` as a Cluster Admin.

Then for CSI and for COSI:

1. **Verify**: read-only. Checks that the pool and policies are in the tenant, that the token is a Tenant
   Admin's, that the COSI path is not inside an S3 view, and that VMS and every VIP are reachable from every
   node.
2. **Configure**: stores the token in the cluster and creates the classes: storage class `vast-nfs` and
   snapshot class `vast-snapshot` for CSI, bucket class `vast-s3` and access class `vast-s3-key` for COSI.

**Check the settings before Configure.** Kubernetes does not allow the classes' settings to be changed. To
change a path or policy later, remove the drivers (11.3) and install them again. The mount options are the
exception: Configure CSI can be run again to add or remove the multipath options of step 6.1.

### 8. Demo pod

A Kubernetes manager for the cluster.

```
┌ Workloads › Pods      [All namespaces ▾] [Filter] ☑ Auto-refresh [⟳] [+ Create CSI + COSI pod] ┐
│ Pods      │ 22/28 pods running │ 1/1 VAST volumes │ 1/1 VAST buckets │ 3/3 nodes ready         │
│ Volume    ├──────────────────────────────────────────────────────────────────────────────────── │
│  claims   │ NAME                     NAMESPACE  READY  STATUS   RESTARTS  NODE      AGE        │
│ Buckets   │ ● vast-demo-… CSI COSI   k8sm-demo  2/2    Running  0         worker-1  5m  📄 >_ ↻ 🗑 │
│ Nodes …   │ ● coredns-…              kube-system 1/1   Running  0         worker-2  1h  📄 >_    │
└───────────┴──────────────────────────────────────────────────────────────────────────────────── ┘
```

- **Left menu**: Pods, Images, Volume claims, Persistent volumes, Buckets, Storage classes, Nodes
- **Images**: one row per container image the pods use: image, tag, registry, the digest each node pulled,
  how many pods run it (hover for all of them), and the namespaces and nodes. The filter also matches pod names
- **Badges**: `CSI` means the pod has a VAST NFS volume, `COSI` that it has VAST bucket keys
- **Row buttons**: 📄 logs, >_ shell, ↻ restart, 🗑 delete. **Restart and delete work only on the demo pod**
- **Click a row** for its details: Overview (containers, mounts, volumes), Events, Logs and Shell

**+ Create CSI + COSI pod** creates, in the demo namespace:

| Object | On VAST |
|---|---|
| Volume claim `demo-data`, 1 GiB, class `vast-nfs` | A view with a quota, under the CSI path |
| Bucket claim `demo-bucket` and bucket access `demo-bucket-access` | An S3 bucket view under the COSI path, and its keys in secret `demo-bucket-creds` |
| Deployment `vast-demo` with one pod | – |

The pod has three containers: `bench` (elbencho) with the VAST volume at `/data`, for the Benchmark tab; `shell` with the VAST volume at `/data`; and `s3` with the S3 client. The last two have
the bucket keys at `/cosi`. The task waits until the volume is bound, the bucket is ready and the pod runs.
The first start pulls the images, which can take a few minutes.

There is **one demo pod per profile**: once created, the button reads **✓ Demo pod created** and is disabled.

**Shell tab.** Runs one command at a time in a container, with a 30 second limit, such as `ls -la /data`.
**📂 Uploaded files (k8sm-demo/demo-data)** lists the files on the VAST volume and shows the VAST address and
path it is mounted from. Every command is recorded in the Log tab.

Two more buttons check the VAST NFS client from inside the pod:

| Button | Shows |
|---|---|
| 🔀 Multipath + nconnect (k8sm-demo/demo-data) | The mount's `vers`, `proto`, `nconnect`, `remoteports` and VIP (`addr`), the number of NFS connections the kernel lists for it, and `multipath: on` when `remoteports` is set |
| 🧩 VAST NFS driver version | The VAST NFS client version on the pod's node (for example `4.5.10.hf2`, loaded by KMM), or that the in-tree Linux NFS client is used |

**Files tab** (the demo pod only). Lists the uploaded files on the VAST volume (`/data`) and the objects in
the S3 bucket, with size and date, and where each comes from:

- **⬇** (download): saves the file to your computer. It is read through the pod, up to 100 MB per file.
- **🗑** (delete): removes the file from VAST, after you confirm. Each delete is recorded in the Log tab.
- **⬆ Upload** opens the same upload box as step 10: drop or choose a file, optionally rename it, and tick
  **Also copy it to the S3 bucket**. It is open already when there are no files. **⟳ Refresh** reads the list again.

**Benchmark tab** (the demo pod only). It runs elbencho, a storage benchmark, in the pod's `bench`
container, on files in `/data/elbencho` on the VAST volume.

| Setting | Choices |
|---|---|
| Threads, Files per thread | 1 to 16 each. Every thread writes or reads its own files |
| File size, Block size | 4M to 256M per file; I/O in blocks of 4K to 4M |
| Direct I/O | On by default (`--direct`): reads come from VAST, not from the node's page cache |
| Latency | `--lat`: also shows I/O latency |

The tab shows the exact write and read commands, and the total size. The demo volume holds 1 GiB, so a
write that does not fit is refused before it starts.

- **✍ Write** creates the files; **📖 Read** reads them back (keep the same settings); **▶ Write, then read** does both.
- The output streams in as elbencho runs. Throughput (MiB/s), IOPS, elapsed time and total MiB appear as cards
  for each phase. **■ Stop** ends a run.
- **🧹 Delete benchmark files** removes `/data/elbencho`, not the uploaded files.

Runs take up to 30 minutes each, one at a time, and are recorded in the Log tab. A demo pod made before this
version has no `bench` container: **Add elbencho to the demo pod** updates the Deployment. The pod is
replaced, and the files on `/data` and in the bucket stay on VAST.

### 9. Views on VAST

Click **Look up on VAST**. It reads VMS, without changing anything, and shows each Kubernetes object next to
the VAST object behind it:

| Kubernetes | VAST |
|---|---|
| Volume claim and volume | View: path, protocols, policy, tenant, and its quota (limit and used) |
| Bucket claim and bucket | S3 bucket view: path, bucket name, owner, tenant |

It also confirms that the token sees only your tenant. Choose **All VAST volumes and buckets** to include
claims outside the demo.

**Multipath check**, at the top of the step, needs no token. It reads the demo pod's `/data` inside the pod
and shows whether KMM's VAST NFS client carries it:

| Status | Means |
|---|---|
| multipath active | The node runs the VAST NFS client (version shown), and `/data` is mounted with `nconnect` and `remoteports`. The diagram shows the pod's node connected to every VIP of `remoteports`, and the count of NFS connections the kernel lists for the mount |
| VAST NFS loaded, not multipath | KMM works, but the volume was created before CSI was configured with the multipath options: configure CSI again (step 7), then recreate the demo pod (11.2, then 8) |
| single connection | The in-tree Linux NFS client: one connection to one VIP. Install the VAST NFS client in step 6.1 |

**⟳ Check again** reads it again. **All mount options** shows the full option list from `/proc/mounts`.

### 10. Files + persistence

The top line shows the demo pod, its node, and where `/data` is mounted from: a VAST VIP and the view path.

1. **Upload a file**: drop a file, or click **Create a sample file**. Tick **Also copy it to the S3 bucket**
   to write it to both. Files up to 20 MB.
2. The file appears under **On the VAST volume (/data)** and, if copied, **In the S3 bucket**. Each row has
   **⬇** (download) and **🗑** (delete), as in the demo pod's Files tab.
3. **↻ Restart the pod**: deletes the pod. The Deployment starts a new one, with a new name and possibly on
   another node.
4. **Persistence check** shows the old and new pod and how many files the new pod still sees.

### 11. Clean up

Five steps, in this order. Each unlocks when the one before is done.

| Step | Deletes | On VAST |
|---|---|---|
| 11.1 Delete the uploaded files | Every file in `/data`, the benchmark files in `/data/elbencho`, and every object in the bucket | Files and objects deleted. Views stay |
| 11.2 Clean up the pods | The demo namespace: pod, bucket access, bucket claim, volume claim | **Views, quota, bucket and data deleted.** Then it checks VMS that the views are gone |
| 11.3 Remove the drivers | Both drivers, their secrets and classes, the COSI controller, Helm | – |
| 11.4 Remove the VAST NFS client | Unloads it from the workers, then removes the registry, the KMM operator, cert-manager and the mirror entries that 6.1 added. Only if 6.1 was used | – |
| 11.5 Uninstall RKE2 | RKE2 on all three VMs, back to the baseline. Locked while the VAST NFS client is installed | – |
| Reboot the VMs | Clears what is left in memory | – |

In 11.5, **Restore Docker** starts Docker and the containers that install stopped again. Untick it to leave
Docker stopped.

**Clean up all five in order** runs them one after another with one confirmation, and stops at the first
failure.

Not done by the app, on VAST: leftover `bucket-...` users of failed buckets (Local Users), revoking exposed
tokens, and the Tenant Admin, role, pool and policies, which a replay reuses.

## Log tab

The last item of the step list. Every execution in the profile is kept here, also across restarts:

- script runs and tasks, such as install, configure, create and clean-up
- uploads, file deletes, pod restarts and deletes
- every command run in the Shell tab

| Side | Shows |
|---|---|
| Left, 30% | Executions, newest first and grouped by day, with status, time, command and last line. Search and filter by status |
| Right, 70% | The selected execution: title, status, start time, duration, command and its full output. **⧉ Copy** and **⬇ Download** |

A running execution updates live. The files are in `k8s-manager/profiles/NAME/logs/`.

**Yamls**, pinned at the top of the list, shows the profile's current YAML files: the driver settings and
example claims written by configure (step 7), the objects the demo pod uses (step 8), and what step 6.1 applies
for the VAST NFS client: the `vast-kmm` namespace, the registry, the workers' `registries.yaml`, the build
Dockerfile, the Module (filled in with this profile's registry and VAST NFS version) and the KMM operator.
cert-manager is not included: it is downloaded from its release page, as listed in `scripts/kmm/kmm.env`. Pick a file to see
it, and copy or download it, or download all of them as one multi-document file. They contain no password
or token.

**💾 Save YAMLs + script** saves a copy of those YAML files and the
[start-to-end script](#start-to-end-script) into the profile's logs folder, as a new entry in the list. The
copy keeps the files as they were at that moment, and stays after the app restarts and after any clean-up.
The files are in `k8s-manager/profiles/NAME/logs/DATE-saved-ID/`.

## Architecture tab

The first item of the step list, under **Overview**. It opens without a profile.

**Data flow: Kubernetes to VAST views** comes first: a high-level diagram in the style of VAST's Data Flow
page. Its columns, joined by curves, are: users and tools (kubectl, Helm, k8s-manager), the control plane
(kube-apiserver, etcd, scheduler), the namespaces (k8sm-demo, vast-csi, vast-cosi, vast-kmm,
kmm-operator-system, cert-manager), the objects (PVC, BucketClaim, demo pod, Module), the drivers and operators
(CSI controller, COSI driver, KMM operator, cert-manager, registry), the worker nodes, the VAST cluster (VMS
and the VIPs), and the views.

- The curves are coloured by kind: Kubernetes API, VMS REST API, KMM, NFS data and S3 data.
- The bar under each box is green when that part is on the cluster now, and dark when it is not there yet.
- The worker names, the NFS client (VAST or in-tree) and the VIP addresses (from the storage class's
  remoteports) come from the cluster.
- Hovering a box isolates every flow through it. Clicking a box pins that, and **⟲ Clear isolation** shows
  everything again.
- Six scenario buttons isolate one story at a time, each with a one-line explanation: install the drivers,
  the VAST NFS client, volume to NFS view, bucket to S3 view, the pod's data path, and k8s-manager.
- **↻ Refresh** redraws with the latest state. **⛶ Full screen** shows the diagram on its own.

Below it, a second diagram shows the whole
setup: k8s-manager on your computer (browser, local server and its modules, scripts, secrets, profile folder),
the RKE2 cluster on three VMs, and the VAST cluster (VMS, views, VIP pool), with the connections between them.

It is made for presenting, in 12 steps: the whole picture, the browser, the local server, jobs and logs,
building the cluster, the CSI and COSI drivers, the VAST NFS client with KMM, the Kubernetes manager, the data
path, views on VAST, records and replay, and clean-up. Each step highlights its parts and connections, dims
the rest, and shows three talking points.

| Control | Does |
|---|---|
| ◀ Prev / Next ▶, or ← / → / Space / Page Up / Page Down | Previous or next step. A presenter clicker works too |
| 1 to 12 | Jump to a step. Home and End go to the first and last |
| ⏵ Auto-play | Next step every 9 seconds, round and round, until ⏸ Pause |
| Open N. step → | Opens the app step that the presentation step is about |
| ⛶ Full screen, or F | The diagram and talking points fill the screen |

## Start-to-end script

Step 1 has **⬇ Download k8sm-NAME.sh**: a bash script with the profile's settings that runs the same steps
without the app.

```bash
chmod +x k8sm-NAME.sh
./k8sm-NAME.sh up          # steps 2 to 10
./k8sm-NAME.sh up --vastnfs   # also step 6.1, the VAST NFS client
./k8sm-NAME.sh down        # step 11: 11.1 to 11.5 and reboot
./k8sm-NAME.sh all         # up, then down
./k8sm-NAME.sh 7 8 9       # only these steps
```

| Option | Effect |
|---|---|
| `--yes` | Does not ask before installing or deleting |
| `--adopt` | Step 4 adopts an existing cluster instead of installing one |
| `--keep-docker-stopped` | Step 11.5 leaves Docker stopped |
| `--vastnfs` | `up` and `all` also run step 6.1. Step 7 then configures CSI again if the class has no multipath options |

It asks for the SSH password and VMS token, or reads them from `SSH_PASS` and `VMS_SECRET`. Neither is in the
file. It uses the same profile folder as the app, so its runs appear in the Log tab and the app sees what it
built. Steps that are already done are skipped. It needs `kubectl`. On another computer, set `K8SM_HOME` to
the k8s-manager folder.

## Presenting the demo

Prepare steps 1 to 7 before the audience arrives: they take 20 to 30 minutes, mostly installing. Then:

| Minute | Step | Say |
|---|---|---|
| 0 | 5 Cluster status | A standard Kubernetes cluster: three nodes, all Ready |
| 2 | 7 Connect to VAST | The drivers work as an admin of one tenant only, and keep their data under one path |
| 4 | 8 Create CSI + COSI pod | One request for a volume and one for a bucket; VAST creates both in seconds |
| 6 | 8 Shell, 📂 Uploaded files | The pod's `/data` is a VAST view: here is its address and path |
| 8 | 9 Views on VAST | The same volume and bucket in VAST, with the quota |
| 10 | 10 Upload, then restart | The pod is gone, a new one starts, maybe on another node, and every file is still there |
| 13 | 11.1 and 11.2 | Deleting the claims deletes the storage on VAST: nothing is left behind |

Click **Aa** for larger text, and close the console with ✕ to make room.

## Questions

**Does deleting or restarting the demo pod delete its VAST view?**
No. The view, quota and bucket belong to the claims, not the pod. The Deployment starts a new pod with the
same storage. Only 11.2 deletes them.

**Can I delete other pods from the app?**
No. Restart and delete work only on the demo pod.

**Can I create several demo pods?**
No, one per profile. Clean it up in 11.2 to create it again.

**Where are the files I upload?**
On the VAST view under `CSI path/csi/pvc-...`, and, if copied, in the bucket under `COSI path/cosi/...`.

**Can two people use the app at the same time?**
It runs on one computer and answers only that computer. Each person runs their own copy with their own
profile, and each profile should use its own VMs.

**Can I use the original scripts in `rke2/` and `vast/` too?**
Yes. They install the same things. Use **Adopt** in step 4 to take over a cluster they installed.

## Troubleshooting

| Problem | Cause and fix |
|---|---|
| A step is locked 🔒 | Hover over it to see what is missing, usually an earlier step |
| "Enter the SSH password first" | Click 🔒 in the top bar. Secrets are forgotten after a restart |
| Login fails in step 2 | Wrong password, or the user cannot use `sudo` |
| Preflight: Docker or containerd is running | Tick **Stop Docker and containerd on install** in step 1 |
| Image pulls fail or are slow (`docker.io` unreliable) | Network or registry problem from the VMs. Retry; preflight shows which registry fails |
| Verify COSI: "not a Tenant Admin" | The token belongs to a Cluster Admin. Create a token for a Tenant Admin of the tenant |
| Verify COSI: "path is inside the S3 view" | Choose a COSI path outside any S3 view |
| Bucket claim not ready: `404 user ... was not found` | Cluster Admin token. Clean up, delete the leftover `bucket-...` user in VAST, and configure COSI with a Tenant Admin token |
| Bucket claim not ready: `400` about the path | The COSI path is inside an S3 view |
| Volume claim stays Pending | Open its Events in step 8. Often a wrong VIP pool or view policy |
| Demo pod stays ContainerCreating | Pulling images, or waiting for the bucket keys. See the pod's Events |
| A button stays disabled | Another task is running. Watch the console, or cancel the task |
| Statuses or lists look stale | Click ⟳ Refresh, or **⟳ Restart app** |
| The page shows "missing or wrong session token" | The app restarted. Reload the page |
| The app does not start | Port in use: `PORT=9090 ./k8s-manager/run.sh`. Python older than 3.10: install a newer one |
