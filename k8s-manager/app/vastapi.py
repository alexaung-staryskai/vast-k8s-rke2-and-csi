"""VAST VMS calls. All are read-only lookups with the Tenant Admin token, except create_token, which the user
asks for explicitly in step 7 and which logs in as the Tenant Admin with a password."""
import certifi
from vastpy import VASTClient, RESTFailure


class VastError(RuntimeError):
    pass


def _client(profile, token):
    if not profile.get("vms"):
        raise VastError("Set the VMS host in step 7 first")
    if not token:
        raise VastError("Enter the VMS API token (step 7) first")
    # vastpy skips certificate checks unless a CA file is given, so always give one.
    return VASTClient(address=profile["vms"], token=token, cert_file=profile.get("ca_file") or certifi.where())


def _all(endpoint, **params):
    try:
        r = endpoint.get(**params)
    except RESTFailure as e:
        raise VastError(f"VMS refused the request: {str(e)[:300]}")
    except Exception as e:  # noqa: BLE001 - network or TLS errors, shown to the user
        raise VastError(f"cannot reach VMS: {e}")
    if isinstance(r, dict):
        items = r.get("results", [])
        if r.get("next"):
            raise VastError("more than one page of results; narrow the search")
        return items
    return r or []


VIEW_FIELDS = ("id", "name", "path", "protocols", "policy", "bucket", "bucket_owner", "tenant_name", "created",
               "share", "alias")


def _view(v):
    out = {k: v.get(k) for k in VIEW_FIELDS if v.get(k) not in (None, "", [])}
    return out


def lookup(profile, token, pvs, buckets):
    """pvs: [{name, claim, attrs}], buckets: [{name, id, claim}]. Returns matching views and quotas."""
    c = _client(profile, token)
    views = _all(c.views)
    quotas = _all(c.quotas)
    res = {"volumes": [], "buckets": [], "tenant_views": len(views)}
    for pv in pvs:
        name = pv["name"]
        hit = [v for v in views if v.get("path", "").rstrip("/").endswith("/" + name)]
        q = [x for x in quotas if any(x.get("path") == v.get("path") for v in hit)] or \
            [x for x in quotas if (x.get("path") or "").rstrip("/").endswith("/" + name)]
        res["volumes"].append({
            "pv": name, "claim": pv["claim"], "views": [_view(v) for v in hit],
            "quotas": [{"id": x.get("id"), "path": x.get("path"), "hard_limit": x.get("hard_limit"),
                        "used": x.get("used_effective_capacity", x.get("used_capacity"))} for x in q]})
    for b in buckets:
        keys = {k for k in (b.get("id"), b.get("name")) if k}
        hit = [v for v in views if v.get("bucket") in keys or
               any((v.get("path") or "").rstrip("/").endswith("/" + k) for k in keys)]
        res["buckets"].append({"bucket": b.get("id") or b.get("name"), "claim": b.get("claim"),
                               "views": [_view(v) for v in hit]})
    return res


def check_login(profile, token):
    """Who the token belongs to, in terms the demo needs: which tenants it can see."""
    c = _client(profile, token)
    pools = _all(c.vippools)
    tenants = sorted({p.get("tenant_name") for p in pools if p.get("tenant_name")})
    return {"tenants_visible": tenants, "tenant_admin": tenants in ([], [profile.get("tenant")])}


def leftovers(profile, token, paths, bucket_names):
    """After clean-up: views that still exist for these paths or buckets."""
    c = _client(profile, token)
    views = _all(c.views)
    left = [_view(v) for v in views if any((v.get("path") or "").rstrip("/").endswith("/" + p) for p in paths)
            or v.get("bucket") in bucket_names]
    return left


def create_token(profile, user, password, name):
    """Creates an API token for a Tenant Admin, logged in as that Tenant Admin of the profile's tenant.
    The token is returned once and is not stored here. The password is used for this call only."""
    if not profile.get("vms") or not profile.get("tenant"):
        raise VastError("Set the VMS host and the tenant in step 7, and save them, first")
    try:
        c = VASTClient(address=profile["vms"], user=user, password=password, tenant=profile["tenant"],
                       cert_file=profile.get("ca_file") or certifi.where())
        r = c.apitokens.post(owner=user, name=name)
    except RESTFailure as e:
        msg, code = str(e), getattr(e, "status", None)
        if code == 401:
            raise VastError(f"VMS refused the login (401): check the user name, the password and that {user} is a manager of tenant {profile['tenant']}")
        if code == 403:
            raise VastError("VMS refused (403): the user's role needs Create permission on Security to create API tokens")
        if code == 405:
            raise VastError("VMS refused (405): this VMS does not allow this way of creating tokens. Create it in the VMS UI (Administrators > API Tokens), or as a Cluster Admin with: apitoken create --owner USER")
        raise VastError(f"VMS refused the request (HTTP {code}): {msg[-300:]}")
    except Exception as e:  # noqa: BLE001 - network or TLS errors, shown to the user
        raise VastError(f"cannot reach VMS: {e}")
    token = (r or {}).get("token") or (r or {}).get("key") if isinstance(r, dict) else None
    if not token:
        keys = sorted((r or {}).keys()) if isinstance(r, dict) else type(r).__name__
        raise VastError(f"VMS created the token but returned no token value (fields: {keys}). Create it in the VMS UI instead")
    return {"token": token, "id": r.get("id"), "name": r.get("name") or name, "owner": r.get("owner") or user,
            "expiry": r.get("expiry_date") or ""}
