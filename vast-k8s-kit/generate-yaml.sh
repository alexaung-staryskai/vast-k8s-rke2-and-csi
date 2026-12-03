#!/usr/bin/env bash
# Writes every YAML file for the VAST CSI driver (NFS volumes), the VAST COSI driver (S3 buckets) and,
# optionally, the VAST NFS multipath client (KMM) from site.env into out/. Applies nothing.
#
#   ./generate-yaml.sh [--site FILE] [--platform openshift|kubernetes] [--out DIR]
#
# It reads the cluster only to answer two questions, read-only, and only when needed:
#   PLATFORM=auto            does the cluster have the API group route.openshift.io (OpenShift)?
#   Kubernetes, KMM=yes, BUILD_IMAGE empty: which OS do the nodes run (VAST's detect_build_image.sh)?
# The VMS API token is never written: VastCluster gets the placeholder __VMS_TOKEN__, which
# vast-kit.sh replaces from a hidden prompt while it applies the file.
set -euo pipefail
cd "$(dirname "$0")"; HERE=$PWD
SITE=site.env OUT=out PLAT=''
while [ $# -gt 0 ]; do case "$1" in
  --site) SITE=$2; shift 2;; --out) OUT=$2; shift 2;; --platform) PLAT=$2; shift 2;;
  -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0;;
  *) echo "unknown option: $1 (see --help)" >&2; exit 2;; esac; done
die(){ echo "ERROR: $*" >&2; exit 1; }
say(){ echo "== $*"; }
[ -r "$SITE" ] || die "$SITE not found: cp site.env.example site.env, then edit it"
. ./versions.env
# shellcheck disable=SC1090
. "$SITE"
PLATFORM=${PLAT:-${PLATFORM:-auto}}

# ---------- check the settings: every value ends up inside YAML, so only plain values are allowed
NAME='^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$'
need(){ local v; for v in "$@"; do [ -n "${!v:-}" ] || die "$v is empty in $SITE"; done; }
plain(){ local v; for v in "$@"; do [[ ${!v} =~ $NAME ]] || die "$v='${!v}': letters, digits, . _ - only"; done; }
need VMS_HOST TENANT VIP_POOL NFS_POLICY S3_POLICY CSI_PATH COSI_PATH S3_SCHEME CSI_NAMESPACE COSI_NAMESPACE \
     STORAGE_CLASS BUCKET_CLASS BUCKET_ACCESS_CLASS TEST_NAMESPACE
plain TENANT VIP_POOL NFS_POLICY S3_POLICY CSI_NAMESPACE COSI_NAMESPACE STORAGE_CLASS BUCKET_CLASS BUCKET_ACCESS_CLASS TEST_NAMESPACE
[ -z "${SNAPSHOT_CLASS:-}" ] || plain SNAPSHOT_CLASS
[[ $VMS_HOST =~ ^[A-Za-z0-9][A-Za-z0-9.:-]*$ ]] || die "VMS_HOST='$VMS_HOST': a host name or IP, without https://"
for v in CSI_PATH COSI_PATH; do [[ ${!v} =~ ^/[A-Za-z0-9._/-]*[A-Za-z0-9._-]$ ]] || die "$v='${!v}': an absolute path such as /k8s/csi"; done
[ "$CSI_PATH" != "$COSI_PATH" ] || die "CSI_PATH and COSI_PATH must differ"
case $S3_SCHEME in https|http) ;; *) die "S3_SCHEME: https or http";; esac
case ${DEFAULT_STORAGE_CLASS:-false} in true|false) ;; *) die "DEFAULT_STORAGE_CLASS: true or false";; esac
KUBELET_PATH=${KUBELET_PATH:-/var/lib/kubelet}; [[ $KUBELET_PATH =~ ^/[A-Za-z0-9._/-]+$ ]] || die "KUBELET_PATH: an absolute path"
CA_PEM=''
if [ -n "${VMS_CA_FILE:-}" ]; then [ -r "$VMS_CA_FILE" ] || die "VMS_CA_FILE: cannot read $VMS_CA_FILE"
  grep -q 'BEGIN CERTIFICATE' "$VMS_CA_FILE" || die "VMS_CA_FILE: not a PEM certificate"; CA_PEM=$(cat "$VMS_CA_FILE"); fi
