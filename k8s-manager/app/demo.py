"""The demo workload: one pod with a VAST CSI volume at /data and VAST COSI bucket credentials at /cosi."""
import asyncio
import re

from kubernetes.client.rest import ApiException

from . import kube

DEPLOY = "vast-demo"
PVC = "demo-data"
CLAIM = "demo-bucket"
ACCESS = "demo-bucket-access"
CREDS = "demo-bucket-creds"
TOOLS = "demo-tools"
SHELL_IMAGE = "busybox:1.36"
S3_IMAGE = "amazon/aws-cli:2.43.1"
BENCH_IMAGE = "breuner/elbencho:v3.4-1"
BENCH = "bench"
BENCH_DIR = "/data/elbencho"
LABEL = {"app.kubernetes.io/managed-by": "k8s-manager", "app.kubernetes.io/part-of": "vast-demo"}
SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
IDLE = ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 3600 & wait; done"]

# Runs in the aws-cli container. Reads the keys from the BucketAccess secret, so they are never copied.
S3_SH = r"""#!/bin/sh
BI=$(cat /cosi/BucketInfo 2>/dev/null) || { echo "no bucket credentials at /cosi/BucketInfo yet" >&2; exit 2; }
get(){ printf '%s' "$BI" | sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" | head -1; }
export AWS_ACCESS_KEY_ID="$(get accessKeyID)" AWS_SECRET_ACCESS_KEY="$(get accessSecretKey)"
R=$(get region); export AWS_DEFAULT_REGION="${R:-us-east-1}" AWS_PAGER=""
EP=$(get endpoint); case "$EP" in http*) ;; *) EP="__SCHEME__://$EP";; esac
B=$(get bucketName)
[ -n "$B" ] && [ -n "$AWS_ACCESS_KEY_ID" ] || { echo "bucket credentials are incomplete" >&2; exit 2; }
A="aws --endpoint-url $EP --no-verify-ssl --cli-connect-timeout 10 --cli-read-timeout 30"
case "$1" in
  info) echo "bucket=$B"; echo "endpoint=$EP";;
  ls)   $A s3api list-objects-v2 --bucket "$B" --output json;;
  put)  $A s3 cp "/data/$2" "s3://$B/$2" --only-show-errors;;
  rmall) $A s3 rm "s3://$B/" --recursive;;
  get)  t=$(mktemp) && $A s3 cp "s3://$B/$2" "$t" --only-show-errors || { rm -f "$t"; exit 1; }
        [ "$(wc -c < "$t")" -le "$3" ] || { rm -f "$t"; echo "the object is larger than $3 bytes" >&2; exit 4; }
        base64 "$t"; r=$?; rm -f "$t"; exit $r;;
  rm)   $A s3api head-object --bucket "$B" --key "$2" >/dev/null 2>&1 || { echo "no object $2 in the bucket" >&2; exit 3; }
        $A s3 rm "s3://$B/$2" --only-show-errors;;
  *)    echo "usage: s3.sh info|ls|put NAME|rmall|get NAME MAX|rm NAME" >&2; exit 2;;
esac
"""


def _ignore_exists(fn, *a, **kw):
    try:
        fn(*a, **kw)
        return True
    except kube.ApiException as e:
        if e.status == 409:
            return False
        raise


