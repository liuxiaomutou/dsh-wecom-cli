#!/bin/sh
# 推送 dsh-wecom-cli 到自建 Gitea，两个入口互为备份、自动切换。
#
#   ./scripts/push.sh                 # 推 main，默认先试 8043 再试 443
#   ./scripts/push.sh <branch>        # 推指定分支
#   PREFER=443 ./scripts/push.sh      # 先试 443
#
# 背景：git.jianxiao.net 的两个入口可用性会来回切换（同一分钟内都能反过来），
# 所以不写死某一个：先探测再选，推送失败就换另一个。
#
# 凭据在 /workspace/DSH/.secrets/git-credentials，两个入口各一条：
#   https://liuxiaomu:<token>@git.jianxiao.net        -> 443
#   https://liuxiaomu:<token>@git.jianxiao.net:8043   -> 8043（git 存成 %3a8043）
# 无论选哪个入口，credential store 都能自动命中，不用临时塞 token。

set -eu

REPO_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
BRANCH="${1:-main}"
PREFER="${PREFER:-8043}"

REPO_PATH="liuxiaomu/dsh-wecom-cli"
# 探测用不带 .git 的仓库页：Gitea 对 .git 路径的响应不如页面稳定，
# 曾出现「探测 200、push 立刻拒连」的误判。
PAGE_8043="https://git.jianxiao.net:8043/$REPO_PATH"
PAGE_443="https://git.jianxiao.net/$REPO_PATH"
URL_8043="$PAGE_8043.git"
URL_443="$PAGE_443.git"

GIT_CONFIG_GLOBAL="${GIT_CONFIG_GLOBAL:-/workspace/DSH/.gitconfig}"
export GIT_CONFIG_GLOBAL
export GIT_TERMINAL_PROMPT=0
export GIT_HTTP_LOW_SPEED_LIMIT="${GIT_HTTP_LOW_SPEED_LIMIT:-1000}"
export GIT_HTTP_LOW_SPEED_TIME="${GIT_HTTP_LOW_SPEED_TIME:-60}"

probe() {
  code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 10 "$1" 2>/dev/null || echo 000)
  [ "$code" = "200" ]
}

try_push() {
  label=$1 url=$2
  printf '→ 尝试 %s\n' "$label"
  if git -C "$REPO_DIR" push "$url" "$BRANCH" 2>&1; then
    printf '✓ 推送成功（%s）\n' "$label"
    return 0
  fi
  printf '✗ %s 推送失败\n\n' "$label"
  return 1
}

# 按偏好排出顺序
if [ "$PREFER" = "443" ]; then
  ORDER="443 8043"
else
  ORDER="8043 443"
fi

printf '仓库：%s\n分支：%s\n\n' "$REPO_DIR" "$BRANCH"

for entry in $ORDER; do
  case "$entry" in
    8043) page=$PAGE_8043; url=$URL_8043 ;;
    443)  page=$PAGE_443;  url=$URL_443  ;;
  esac
  if ! probe "$page"; then
    printf '探测：%s 不可用，跳过\n\n' "$entry"
    continue
  fi
  printf '探测：%s 可用\n' "$entry"
  try_push "$entry" "$url" && exit 0
done

cat <<EOF
两个入口都不可用。检查：
  1) 网络 / Gitea 容器（Unraid 192.168.10.200）是否在线
  2) 凭据：cat /workspace/DSH/.secrets/git-credentials（应含两条，443 与 8043）
  3) 手动探测：curl -sk -o /dev/null -w '%{http_code}\\n' --max-time 10 <仓库页 URL>
EOF
exit 1
