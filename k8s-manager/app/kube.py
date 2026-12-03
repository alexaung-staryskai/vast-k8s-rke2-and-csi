"""Kubernetes access with the profile's kubeconfig (saved by rke2.sh install, kubeconfig or adopt)."""
import base64
import re
import time
from datetime import datetime, timezone

from kubernetes import client, config
from kubernetes.client.rest import ApiException
from kubernetes.stream import stream

from . import profiles

CSI_DRIVER = "csi.vastdata.com"
COSI = ("objectstorage.k8s.io", "v1alpha1")
_cache: dict[str, tuple[float, client.ApiClient]] = {}


class KubeError(RuntimeError):
    pass


def api(profile: str) -> client.ApiClient:
    path = profiles.kubeconfig(profile)
    if not path.is_file():
        raise KubeError("No kubeconfig for this profile yet. Install RKE2 (step 4), or adopt an existing cluster")
    mtime = path.stat().st_mtime
    hit = _cache.get(profile)
    if hit and hit[0] == mtime:
        return hit[1]
    c = config.new_client_from_config(config_file=str(path))
    c.configuration.retries = 1
    _cache[profile] = (mtime, c)
    return c


def core(p):
    return client.CoreV1Api(api(p))


def apps(p):
    return client.AppsV1Api(api(p))


def storage(p):
    return client.StorageV1Api(api(p))


def custom(p):
    return client.CustomObjectsApi(api(p))


def age(ts) -> str:
    if not ts:
        return ""
    s = int((datetime.now(timezone.utc) - ts).total_seconds())
    if s < 120:
        return f"{s}s"
    if s < 7200:
        return f"{s // 60}m"
    if s < 172800:
        return f"{s // 3600}h{(s % 3600) // 60:02d}m" if s < 36000 else f"{s // 3600}h"
    return f"{s // 86400}d"


def cosi_installed(p) -> bool:
    try:
        client.ApiextensionsV1Api(api(p)).read_custom_resource_definition("bucketclaims.objectstorage.k8s.io")
        return True
    except ApiException as e:
        if e.status == 404:
            return False
        raise


def list_cosi(p, plural, ns=None):
    if not cosi_installed(p):
        return []
    g, v = COSI
    if ns:
        return custom(p).list_namespaced_custom_object(g, v, ns, plural, _request_timeout=15)["items"]
    return custom(p).list_cluster_custom_object(g, v, plural, _request_timeout=15)["items"]


def vast_classes(p):
    """StorageClasses that use the VAST CSI driver."""
    return {sc.metadata.name for sc in storage(p).list_storage_class(_request_timeout=15).items
            if sc.provisioner == CSI_DRIVER}


def pod_status(pod) -> str:
    if pod.metadata.deletion_timestamp:
        return "Terminating"
    st = pod.status
    for cs in (st.init_container_statuses or []):
        if cs.state and cs.state.waiting and cs.state.waiting.reason not in (None, "PodInitializing"):
            return "Init:" + cs.state.waiting.reason
    for cs in (st.container_statuses or []):
        if cs.state and cs.state.waiting and cs.state.waiting.reason:
            return cs.state.waiting.reason
        if cs.state and cs.state.terminated and cs.state.terminated.reason:
            return cs.state.terminated.reason
    return st.phase or "Unknown"


def _owner(pod):
    for o in pod.metadata.owner_references or []:
        if o.kind == "ReplicaSet":
            h = (pod.metadata.labels or {}).get("pod-template-hash")
            name = o.name[: -len(h) - 1] if h and o.name.endswith("-" + h) else o.name
            return "Deployment", name
        return o.kind, o.name
    return "", ""


def _images(pod):
    """Each container's image, and the digest the node actually pulled (from the container status)."""
    ids = {x.name: x.image_id or "" for x in (pod.status.container_statuses or []) + (pod.status.init_container_statuses or [])}
    out = []
    for init, cs in ((True, pod.spec.init_containers or []), (False, pod.spec.containers or [])):
        for c in cs:
            d = ids.get(c.name, "")
            out.append({"container": c.name, "image": c.image or "", "init": init,
                        "digest": d.split("@", 1)[1] if "@" in d else ""})
    return out