def manifests(ns, with_cosi, scheme):
    shell_mounts = [{"name": "data", "mountPath": "/data"}]
    volumes = [{"name": "data", "persistentVolumeClaim": {"claimName": PVC}}]
    containers = [{"name": "shell", "image": SHELL_IMAGE, "command": IDLE, "volumeMounts": shell_mounts,
                   "resources": {"requests": {"cpu": "10m", "memory": "16Mi"}}}]
    containers.append(bench_container())
    if with_cosi:
        shell_mounts.append({"name": "cosi", "mountPath": "/cosi", "readOnly": True})
        volumes += [{"name": "cosi", "secret": {"secretName": CREDS}},
                    {"name": "tools", "configMap": {"name": TOOLS, "defaultMode": 0o555}}]
        containers.append({"name": "s3", "image": S3_IMAGE, "command": IDLE,
                           "volumeMounts": [{"name": "data", "mountPath": "/data"},
                                            {"name": "cosi", "mountPath": "/cosi", "readOnly": True},
                                            {"name": "tools", "mountPath": "/opt/k8sm", "readOnly": True}],
                           "resources": {"requests": {"cpu": "10m", "memory": "64Mi"}}})
    deploy = {
        "apiVersion": "apps/v1", "kind": "Deployment",
        "metadata": {"name": DEPLOY, "namespace": ns, "labels": LABEL},
        "spec": {"replicas": 1, "selector": {"matchLabels": {"app": DEPLOY}},
                 "strategy": {"type": "Recreate"},
                 "template": {"metadata": {"labels": {"app": DEPLOY, **LABEL}},
                              "spec": {"terminationGracePeriodSeconds": 5, "containers": containers,
                                       "volumes": volumes}}}}
    return {
        "namespace": {"apiVersion": "v1", "kind": "Namespace", "metadata": {"name": ns, "labels": LABEL}},
        "pvc": {"apiVersion": "v1", "kind": "PersistentVolumeClaim",
                "metadata": {"name": PVC, "namespace": ns, "labels": LABEL},
                "spec": {"accessModes": ["ReadWriteMany"], "resources": {"requests": {"storage": "1Gi"}},
                         "storageClassName": "vast-nfs"}},
        "tools": {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": TOOLS, "namespace": ns, "labels": LABEL},
                  "data": {"s3.sh": S3_SH.replace("__SCHEME__", scheme)}},
        "claim": {"apiVersion": "objectstorage.k8s.io/v1alpha1", "kind": "BucketClaim",
                  "metadata": {"name": CLAIM, "namespace": ns, "labels": LABEL},
                  "spec": {"bucketClassName": "vast-s3", "protocols": ["s3"]}},
        "access": {"apiVersion": "objectstorage.k8s.io/v1alpha1", "kind": "BucketAccess",
                   "metadata": {"name": ACCESS, "namespace": ns, "labels": LABEL},
                   "spec": {"bucketClaimName": CLAIM, "bucketAccessClassName": "vast-s3-key",
                            "credentialsSecretName": CREDS}},
        "deployment": deploy,
    }


def bench_container():
    """elbencho, the storage benchmark, idle until a run is started from the pod's Benchmark tab."""
    return {"name": BENCH, "image": BENCH_IMAGE, "command": IDLE, "volumeMounts": [{"name": "data", "mountPath": "/data"}],
            "resources": {"requests": {"cpu": "10m", "memory": "32Mi"}}}


async def _wait(job, what, check, timeout, every=3):
    job.add(f"  …     waiting for {what}")
    for _ in range(int(timeout / every)):
        r = await asyncio.to_thread(check)
        if r:
            job.add(f"  ok    {what}" + (f": {r}" if isinstance(r, str) else ""))
            return r
        await asyncio.sleep(every)
    raise RuntimeError(f"{what} did not happen within {timeout} s. See the pod's Events")


