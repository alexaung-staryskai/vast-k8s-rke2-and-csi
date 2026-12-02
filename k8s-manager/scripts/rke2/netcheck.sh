#!/usr/bin/env bash
# Read-only. Tests every IPv4 address of the Docker Hub hosts, to find blocked or lossy ones.
# Run on a node:  ssh USER@NODE 'bash -s' < netcheck.sh
echo "== $(hostname)"; grep -E '^(nameserver|search)' /etc/resolv.conf; env | grep -i '_proxy=' | sed 's#//[^@/]*@#//***@#'
ip -o link show "$(ip route show default | awk '{for(i=1;i<NF;i++)if($i=="dev"){print $(i+1);exit}}')" | grep -o 'mtu [0-9]*'
for h in index.docker.io registry-1.docker.io auth.docker.io; do
  for ip in $(getent ahostsv4 $h | awk '{print $1}' | sort -u); do
    good=0 slow=0 err=
    for i in 1 2 3 4 5 6; do
      if out=$(curl -sS -m 8 -o /dev/null -w '%{time_total}' --resolve "$h:443:$ip" "https://$h/v2/" 2>&1); then
        good=$((good+1)); awk -v t="$out" 'BEGIN{exit !(t>1)}' && slow=$((slow+1))
      else err=$(echo "$out" | head -1 | cut -c1-90); fi
    done
    echo "$h $ip ok=$good/6 slow(>1s)=$slow $err"
  done
done
