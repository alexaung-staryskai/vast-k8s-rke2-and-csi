# k8s-manager

**Using the app? See the user manual: [k8s-and-vast-demo-app-readme.md](../k8s-and-vast-demo-app-readme.md).**

A web app for preparing and presenting the VAST CSI + COSI demo. It runs on your computer, walks through
the eleven steps from three empty VMs to a pod that uses VAST volumes and buckets, and back again.

It wraps the same scripts as the rest of this project. Copies live in [scripts/](scripts), with the small
differences listed in [scripts/CHANGES.md](scripts/CHANGES.md). The originals in `rke2/` and `vast/` are not
used or changed.

## Start

Needs Python 3.10 or later, and the same network access to the VMs as the scripts.

```bash
./k8s-manager/run.sh
```

Then open http://127.0.0.1:58080. The first start creates `.venv` and installs the pinned packages in
[requirements.txt](requirements.txt). Use `PORT=9090 ./k8s-manager/run.sh` for another port.

**⟳ Restart app** in the top bar restarts the server in place, for example after updating k8s-manager, and
reloads the page. It waits until no task is running. The SSH password and VMS token are forgotten;
profiles, clusters and logs are kept.

## The steps

| Step | What it does | Runs |
|---|---|---|
| Architecture | A high-level data flow from Kubernetes (kubectl, control plane, namespaces, objects, drivers, workers) to the VAST views, with live status and isolation per box or scenario; then a diagram of the app, presented step by step | Kubernetes API (state only) |
| 1 Targets | The three VM IPs, SSH user and options, saved as a profile | – |
| 2 Reach the VMs | Ping, SSH port and API port of each VM; then SSH login and sudo | `rke2.sh login` |
| 3 RKE2 preflight | Read-only checks on every node | `rke2.sh preflight` |
| 4 Install RKE2 | Installs the cluster, or adopts one that `rke2/rke2.sh` installed | `rke2.sh install` / `adopt` |
| 5 Cluster status | Nodes and pods per namespace | Kubernetes API |
| 6 Install CSI + COSI | Helm and both drivers. Does not contact VAST | `vast.sh preflight` / `install` |
| 6.1 VAST NFS client | Optional: VAST's multipath NFS client on the workers, built and loaded by Kernel Module Management (KMM) | `kmm.sh preflight` / `install` / `verify` |
| 7 Connect to VAST | Verify and configure each driver with its own path | `vast.sh verify` / `configure` |
| 8 Demo pod | A Kubernetes manager: pods, volume claims, buckets, classes and nodes, with logs, shell, restart and delete. Creates the demo pod. The demo pod also has a Files tab (list, upload, download and delete files and objects) and a Benchmark tab (elbencho write and read on the VAST volume) | Kubernetes API |
| 9 Views on VAST | Shows the VAST view and quota behind each volume, and the bucket view behind each bucket | VMS API, read-only |
| 10 Files + persistence | Upload to the volume and the bucket, download or delete each file, restart the pod, list the files from the new pod | Kubernetes API |
| 11 Clean up | 11.1 the uploaded files, benchmark files and bucket objects; 11.2 pods, volumes and buckets; 11.3 drivers; 11.4 the VAST NFS client; 11.5 RKE2, then reboot. Each unlocks when the one before is done | Kubernetes API, `vast.sh revert`, `kmm.sh revert`, `rke2.sh revert` / `reboot` |
| Log | Every execution with its full output: a list on the left, the selected output on the right | – |

Each step says what it shows, has a **Show result** button with the full output, and shows the exact script
command it ran. Steps that delete or install ask you to type a word to confirm. While something runs, the
console shows a progress bar, the elapsed time and what it is working on; **Copy** copies the whole output.

The **Log** tab keeps every script run, task, upload, file delete, benchmark run, pod restart or delete, and shell command of the
profile, also after a restart of the app. The files are in `profiles/NAME/logs/`.

### Start-to-end script

Step 1 has **Download k8sm-PROFILE.sh**: a bash script with the profile's settings that runs the same steps
without the app. `./k8sm-PROFILE.sh up` runs steps 2 to 10, `down` runs the clean-up of step 11, `all` both,
or give step numbers such as `7 8 9`. Add `--yes` to skip the confirmations, `--adopt` to adopt an existing
cluster in step 4, and `--keep-docker-stopped` for step 11.4. It asks for the SSH password and VMS token (or
reads `SSH_PASS` and `VMS_SECRET`); neither is in the file. It uses the same scripts and profile folder, so
its runs show up in the Log tab, and the app sees the cluster it built. It needs `kubectl` on your computer.

### The demo pod

Step 8 creates, in the demo namespace (default `k8sm-demo`):

| Object | Purpose |
|---|---|
| PersistentVolumeClaim `demo-data` | 1 GiB from class `vast-nfs`: a VAST view with a quota |
| BucketClaim `demo-bucket` and BucketAccess `demo-bucket-access` | A bucket from class `vast-s3`, and its keys in secret `demo-bucket-creds` |
| Deployment `vast-demo` | One pod with `busybox:1.36` (the volume at `/data`), `amazon/aws-cli:2.43.1` (S3 commands) and `breuner/elbencho:v3.4-1` (benchmark, the volume at `/data`) |
| ConfigMap `demo-tools` | A small script that reads the bucket keys from the secret for the S3 commands |

The S3 commands run inside the pod because the VAST S3 VIPs are usually reachable from the cluster only.
The bucket keys are never copied out of their secret.

### A cluster installed by the original scripts

Choose **Adopt the existing cluster** in step 4. It checks that every node has the baseline that
`rke2/rke2.sh install` saved, then saves the cluster's IPs and kubeconfig in the profile. Revert then works
from k8s-manager too, because the baselines are on the nodes. Drivers installed by `vast/vast.sh` are found
the same way.

## Security

- It listens on `127.0.0.1` only, and refuses requests with another host name.
- Every API request needs a session token that is created at each start and given only to the page.
  Other websites cannot read it, so they cannot drive the app.
- The SSH password and VMS token are asked for in the page and kept in the server's memory only. They are
  passed to the scripts through `SSH_PASS` and `VMS_SECRET`, masked in all output, and forgotten when the
  app stops. Nothing secret is written to disk.
- It reads VAST only. All changes on VAST go through the scripts and their checks.
- The page can run any shell command in a pod (step 8, Shell), like `kubectl exec`. Anyone using the page
  has the cluster-admin kubeconfig, as with `kubectl`.

## Files

| Path | Contents | In git |
|---|---|---|
| `app/` | The server (FastAPI) | Yes |
| `web/` | The page: plain HTML, CSS and JavaScript, no build step | Yes |
| `scripts/` | The script copies, and `kmm/` for the VAST NFS client (see `scripts/CHANGES.md`) | Yes |
| `profiles/NAME/` | `profile.json`, `state/` (kubeconfig, known hosts), `generated/` (driver YAML), `logs/` | No |
| `.venv/` | Python packages | No |

To remove a profile, clean up its cluster in step 11, stop the app, and delete `profiles/NAME/`.
