"""k8s-manager web server. Listens on 127.0.0.1 only (see run.sh)."""
import asyncio
import os
import re
import platform
import secrets
import socket
import sys
import time
from pathlib import Path

from fastapi import Body, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from kubernetes.client.rest import ApiException

from . import demo, export, kube, profiles, vastapi
from . import jobs
from .jobs import runner

WEB = Path(__file__).resolve().parent.parent / "web"
TOKEN = secrets.token_urlsafe(32)          # new each start; a page from another site cannot read it
SECRETS: dict[str, dict[str, str]] = {}    # profile -> {"ssh": ..., "vms": ...}; memory only
MAX_UPLOAD = 20 * 1024 * 1024

app = FastAPI(title="k8s-manager", docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def guard(request: Request, call_next):
    host = (request.headers.get("host") or "").rsplit(":", 1)[0]
    if host not in ("127.0.0.1", "localhost"):
        return JSONResponse({"detail": "only http://127.0.0.1 is allowed"}, status_code=403)
    if request.url.path.startswith("/api/") and not secrets.compare_digest(
            request.headers.get("x-k8sm-token", ""), TOKEN):
        return JSONResponse({"detail": "missing or wrong session token: reload the page"}, status_code=403)
    resp = await call_next(request)
    resp.headers["Cache-Control"] = "no-store"
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["Content-Security-Policy"] = "default-src 'self'; img-src 'self' data:; style-src 'self'; frame-ancestors 'none'"
    return resp


@app.exception_handler(profiles.ProfileError)
@app.exception_handler(vastapi.VastError)
@app.exception_handler(kube.KubeError)
async def user_error(_, e):
    return JSONResponse({"detail": str(e)}, status_code=400)


@app.exception_handler(ApiException)
async def kube_error(_, e: ApiException):
    msg = e.reason or "Kubernetes error"
    try:
        import json
        msg = json.loads(e.body).get("message", msg)
    except Exception:  # noqa: BLE001
        pass
    return JSONResponse({"detail": f"Kubernetes: {msg}"}, status_code=400)


@app.get("/", response_class=HTMLResponse)
def index():
    return (WEB / "index.html").read_text().replace("__K8SM_TOKEN__", TOKEN)


app.mount("/static", StaticFiles(directory=WEB), name="static")


# ---------- profiles and secrets

@app.get("/api/profiles")
def list_profiles():
    return {"profiles": profiles.list_names(), "defaults": profiles.DEFAULTS}


@app.get("/api/profiles/{name}")
def get_profile(name: str):
    p = profiles.load(name)
    st = profiles.folder(name) / "state" / "cluster.env"
    p["_cluster_saved"] = st.read_text().split() if st.is_file() else []
    return p


@app.post("/api/profiles")
def save_profile(data: dict = Body(...)):
    return profiles.save(data)


@app.get("/api/profiles/{name}/script")
def profile_script(name: str):
    fname, text = export.build(name)
    return Response(text, media_type="text/x-shellscript",
                    headers={"Content-Disposition": f'attachment; filename="{fname}"'})


@app.get("/api/secrets/{name}")
def secret_flags(name: str):
    s = SECRETS.get(name, {})
    return {"ssh": bool(s.get("ssh")), "vms": bool(s.get("vms"))}


@app.post("/api/secrets/{name}")
def set_secrets(name: str, data: dict = Body(...)):
    profiles.load(name)
    s = SECRETS.setdefault(name, {})
    for k in ("ssh", "vms"):
        v = data.get(k)
        if isinstance(v, str) and v:
            if "\n" in v or len(v) > 4096:
                raise HTTPException(400, f"{k}: not a valid value")
            s[k] = v
    return secret_flags(name)


@app.delete("/api/secrets/{name}")
def forget_secrets(name: str):
    SECRETS.pop(name, None)
    return secret_flags(name)


def need(name, kind):
    v = SECRETS.get(name, {}).get(kind)
    if not v:
        raise HTTPException(400, "Enter the " + ("SSH password" if kind == "ssh" else "VMS API token") + " first")
    return v


# ---------- step 2: reach the VMs

def _ping(ip):
    import subprocess
    args = ["ping", "-c", "2", "-W", "1000" if platform.system() == "Darwin" else "1", ip]
    t = time.time()
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=8)
    except subprocess.TimeoutExpired:
        return {"ok": False, "detail": "timeout"}
    line = next((x for x in r.stdout.splitlines() if "min/avg" in x or "rtt" in x), "")
    avg = line.split("=")[-1].split("/")[1] + " ms" if "=" in line else f"{(time.time() - t) * 1000:.0f} ms"
    return {"ok": r.returncode == 0, "detail": avg if r.returncode == 0 else "no reply"}