def pods(p, ns=None):
    c = core(p)
    items = (c.list_namespaced_pod(ns, _request_timeout=15) if ns else
             c.list_pod_for_all_namespaces(_request_timeout=15)).items
    vast = vast_classes(p)
    pvcs = {(x.metadata.namespace, x.metadata.name): x for x in
            c.list_persistent_volume_claim_for_all_namespaces(_request_timeout=15).items}
    cosi_secrets = {(a["metadata"]["namespace"], a["spec"].get("credentialsSecretName"))
                    for a in list_cosi(p, "bucketaccesses")}
    rows = []
    for pod in items:
        csi, cosi = [], []
        for v in pod.spec.volumes or []:
            if v.persistent_volume_claim:
                claim = pvcs.get((pod.metadata.namespace, v.persistent_volume_claim.claim_name))
                if claim and claim.spec.storage_class_name in vast:
                    csi.append(v.persistent_volume_claim.claim_name)
            if v.secret and (pod.metadata.namespace, v.secret.secret_name) in cosi_secrets:
                cosi.append(v.secret.secret_name)
        cs = pod.status.container_statuses or []
        kind, owner = _owner(pod)
        rows.append({
            "namespace": pod.metadata.namespace, "name": pod.metadata.name, "status": pod_status(pod),
            "ready": f"{sum(1 for x in cs if x.ready)}/{len(pod.spec.containers)}",
            "restarts": sum(x.restart_count for x in cs), "age": age(pod.metadata.creation_timestamp),
            "created": pod.metadata.creation_timestamp.isoformat() if pod.metadata.creation_timestamp else "",
            "node": pod.spec.node_name or "", "ip": pod.status.pod_ip or "",
            "owner_kind": kind, "owner": owner, "csi": csi, "cosi": cosi,
            "containers": [x.name for x in pod.spec.containers],
            "images": _images(pod),
        })
    rows.sort(key=lambda r: (r["namespace"], r["name"]))
    return rows


def pod_detail(p, ns, name):
    c = core(p)
    pod = c.read_namespaced_pod(name, ns, _request_timeout=15)
    statuses = {x.name: x for x in pod.status.container_statuses or []}
    containers = []
    for x in pod.spec.containers:
        s = statuses.get(x.name)
        state = ""
        if s and s.state:
            if s.state.running:
                state = "Running since " + s.state.running.started_at.strftime("%H:%M:%S")
            elif s.state.waiting:
                state = f"Waiting: {s.state.waiting.reason or ''} {s.state.waiting.message or ''}".strip()
            elif s.state.terminated:
                state = f"Terminated: {s.state.terminated.reason or ''} (exit {s.state.terminated.exit_code})"
        containers.append({"name": x.name, "image": x.image, "state": state,
                           "ready": bool(s and s.ready), "restarts": s.restart_count if s else 0,
                           "mounts": [{"path": m.mount_path, "volume": m.name, "ro": bool(m.read_only)}
                                      for m in x.volume_mounts or []]})
    volumes = []
    for v in pod.spec.volumes or []:
        if v.persistent_volume_claim:
            volumes.append({"name": v.name, "type": "PersistentVolumeClaim", "source": v.persistent_volume_claim.claim_name})
        elif v.secret:
            volumes.append({"name": v.name, "type": "Secret", "source": v.secret.secret_name})
        elif v.config_map:
            volumes.append({"name": v.name, "type": "ConfigMap", "source": v.config_map.name})
        elif v.projected:
            volumes.append({"name": v.name, "type": "Projected", "source": "service account token"})
        else:
            volumes.append({"name": v.name, "type": "Other", "source": ""})
    ev = c.list_namespaced_event(ns, field_selector=f"involvedObject.name={name}", _request_timeout=15).items
    ev.sort(key=lambda e: e.last_timestamp or e.event_time or e.metadata.creation_timestamp)
    events = [{"type": e.type, "reason": e.reason, "message": e.message, "count": e.count or 1,
               "age": age(e.last_timestamp or e.event_time or e.metadata.creation_timestamp)} for e in ev[-25:]]
    kind, owner = _owner(pod)
    return {"namespace": ns, "name": name, "status": pod_status(pod), "node": pod.spec.node_name,
            "ip": pod.status.pod_ip, "age": age(pod.metadata.creation_timestamp), "owner_kind": kind,
            "owner": owner, "labels": pod.metadata.labels or {}, "containers": containers,
            "volumes": volumes, "events": events}


