#!/usr/bin/perl
# Additions to VAST's Kubernetes path for the VAST NFS client, so it builds and loads on Rocky Linux / RHEL 8 and 9
# nodes (SELinux enforcing), as the lab build (k8s-manager) does. VAST's own steps are unchanged. Each added line
# says "vast-k8s-kit". Run by generate-yaml.sh on VAST's files as published (it restores them first).
# Usage: patch-vast-build.pl BUILD_DOCKERFILE_CM ROCKY_ARCHIVE_SNIPPET PREPARE_NODE_SCRIPT
# In the build (BUILD_DOCKERFILE_CM, vanilla overlay):
#
# 1. ENV PATH: kaniko (KMM's image builder) does not pass PATH to RUN commands, so VAST's download.sh, which looks
#    for python3 with `which`, stops with "this script requires a Python interpreter".
# 2. Kernel headers from the Rocky Linux archive: the build image's repositories have only the current point
#    release. For older kernels (for example 5.14.0-503.14.1.el9_5 once Rocky 9.6 is out) VAST's
#    `dnf install kernel-devel-KERNEL` finds nothing. This step then takes the exact package from
#    dl.rockylinux.org/vault (or /pub), checks its signature against Rocky's key, and installs it.
# 3. /lib/modules/KERNEL/build: VAST's build.sh requires it, but kernel-devel installed in a container does not
#    create it (on a node, the kernel package does). The step links it to /usr/src/kernels/KERNEL.
# 4. The host module tree: KMM mounts the node's /lib/modules at /host/lib/modules, and VAST's build copies it
#    "when available". With SELinux enforcing (Rocky/RHEL default) the copy is denied, and VAST's step then fails
#    the build. The copy is optional (the headers come from kernel-devel), so a failed copy is removed and the
#    build goes on.
# In VAST's node preparation (PREPARE_NODE_SCRIPT, make prepare-workers):
# 5. SELinux label of the copied modules: the script copies the client's modules to the node's /tmp/vastnfs-opt and
#    loads them from there. Files in /tmp are tmp_t, and SELinux denies loading kernel modules from them
#    (avc: denied { module_load } ... tcontext=...tmp_t), so the load fails with "Permission denied" after the
#    in-tree NFS client is already unloaded. The step labels them modules_object_t, as files in /lib/modules are.
# 6. The "is VAST's client loaded" checks: see below.
use strict; use warnings;
my ($file, $snippet, $prep) = @ARGV;
if ($prep) {
  open(my $ph, '<', $prep) or die "cannot read $prep\n"; local $/; my $p = <$ph>; close $ph;
  unless ($p =~ /vast-k8s-kit:/) {
    # 6. (below) VAST's checks look for "vastdata" in sunrpc's nfs_bundle_version, but VAST NFS 4.5.x reports only
    #    the version ("4.5.10.hf2"). The in-tree sunrpc has no such parameter, so the parameter having a value is
    #    what identifies VAST's client. Without this, Step 5 reports "VASTNFS_NOT_LOADED:4.5.10.hf2" on a node
    #    where VAST's client is loaded, and leaves the node cordoned.
    for my $r (
      ['nfs_bundle_version 2>/dev/null | grep -q vastdata &&', 'nfs_bundle_version 2>/dev/null | grep -q . &&'],
      [q{grep -q "vastdata.*'"$VASTNFS_VERSION"'"}, q{grep -qF "'"$VASTNFS_VERSION"'"}],
      [q{if echo \"$VERSION\" | grep -q vastdata &&}, q{if [ -n \"$VERSION\" ] &&}],
    ) { my ($from, $to) = @$r; my $n = ($p =~ s/\Q$from\E/$to/g); $n or die "prepare: VAST's check '$from' not found\n"; }
    $p =~ s/^(# Step 5: Verify VAST NFS is loaded\n)/# vast-k8s-kit: the "vastdata" checks in this script accept any nfs_bundle_version (VAST NFS 4.5 reports the version only)\n$1/m
      or die "prepare: VAST's Step 5 not found\n";
    $p =~ s/^(depmod -b "\$MODULE_ROOT" "\$KVER"\n)/$1if [ -e \/sys\/fs\/selinux\/enforce ]; then chcon -R -t modules_object_t "\$MODULE_ROOT" \&\& echo "vast-k8s-kit: labelled \$MODULE_ROOT modules_object_t, so SELinux lets the kernel load them"; fi\n/m
      or die "prepare: VAST's depmod step not found\n";
    open($ph, '>', "$prep.new") or die "cannot write $prep.new\n"; print $ph $p; close $ph;
    chmod((stat($prep))[2] & 07777, "$prep.new"); rename("$prep.new", $prep) or die "cannot replace $prep\n";
  }
}
open(my $fh, '<', $file) or die "cannot read $file\n"; local $/; my $s = <$fh>; close $fh;
exit 0 if $s =~ /vast-k8s-kit:/;
open($fh, '<', $snippet) or die "cannot read $snippet\n"; my $add = <$fh>; close $fh; chomp $add;

$s =~ s/^(\s+)(FROM \$\{BUILD_IMAGE\} as builder\n)/$1$2$1# vast-k8s-kit: kaniko does not pass PATH to RUN commands\n$1ENV PATH=\/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin\n/m
  or die "PATH: VAST's FROM line not found\n";
$s =~ s/(\(dnf install -y kernel-devel-\$\{KERNEL_FULL_VERSION\} \|\| \\\n)(\s+echo "WARNING: Exact kernel headers package not found)/$1$add\n$2/
  or die "kernel-devel: VAST's dnf step not found\n";
my $link = '    # vast-k8s-kit: VAST\'s build.sh needs /lib/modules/KERNEL/build; kernel-devel in a container does not create it' . "\n"
         . '    RUN K=${KERNEL_FULL_VERSION}; if [ -d "/usr/src/kernels/$K" ] && [ ! -e "/lib/modules/$K/build" ]; then \\' . "\n"
         . '          mkdir -p "/lib/modules/$K" && ln -s "/usr/src/kernels/$K" "/lib/modules/$K/build" && echo "vast-k8s-kit: linked /lib/modules/$K/build"; fi' . "\n\n";
$s =~ s/^(    RUN echo "=== Building VAST NFS source ===")/$link$1/m
  or die "build link: VAST's build step not found\n";
$s =~ s/^(\s+)(cp -a "\/host\/lib\/modules\/\$\{KERNEL_FULL_VERSION\}" "\/lib\/modules\/\$\{KERNEL_FULL_VERSION\}");/$1$2 2>\/dev\/null || { echo "vast-k8s-kit: the host module tree is not readable (SELinux); going on without it"; rm -rf "\/lib\/modules\/\$\{KERNEL_FULL_VERSION\}"; };/m
  or die "host modules: VAST's copy step not found\n";

open($fh, '>', "$file.new") or die "cannot write $file.new\n"; print $fh $s; close $fh;
rename("$file.new", $file) or die "cannot replace $file\n";