KMM=${KMM:-no}; case $KMM in yes|no) ;; *) die "KMM: yes or no";; esac
VIP_RANGES=${VIP_RANGES:-}
if [ -n "$VIP_RANGES" ]; then
  IP='([0-9]{1,3}\.){3}[0-9]{1,3}'
  [[ $VIP_RANGES =~ ^$IP(-$IP)?(~$IP(-$IP)?)*$ ]] || die "VIP_RANGES='$VIP_RANGES': ranges A-B joined with ~, e.g. 10.0.0.1-10.0.0.4~10.0.0.9"
  [ "$KMM" = yes ] || echo "warn: VIP_RANGES is set but KMM=no: the multipath class only works on nodes that run the VAST NFS client" >&2
  need MULTIPATH_CLASS; plain MULTIPATH_CLASS
fi
if [ "$KMM" = yes ]; then need VASTNFS_VERSION KMM_NAMESPACE; plain KMM_NAMESPACE
  [[ $VASTNFS_VERSION =~ ^[0-9]+(\.[0-9A-Za-z]+)+$ ]] || die "VASTNFS_VERSION='$VASTNFS_VERSION': a version such as 4.5.10.hf2"
  [ -z "${KMM_PULL_SECRET:-}" ] || plain KMM_PULL_SECRET
  [ -z "${KMM_NODE_SELECTOR:-}" ] || [[ $KMM_NODE_SELECTOR =~ ^[A-Za-z0-9./_-]+=[A-Za-z0-9._-]*$ ]] || die "KMM_NODE_SELECTOR: key=value, e.g. node-role.kubernetes.io/worker="
fi

# ---------- platform
if [ "$PLATFORM" = auto ]; then
  command -v kubectl >/dev/null || die "PLATFORM=auto needs kubectl and a cluster. Set PLATFORM=openshift or kubernetes"
  kubectl version --request-timeout=10s >/dev/null 2>&1 || die "PLATFORM=auto: the cluster does not answer. Log in first, or set PLATFORM"
  if kubectl api-resources --api-group=route.openshift.io -o name 2>/dev/null | grep -q .; then PLATFORM=openshift; else PLATFORM=kubernetes; fi
  echo "platform: $PLATFORM (asked the cluster)"
fi
case $PLATFORM in openshift|kubernetes) ;; *) die "PLATFORM: openshift, kubernetes or auto";; esac
if [ "$KMM" = yes ] && [ "$PLATFORM" = kubernetes ]; then need KMM_IMG_REPO; fi
if [ -n "${KMM_IMG_REPO:-}" ]; then [[ $KMM_IMG_REPO =~ ^[A-Za-z0-9][A-Za-z0-9.:/_-]*$ ]] || die "KMM_IMG_REPO: an image repository such as harbor.example.com/vast/vastnfs"; fi