def logs(p, ns, name, container=None, tail=300):
    try:
        return core(p).read_namespaced_pod_log(name, ns, container=container, tail_lines=tail,
                                               timestamps=False, _request_timeout=20)
    except ApiException as e:
        return f"(no logs: {e.reason})"


def delete_pod(p, ns, name):
    core(p).delete_namespaced_pod(name, ns, grace_period_seconds=5, _request_timeout=15)


def exec_(p, ns, pod, container, cmd, stdin_text=None, timeout=120):
    """Runs a command in a container. Returns (exit code, stdout, stderr)."""
    # stream() switches its API client to WebSocket while it runs. On the shared client, the page's
    # other requests at that moment would fail ("Handshake status 200 OK"), so use a client of its own.
    path = profiles.kubeconfig(p)
    if not path.is_file():
        raise KubeError("No kubeconfig for this profile yet")
    own = config.new_client_from_config(config_file=str(path))
    try:
        return _exec(client.CoreV1Api(own), ns, pod, container, cmd, stdin_text, timeout)
    except ApiException as e:
        # A refused exec comes back as the raw WebSocket handshake; keep only Kubernetes' message.
        m = re.search(r'"message":"((?:[^"\\]|\\.)*)"', str(e))
        raise KubeError(m.group(1) if m else (e.reason or str(e))[:300]) from None
    finally:
        own.close()


def _exec(c, ns, pod, container, cmd, stdin_text, timeout):
    ws = stream(c.connect_get_namespaced_pod_exec, pod, ns, container=container, command=cmd,
                stderr=True, stdin=stdin_text is not None, stdout=True, tty=False, _preload_content=False)
    out, err = [], []
    try:
        if stdin_text is not None:
            for i in range(0, len(stdin_text), 65536):
                ws.write_stdin(stdin_text[i:i + 65536])
        end = time.time() + timeout
        while ws.is_open():
            ws.update(timeout=1)
            if ws.peek_stdout():
                out.append(ws.read_stdout())
            if ws.peek_stderr():
                err.append(ws.read_stderr())
            if time.time() > end:
                raise KubeError(f"command did not finish within {timeout} s")
        rc = ws.returncode
    finally:
        ws.close()
    return (rc if rc is not None else -1), "".join(out), "".join(err)


def exec_stream(p, ns, pod, container, cmd, on_line, timeout=600, stop=None):
    """Runs a command in a container and calls on_line(text) for each line of output as it comes.
    stop() is checked every second; when it returns True the stream is closed. Returns the exit code."""
    path = profiles.kubeconfig(p)
    if not path.is_file():
        raise KubeError("No kubeconfig for this profile yet")
    own = config.new_client_from_config(config_file=str(path))
    buf = {"out": "", "err": ""}

    def feed(k, text):
        buf[k] += text
        *lines, buf[k] = buf[k].split("\n")
        for line in lines:
            on_line(line)
    try:
        ws = stream(client.CoreV1Api(own).connect_get_namespaced_pod_exec, pod, ns, container=container, command=cmd,
                    stderr=True, stdin=False, stdout=True, tty=False, _preload_content=False)
        try:
            end = time.time() + timeout
            while ws.is_open():
                ws.update(timeout=1)
                if ws.peek_stdout():
                    feed("out", ws.read_stdout())
                if ws.peek_stderr():
                    feed("err", ws.read_stderr())
                if stop and stop():
                    return -2
                if time.time() > end:
                    raise KubeError(f"command did not finish within {timeout} s")
            for k in ("out", "err"):
                if buf[k]:
                    on_line(buf[k])
            return ws.returncode if ws.returncode is not None else -1
        finally:
            ws.close()
    except ApiException as e:
        m = re.search(r'"message":"((?:[^"\\]|\\.)*)"', str(e))
        raise KubeError(m.group(1) if m else (e.reason or str(e))[:300]) from None
    finally:
        own.close()


def write_file(p, ns, pod, container, path, data: bytes):
    """Writes data to path in the container without relying on stdin being closed."""
    b64 = base64.b64encode(data).decode()
    script = 'head -c "$1" | base64 -d > "$2.part" && mv "$2.part" "$2"'
    rc, out, err = exec_(p, ns, pod, container, ["sh", "-c", script, "sh", str(len(b64)), path],
                         stdin_text=b64, timeout=300)
    if rc != 0:
        raise KubeError((err or out or f"exit {rc}").strip())