def _port(ip, port):
    try:
        with socket.create_connection((ip, port), timeout=3):
            return {"ok": True, "detail": f"port {port} open"}
    except OSError as e:
        return {"ok": False, "detail": f"port {port}: {e.strerror or e}"}


@app.post("/api/ping/{name}")
async def ping(name: str):
    p = profiles.load(name)
    nodes = [("control-plane", p["control_plane"]), ("worker-1", p["worker_1"]), ("worker-2", p["worker_2"])]

    async def one(role, ip):
        icmp, ssh, api = await asyncio.gather(asyncio.to_thread(_ping, ip), asyncio.to_thread(_port, ip, p["ssh_port"]),
                                              asyncio.to_thread(_port, ip, 6443) if role == "control-plane" else asyncio.sleep(0, None))
        return {"role": role, "ip": ip, "icmp": icmp, "ssh": ssh, "api": api}
    return {"nodes": await asyncio.gather(*(one(r, ip) for r, ip in nodes))}


# ---------- scripts

RKE2 = {  # action -> (command, title, confirm word, needs VAST token)
    "rke2.login": ("login", "Check SSH login and sudo", None),
    "rke2.preflight": ("preflight", "RKE2 preflight checks", None),
    "rke2.install": ("install", "Install RKE2", "install"),
    "rke2.adopt": ("adopt", "Adopt the existing cluster", None),
    "rke2.status": ("status", "RKE2 status", None),
    "rke2.kubeconfig": ("kubeconfig", "Fetch the kubeconfig", None),
    "rke2.revert": ("revert", "Uninstall RKE2", "revert"),
    "rke2.reboot": ("reboot", "Reboot the VMs", "reboot"),
}
VAST = {
    "vast.preflight": ("preflight", None, "Driver preflight checks", None),
    "vast.install": ("install", None, "Install the CSI and COSI drivers", None),
    "vast.status": ("status", None, "Driver status", None),
    "vast.verify.csi": ("verify", "csi", "Verify VAST for CSI", None),
    "vast.verify.cosi": ("verify", "cosi", "Verify VAST for COSI", None),
    "vast.configure.csi": ("configure", "csi", "Configure CSI", "configure"),
    "vast.configure.cosi": ("configure", "cosi", "Configure COSI", "configure"),
    "vast.revert": ("revert", None, "Remove the CSI and COSI drivers", "revert"),
}
KMM = {  # VAST NFS client through Kernel Module Management: scripts/kmm/kmm.sh
    "kmm.preflight": ("preflight", "VAST NFS client preflight checks", None),
    "kmm.install": ("install", "Install the VAST NFS client (KMM)", "install"),
    "kmm.verify": ("verify", "Verify the VAST NFS client", None),
    "kmm.status": ("status", "VAST NFS client status", None),
    "kmm.revert": ("revert", "Remove the VAST NFS client (KMM)", "revert"),
}