async def create(job, p, ns, scheme):
    st = await asyncio.to_thread(kube.summary, p)
    if not st.get("api"):
        raise RuntimeError("the cluster does not answer: " + st.get("error", ""))
    if not st.get("csi_configured"):
        raise RuntimeError("storage class vast-nfs not found. Configure CSI in step 7 first")
    with_cosi = bool(st.get("cosi_configured"))
    if not with_cosi:
        job.add("  warn  bucket class vast-s3 not found: creating the pod without a bucket (configure COSI for S3)")
    m = manifests(ns, with_cosi, scheme)
    core, apps, cust = kube.core(p), kube.apps(p), kube.custom(p)
    g, v = kube.COSI
    job.add("== creating the demo objects in namespace " + ns)
    steps = [("Namespace " + ns, lambda: core.create_namespace(m["namespace"])),
             ("PersistentVolumeClaim " + PVC + " (class vast-nfs, 1Gi)",
              lambda: core.create_namespaced_persistent_volume_claim(ns, m["pvc"]))]
    if with_cosi:
        steps += [("ConfigMap " + TOOLS + " (S3 helper)", lambda: core.create_namespaced_config_map(ns, m["tools"])),
                  ("BucketClaim " + CLAIM + " (class vast-s3)",
                   lambda: cust.create_namespaced_custom_object(g, v, ns, "bucketclaims", m["claim"])),
                  ("BucketAccess " + ACCESS + " (keys into secret " + CREDS + ")",
                   lambda: cust.create_namespaced_custom_object(g, v, ns, "bucketaccesses", m["access"]))]
    steps.append(("Deployment " + DEPLOY, lambda: apps.create_namespaced_deployment(ns, m["deployment"])))
    for label, fn in steps:
        made = await asyncio.to_thread(_ignore_exists, fn)
        job.add(("  ok    created " if made else "  ok    exists  ") + label)

    def pvc_bound():
        x = core.read_namespaced_persistent_volume_claim(PVC, ns)
        return f"volume {x.spec.volume_name}" if x.status.phase == "Bound" else None
    await _wait(job, "the volume claim to be Bound (VAST CSI creates a view and quota)", pvc_bound, 180)
    if with_cosi:
        def bucket_ready():
            x = cust.get_namespaced_custom_object(g, v, ns, "bucketclaims", CLAIM)
            return x.get("status", {}).get("bucketName") if x.get("status", {}).get("bucketReady") else None
        await _wait(job, "the bucket to be ready (VAST COSI creates an S3 bucket view)", bucket_ready, 180)

        def granted():
            x = cust.get_namespaced_custom_object(g, v, ns, "bucketaccesses", ACCESS)
            return "secret " + CREDS if x.get("status", {}).get("accessGranted") else None
        await _wait(job, "the bucket access (S3 keys)", granted, 180)

    def running():
        for r in kube.pods(p, ns):
            if r["owner"] == DEPLOY and r["status"] == "Running" and r["ready"].split("/")[0] == r["ready"].split("/")[1]:
                return f"pod {r['name']} on {r['node']}"
        return None
    await _wait(job, "the demo pod to be Running (the first start pulls the images)", running, 600, every=4)
    job.add("== the demo pod is ready: open the Pods view, or step 10 to upload files")


def demo_pod(p, ns):
    rows = [r for r in kube.pods(p, ns) if r["owner"] == DEPLOY]
    rows.sort(key=lambda r: (r["status"] != "Running", r["created"]), reverse=False)
    running = [r for r in rows if r["status"] == "Running"]
    return (running or rows or [None])[0]


def _expand_ports(spec):
    """remoteports=A-B~C: the VIPs the VAST NFS client spreads one mount over."""
    import ipaddress
    out = []
    for part in spec.split("~"):
        a, _, b = part.partition("-")
        try:
            lo, hi = ipaddress.ip_address(a), ipaddress.ip_address(b or a)
        except ValueError:
            continue
        while lo <= hi and len(out) < 256:
            out.append(str(lo))
            lo += 1
    return out


def nfs_path(p, ns):
    """How the demo pod's volume is mounted: the NFS client, its options and its connections. Read inside the pod."""
    pod = demo_pod(p, ns)
    if not pod or pod["status"] != "Running":
        return {"pod": pod}
    script = ("echo '#mount'; grep ' /data ' /proc/mounts; "
              "echo '#version'; cat /sys/module/sunrpc/parameters/nfs_bundle_version 2>/dev/null; "
              "echo '#xprt'; awk '/^device /{f=index($0,\" mounted on /data with fstype nfs\")>0} f && $1==\"xprt:\"{print}' /proc/self/mountstats")
    rc, out, err = kube.exec_(p, ns, pod["name"], "shell", ["sh", "-c", script], timeout=30)
    part, mount, version, xprt = "", "", "", []
    for line in out.splitlines():
        if line.startswith("#"):
            part = line[1:]
        elif part == "mount" and line.strip():
            mount = line
        elif part == "version" and line.strip():
            version = line.strip()
        elif part == "xprt" and line.strip():
            xprt.append(" ".join(line.split()[1:3]))      # protocol and local port
    f = mount.split()
    opts = f[3].split(",") if len(f) > 3 else []
    kv = dict(o.split("=", 1) if "=" in o else (o, "") for o in opts)
    vips = _expand_ports(kv.get("remoteports", "")) if kv.get("remoteports") not in (None, "", "dns") else []
    server = f[0].rsplit(":", 1)[0] if f else ""
    mode = "multipath" if "remoteports" in kv else "nconnect" if int(kv.get("nconnect", "1") or 1) > 1 else "single"
    return {"pod": pod, "error": err.strip() if rc else "", "mounted": bool(mount), "device": f[0] if f else "",
            "server": server, "fstype": f[2] if len(f) > 2 else "", "options": opts, "vers": kv.get("vers", ""),
            "proto": kv.get("proto", ""), "nconnect": int(kv.get("nconnect", "1") or 1), "remoteports": kv.get("remoteports", ""),
            "vips": vips, "vastnfs": version, "transports": xprt, "mode": mode}