# KMM puts this label on a node once the Module vast-kmm/vastnfs is loaded there.
VASTNFS_READY = "kmm.node.kubernetes.io/vast-kmm.vastnfs.ready"


def nfs_mount_options(p):
    """Mount options of the vast-nfs storage class, or None if there is no such class."""
    try:
        return list(storage(p).read_storage_class("vast-nfs", _request_timeout=15).mount_options or [])
    except ApiException as e:
        if e.status == 404:
            return None
        raise


def nodes(p):
    rows = []
    for n in core(p).list_node(_request_timeout=15).items:
        ready = next((c.status for c in n.status.conditions or [] if c.type == "Ready"), "Unknown")
        roles = [k.split("/", 1)[1] for k in (n.metadata.labels or {}) if k.startswith("node-role.kubernetes.io/")]
        ip = next((a.address for a in n.status.addresses or [] if a.type == "InternalIP"), "")
        rows.append({"name": n.metadata.name, "status": "Ready" if ready == "True" else "NotReady",
                     "roles": ",".join(sorted(roles)) or "worker", "version": n.status.node_info.kubelet_version,
                     "ip": ip, "os": n.status.node_info.os_image, "age": age(n.metadata.creation_timestamp),
                     "vastnfs": VASTNFS_READY in (n.metadata.labels or {}), "kernel": n.status.node_info.kernel_version})
    return rows


def namespaces(p):
    return [n.metadata.name for n in core(p).list_namespace(_request_timeout=15).items]


def storage_view(p):
    """Everything storage-related that the demo talks about."""
    c = core(p)
    classes = [{"name": s.metadata.name, "provisioner": s.provisioner, "reclaim": s.reclaim_policy,
                "params": {k: v for k, v in (s.parameters or {}).items() if "secret" not in k.lower()}}
               for s in storage(p).list_storage_class(_request_timeout=15).items]
    pvcs = [{"namespace": x.metadata.namespace, "name": x.metadata.name, "status": x.status.phase,
             "volume": x.spec.volume_name or "", "class": x.spec.storage_class_name or "",
             "size": (x.status.capacity or {}).get("storage") or (x.spec.resources.requests or {}).get("storage", ""),
             "age": age(x.metadata.creation_timestamp)}
            for x in c.list_persistent_volume_claim_for_all_namespaces(_request_timeout=15).items]
    pvs = [{"name": x.metadata.name, "status": x.status.phase, "driver": x.spec.csi.driver if x.spec.csi else "",
            "claim": f"{x.spec.claim_ref.namespace}/{x.spec.claim_ref.name}" if x.spec.claim_ref else "",
            "size": (x.spec.capacity or {}).get("storage", ""), "attrs": dict(x.spec.csi.volume_attributes or {}) if x.spec.csi else {}}
           for x in c.list_persistent_volume(_request_timeout=15).items]
    bclasses = list_cosi(p, "bucketclasses")
    claims = [{"namespace": b["metadata"]["namespace"], "name": b["metadata"]["name"],
               "class": b["spec"].get("bucketClassName"), "ready": bool(b.get("status", {}).get("bucketReady")),
               "bucket": b.get("status", {}).get("bucketName", ""), "age": age(_ts(b))}
              for b in list_cosi(p, "bucketclaims")]
    accesses = [{"namespace": b["metadata"]["namespace"], "name": b["metadata"]["name"],
                 "claim": b["spec"].get("bucketClaimName"), "secret": b["spec"].get("credentialsSecretName"),
                 "granted": bool(b.get("status", {}).get("accessGranted")), "age": age(_ts(b))}
                for b in list_cosi(p, "bucketaccesses")]
    buckets = [{"name": b["metadata"]["name"], "ready": bool(b.get("status", {}).get("bucketReady")),
                "id": b.get("status", {}).get("bucketID", ""),
                "claim": f"{b['spec'].get('bucketClaim', {}).get('namespace', '')}/{b['spec'].get('bucketClaim', {}).get('name', '')}"}
               for b in list_cosi(p, "buckets")]
    return {"storage_classes": classes, "pvcs": pvcs, "pvs": pvs, "cosi": cosi_installed(p),
            "bucket_classes": [b["metadata"]["name"] for b in bclasses],
            "bucket_claims": claims, "bucket_accesses": accesses, "buckets": buckets}


def _ts(obj):
    s = obj["metadata"].get("creationTimestamp")
    return datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None


