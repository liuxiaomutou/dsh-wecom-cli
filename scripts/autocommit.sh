#!/bin/sh
# 自动提交并推送本仓库的改动。
#
# 设计要点：
# - 无改动时静默退出（退出码 0），不产生空提交。
# - 只做 fast-forward 级别的同步，绝不 rebase / reset：自动流程不应该重写历史。
# - 若与远端分叉（例如别人也推过），本次跳过并记录日志，等人工处理，改动仍在工作区。
# - 推送失败不影响提交本身（改动已安全落在本地历史），下次运行会重试。
# - 日志追加到 .git/autocommit.log（不进版本库）。
#
# 手动补推：git push
# 手动停用：见 README「自动提交」一节。

set -u

repo_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd) || exit 1
cd "$repo_dir" || exit 1

log_file="$repo_dir/.git/autocommit.log"
log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$log_file"; }

git rev-parse --git-dir >/dev/null 2>&1 || { echo "不是 git 仓库：$repo_dir"; exit 1; }

if [ -z "$(git status --porcelain)" ]; then
  exit 0
fi

branch=$(git rev-parse --abbrev-ref HEAD)

# 与远端对齐：只接受 fast-forward，分叉就跳过
if git rev-parse --verify --quiet "origin/$branch" >/dev/null 2>&1; then
  if ! git fetch --quiet origin "$branch" 2>>"$log_file"; then
    log "fetch 失败，本次跳过"
    exit 0
  fi
  local_head=$(git rev-parse HEAD)
  remote_head=$(git rev-parse "origin/$branch")
  if [ "$local_head" != "$remote_head" ]; then
    if git merge-base --is-ancestor "$local_head" "$remote_head"; then
      # 本地落后：快进即可
      git merge --ff-only --quiet "origin/$branch" >>"$log_file" 2>&1 || {
        log "无法快进到 origin/$branch，本次跳过"
        exit 0
      }
    elif ! git merge-base --is-ancestor "$remote_head" "$local_head"; then
      log "与 origin/$branch 已分叉，本次跳过，请人工 rebase/merge"
      echo "自动提交跳过：与远端已分叉，需要人工处理。"
      exit 0
    fi
  fi
fi

added=$(git status --porcelain | grep -c '^??' || true)
modified=$(git status --porcelain | grep -c '^ M\|^M ' || true)
deleted=$(git status --porcelain | grep -c '^ D\|^D ' || true)
changed=$(git status --porcelain | awk '{print $2}' | sed 's#^.*/##' | sort -u | head -8 | tr '\n' ' ')

git add -A || { log "git add 失败"; exit 1; }

message="chore: 自动提交 $(date '+%Y-%m-%d %H:%M')

新增 ${added} / 修改 ${modified} / 删除 ${deleted}
涉及：${changed}"

if ! git commit --quiet -m "$message" >>"$log_file" 2>&1; then
  log "commit 失败，本次跳过"
  exit 1
fi

commit_id=$(git rev-parse --short HEAD)
if git push --quiet origin "$branch" >>"$log_file" 2>&1; then
  log "已提交并推送 $commit_id（${added} 新增 / ${modified} 修改 / ${deleted} 删除）"
  echo "已提交并推送 $commit_id"
else
  log "已提交 $commit_id，推送失败，下次重试"
  echo "已提交 $commit_id，推送失败（改动已保存在本地历史）"
fi

exit 0
