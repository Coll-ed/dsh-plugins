#!/usr/bin/env bash
# eraTW 断点续传式拉取
# 用法: eratw_fetch.sh <repo-url> <target-dir> [branch]
# 原理: --filter=blob:none 先拉"树"（几 MB），再分批 checkout 取文件内容；
#       checkout 失败的批次重新执行即可续传，已下载对象保留在 .git/objects。

set -u

URL="${1:?用法: eratw_fetch.sh <repo-url> <target-dir> [branch]}"
DIR="${2:?缺少目标目录}"
BRANCH="${3:-develop}"
RETRIES="${RETRIES:-10}"
SLEEP="${SLEEP:-6}"

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }

mkdir -p "$DIR" || exit 1
cd "$DIR" || exit 1

clone_skeleton() {
    if [ -d .git ]; then
        log "已存在 .git，跳过骨架克隆"
        return 0
    fi
    local i=1
    while [ "$i" -le "$RETRIES" ]; do
        log "骨架克隆 第 $i/$RETRIES 次"
        if git clone --filter=blob:none --no-checkout --single-branch \
              --branch "$BRANCH" "$URL" . ; then
            return 0
        fi
        log "失败，清理残留后重试"
        rm -rf .git
        i=$((i + 1))
        sleep "$SLEEP"
    done
    log "骨架克隆连续失败，放弃"
    return 1
}

checkout_until_ok() {
    local i=1
    while [ "$i" -le "$RETRIES" ]; do
        log "取文件内容 第 $i/$RETRIES 次（已下载的对象会保留，只补缺失）"
        if git checkout "$BRANCH" 2>&1; then
            return 0
        fi
        i=$((i + 1))
        sleep "$SLEEP"
    done
    log "取文件内容连续失败，放弃"
    return 1
}

clone_skeleton || exit 1

git sparse-checkout init --cone 2>/dev/null || true
log "配置稀疏检出（全量根目录，排除 .git 内部）"
git sparse-checkout set --no-cone '/*' 2>/dev/null || git sparse-checkout disable 2>/dev/null || true

checkout_until_ok || exit 1

log "完成。当前提交："
git log -1 --date=iso --format='  %h | %ad | %s'
log "文件数：$(git ls-files | wc -l)"
log "占用：$(du -sh . 2>/dev/null | cut -f1)"