def build(name, action, opts):
    p = profiles.load(name)
    d = profiles.folder(name)
    env = {"SSH_PASS": need(name, "ssh"), "K8SM_STATE": str(d / "state"), "K8SM_PROFILE_ENV": str(d / "profile.env"),
           "K8SM_GENERATED": str(d / "generated")}
    sec = [env["SSH_PASS"]]
    ips = ["--control-plane", p["control_plane"], "--worker-1", p["worker_1"], "--worker-2", p["worker_2"]]
    if action in RKE2:
        cmd, title, word = RKE2[action]
        args = [cmd] + ips
        if cmd in ("preflight", "install"):
            args += ["--disable-docker"] * p["disable_docker"] + ["--disable-firewalld"] * p["disable_firewalld"]
        if cmd == "revert" and opts.get("restore_docker"):
            args.append("--restore-docker")
        if word:
            args.append("--yes")
        script = "rke2/rke2.sh"
    elif action in VAST:
        cmd, which, title, word = VAST[action]
        word = {"install": "install"}.get(cmd, word)
        args = [cmd] + ([which] if which else [])
        if cmd in ("verify", "configure"):
            drv = which
            missing = [lbl for k, lbl in (("vms", "VMS"), ("tenant", "tenant"), ("vip_pool", "VIP pool"),
                                          ("nfs_policy" if drv == "csi" else "s3_policy", "view policy"),
                                          ("csi_path" if drv == "csi" else "cosi_path", "path")) if not p[k]]
            if missing:
                raise HTTPException(400, "Fill in on the VAST step: " + ", ".join(missing))
            args += ["--vms", p["vms"], "--tenant", p["tenant"], "--vip-pool", p["vip_pool"]]
            args += ["--nfs-policy", p["nfs_policy"], "--path", p["csi_path"]] if drv == "csi" else \
                    ["--s3-policy", p["s3_policy"], "--path", p["cosi_path"], "--s3-scheme", p["s3_scheme"]]
            if p["ca_file"]:
                args += ["--ca", p["ca_file"]]
            env["VMS_SECRET"] = need(name, "vms")
            sec.append(env["VMS_SECRET"])
        if word:
            args.append("--yes")
        script = "vast/vast.sh"
    elif action in KMM:
        cmd, title, word = KMM[action]
        args = [cmd] + (["--yes"] if word else [])
        script = "kmm/kmm.sh"
    else:
        raise HTTPException(400, "unknown action")
    if word and opts.get("confirm") != word:
        raise HTTPException(400, f"Type '{word}' to confirm")
    argv = ["bash", script] + args
    display = "./" + script.split("/")[1] + " " + " ".join(args)
    return argv, env, sec, title, display


@app.post("/api/run/{name}")
async def run(name: str, data: dict = Body(...)):
    action = data.get("action", "")
    argv, env, sec, title, display = build(name, action, data)
    try:
        job = runner.start_script(name, action, title, argv, env, sec, display)
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    return job.view()


@app.get("/api/jobs/{job_id}")
def job(job_id: str, start: int = 0):
    j = runner.jobs.get(job_id)
    if not j:
        raise HTTPException(404, "job not found")
    return j.view(start)


@app.post("/api/jobs/{job_id}/cancel")
async def cancel(job_id: str):
    await runner.cancel(job_id)
    return {"ok": True}


@app.get("/api/last/{name}")
def last_jobs(name: str):
    out = {}
    for (prof, action), jid in runner.last.items():
        j = runner.jobs.get(jid)
        if prof == name and j:
            out[action] = {"id": j.id, "status": j.status, "ended": j.ended}
    cur = runner.current.view(len(runner.current.lines)) if runner.busy() else None
    return {"last": out, "running": cur}


# ---------- cluster state and the Kubernetes manager

@app.get("/api/state/{name}")
def state(name: str):
    profiles.load(name)
    return kube.summary(name)


@app.get("/api/k8s/{name}/pods")
def pods(name: str, ns: str = ""):
    return {"pods": kube.pods(name, ns or None)}


@app.get("/api/k8s/{name}/pods/{ns}/{pod}")
def pod_detail(name: str, ns: str, pod: str):
    return kube.pod_detail(name, ns, pod)


@app.get("/api/k8s/{name}/pods/{ns}/{pod}/logs")
def pod_logs(name: str, ns: str, pod: str, container: str = ""):
    return {"logs": kube.logs(name, ns, pod, container or None)}


@app.post("/api/k8s/{name}/pods/{ns}/{pod}/delete")
def pod_delete(name: str, ns: str, pod: str, data: dict = Body(...)):
    if data.get("confirm") != pod:
        raise HTTPException(400, "Type the pod name to confirm")
    if not kube.is_demo_pod(name, ns, pod):
        raise HTTPException(403, "Only the demo pod can be deleted or restarted here")
    kube.delete_pod(name, ns, pod)
    jobs.record(name, "pod.delete", f"Delete pod {pod}", f"kubectl delete pod {pod} -n {ns}",
                [f"pod/{pod} deleted" + (" (its Deployment starts a new pod)" if data.get("restart") else "")])
    return {"ok": True}


