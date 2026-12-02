"""Demo profiles: the settings of one environment. Saved as JSON without any secret."""
import ipaddress
import json
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROFILES = ROOT / "profiles"
SCRIPTS = ROOT / "scripts"

DEFAULTS = {
    "name": "demo",
    "ssh_user": "",
    "ssh_port": 22,
    "control_plane": "",
    "worker_1": "",
    "worker_2": "",
    "disable_docker": False,
    "disable_firewalld": False,
    "vms": "",
    "tenant": "",
    "vip_pool": "",
    "nfs_policy": "",
    "s3_policy": "",
    "csi_path": "",
    "cosi_path": "",
    "ca_file": "",
    "s3_scheme": "https",
    "demo_namespace": "k8sm-demo",
}

NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,30}$")
USER = re.compile(r"^[a-z_][a-z0-9_.-]{0,31}$")
PLAIN = re.compile(r"^[A-Za-z0-9._:@+-]+$")  # same rule as vast.sh
HOST = re.compile(r"^[A-Za-z0-9.-]+$")
VPATH = re.compile(r"^(/[A-Za-z0-9._-]+)+$")
DNS = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")


class ProfileError(ValueError):
    pass


def _ip(label, v):
    try:
        ip = ipaddress.IPv4Address(v)
    except ValueError:
        raise ProfileError(f"{label}: '{v}' is not an IPv4 address")
    return str(ip)


def validate(data: dict) -> dict:
    """Return a clean profile. Empty VAST fields are allowed until the VAST steps."""
    p = dict(DEFAULTS)
    p.update({k: v for k, v in data.items() if k in DEFAULTS})
    for k in ("name", "ssh_user", "control_plane", "worker_1", "worker_2", "vms", "tenant", "vip_pool",
              "nfs_policy", "s3_policy", "csi_path", "cosi_path", "ca_file", "s3_scheme", "demo_namespace"):
        p[k] = str(p[k] or "").strip()
    if not NAME.match(p["name"]):
        raise ProfileError("Profile name: use lowercase letters, digits and -")
    if not USER.match(p["ssh_user"]):
        raise ProfileError("SSH user: not a valid user name")
    try:
        p["ssh_port"] = int(p["ssh_port"])
        assert 1 <= p["ssh_port"] <= 65535
    except (ValueError, AssertionError):
        raise ProfileError("SSH port must be 1 to 65535")
    ips = [_ip("Control plane", p["control_plane"]), _ip("Worker 1", p["worker_1"]), _ip("Worker 2", p["worker_2"])]
    if len(set(ips)) != 3:
        raise ProfileError("The three node IPs must be different")
    p["control_plane"], p["worker_1"], p["worker_2"] = ips
    p["disable_docker"] = bool(p["disable_docker"])
    p["disable_firewalld"] = bool(p["disable_firewalld"])
    vms = re.sub(r"^https?://", "", p["vms"]).rstrip("/")
    if vms and not HOST.match(vms):
        raise ProfileError("VMS: give a host name or IP, without https://")
    p["vms"] = vms
    for k, label in (("tenant", "Tenant"), ("vip_pool", "VIP pool"), ("nfs_policy", "NFS view policy"),
                     ("s3_policy", "S3 view policy")):
        if p[k] and not PLAIN.match(p[k]):
            raise ProfileError(f"{label}: only letters, digits and . _ : @ + - are allowed")
    if p["tenant"].startswith("."):
        raise ProfileError("Tenant: a name starting with . is not allowed")
    for k, label in (("csi_path", "CSI path"), ("cosi_path", "COSI path")):
        if p[k] and (not VPATH.match(p[k]) or "/../" in p[k] + "/" or "/./" in p[k] + "/"):
            raise ProfileError(f"{label}: a directory such as /k8s-demo, not /")
    if p["ca_file"] and not os.access(p["ca_file"], os.R_OK):
        raise ProfileError(f"CA file: cannot read {p['ca_file']}")
    if p["s3_scheme"] not in ("https", "http"):
        raise ProfileError("S3 scheme: https or http")
    if not DNS.match(p["demo_namespace"]):
        raise ProfileError("Demo namespace: lowercase letters, digits and -")
    return p


def folder(name: str) -> Path:
    if not NAME.match(name):
        raise ProfileError("bad profile name")
    return PROFILES / name


def list_names():
    if not PROFILES.is_dir():
        return []
    return sorted(d.name for d in PROFILES.iterdir() if (d / "profile.json").is_file())


def load(name: str) -> dict:
    f = folder(name) / "profile.json"
    if not f.is_file():
        raise ProfileError(f"profile {name} not found")
    p = dict(DEFAULTS)
    p.update(json.loads(f.read_text()))
    return p


def save(data: dict) -> dict:
    p = validate(data)
    d = folder(p["name"])
    old = d / "state" / "cluster.env"
    if old.is_file():
        saved = old.read_text().split()
        if saved != [p["control_plane"], p["worker_1"], p["worker_2"]]:
            raise ProfileError("This profile has a cluster on other IPs (" + " ".join(saved) +
                               "). Clean it up first, or create a new profile")
    os.umask(0o077)
    (d / "state").mkdir(parents=True, exist_ok=True)
    (d / "generated").mkdir(exist_ok=True)
    (d / "logs").mkdir(exist_ok=True)
    (d / "profile.json").write_text(json.dumps(p, indent=2) + "\n")
    # Read by the scripts after config.env. Values were validated above, so plain quoting is safe.
    (d / "profile.env").write_text(f"SSH_USER='{p['ssh_user']}'\nSSH_PORT='{p['ssh_port']}'\n")
    return p


def kubeconfig(name: str) -> Path:
    return folder(name) / "state" / "kubeconfig"