def files(p, ns):
    pod = demo_pod(p, ns)
    if not pod or pod["status"] != "Running":
        return {"pod": pod, "files": [], "mount": "", "df": "", "bucket": None}
    script = ("cd /data && for f in * .[!.]*; do [ -f \"$f\" ] && stat -c '%n|%s|%Y' \"$f\"; done; "
              "echo '#mount'; grep ' /data ' /proc/mounts; echo '#df'; df -Ph /data | tail -1")
    rc, out, err = kube.exec_(p, ns, pod["name"], "shell", ["sh", "-c", script], timeout=30)
    part = "files"
    res = {"pod": pod, "files": [], "mount": "", "df": "", "bucket": None, "error": err.strip() if rc else ""}
    for line in out.splitlines():
        if line in ("#mount", "#df"):
            part = line[1:]
            continue
        if part == "files" and "|" in line:
            n, s, t = line.rsplit("|", 2)
            res["files"].append({"name": n, "size": int(s), "mtime": int(t)})
        elif part == "mount":
            f = line.split()
            res["mount"] = f"{f[0]} ({f[2]}, {f[3].split(',')[0]})" if len(f) > 3 else line
        elif part == "df":
            f = line.split()
            res["df"] = f"{f[2]} used of {f[1]}" if len(f) > 4 else line
    if "s3" in pod["containers"]:
        res["bucket"] = bucket_list(p, ns, pod["name"])
    return res


def _clean_err(err):
    return "\n".join(x for x in err.splitlines() if x.strip() and "InsecureRequestWarning" not in x
                     and "warnings.warn" not in x and "urllib3" not in x).strip()


def bucket_list(p, ns, pod):
    import json
    rc, out, err = kube.exec_(p, ns, pod, "s3", ["sh", "/opt/k8sm/s3.sh", "info"], timeout=30)
    info = dict(x.split("=", 1) for x in out.splitlines() if "=" in x)
    if rc != 0:
        return {"error": _clean_err(err) or f"exit {rc}", "objects": [], **info}
    rc, out, err = kube.exec_(p, ns, pod, "s3", ["sh", "/opt/k8sm/s3.sh", "ls"], timeout=60)
    if rc != 0:
        return {"error": _clean_err(err) or f"exit {rc}", "objects": [], **info}
    try:
        data = json.loads(out) if out.strip() else {}
    except ValueError:
        return {"error": "unexpected answer from S3", "objects": [], **info}
    objs = [{"name": o["Key"], "size": o.get("Size", 0), "modified": o.get("LastModified", "")}
            for o in data.get("Contents", [])]
    return {"objects": objs, "error": "", **info}


def upload(p, ns, name, data: bytes, to_bucket: bool):
    if not SAFE_NAME.match(name) or name.endswith(".part"):
        raise ValueError("file name: letters, digits, . _ and - only")
    pod = demo_pod(p, ns)
    if not pod or pod["status"] != "Running":
        raise RuntimeError("the demo pod is not running")
    kube.write_file(p, ns, pod["name"], "shell", "/data/" + name, data)
    done = [f"/data/{name} on the CSI volume"]
    if to_bucket:
        if "s3" not in pod["containers"]:
            raise RuntimeError("written to the volume, but this pod has no bucket (COSI not configured)")
        rc, out, err = kube.exec_(p, ns, pod["name"], "s3", ["sh", "/opt/k8sm/s3.sh", "put", name], timeout=120)
        if rc != 0:
            raise RuntimeError("written to the volume, but the S3 upload failed: " + (_clean_err(err) or out))
        done.append(f"s3://…/{name} in the COSI bucket")
    return {"pod": pod["name"], "written": done}