@app.post("/api/k8s/{name}/pods/{ns}/{pod}/exec")
def pod_exec(name: str, ns: str, pod: str, data: dict = Body(...)):
    cmd = str(data.get("command", "")).strip()
    if not cmd or len(cmd) > 2000:
        raise HTTPException(400, "enter a command")
    container = data.get("container") or None
    title = "Shell: " + (cmd if len(cmd) <= 60 else cmd[:57] + "…")
    shown = f"kubectl exec -n {ns} {pod} -c {container} -- sh -c '{cmd}'"
    try:
        rc, out, err = kube.exec_(name, ns, pod, container, ["sh", "-c", cmd], timeout=30)
    except Exception as e:  # noqa: BLE001 - logged, then shown to the user
        jobs.record(name, "pod.exec", title, shown, [f"pod {ns}/{pod}, container {container}", f"ERROR: {e}"], ok=False)
        raise
    err = demo._clean_err(err)
    jobs.record(name, "pod.exec", title, shown,
                [f"pod {ns}/{pod}, container {container}", out[-50000:], err[-5000:], f"[exit {rc}]"], ok=rc == 0)
    return {"rc": rc, "stdout": out[-200000:], "stderr": err[-20000:]}


@app.get("/api/k8s/{name}/nodes")
def nodes(name: str):
    return {"nodes": kube.nodes(name)}


@app.get("/api/k8s/{name}/namespaces")
def namespaces(name: str):
    return {"namespaces": kube.namespaces(name)}


@app.get("/api/k8s/{name}/storage")
def storage(name: str):
    return kube.storage_view(name)


# ---------- demo workload

@app.post("/api/demo/{name}/create")
async def demo_create(name: str):
    p = profiles.load(name)
    if await asyncio.to_thread(kube.demo_exists, name):
        raise HTTPException(409, f"The demo pod already exists in namespace {p['demo_namespace']}. Clean it up in step 11 to create it again")
    try:
        job = runner.start_task(name, "demo.create", "Create the demo pod",
                                lambda j: demo.create(j, name, p["demo_namespace"], p["s3_scheme"]))
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    return job.view()


@app.get("/api/demo/{name}/files")
def demo_files(name: str):
    p = profiles.load(name)
    return demo.files(name, p["demo_namespace"])


@app.get("/api/demo/{name}/file")
def demo_file_download(name: str, where: str, file: str):
    p = profiles.load(name)
    try:
        pod, data = demo.read_file(name, p["demo_namespace"], where, file)
    except (ValueError, RuntimeError) as e:
        raise HTTPException(400, str(e))
    from urllib.parse import quote
    return Response(data, media_type="application/octet-stream",
                    headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(file)}", "Cache-Control": "no-store"})


@app.post("/api/demo/{name}/file/delete")
def demo_file_delete(name: str, data: dict = Body(...)):
    p = profiles.load(name)
    where, file = data.get("where") or "", data.get("file") or ""
    try:
        r = demo.delete_file(name, p["demo_namespace"], where, file)
    except (ValueError, RuntimeError) as e:
        raise HTTPException(400, str(e))
    try:
        jobs.record(name, "demo.delete", f"Delete {r['deleted']}", f"through pod {r['pod']}: delete {r['deleted']}", [f"  ok    deleted {r['deleted']}"])
    except Exception:  # noqa: BLE001 - the file is gone; a failing log entry must not report otherwise
        pass
    return r


@app.post("/api/demo/{name}/bench")
async def demo_bench(name: str, data: dict = Body(...)):
    """elbencho write or read on the demo pod's VAST volume, run as a task with live output."""
    p = profiles.load(name)
    try:
        args, total = demo.bench_args(data)
    except ValueError as e:
        raise HTTPException(400, str(e))
    o = {k: data.get(k) for k in ("mode", "threads", "files", "size", "block", "direct", "lat")}
    title = f"elbencho {o['mode']}: {o['threads']} threads x {o['files']} files x {str(o['size']).upper()}, block {str(o['block']).upper()}"
    try:
        job = runner.start_task(name, "demo.bench", title, lambda j: demo.bench(j, name, p["demo_namespace"], o))
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    job.command = " ".join(args)
    return job.view()


