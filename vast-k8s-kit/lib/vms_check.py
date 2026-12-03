"""Read-only check of the VAST settings in site.env, from VMS API answers saved by vast-kit.sh check-vast.

usage: python3 vms_check.py DIR TENANT VIP_POOL NFS_POLICY S3_POLICY COSI_PATH VIP_RANGES
DIR holds vippools.json, viewpolicies.json and views.json. Prints ok/FAIL/warn lines on stderr and, on stdout,
the pool's IPs (one line) and the VIP_RANGES value for site.env (second line). Exit code 1 on any FAIL.
"""
import ipaddress
import json
import sys

d, tenant, pool, nfs, s3, cosi_path, vip_ranges = sys.argv[1:8]
bad = 0


def no(m):
    global bad
    bad = 1
    print("  FAIL  " + m, file=sys.stderr)


def ok(m):
    print("  ok    " + m, file=sys.stderr)


def warn(m):
    print("  warn  " + m, file=sys.stderr)


def load(n):
    x = json.load(open(f"{d}/{n}.json"))
    if isinstance(x, dict) and x.get("next"):
        warn(f"more than 1000 {n}: only the first 1000 were checked")
    return x if isinstance(x, list) else x.get("results", [])


KIND = {"vippools": "VIP pool", "viewpolicies": "view policy"}


def pick(kind, name):
    m = [x for x in load(kind) if x.get("name") == name and x.get("tenant_name") in (tenant, None)]
    if len(m) == 1 and m[0].get("tenant_name") == tenant:
        ok(f"{KIND[kind]} {name} is in tenant {tenant}")
        return m[0]
    other = [x.get("tenant_name") for x in load(kind) if x.get("name") == name]
    no(f"{KIND[kind]} '{name}' " + (f"is in tenant {other}, not {tenant}" if other else "was not found, or this token cannot see it"))
    return None


# A Tenant Admin sees only its own tenant. Seeing others means the token belongs to a Cluster Admin.
others = sorted({str(x.get("tenant_name")) for k in ("vippools", "viewpolicies") for x in load(k)
                 if x.get("tenant_name") not in (tenant, None, "")})
if others:
    no(f"this token sees {len(others)} other tenant(s), so it is not a Tenant Admin token of {tenant}. "
       "With a Cluster Admin token, COSI buckets fail with '404 ... user ... was not found'")
else:
    ok(f"the token sees only tenant {tenant}: a Tenant Admin token")

p = pick("vippools", pool)
for name in (nfs, s3):
    pol = pick("viewpolicies", name)
    if pol and name == s3 and "S3" not in str(pol.get("flavor", "")).upper():
        warn(f"view policy {s3} has flavor {pol.get('flavor')}; buckets need the S3 native flavor")

base = cosi_path.rstrip("/")
views = [x for x in load("views") if x.get("tenant_name") in (tenant, None)]


def parent(a, b):
    return a == "/" or b == a or b.startswith(a.rstrip("/") + "/")


hit = [x for x in views if x.get("path") and parent(x["path"], base)
       and (x.get("bucket") or any(str(q).upper() in ("S3", "ENDPOINT") for q in x.get("protocols") or []))]
for x in hit:
    no(f"COSI_PATH {base} is on or inside the S3 view {x['path']}: VAST refuses buckets there. Choose another COSI_PATH")
if not hit:
    ok(f"COSI_PATH {base} is not inside an S3 view")

ips, ranges = [], []
if p:
    if p.get("enabled") is False:
        no(f"VIP pool {pool} is disabled")
    role = str(p.get("role", "")).upper()
    if role and "PROTOCOL" not in role:
        warn(f"VIP pool {pool} has role {p.get('role')}; NFS and S3 need the Protocols role")
    for r in p.get("ip_ranges") or [[p.get("start_ip"), p.get("end_ip")]]:
        a, b = (r if isinstance(r, list) else (r.get("start_ip"), r.get("end_ip")))
        if not a:
            continue
        ranges.append(f"{a}-{b}" if b and b != a else a)
        a, b = ipaddress.ip_address(a), ipaddress.ip_address(b or a)
        while a <= b and len(ips) < 64:
            ips.append(str(a))
            a += 1
    if not ips:
        no(f"VIP pool {pool} has no IPs")
    want = "~".join(ranges)
    if vip_ranges and vip_ranges != want:
        warn(f"VIP_RANGES in site.env is {vip_ranges}, but pool {pool} has {want}: multipath would miss or add VIPs")
    elif vip_ranges:
        ok(f"VIP_RANGES matches pool {pool}")
print(" ".join(ips))
print("~".join(ranges))
sys.exit(bad)
