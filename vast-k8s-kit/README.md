# vast-k8s-kit

Connects an existing **OpenShift** or **Kubernetes** cluster to VAST: the VAST CSI driver (NFS volumes),
the VAST COSI driver (S3 buckets) and, optionally, the VAST NFS multipath client through Kernel Module
Management (KMM). The full guide is **[MANUAL.md](MANUAL.md)**.

Before you start, have these ready:

| Where | What | Details |
|---|---|---|
| Your computer | `bash`, `curl`, `kubectl` 1.25+, `helm` 3 or 4, `python3` | For the VAST NFS client also `git`, `make`, `perl` and `envsubst` (package `gettext`). `oc` is optional |
| Your cluster | OpenShift 4.18+ or Kubernetes 1.25+, and you are logged in as **cluster admin** | `kubectl auth can-i '*' '*' -A` says `yes` |
| Your cluster | Nodes reach the VMS on TCP 443 and every VIP of the pool on TCP 2049, 111 and 443 | `check-vast` tests this from every node |
| VAST | A tenant, a VIP pool, an NFS and an S3 view policy, a Tenant Admin, and **its API token** | Set up by a VAST Cluster Admin: [MANUAL.md section 2](MANUAL.md#2-prepare-vast) |
| VAST, optional | For the VAST NFS client on Kubernetes: a container registry that every node can pull from | OpenShift uses its internal registry, if it is enabled |

`site.env` holds the names of those VAST objects (no secrets). `vast-kit.sh` asks only for the API token, at a
hidden prompt; everything else it reads from `site.env`. The other questions are confirmations before
steps that change something: [what the scripts ask](MANUAL.md#what-the-scripts-ask-you-while-they-run).

The full list, with how to check each one, is in [MANUAL.md section 1](MANUAL.md#1-what-you-need).

```bash
cp site.env.example site.env       # your VAST and cluster values; no secrets
./generate-yaml.sh                 # every YAML file, into out/, for review. Applies nothing
./vast-kit.sh check                # read-only checks of the cluster
./vast-kit.sh check-vast           # the VAST settings (read-only), and VMS and every VIP from every node
./vast-kit.sh install              # COSI controller, CSI, COSI, then KMM if KMM=yes. Asks for the VMS token
./vast-kit.sh verify               # is everything running
./vast-kit.sh test                 # a test volume, bucket and pod; test-clean removes them
./vast-kit.sh uninstall            # removes what it installed; refuses while claims exist
./vast-kit.sh cleanall             # removes registry and registry related yaml files in all k8s nodes (not for production)
```

| File | What it is |
|---|---|
| `MANUAL.md` | Step-by-step guide, with the plain `kubectl`/`oc`/`helm` commands behind every step |
| `FAQ.md` | Questions customers ask VAST before and during setup |
| `lib/vms_check.py` | The VAST settings check of `check-vast` |
| `lib/patch-vast-build.pl` | The kit's six additions to VAST's Kubernetes build and node preparation, for Rocky/RHEL nodes |
| `site.env.example` | The settings to copy and fill in |
| `versions.env` | Pinned versions and checksums |
| `generate-yaml.sh` | Writes every YAML file for OpenShift or Kubernetes into `out/` |
| `vast-kit.sh` | check, install, verify, test, uninstall |
| `manifests/` | Upstream COSI controller v0.2.2 and KMM v2.7.0 (images pinned); `test-registry.yaml`, a plain-HTTP registry for tests (MANUAL.md 6.4) |
| `bin/kustomize` | Lets VAST's KMM Makefile use `kubectl kustomize` |

Not in the folder, made by the scripts: `site.env`, `out/`, `vendor/` (VAST's `vastnfs-kmm-operator`,
fetched at a pinned commit) and `.cache/` (the Helm charts, checked by SHA-256).

This kit is provided to help you test and set up VAST with Kubernetes. It is not a supported VAST product:
VAST supports the drivers, the operator and the `vastnfs-kmm-operator` package it uses.