# ---------- one uploaded file: download or delete (pod drawer, step 10)

MAX_DOWNLOAD = 100 * 1024 * 1024


def _check_name(name):
    """Any single file name in /data or key at the top of the bucket: no path, passed as an argument, never in a script."""
    if not name or len(name) > 255 or "/" in name or "\0" in name or name in (".", ".."):
        raise ValueError("not a file name")


def _s3(p, ns, pod, *args, timeout=120):
    # Runs this version of the S3 helper inline, so pods made before 'get' and 'rm' existed can use them too.
    sh = S3_SH.replace("__SCHEME__", kube_scheme(p))
    return kube.exec_(p, ns, pod, "s3", ["sh", "-c", sh, "s3.sh", *args], timeout=timeout)


def kube_scheme(p):
    from . import profiles
    return profiles.load(p).get("s3_scheme") or "https"


def _running_pod(p, ns):
    pod = demo_pod(p, ns)
    if not pod or pod["status"] != "Running":
        raise RuntimeError("the demo pod is not running")
    return pod


def read_file(p, ns, where, name):
    """Returns (pod name, bytes) of /data/NAME (where=volume) or of the object NAME in the bucket (where=bucket)."""
    import base64
    _check_name(name)
    pod = _running_pod(p, ns)
    if where == "volume":
        script = ('f="/data/$1"; [ -f "$f" ] || { echo "no file /data/$1" >&2; exit 3; }; '
                  '[ "$(wc -c < "$f")" -le "$2" ] || { echo "the file is larger than $2 bytes" >&2; exit 4; }; base64 "$f"')
        rc, out, err = kube.exec_(p, ns, pod["name"], "shell", ["sh", "-c", script, "sh", name, str(MAX_DOWNLOAD)], timeout=300)
    elif where == "bucket":
        if "s3" not in pod["containers"]:
            raise RuntimeError("this pod has no bucket")
        rc, out, err = _s3(p, ns, pod["name"], "get", name, str(MAX_DOWNLOAD), timeout=300)
    else:
        raise ValueError("where: volume or bucket")
    if rc != 0:
        raise RuntimeError(_clean_err(err) or f"exit {rc}")
    return pod["name"], base64.b64decode(out)


def delete_file(p, ns, where, name):
    _check_name(name)
    pod = _running_pod(p, ns)
    if where == "volume":
        rc, out, err = kube.exec_(p, ns, pod["name"], "shell",
                                  ["sh", "-c", '[ -f "/data/$1" ] || { echo "no file /data/$1" >&2; exit 3; }; rm -f -- "/data/$1"', "sh", name], timeout=60)
        what = f"/data/{name} on the CSI volume"
    elif where == "bucket":
        if "s3" not in pod["containers"]:
            raise RuntimeError("this pod has no bucket")
        rc, out, err = _s3(p, ns, pod["name"], "rm", name)
        what = f"object {name} in the COSI bucket"
    else:
        raise ValueError("where: volume or bucket")
    if rc != 0:
        raise RuntimeError(_clean_err(err) or f"exit {rc}")
    return {"pod": pod["name"], "deleted": what}


# ---------- elbencho read and write benchmark (the demo pod's Benchmark tab)

SIZE = re.compile(r"^([1-9][0-9]{0,4})([KMG])$")
UNIT = {"K": 1024, "M": 1024 ** 2, "G": 1024 ** 3}
BENCH_LIMIT = 1800


def bench_args(o):
    """Validates the form and builds elbencho's arguments. Nothing from the form reaches a shell."""
    mode = o.get("mode")
    if mode not in ("write", "read"):
        raise ValueError("mode: write or read")
    try:
        t, n = int(o.get("threads", 0)), int(o.get("files", 0))
    except (TypeError, ValueError):
        raise ValueError("threads and files must be numbers") from None
    if not 1 <= t <= 64 or not 1 <= n <= 256:
        raise ValueError("threads 1 to 64, files per thread 1 to 256")
    size, block = str(o.get("size", "")).upper(), str(o.get("block", "")).upper()
    ms, mb = SIZE.match(size), SIZE.match(block)
    if not ms or not mb:
        raise ValueError("file size and block size such as 64M or 1M")
    sb, bb = int(ms[1]) * UNIT[ms[2]], int(mb[1]) * UNIT[mb[2]]
    if bb > sb:
        raise ValueError("the block size cannot be larger than the file size")
    args = ["elbencho", "-w", "-d"] if mode == "write" else ["elbencho", "-r"]
    args += ["-t", str(t), "-n", "1", "-N", str(n), "-s", size, "-b", block]
    if o.get("direct", True):
        args.append("--direct")
    if o.get("lat"):
        args.append("--lat")
    args += ["--nolive", BENCH_DIR]
    return args, t * n * sb


