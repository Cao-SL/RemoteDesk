#!/usr/bin/env bash
# Two computers behind two separate routers plus a server, all as network namespaces on one Linux machine.
#   cone    ports survive NAT             -> hole punching must succeed
#   sym     random port per destination   -> hole punching fails, relay must take over
#   noudp   routers drop all UDP          -> relay over TCP must take over
#   far     sym, with the relay an ocean away: measures how long the picture takes
# Nothing here is connected to the outside; the "public" addresses exist only inside the bridge.
set -Eeuo pipefail
trap 'echo "nat.sh line $LINENO failed: $BASH_COMMAND" >&2' ERR
[ "${SUIDESK_NET_TEST:-}" = 1 ] || { echo '网络测试默认不运行。请在允许测试网络的机器上设置 SUIDESK_NET_TEST=1。' >&2; exit 3; }
[ "$(uname)" = Linux ] || { echo '只支持 Linux' >&2; exit 3; }
MODE=${1:?用法: nat.sh cone|sym|noudp|far}
cd "$(dirname "$0")/../.."
OUT=$(mktemp -d); SHOTS=$PWD/test-output; mkdir -p "$SHOTS"
SRV=45.0.2.10 PORT=8443 ME=$(id -un)
ns() { local n=$1; shift; sudo ip netns exec "$n" "$@"; }
user() { local n=$1; shift; ns "$n" sudo -u "$ME" env PATH="$PATH" HOME="$HOME" GITHUB_ACTIONS="${GITHUB_ACTIONS:-}" SUIDESK_NET_TEST=1 NAT_MODE="$MODE" NAT_DIR="$OUT" NAT_SHOTS="$SHOTS" NAT_URL="https://$SRV:$PORT" PICTURE_LAB="${PICTURE_LAB:-}" HOST_TRIALS="${HOST_TRIALS:-}" VIEWER_TRIALS="${VIEWER_TRIALS:-}" SCREEN="${SCREEN:-1280x800}" "$@"; }
ALL="sd-net sd-srv sd-ra sd-rb sd-a sd-b"
cleanup() { touch "$OUT/done"; sleep 1; for n in $ALL; do sudo ip netns pids "$n" 2>/dev/null | xargs -r sudo kill 2>/dev/null || true; sudo ip netns del "$n" 2>/dev/null || true; done; }
trap cleanup EXIT

for n in $ALL; do sudo ip netns add "$n"; ns "$n" ip link set lo up; done
ns sd-net ip link add name br0 type bridge
ns sd-net ip link set br0 up
# plug <namespace> <interface> <address>: cable from the bridge
plug() {
  sudo ip link add name "$2" netns "$1" type veth peer name "p-$1" netns sd-net
  ns sd-net ip link set "p-$1" master br0 up
  ns "$1" ip addr add "$3/24" dev "$2"; ns "$1" ip link set "$2" up
}
plug sd-srv wan $SRV; plug sd-ra wan 45.0.2.21; plug sd-rb wan 45.0.2.22

# lan <router> <pc> <subnet>
lan() {
  sudo ip link add name lan netns "$1" type veth peer name eth0 netns "$2"
  ns "$1" ip addr add "$3.1/24" dev lan; ns "$1" ip link set lan up
  ns "$2" ip addr add "$3.2/24" dev eth0; ns "$2" ip link set eth0 up
  ns "$2" ip route add default via "$3.1"
  ns "$1" sysctl -qw net.ipv4.ip_forward=1
  local random=''; [ "$MODE" = sym ] || [ "$MODE" = far ] && random=--random-fully
  # shellcheck disable=SC2086
  ns "$1" iptables -t nat -A POSTROUTING -o wan -j MASQUERADE $random
  ns "$1" iptables -P FORWARD DROP
  [ "$MODE" = noudp ] && ns "$1" iptables -A FORWARD -p udp -j DROP
  ns "$1" iptables -A FORWARD -i lan -o wan -j ACCEPT
  ns "$1" iptables -A FORWARD -i wan -o lan -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  # An early punch from the other side must vanish; left alone it would occupy the port we are about to use.
  ns "$1" iptables -A INPUT -i wan -j DROP
}
lan sd-ra sd-a 192.168.11; lan sd-rb sd-b 192.168.12

SERVER=(env PUBLIC_HOST=$SRV EXTERNAL_IP=$SRV PORT=$PORT DATA_DIR="$OUT/srv" node dist/server/server.mjs)
user sd-srv "${SERVER[@]}" --setup-link | grep -oE '/#join=.*' > "$OUT/setup"
user sd-srv "${SERVER[@]}" &
for _ in $(seq 50); do user sd-b curl -skf "https://$SRV:$PORT/healthz" >/dev/null && break; sleep 0.2; done
user sd-b curl -skf "https://$SRV:$PORT/healthz" >/dev/null || { echo 'server unreachable from behind the router' >&2; exit 1; }
if ns sd-b ping -c1 -W1 192.168.11.2 >/dev/null 2>&1; then echo 'the two private networks are not isolated' >&2; exit 1; fi

mkdir -p "$HOME/Downloads"
END=test/net/nat-end.ts; [ "$MODE" = far ] && END=test/net/picture.ts
user sd-a xvfb-run -a -s "-screen 0 ${SCREEN:-1280x800}x24" node $END host &
user sd-b node $END viewer
