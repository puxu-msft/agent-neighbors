#!/usr/bin/env bash
# 按模块折叠：把 origin/main 之后所有触及 git-preference / guards / skills 的提交
# 合成一个提交，落在序列末尾（最新的 plugins 拆分位置）。
#
# 手法是**树构造**，不是 rebase 重放：对基点之后的每个提交，取它的原始树，把模块路径
# 回落到基点状态；序列末尾再造一个携带 HEAD 完整树的提交。这样模块内容在历史里只出现
# 一次，而他人的提交逐个保真重放。
#
# 不改工作树：末尾提交的树逐字节等于当前 HEAD 的树，收口用 reset --soft。
set -euo pipefail

REPO=/home/xp/.claude
BASE=53dd17248fa4d48a450c2cb621aa006040756653
FROZEN_HEAD=${FROZEN_HEAD:?需显式传入冻结 HEAD}
MSG_FILE=${MSG_FILE:?需显式传入折叠提交信息文件}
MODULE_PATHS=(my/git-preference my/guards my/skills)
# 整个提交都被折叠吸收的那些：剥掉模块路径后剩下的部分**仍然属于本模块的工作**
# （例如拆分提交里对规则、settings、marketplace 的引用更新）。留下它们会产生一个
# 说着「拆成 guards 与 skills」却不含任何模块内容的空壳提交。
# 它们的非模块改动已经在冻结 HEAD 的树里，因此直接丢弃是无损的。
DROP_WHOLE=${DROP_WHOLE:-}
# 基点上实际存在的模块子树，重建时用它回落
BASE_MODULE_PREFIX=my/git-preference/

cd "$REPO"

current=$(git rev-parse HEAD)
if [ "$current" != "$FROZEN_HEAD" ]; then
  echo "❌ HEAD 已移动（$current ≠ $FROZEN_HEAD）——同侪提交了新东西，停手重算" >&2
  exit 1
fi

WORK=$(mktemp -d)
IDX="$WORK/index"
MSGDIR="$WORK/msgs"
mkdir -p "$MSGDIR"

mapfile -t COMMITS < <(git rev-list --reverse "$BASE..$FROZEN_HEAD")
echo "待重建：${#COMMITS[@]} 个提交"

prev="$BASE"
kept=0
dropped=0

# 末尾那个折叠提交单独处理，先重建它之前的所有提交
last_index=$(( ${#COMMITS[@]} - 1 ))

for i in "${!COMMITS[@]}"; do
  c="${COMMITS[$i]}"
  subject=$(git log --format=%s -1 "$c")

  if [ "$i" -eq "$last_index" ]; then
    continue
  fi

  if [ -n "$DROP_WHOLE" ] && printf '%s' "$DROP_WHOLE" | grep -qF "${c:0:7}"; then
    dropped=$(( dropped + 1 ))
    printf '  fold  %s %s（整条并入折叠提交）\n' "${c:0:7}" "$subject"
    continue
  fi

  rm -f "$IDX"
  GIT_INDEX_FILE="$IDX" git read-tree "$c"
    # --cached 只动索引不碰工作树；-f 绕开针对真实 HEAD/工作树的安全检查——
  # 我们用的是临时索引，那个检查在此处是误报。
GIT_INDEX_FILE="$IDX" git rm -r --cached -f -q --ignore-unmatch -- "${MODULE_PATHS[@]}" >/dev/null
  GIT_INDEX_FILE="$IDX" git read-tree --prefix="$BASE_MODULE_PREFIX" "$BASE:$BASE_MODULE_PREFIX"
  tree=$(GIT_INDEX_FILE="$IDX" git write-tree)

  prev_tree=$(git rev-parse "$prev^{tree}")
  if [ "$tree" = "$prev_tree" ]; then
    dropped=$(( dropped + 1 ))
    printf '  drop  %s %s\n' "${c:0:7}" "$subject"
    continue
  fi

  git log --format=%B -1 "$c" > "$MSGDIR/$i"
  new=$(
    GIT_AUTHOR_NAME=$(git log --format=%an -1 "$c") \
    GIT_AUTHOR_EMAIL=$(git log --format=%ae -1 "$c") \
    GIT_AUTHOR_DATE=$(git log --format=%aI -1 "$c") \
    GIT_COMMITTER_NAME=$(git log --format=%cn -1 "$c") \
    GIT_COMMITTER_EMAIL=$(git log --format=%ce -1 "$c") \
    GIT_COMMITTER_DATE=$(git log --format=%cI -1 "$c") \
    git commit-tree "$tree" -p "$prev" -F "$MSGDIR/$i"
  )
  printf '  keep  %s -> %s %s\n' "${c:0:7}" "${new:0:7}" "$subject"
  echo "$c $new" >> "$WORK/map.tsv"
  prev="$new"
  kept=$(( kept + 1 ))
done

# 折叠提交：携带冻结 HEAD 的完整树
folded=$(
  GIT_AUTHOR_NAME=$(git log --format=%an -1 "$FROZEN_HEAD") \
  GIT_AUTHOR_EMAIL=$(git log --format=%ae -1 "$FROZEN_HEAD") \
  GIT_AUTHOR_DATE=$(git log --format=%aI -1 "$FROZEN_HEAD") \
  git commit-tree "$FROZEN_HEAD^{tree}" -p "$prev" -F "$MSG_FILE"
)
echo "$FROZEN_HEAD $folded" >> "$WORK/map.tsv"

echo
echo "重建完成：保留 $kept，丢弃 $dropped（纯模块提交），折叠提交 ${folded:0:7}"
echo "$folded" > "$WORK/new-head.txt"
echo "$WORK" > /tmp/fold2-workdir.txt
echo "工作目录：$WORK"