@app.post("/api/demo/{name}/bench/{what}")
async def demo_bench_admin(name: str, what: str):
    p = profiles.load(name)
    tasks = {"install": ("demo.bench_install", "Add elbencho to the demo pod", demo.bench_install),
             "clean": ("demo.bench_clean", f"Delete the benchmark files ({demo.BENCH_DIR})", demo.bench_clean)}
    if what not in tasks:
        raise HTTPException(404, "unknown")
    action, title, fn = tasks[what]
    try:
        job = runner.start_task(name, action, title, lambda j: fn(j, name, p["demo_namespace"]))
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    return job.view()


PLAIN = re.compile(r"^[A-Za-z0-9._@+-]{1,64}$")


@app.post("/api/vast/{name}/token")
def vast_token(name: str, data: dict = Body(...)):
    """Creates an API token for the Tenant Admin (step 7). The password is used once and not kept.
    The token is returned once; with use=true it also becomes this profile's VMS token, in memory only."""
    p = profiles.load(name)
    user, password, tname = (data.get("user") or "").strip(), data.get("password") or "", (data.get("token_name") or "").strip()
    if not PLAIN.match(user):
        raise HTTPException(400, "Enter the Tenant Admin's user name (letters, digits and . _ @ + - only)")
    if not password or "\n" in password:
        raise HTTPException(400, "Enter the Tenant Admin's password")
    if not PLAIN.match(tname):
        raise HTTPException(400, "The token name may use letters, digits and . _ @ + - only")
    cmd = f"vastpy: POST /api/apitokens owner={user} name={tname}  (as {user}, tenant {p['tenant']}, on {p['vms']})"
    try:
        r = vastapi.create_token(p, user, password, tname)
    except vastapi.VastError as e:
        try:
            jobs.record(name, "vast.token", f"Create VAST API token {tname}", cmd, [str(e)], ok=False, secrets=[password])
        except Exception:  # noqa: BLE001 - the log entry must not hide the real error
            pass
        raise HTTPException(400, str(e))
    if data.get("use"):
        SECRETS.setdefault(name, {})["vms"] = r["token"]
    # The token now exists on VAST and is shown only in this response: a failing log entry must not lose it.
    try:
        jobs.record(name, "vast.token", f"Create VAST API token {tname}", cmd,
                    [f"created token {r['name']} (id {r['id']}) for {r['owner']}" + (f", expires {r['expiry']}" if r["expiry"] else ""),
                     "The token value was shown once in the app and is not saved." +
                     (" It is now this profile's VMS token, in memory only." if data.get("use") else "")],
                    secrets=[password, r["token"]])
    except Exception:  # noqa: BLE001
        pass
    return {**r, "used": bool(data.get("use"))}


@app.get("/api/demo/{name}/nfs")
def demo_nfs(name: str):
    p = profiles.load(name)
    return demo.nfs_path(name, p["demo_namespace"])


@app.post("/api/demo/{name}/upload")
async def demo_upload(name: str, file: UploadFile = File(...), to_bucket: bool = Form(False), rename: str = Form("")):
    p = profiles.load(name)
    data = await file.read(MAX_UPLOAD + 1)
    if len(data) > MAX_UPLOAD:
        raise HTTPException(400, "file is larger than 20 MB")
    fname = (rename or file.filename or "").strip().split("/")[-1]
    cmd = f"upload {fname} ({len(data)} bytes) to /data" + (" and the S3 bucket" if to_bucket else "")
    try:
        r = await asyncio.to_thread(demo.upload, name, p["demo_namespace"], fname, data, to_bucket)
    except (ValueError, RuntimeError, kube.KubeError) as e:
        jobs.record(name, "demo.upload", f"Upload {fname}", cmd, [f"ERROR: {e}"], ok=False)
        raise HTTPException(400, str(e))
    jobs.record(name, "demo.upload", f"Upload {fname}", cmd, [f"  ok    written: {w}" for w in r["written"]] + [f"through pod {r['pod']}"])
    return r