def _bench_pod(p, ns):
    pod = _running_pod(p, ns)
    if BENCH not in pod["containers"]:
        raise RuntimeError("the demo pod has no elbencho container yet: add it first")
    return pod


async def bench(job, p, ns, o):
    args, total = bench_args(o)
    pod = await asyncio.to_thread(_bench_pod, p, ns)
    # free space: the quota of the volume, plus what an earlier write run already uses (it is overwritten)
    rc, out, err = await asyncio.to_thread(kube.exec_, p, ns, pod["name"], "shell", ["sh", "-c",
        f"df -Pk /data | tail -1 | awk '{{print $4}}'; u=$(du -sk {BENCH_DIR} 2>/dev/null | cut -f1); echo ${{u:-0}}; "
        f"find {BENCH_DIR} -type f 2>/dev/null | wc -l"], None, 30)
    nums = [int(x) for x in out.split() if x.isdigit()] + [0, 0, 0]
    avail, used, nfiles = nums[0] * 1024, nums[1] * 1024, nums[2]
    job.add(f"== elbencho {o['mode']} in pod {pod['name']} on {pod['node']}")
    job.add(f"  ok    {total / 1024 ** 2:.0f} MiB in {int(args[args.index('-t') + 1]) * int(args[args.index('-N') + 1])} files under {BENCH_DIR}"
            f" · {avail / 1024 ** 2:.0f} MiB free on the volume")
    if o["mode"] == "write" and total > (avail + used) * 0.95:
        raise RuntimeError(f"{total / 1024 ** 2:.0f} MiB does not fit: {(avail + used) / 1024 ** 2:.0f} MiB are free on the 1 GiB volume. "
                           "Use fewer threads, fewer files or smaller files")
    if o["mode"] == "read" and nfiles == 0:
        raise RuntimeError(f"no files to read in {BENCH_DIR}: run a write first, with the same settings")
    if o["mode"] == "write":
        # elbencho creates the folders inside the benchmark path (-d), but the path itself must exist
        rc, out, err = await asyncio.to_thread(kube.exec_, p, ns, pod["name"], BENCH, ["mkdir", "-p", BENCH_DIR], None, 30)
        if rc != 0:
            raise RuntimeError(f"could not create {BENCH_DIR}: " + (err.strip() or f"exit {rc}"))
    job.add("$ " + " ".join(args))
    stop = {"now": False}
    loop = asyncio.get_running_loop()
    try:
        rc = await asyncio.to_thread(kube.exec_stream, p, ns, pod["name"], BENCH, ["timeout", str(BENCH_LIMIT), *args],
                                     lambda line: loop.call_soon_threadsafe(job.add, line), BENCH_LIMIT + 30, lambda: stop["now"])
    except asyncio.CancelledError:
        stop["now"] = True
        await asyncio.to_thread(kube.exec_, p, ns, pod["name"], BENCH,
                                ["sh", "-c", 'for d in /proc/[0-9]*; do [ "$(cat $d/comm 2>/dev/null)" = elbencho ] && kill ${d#/proc/}; done; true'], None, 30)
        raise
    await asyncio.sleep(0.2)
    if rc == 124:
        raise RuntimeError(f"elbencho was stopped after {BENCH_LIMIT} s")
    if rc != 0:
        raise RuntimeError(f"elbencho failed (exit {rc})" + (": read needs the files of a write run with the same threads, files and size" if o["mode"] == "read" else ""))