def labeled(p, kind, name, ns=None):
    """True if the object exists and carries the vast.sh install label."""
    try:
        if kind == "ns":
            o = core(p).read_namespace(name, _request_timeout=15)
        else:
            raise ValueError(kind)
    except ApiException as e:
        if e.status == 404:
            return False
        raise
    return (o.metadata.labels or {}).get("vast-demo/installed") == "true"


DEMO_DEPLOY = "vast-demo"


def demo_exists(p):
    """True if the profile's demo Deployment exists, whatever state its pod is in."""
    try:
        apps(p).read_namespaced_deployment(DEMO_DEPLOY, profiles.load(p)["demo_namespace"], _request_timeout=15)
        return True
    except ApiException as e:
        if e.status == 404:
            return False
        raise


def is_demo_pod(p, ns, name):
    """Only the demo Deployment's pods in the profile's demo namespace may be deleted from the app."""
    if ns != profiles.load(p)["demo_namespace"]:
        return False
    try:
        pod = core(p).read_namespaced_pod(name, ns, _request_timeout=15)
    except ApiException as e:
        if e.status == 404:
            return False
        raise
    labels = pod.metadata.labels or {}
    return labels.get("app") == DEMO_DEPLOY and labels.get("app.kubernetes.io/managed-by") == "k8s-manager"


def summary(p):
    """Real cluster state, used to unlock steps. The calls run in parallel: each is a round trip."""
    from concurrent.futures import ThreadPoolExecutor
    out = {"kubeconfig": profiles.kubeconfig(p).is_file(), "api": False, "error": ""}
    if not out["kubeconfig"]:
        return out
    try:
        c = core(p)
        calls = {
            "ns": lambda: namespaces(p),
            "nodes": lambda: nodes(p),
            "sc": lambda: vast_classes(p),
            "pvcs": lambda: c.list_persistent_volume_claim_for_all_namespaces(_request_timeout=15).items,
            "pvs": lambda: c.list_persistent_volume(_request_timeout=15).items,
            "cosi": lambda: cosi_installed(p),
            "csi_ns": lambda: labeled(p, "ns", "vast-csi"),
            "cosi_ns": lambda: labeled(p, "ns", "vast-cosi"),
            "demo": lambda: demo_exists(p),
            "kmm_ns": lambda: labeled(p, "ns", "vast-kmm"),
            "nfsopts": lambda: nfs_mount_options(p),
        }
        with ThreadPoolExecutor(max_workers=len(calls)) as ex:
            fut = {k: ex.submit(f) for k, f in calls.items()}
            r = {k: f.result() for k, f in fut.items()}
        cosi = {}
        if r["cosi"]:
            with ThreadPoolExecutor(max_workers=4) as ex:
                fut = {k: ex.submit(list_cosi, p, k) for k in ("bucketclasses", "bucketclaims", "bucketaccesses", "buckets")}
                cosi = {k: f.result() for k, f in fut.items()}
        sc = r["sc"]
        out["api"] = True
        out["nodes"] = r["nodes"]
        out["csi_installed"] = r["csi_ns"]
        out["cosi_installed"] = r["cosi_ns"]
        out["csi_configured"] = "vast-nfs" in sc
        out["cosi_configured"] = any(b["metadata"]["name"] == "vast-s3" for b in cosi.get("bucketclasses", []))
        out["vast_pvcs"] = [f"{x.metadata.namespace}/{x.metadata.name}" for x in r["pvcs"] if x.spec.storage_class_name in sc]
        out["vast_pvs"] = [x.metadata.name for x in r["pvs"] if x.spec.csi and x.spec.csi.driver == CSI_DRIVER]
        out["bucket_claims"] = [f"{b['metadata']['namespace']}/{b['metadata']['name']}" for b in cosi.get("bucketclaims", [])]
        out["bucket_accesses"] = [f"{b['metadata']['namespace']}/{b['metadata']['name']}" for b in cosi.get("bucketaccesses", [])]
        out["buckets"] = [b["metadata"]["name"] for b in cosi.get("buckets", [])]
        out["namespaces"] = r["ns"]
        out["demo_exists"] = r["demo"]
        out["kmm_installed"] = r["kmm_ns"]
        out["nfs_mount_options"] = r["nfsopts"]
    except Exception as e:  # noqa: BLE001 - shown to the user
        out["error"] = str(getattr(e, "reason", "") or e)[:300]
    return out