@app.post("/api/demo/{name}/restart")
def demo_restart(name: str):
    p = profiles.load(name)
    try:
        r = demo.restart(name, p["demo_namespace"])
    except RuntimeError as e:
        raise HTTPException(400, str(e))
    jobs.record(name, "demo.restart", "Restart the demo pod", f"kubectl delete pod {r['old']} -n {p['demo_namespace']}",
                [f"  ok    deleted pod {r['old']}: the Deployment starts a new one"])
    return r


# ---------- step 9: views on VAST (read-only)

@app.get("/api/vast/{name}/views")
def vast_views(name: str, scope: str = "demo"):
    p = profiles.load(name)
    token = need(name, "vms")
    st = kube.storage_view(name)
    ns = p["demo_namespace"]
    pvs = [x for x in st["pvs"] if x["driver"] == kube.CSI_DRIVER and (scope == "all" or x["claim"].startswith(ns + "/"))]
    bks = [{"name": b["name"], "id": b["id"], "claim": b["claim"]} for b in st["buckets"]
           if scope == "all" or b["claim"].startswith(ns + "/")]
    res = vastapi.lookup(p, token, pvs, bks)
    res["vms"] = p["vms"]
    res["tenant"] = p["tenant"]
    res["login"] = vastapi.check_login(p, token)
    return res


# ---------- step 11.1: clean up the workloads

PROTECTED = {"default", "kube-system", "kube-public", "kube-node-lease", "vast-csi", "vast-cosi"}


@app.post("/api/cleanup/{name}/workloads")
async def cleanup(name: str, data: dict = Body(...)):
    p = profiles.load(name)
    if data.get("confirm") != "delete":
        raise HTTPException(400, "Type 'delete' to confirm")
    extra = [n for n in data.get("namespaces", []) if isinstance(n, str)]
    bad = [n for n in extra if n in PROTECTED or not profiles.DNS.match(n)]
    if bad:
        raise HTTPException(400, "these namespaces cannot be deleted here: " + ", ".join(bad))
    token = SECRETS.get(name, {}).get("vms")
    before = await asyncio.to_thread(kube.storage_view, name)
    targets = [p["demo_namespace"]] + extra
    pv_names = [x["name"] for x in before["pvs"] if x["claim"].split("/")[0] in targets]
    bucket_names = [b["id"] or b["name"] for b in before["buckets"] if b["claim"].split("/")[0] in targets]

    async def task(job):
        await demo.cleanup(job, name, p["demo_namespace"], extra)
        if not (pv_names or bucket_names):
            return
        if not token:
            job.add("  warn  no VMS token entered: VAST was not checked for leftover views")
            return
        job.add("== checking VAST (read-only)")
        left = await asyncio.to_thread(vastapi.leftovers, p, token, pv_names, bucket_names)
        if left:
            for v in left:
                job.add(f"  warn  view still on VAST: {v.get('path')} (id {v.get('id')})")
        else:
            job.add("  ok    the views of the deleted volumes and buckets are gone from VAST")
        job.add("  note  check Local Users in VAST for leftover bucket-... users of failed buckets")

    try:
        job = runner.start_task(name, "cleanup.workloads", "Clean up the pods, volumes and buckets", task,
                                secrets=[token] if token else [])
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    return job.view()


@app.post("/api/cleanup/{name}/files")
async def cleanup_files(name: str, data: dict = Body(...)):
    p = profiles.load(name)
    if data.get("confirm") != "delete":
        raise HTTPException(400, "Type 'delete' to confirm")
    try:
        job = runner.start_task(name, "cleanup.files", "Delete the uploaded files on VAST",
                                lambda j: demo.delete_files(j, name, p["demo_namespace"]))
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    return job.view()


# ---------- Log tab: the profile's YAML files ("Yamls")

ORDER = {"values.yaml": 0, "namespace.yaml": 1, "pvc.yaml": 2, "pod.yaml": 3, "bucketclaim.yaml": 2, "bucketaccess.yaml": 3}