async def bench_clean(job, p, ns):
    pod = await asyncio.to_thread(_running_pod, p, ns)
    job.add(f"== deleting {BENCH_DIR} through pod {pod['name']}")
    rc, out, err = await asyncio.to_thread(kube.exec_, p, ns, pod["name"], "shell", ["sh", "-c",
        f"n=$(find {BENCH_DIR} -type f 2>/dev/null | wc -l); rm -rf {BENCH_DIR} && echo \"  ok    $n benchmark files deleted\""], None, 300)
    for line in out.splitlines():
        job.add(line)
    if rc != 0:
        raise RuntimeError("could not delete the benchmark files: " + (err.strip() or f"exit {rc}"))


async def bench_install(job, p, ns):
    """Adds the elbencho container to a demo pod made before it existed. The pod restarts; /data stays on VAST."""
    pod = await asyncio.to_thread(demo_pod, p, ns)
    if not pod:
        raise RuntimeError("no demo pod")
    if BENCH in pod["containers"]:
        job.add("  ok    the demo pod already has elbencho")
        return
    job.add(f"== adding container {BENCH} ({BENCH_IMAGE}) to Deployment {DEPLOY}")
    body = {"spec": {"template": {"spec": {"containers": [bench_container()]}}}}
    # strategic merge: containers are merged by name, so shell and s3 stay
    await asyncio.to_thread(lambda: kube.apps(p).patch_namespaced_deployment(
        DEPLOY, ns, body, _content_type="application/strategic-merge-patch+json"))
    job.add("  ok    Deployment updated: the pod is replaced, the files on /data stay on VAST")

    def running():
        for r in kube.pods(p, ns):
            if r["owner"] == DEPLOY and BENCH in r["containers"] and r["status"] == "Running" \
                    and r["ready"].split("/")[0] == r["ready"].split("/")[1]:
                return f"pod {r['name']} on {r['node']}"
    await _wait(job, "the new demo pod (the first start pulls the elbencho image)", running, 600, 5)


def restart(p, ns):
    pod = demo_pod(p, ns)
    if not pod:
        raise RuntimeError("no demo pod")
    kube.delete_pod(p, ns, pod["name"])
    return {"old": pod["name"]}


# ---------- clean-up (step 11.1)

async def cleanup(job, p, ns, extra_namespaces):
    core, apps, cust = kube.core(p), kube.apps(p), kube.custom(p)
    g, v = kube.COSI
    cosi = await asyncio.to_thread(kube.cosi_installed, p)

    async def gone(what, read, timeout=240):
        def check():
            try:
                read()
                return None
            except ApiException as e:
                if e.status == 404:
                    return True
                raise
        await _wait(job, what, check, timeout)

    async def delete(label, fn):
        try:
            await asyncio.to_thread(fn)
            job.add("  ok    deleting " + label)
            return True
        except ApiException as e:
            if e.status == 404:
                job.add("  ok    not there: " + label)
                return False
            raise

    for n in [ns] + list(extra_namespaces):
        job.add(f"== namespace {n}")
        exists = await asyncio.to_thread(lambda: n in kube.namespaces(p))
        if not exists:
            job.add("  ok    namespace not there")
            continue
        # Pods first, so the claims are no longer in use; then accesses, claims, volume claims.
        for d in (await asyncio.to_thread(apps.list_namespaced_deployment, n)).items:
            await delete("Deployment " + d.metadata.name, lambda d=d: apps.delete_namespaced_deployment(d.metadata.name, n))
        for pod in (await asyncio.to_thread(core.list_namespaced_pod, n)).items:
            await delete("Pod " + pod.metadata.name, lambda pod=pod: core.delete_namespaced_pod(pod.metadata.name, n, grace_period_seconds=5))
        await _wait(job, "the pods to stop", lambda: not core.list_namespaced_pod(n).items, 180)
        if cosi:
            for a in await asyncio.to_thread(kube.list_cosi, p, "bucketaccesses", n):
                nm = a["metadata"]["name"]
                await delete("BucketAccess " + nm + " (S3 keys)", lambda nm=nm: cust.delete_namespaced_custom_object(g, v, n, "bucketaccesses", nm))
            await _wait(job, "the bucket accesses to be removed", lambda: not kube.list_cosi(p, "bucketaccesses", n), 180)
            for c in await asyncio.to_thread(kube.list_cosi, p, "bucketclaims", n):
                nm = c["metadata"]["name"]
                await delete("BucketClaim " + nm + " (deletes the bucket on VAST)", lambda nm=nm: cust.delete_namespaced_custom_object(g, v, n, "bucketclaims", nm))
            await _wait(job, "the bucket claims to be removed", lambda: not kube.list_cosi(p, "bucketclaims", n), 240)
        vols = [x.spec.volume_name for x in (await asyncio.to_thread(core.list_namespaced_persistent_volume_claim, n)).items if x.spec.volume_name]
        for c in (await asyncio.to_thread(core.list_namespaced_persistent_volume_claim, n)).items:
            await delete("PersistentVolumeClaim " + c.metadata.name + " (deletes the view and data on VAST)",
                         lambda c=c: core.delete_namespaced_persistent_volume_claim(c.metadata.name, n))
        for pv in vols:
            await gone(f"volume {pv} to be deleted on VAST", lambda pv=pv: core.read_persistent_volume(pv))
        await delete("Namespace " + n, lambda: core.delete_namespace(n))
        await gone(f"namespace {n} to be removed", lambda: core.read_namespace(n), 300)
    if cosi:
        left = await asyncio.to_thread(kube.list_cosi, p, "buckets")
        mine = [b["metadata"]["name"] for b in left if b["spec"].get("bucketClaim", {}).get("namespace") in [ns] + list(extra_namespaces)]
        if mine:
            raise RuntimeError("buckets still exist: " + ", ".join(mine))
    job.add("== clean-up of the workloads is complete")