# ---------- helpers
case $OUT in /*) ;; *) OUT=$HERE/$OUT;; esac
rm -rf "$OUT"; mkdir -p "$OUT/test"; [ "$KMM" = no ] || mkdir -p "$OUT/kmm"
mountopts(){ # YAML flow list: VAST's multipath options with every VIP of the pool
  printf '["nconnect=8", "noatime", "nodiratime", "rsize=1048576", "wsize=1048576", "tcp", "vers=3", "remoteports=%s"]' "$VIP_RANGES"; }
header(){ printf '# Generated by vast-k8s-kit/generate-yaml.sh from %s for %s. Re-run generate-yaml.sh instead of editing.\n' "$(basename "$SITE")" "$PLATFORM"; }

# ---------- 01 COSI controller and CRDs (both platforms): the upstream release, unchanged
cp "$COSI_CONTROLLER" "$OUT/01-cosi-controller.yaml"

# ---------- 02 namespaces
{ header
  for ns in "$CSI_NAMESPACE" "$COSI_NAMESPACE"; do
    printf -- '---\napiVersion: v1\nkind: Namespace\nmetadata:\n  name: %s\n' "$ns"
    # The CSI node pods are privileged. Pod Security Admission labels (Kubernetes); OpenShift uses SCCs.
    [ "$PLATFORM" = openshift ] || printf '  labels:\n    pod-security.kubernetes.io/enforce: privileged\n    pod-security.kubernetes.io/audit: privileged\n    pod-security.kubernetes.io/warn: privileged\n'
  done; } > "$OUT/02-namespaces.yaml"

# ---------- COSI values (Helm, both platforms)
{ header
  cat <<EOF
# Helm values for the VAST COSI driver $DRIVER_VERSION. The secret vast-mgmt (VMS address and token) is
# created by vast-kit.sh in namespace $COSI_NAMESPACE.
verifySsl: true
bucketClasses:
  $BUCKET_CLASS:
    secretName: vast-mgmt
    secretNamespace: $COSI_NAMESPACE
    vipPool: "$VIP_POOL"
    viewPolicy: "$S3_POLICY"
    storagePath: "$COSI_PATH"
    scheme: "$S3_SCHEME"
bucketAccessClasses:
  $BUCKET_ACCESS_CLASS: {}
EOF
} > "$OUT/cosi-values.yaml"

if [ "$PLATFORM" = kubernetes ]; then
  # ---------- CSI values (Helm)
  { header
    cat <<EOF
# Helm values for the VAST CSI driver $DRIVER_VERSION. The secret vast-mgmt is created by vast-kit.sh in $CSI_NAMESPACE.
verifySsl: true
kubeletPath: "$KUBELET_PATH"
node:
  propagateHostMountOptions: false
storageClasses:
  $STORAGE_CLASS:
    secretName: vast-mgmt
    secretNamespace: $CSI_NAMESPACE
    vipPool: "$VIP_POOL"
    viewPolicy: "$NFS_POLICY"
    storagePath: "$CSI_PATH"
    setDefaultStorageClass: ${DEFAULT_STORAGE_CLASS:-false}
    mountOptions: []
EOF
    if [ -n "$VIP_RANGES" ]; then cat <<EOF
  # Only for pods on nodes that run the VAST NFS client (KMM): see MANUAL.md, "Use the multipath class".
  $MULTIPATH_CLASS:
    secretName: vast-mgmt
    secretNamespace: $CSI_NAMESPACE
    vipPool: "$VIP_POOL"
    viewPolicy: "$NFS_POLICY"
    storagePath: "$CSI_PATH"
    setDefaultStorageClass: false
    mountOptions: $(mountopts)
EOF
    fi
    if [ -n "${SNAPSHOT_CLASS:-}" ]; then cat <<EOF
snapshotClasses:
  $SNAPSHOT_CLASS:
    secretName: vast-mgmt
    secretNamespace: $CSI_NAMESPACE
    setDefaultSnapshotClass: false
EOF
    fi; } > "$OUT/csi-values.yaml"
else
  # ---------- OpenShift: the VAST CSI Operator (Red Hat certified) and its three resources
  { header
    cat <<EOF
# VAST CSI Operator from OperatorHub, pinned to $CSI_OPERATOR_CSV. Manual approval: vast-kit.sh approves
# this first install; later upgrades wait for you (oc get installplan -n $CSI_NAMESPACE).
---
apiVersion: operators.coreos.com/v1
kind: OperatorGroup
metadata:
  name: vast-csi-operator
  namespace: $CSI_NAMESPACE
spec:
  targetNamespaces:
    - $CSI_NAMESPACE
---
apiVersion: operators.coreos.com/v1alpha1
kind: Subscription
metadata:
  name: vast-csi-operator
  namespace: $CSI_NAMESPACE
spec:
  channel: $CSI_OPERATOR_CHANNEL
  name: vast-csi-operator
  source: certified-operators
  sourceNamespace: openshift-marketplace
  installPlanApproval: Manual
  startingCSV: $CSI_OPERATOR_CSV
EOF
  } > "$OUT/03-csi-operator.yaml"
  { header
    cat <<EOF
# The VAST CSI driver itself (controller and node pods), deployed by the operator.
apiVersion: storage.vastdata.com/v1
kind: VastCSIDriver
metadata:
  name: csi.vastdata.com
  namespace: $CSI_NAMESPACE
spec:
  driverType: nfs
  verifySsl: true
  applySecurityContextConstraints: true
EOF
  } > "$OUT/04-csi-driver.yaml"
  { header
    cat <<EOF
# VMS address and credentials. __VMS_TOKEN__ is replaced by vast-kit.sh from a hidden prompt while it applies
# this file; the token is never saved. Anyone who can read VastCluster objects in $CSI_NAMESPACE can read it:
# keep that namespace's RBAC tight.
apiVersion: storage.vastdata.com/v1
kind: VastCluster
metadata:
  name: vast-cluster
  namespace: $CSI_NAMESPACE
spec:
  endpoint: "$VMS_HOST"
  token: "__VMS_TOKEN__"
EOF
    if [ -n "$CA_PEM" ]; then printf '  sslCert: |\n'; printf '%s\n' "$CA_PEM" | sed 's/^/    /'; fi
  } > "$OUT/05-csi-cluster.yaml"
  vs(){ cat <<EOF
---
# Makes the storage class $1.
apiVersion: storage.vastdata.com/v1
kind: VastStorage
metadata:
  name: $1
  namespace: $CSI_NAMESPACE
spec:
  driverType: nfs
  provisioner: csi.vastdata.com
  secretName: vast-cluster
  secretNamespace: $CSI_NAMESPACE
  vipPool: "$VIP_POOL"
  viewPolicy: "$NFS_POLICY"
  storagePath: "$CSI_PATH"
  allowVolumeExpansion: true
  reclaimPolicy: Delete
  setDefaultStorageClass: $2
  mountOptions: $3
  createSnapshotClass: $4
EOF
  }
  { header
    vs "$STORAGE_CLASS" "${DEFAULT_STORAGE_CLASS:-false}" '[]' "$([ -n "${SNAPSHOT_CLASS:-}" ] && echo true || echo false)"
    if [ -n "$VIP_RANGES" ]; then echo "# Only for pods on nodes that run the VAST NFS client (KMM): see MANUAL.md, \"Use the multipath class\"."
      vs "$MULTIPATH_CLASS" false "$(mountopts)" false; fi; } > "$OUT/06-csi-storage.yaml"
  # The COSI provisioner runs as root (runAsUser: 0); OpenShift's restricted-v2 SCC refuses that.
  { header
    cat <<EOF
# Lets the VAST COSI provisioner (Helm release vastcosi) run as root, as its chart requires.
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: vastcosi-anyuid
  namespace: $COSI_NAMESPACE
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: system:openshift:scc:anyuid
subjects:
  - kind: ServiceAccount
    name: vastcosi-objectstorage-provisioner-sa
    namespace: $COSI_NAMESPACE
EOF
  } > "$OUT/07-cosi-scc.yaml"
fi

# ---------- KMM: the VAST NFS multipath client, from VAST's own package at a pinned commit
if [ "$KMM" = yes ]; then
  V=$HERE/vendor/vastnfs-kmm-operator
  if [ ! -d "$V/.git" ] || [ "$(git -C "$V" rev-parse HEAD 2>/dev/null)" != "$VAST_KMM_COMMIT" ]; then
    command -v git >/dev/null || die "KMM=yes needs git, to fetch VAST's vastnfs-kmm-operator"
    say "fetching VAST's vastnfs-kmm-operator at ${VAST_KMM_COMMIT:0:12}"
    rm -rf "$V"; mkdir -p "$HERE/vendor"
    git clone --quiet "$VAST_KMM_REPO" "$V" && git -C "$V" -c advice.detachedHead=false checkout --quiet "$VAST_KMM_COMMIT" ||
      die "could not fetch $VAST_KMM_REPO at $VAST_KMM_COMMIT"
  fi
  [ "$(git -C "$V" rev-parse HEAD)" = "$VAST_KMM_COMMIT" ] || die "vendor/vastnfs-kmm-operator is not at $VAST_KMM_COMMIT"
  # Six additions to VAST's Kubernetes path so it builds and loads on Rocky/RHEL nodes, as the lab build does. Build:
  # PATH for kaniko, the exact kernel-devel from the Rocky Linux archive when the build image's repositories lack it,
  # the /lib/modules/KERNEL/build link, going on when SELinux denies the optional copy of the host's /lib/modules.
  # Node preparation: the SELinux label that lets the kernel load the modules copied to /tmp, and loaded-version
  # checks that accept VAST NFS 4.5's version string. Explained in lib/patch-vast-build.pl; each added line says "vast-k8s-kit".
  # VAST's Makefile builds from these files too, so 'install kmm' uses the same build that out/ shows.
  command -v perl >/dev/null || die "KMM=yes needs perl"
  git -C "$V" checkout --quiet -- k8s/overlays/vanilla/base/vastnfs-kmm-build-dockerfile.cm.yaml \
    scripts/prepare_node_for_vastnfs.sh   # VAST's files as published
  perl "$HERE/lib/patch-vast-build.pl" "$V/k8s/overlays/vanilla/base/vastnfs-kmm-build-dockerfile.cm.yaml" \
    "$HERE/lib/rocky-archive-headers.txt" "$V/scripts/prepare_node_for_vastnfs.sh" || die "could not add the kit's steps to VAST's build (VAST's file changed?)"
  command -v kubectl >/dev/null || die "KMM=yes needs kubectl (it has kustomize built in) to render VAST's overlay"
  if [ "$PLATFORM" = openshift ]; then
    OVL=k8s/overlays/openshift; KMM_IMG_REPO=${KMM_IMG_REPO:-image-registry.openshift-image-registry.svc:5000/$KMM_NAMESPACE/vastnfs}
    { header
      cat <<'EOF'
# Red Hat's Kernel Module Management operator from OperatorHub, as in Red Hat's documentation, but with manual
# approval: vast-kit.sh approves this first install; later upgrades wait for you (oc -n openshift-kmm get installplan).
---
apiVersion: v1
kind: Namespace
metadata:
  name: openshift-kmm
---
apiVersion: operators.coreos.com/v1
kind: OperatorGroup
metadata:
  name: kernel-module-management
  namespace: openshift-kmm
---
apiVersion: operators.coreos.com/v1alpha1
kind: Subscription
metadata:
  name: kernel-module-management
  namespace: openshift-kmm
spec:
  channel: stable
  installPlanApproval: Manual
  name: kernel-module-management
  source: redhat-operators
  sourceNamespace: openshift-marketplace
EOF
    } > "$OUT/kmm/01-kmm-operator.yaml"
    BUILD_IMAGE=''
  else
    OVL=k8s/overlays/vanilla
    command -v curl >/dev/null || die "KMM=yes needs curl, to download cert-manager"
    curl -fsSL -m 120 --retry 3 -o "$OUT/kmm/01-cert-manager.yaml" \
      "https://github.com/cert-manager/cert-manager/releases/download/$CERT_MANAGER_VERSION/cert-manager.yaml" || die "cannot download cert-manager $CERT_MANAGER_VERSION"
    [ "$( (sha256sum "$OUT/kmm/01-cert-manager.yaml" 2>/dev/null || shasum -a 256 "$OUT/kmm/01-cert-manager.yaml") | cut -d' ' -f1)" = "$CERT_MANAGER_SHA" ] ||
      die "cert-manager.yaml: checksum mismatch"
    cp "$KMM_UPSTREAM" "$OUT/kmm/02-kmm-operator.yaml"
    if [ -z "${BUILD_IMAGE:-}" ]; then
      if kubectl version --request-timeout=10s >/dev/null 2>&1; then
        BUILD_IMAGE=$( (cd "$V" && ./scripts/detect_build_image.sh) 2>/dev/null | tail -1 || true)
        echo "build image: ${BUILD_IMAGE:-not detected} (from the nodes' OS)"
      fi
      [ -n "${BUILD_IMAGE:-}" ] || { BUILD_IMAGE=ubuntu:22.04; echo "warn: BUILD_IMAGE not detected, using $BUILD_IMAGE as VAST's Makefile does. Set BUILD_IMAGE in $SITE" >&2; }
    fi
  fi
  DIR=$V/$OVL/base; [ -z "${KMM_PULL_SECRET:-}" ] || DIR=$V/$OVL/with-pull-secret
  export VASTNFS_VERSION VASTNFS_SOURCE_URL='""' KMM_IMG="$KMM_IMG_REPO:\${KERNEL_FULL_VERSION}-vastnfs-$VASTNFS_VERSION" \
    NAMESPACE="$KMM_NAMESPACE" KMM_PULL_SECRET="${KMM_PULL_SECRET:-}" BUILD_IMAGE
  N=$([ "$PLATFORM" = openshift ] && echo 02 || echo 03)
  { header
    echo "# VAST's vastnfs-kmm-operator ${VAST_KMM_COMMIT:0:12}, overlay ${DIR#"$V"/}: what its 'make build-installer' renders."
    # VAST's OpenShift overlay has no Namespace (its 'make install' creates one); add it so the file applies on its own.
    [ "$PLATFORM" = kubernetes ] || printf 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: %s\n---\n' "$KMM_NAMESPACE"
    kubectl kustomize "$DIR" > "$OUT/kmm/.raw.yaml" || die "kustomize failed on $DIR"
    # Only these ${VAR}s are replaced, as VAST's envsubst list does: ${KERNEL_FULL_VERSION} and the
    # Dockerfile's own variables stay for KMM and the build.
    perl -pe 'BEGIN{ %v=map { $_ => $ENV{$_} } qw(VASTNFS_VERSION VASTNFS_SOURCE_URL KMM_IMG NAMESPACE KMM_PULL_SECRET BUILD_IMAGE) }
              s/\$\{(\w+)\}/exists $v{$1} ? $v{$1} : $&/ge' "$OUT/kmm/.raw.yaml"
  } > "$OUT/kmm/$N-vastnfs.yaml"
  rm -f "$OUT/kmm/.raw.yaml"
  if [ -n "${KMM_NODE_SELECTOR:-}" ]; then # VAST's Module selects every node; narrow it, as its install script does
    K=${KMM_NODE_SELECTOR%%=*}; VAL=${KMM_NODE_SELECTOR#*=}; export K VAL
    perl -0pi -e \
      's/(kind: Module\n(?:.*\n)*?  selector: )\{\}/$1 . "{\"$ENV{K}\": \"$ENV{VAL}\"}"/e' "$OUT/kmm/$N-vastnfs.yaml"
    grep -q "\"$K\"" "$OUT/kmm/$N-vastnfs.yaml" || die "could not set the Module's node selector"
  fi
fi

# ---------- test workload: a volume, a bucket and a pod that uses both
TCLASS=$STORAGE_CLASS; TSEL=''
if [ -n "$VIP_RANGES" ] && [ "$KMM" = yes ]; then TCLASS=$MULTIPATH_CLASS
  TSEL="      nodeSelector:
        kmm.node.kubernetes.io/$KMM_NAMESPACE.vastnfs.ready: \"\""; fi
{ header
  cat <<EOF
# vast-kit.sh test: one volume (class $TCLASS), one bucket and one pod. Deleting them deletes their data on VAST.
---
apiVersion: v1
kind: Namespace
metadata:
  name: $TEST_NAMESPACE
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: vast-test-pvc
  namespace: $TEST_NAMESPACE
spec:
  accessModes: [ReadWriteMany]
  resources:
    requests:
      storage: 1Gi
  storageClassName: $TCLASS
---
apiVersion: objectstorage.k8s.io/v1alpha1
kind: BucketClaim
metadata:
  name: vast-test-bucket
  namespace: $TEST_NAMESPACE
spec:
  bucketClassName: $BUCKET_CLASS
  protocols: [s3]
---
apiVersion: objectstorage.k8s.io/v1alpha1
kind: BucketAccess
metadata:
  name: vast-test-bucket-access
  namespace: $TEST_NAMESPACE
spec:
  bucketClaimName: vast-test-bucket
  bucketAccessClassName: $BUCKET_ACCESS_CLASS
  credentialsSecretName: vast-test-bucket-creds
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: vast-test
  namespace: $TEST_NAMESPACE
spec:
  replicas: 1
  selector:
    matchLabels: {app: vast-test}
  template:
    metadata:
      labels: {app: vast-test}
    spec:
$TSEL
      containers:
        - name: app
          image: busybox:1.36@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662
          command: ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 3600 & wait; done"]
          volumeMounts:
            - {name: data, mountPath: /data}
            - {name: cosi, mountPath: /cosi, readOnly: true}
        - name: s3
          image: amazon/aws-cli:2.43.1@sha256:2de590534d04800079d89d571cd7721f7e4b17112e8775e4f7f1fc68609de6cc
          command: ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 3600 & wait; done"]
          volumeMounts:
            - {name: cosi, mountPath: /cosi, readOnly: true}
      volumes:
        - name: data
          persistentVolumeClaim: {claimName: vast-test-pvc}
        - name: cosi
          secret: {secretName: vast-test-bucket-creds}
EOF
} > "$OUT/test/test.yaml"
sed -i.bak '/^$/d' "$OUT/test/test.yaml" && rm -f "$OUT/test/test.yaml.bak"

# ---------- values worked out here, which vast-kit.sh uses as they are
{ echo "PLATFORM=$PLATFORM"
  if [ "$KMM" = yes ]; then echo "KMM_IMG_REPO=$KMM_IMG_REPO"; echo "BUILD_IMAGE=${BUILD_IMAGE:-}"; fi; } > "$OUT/resolved.env"

# ---------- the record: which settings made these files, and what each file is
{ echo "# $(basename "$SITE") used by generate-yaml.sh on $(date -u +%Y-%m-%dT%H:%MZ), platform $PLATFORM"; grep -v '^\s*#' "$SITE" | grep -v '^\s*$'; } > "$OUT/site.env.used"
{ echo "Generated for $PLATFORM. Apply in this order (vast-kit.sh install does it for you):"
  echo "  01-cosi-controller.yaml   COSI CRDs and controller (upstream v0.2.2)"
  echo "  02-namespaces.yaml        $CSI_NAMESPACE, $COSI_NAMESPACE"
  if [ "$PLATFORM" = openshift ]; then
    echo "  03-csi-operator.yaml      VAST CSI Operator subscription ($CSI_OPERATOR_CSV, manual approval)"
    echo "  04-csi-driver.yaml        VastCSIDriver: the CSI controller and node pods"
    echo "  05-csi-cluster.yaml       VastCluster: VMS address; the token is filled in at install"
    echo "  06-csi-storage.yaml       VastStorage: storage class $STORAGE_CLASS${VIP_RANGES:+ and $MULTIPATH_CLASS}"
    echo "  07-cosi-scc.yaml          lets the COSI provisioner run as root (anyuid SCC)"
  else
    echo "  csi-values.yaml           helm install vastcsi (storage class $STORAGE_CLASS${VIP_RANGES:+, $MULTIPATH_CLASS}${SNAPSHOT_CLASS:+, snapshot class $SNAPSHOT_CLASS})"
  fi
  echo "  cosi-values.yaml          helm install vastcosi (bucket class $BUCKET_CLASS, access class $BUCKET_ACCESS_CLASS)"
  [ "$KMM" = no ] || ls "$OUT/kmm" | sed 's/^/  kmm\//'
  [ "$KMM" = no ] || [ "$PLATFORM" = openshift ] ||
    echo "  (VAST's build in kmm/03-vastnfs.yaml and its node preparation script have six kit additions for Rocky/RHEL nodes, marked vast-k8s-kit: see lib/patch-vast-build.pl)"
  echo "  test/test.yaml            vast-kit.sh test: a volume, a bucket and a pod"
  echo "Not here: the secret vast-mgmt with the VMS token. vast-kit.sh creates it from a hidden prompt."; } > "$OUT/README.txt"
left=$(grep -rln --exclude=site.env.used '\${\(VASTNFS_VERSION\|KMM_IMG\|NAMESPACE\|BUILD_IMAGE\|KMM_PULL_SECRET\|VASTNFS_SOURCE_URL\)}' "$OUT" || true)
[ -z "$left" ] || die "placeholders left in: $left"
say "files for $PLATFORM in ${OUT#"$HERE"/}"
cat "$OUT/README.txt"