def profile_yamls(name: str):
    import yaml

    class Dumper(yaml.SafeDumper):
        pass

    def text(d, v):  # multi-line strings, such as the S3 helper script, as readable blocks
        return d.represent_scalar("tag:yaml.org,2002:str", v, style="|" if "\n" in v else None)
    Dumper.add_representer(str, text)
    p = profiles.load(name)
    gen = profiles.folder(name) / "generated"
    files = []
    # Written by vast.sh configure: driver settings and example claims. They contain no password or token.
    for f in sorted(gen.glob("*/*/*.yaml"), key=lambda f: (f.parent.parent.name, f.parent.name != "csi", ORDER.get(f.name, 9), f.name)):
        if f.is_symlink() or not f.is_file():
            continue
        rel = f.relative_to(gen)
        files.append({"group": f"Configure ({rel.parts[1].upper()}, tenant {rel.parts[0]})", "name": f"{rel.parts[1]}/{f.name}",
                      "source": f"profiles/{name}/generated/{rel}", "modified": f.stat().st_mtime,
                      "content": f.read_text(errors="replace")})
    # What step 8 creates, from the same code.
    m = demo.manifests(p["demo_namespace"], True, p["s3_scheme"])
    for key, fname in (("namespace", "namespace.yaml"), ("pvc", "pvc.yaml"), ("claim", "bucketclaim.yaml"),
                       ("access", "bucketaccess.yaml"), ("tools", "configmap-s3-helper.yaml"), ("deployment", "deployment.yaml")):
        files.append({"group": f"Demo pod (namespace {p['demo_namespace']})", "name": f"demo/{fname}",
                      "source": "created by step 8", "modified": None,
                      "content": yaml.dump(m[key], Dumper=Dumper, sort_keys=False, default_flow_style=False, width=120)})
    files += kmm_yamls(name, p)
    return files


KMM_DIR = Path(__file__).resolve().parent.parent / "scripts" / "kmm"


def kmm_yamls(name, p):
    """What step 6.1 (scripts/kmm/kmm.sh install) applies, filled in for this profile as kmm.sh fills it."""
    env = {}
    for line in (KMM_DIR / "kmm.env").read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip()
    ver, port, cp = env.get("VASTNFS_VERSION", ""), env.get("REGISTRY_PORT", "30500"), p.get("control_plane", "")
    reg = f"{cp}:{port}"
    image = f"{reg}/vast-kmm/vastnfs:${{KERNEL_FULL_VERSION}}-vastnfs-{ver}"

    def fill(t):
        return (t.replace("__IMAGE__", image).replace("__VASTNFS_VERSION__", ver)
                .replace("__REGISTRY_IMAGE__", env.get("REGISTRY_IMAGE", "")).replace("__PORT__", port))
    group = "VAST NFS client (KMM, step 6.1)"
    src = "scripts/kmm/"
    out = [
        ("namespace.yaml", "created by kmm.sh install",
         'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: vast-kmm\n  labels:\n    vast-demo/installed: "true"\n'
         "    pod-security.kubernetes.io/enforce: privileged\n"),
        ("registry.yaml", src + "vastnfs/registry.yaml, filled in", fill((KMM_DIR / "vastnfs/registry.yaml").read_text())),
        ("registries.yaml", "written by kmm.sh install to /etc/rancher/rke2/registries.yaml on each worker (RKE2 setting, not a Kubernetes object)",
         f'# vast-kmm: written by kmm.sh\nmirrors:\n  "{reg}":\n    endpoint:\n      - "http://{reg}"\n'),
        ("dockerfile.yaml", src + "vastnfs/dockerfile.yaml", (KMM_DIR / "vastnfs/dockerfile.yaml").read_text()),
        ("module.yaml", src + f"vastnfs/module.yaml, filled in: VAST NFS {ver}, registry {reg}", fill((KMM_DIR / "vastnfs/module.yaml").read_text())),
        (f"kmm-{env.get('KMM_VERSION', 'v2.7.0')}.yaml", src + f"kmm-{env.get('KMM_VERSION', 'v2.7.0')}.yaml (the KMM operator, images pinned)",
         (KMM_DIR / f"kmm-{env.get('KMM_VERSION', 'v2.7.0')}.yaml").read_text()),
    ]
    return [{"group": group, "name": f"kmm/{fn}", "source": source, "modified": None, "content": text} for fn, source, text in out]