# ---------- clean-up of the uploaded files (step 11.1)

async def delete_files(job, p, ns):
    pod = await asyncio.to_thread(demo_pod, p, ns)
    if not pod or pod["status"] != "Running":
        raise RuntimeError("the demo pod is not running, so the files cannot be reached. 11.2 deletes the volume and bucket with everything in them")
    job.add(f"== files on the VAST volume (/data), through pod {pod['name']}")
    script = ('cd /data || exit 1; n=0; for f in * .[!.]*; do [ -f "$f" ] || continue; '
              'rm -f -- "$f" && echo "  ok    deleted /data/$f" && n=$((n+1)); done; echo "  ok    $n files deleted"; '
              f'if [ -d {BENCH_DIR} ]; then rm -rf {BENCH_DIR} && echo "  ok    deleted the benchmark files ({BENCH_DIR})"; fi; '
              'left=$(find /data -mindepth 1 -maxdepth 1 -type f | wc -l); [ "$left" -eq 0 ] || { echo "  FAIL  $left files are left"; exit 1; }')
    rc, out, err = await asyncio.to_thread(kube.exec_, p, ns, pod["name"], "shell", ["sh", "-c", script], None, 120)
    for line in out.splitlines():
        job.add(line)
    if rc != 0:
        raise RuntimeError("could not delete the files: " + (err.strip() or f"exit {rc}"))
    if "s3" not in pod["containers"]:
        job.add("  ok    this pod has no bucket")
        return
    job.add("== objects in the VAST S3 bucket")
    rc, out, err = await asyncio.to_thread(kube.exec_, p, ns, pod["name"], "s3", ["sh", "/opt/k8sm/s3.sh", "rmall"], None, 300)
    if rc != 0:
        e = _clean_err(err)
        if "usage:" in e:
            raise RuntimeError("this demo pod was created by an older k8s-manager and cannot delete objects. Clean up the pods (11.2) instead")
        raise RuntimeError("could not delete the objects: " + (e or f"exit {rc}"))
    n = 0
    for line in out.splitlines():
        if line.startswith("delete:"):
            n += 1
            job.add("  ok    deleted " + line.split(" ", 1)[1].strip())
    job.add(f"  ok    {n} objects deleted")
    left = await asyncio.to_thread(bucket_list, p, ns, pod["name"])
    if left.get("error"):
        raise RuntimeError("could not list the bucket afterwards: " + left["error"])
    if left["objects"]:
        raise RuntimeError(f"{len(left['objects'])} objects are left in the bucket")
    job.add("== the volume and the bucket are empty. Step 9 still shows their views: they go with 11.2")