@app.get("/api/yamls/{name}")
def yamls(name: str):
    return {"files": profile_yamls(name)}


# Saved copies: the YAML files and the start-to-end script, kept in the profile's logs folder.
SAVED_DIR = re.compile(r"^[0-9]{8}-[0-9]{6}-saved-[0-9a-f]{6}$")


@app.post("/api/logs/{name}/save")
def save_files(name: str):
    import json as _json
    import uuid
    from datetime import datetime
    profiles.load(name)
    logs = profiles.folder(name) / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    base = f"{datetime.now().strftime('%Y%m%d-%H%M%S')}-saved-{uuid.uuid4().hex[:6]}"
    folder = logs / base
    folder.mkdir(mode=0o700)
    files = profile_yamls(name)
    script_name, script = export.build(name)
    files.append({"group": "Start-to-end script", "name": script_name, "source": "downloaded from step 1", "modified": None,
                  "content": script})
    saved = []
    for f in files:
        rel = f["name"] if f["group"] != "Start-to-end script" else script_name
        target = folder / ("configure/" + rel if f["group"].startswith("Configure") else rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(f["content"])
        if rel.endswith(".sh"):
            target.chmod(0o700)
        saved.append({"group": f["group"], "name": f["name"], "path": str(target.relative_to(folder)), "source": f["source"]})
    now = time.time()
    lines = [f"$ save the YAML files and the start-to-end script of profile {name}",
             f"== saved {len(saved)} files in profiles/{name}/logs/{base}/"]
    lines += [f"  ok    {x['path']}" for x in saved]
    lines.append("--- ok after 0 s")
    (logs / f"{base}.log").write_text("\n".join(lines) + "\n")
    (logs / f"{base}.json").write_text(_json.dumps({
        "id": base, "action": "saved", "title": f"Saved YAMLs and script ({len(saved)} files)",
        "command": f"profiles/{name}/logs/{base}/", "status": "ok", "started": now, "ended": now, "files": saved}))
    return {"file": f"{base}.log", "files": len(saved)}


@app.get("/api/logs/{name}/saved/{base}")
def saved_files(name: str, base: str):
    import json as _json
    if not SAVED_DIR.match(base):
        raise HTTPException(400, "bad name")
    logs = profiles.folder(name) / "logs"
    meta = _json.loads((logs / f"{base}.json").read_text())
    out = []
    for x in meta.get("files", []):
        f = (logs / base / x["path"]).resolve()
        if not str(f).startswith(str((logs / base).resolve()) + "/") or not f.is_file():
            continue
        out.append({**x, "modified": meta.get("started"), "content": f.read_text(errors="replace")})
    return {"files": out, "folder": f"profiles/{name}/logs/{base}/"}


# ---------- Log tab

def _running_ids():
    return {runner.current.id} if runner.busy() else set()


@app.get("/api/logs/{name}")
def logs_list(name: str):
    profiles.load(name)
    return {"logs": jobs.list_logs(name, _running_ids())}


@app.get("/api/logs/{name}/{file}")
def logs_read(name: str, file: str, start: int = 0):
    profiles.load(name)
    try:
        return jobs.read_log(name, file, _running_ids(), start)
    except ValueError:
        raise HTTPException(400, "bad log name")
    except FileNotFoundError:
        raise HTTPException(404, "log not found")


# ---------- restart the app

@app.post("/api/restart")
async def restart_app(data: dict = Body(...)):
    if data.get("confirm") != "restart":
        raise HTTPException(400, "Type 'restart' to confirm")
    if runner.busy():
        raise HTTPException(409, f"'{runner.current.title}' is still running. Wait for it or cancel it first")

    def again():
        # Same interpreter, same command line (uvicorn, host and port). Sockets close on exec.
        os.execv(sys.executable, sys.orig_argv)
    asyncio.get_running_loop().call_later(0.5, again)
    return {"ok": True}
