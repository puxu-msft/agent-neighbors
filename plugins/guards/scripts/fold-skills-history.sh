#!/usr/bin/env bash
# 按模块折叠：把 origin/main 之后所有触及 `skills/` 的提交合成**一个**提交，落在序列末尾。
#
# 手法是**树构造**，不是 rebase 重放：对基点之后的每个提交，取它的原始树，把 `skills/`
# 整体回落到基点状态；序列末尾再造一个携带 TARGET 树的提交。这样 skill 内容在历史里
# 只出现一次，而其它主题的提交逐个保真重放。
#
# 与同族的 fold-module-history.sh 的差异：
#   1. 目标树 TARGET 与冻结 HEAD 的树**不同**（本次含 skills/ -> my/skills/skills/ 的迁移、
#      新增的 EVOLUTION.md、以及引用改写），因此 TARGET 由调用方显式传入，不再取 FROZEN^{tree}。
#   2. 支持**逐提交信息覆盖**（MSG_OVERRIDE_DIR/<short-sha>），供混合提交剥掉 skill 面后
#      改写信息使用——原信息描述的是 skill 工作，留着就构成「提交信息不描述它的内容」。
#
# 不改工作树：只造对象与一个分支 ref，收口由调用方决定。
set -euo pipefail

REPO=${REPO:-/home/xp/.claude}
BASE=${BASE:?需显式传入折叠基点}
FROZEN=${FROZEN:?需显式传入冻结 HEAD}
TARGET_TREE=${TARGET_TREE:?需显式传入目标树 hash}
MSG_FILE=${MSG_FILE:?需显式传入折叠提交信息文件}
MSG_OVERRIDE_DIR=${MSG_OVERRIDE_DIR:-}
OUT_BRANCH=${OUT_BRANCH:?需显式传入输出分支名}
# 模块路径的单一真相源。pathspec 与补集都从这里导出，不另写第二份定义。
MODULE_PREFIX=skills/

cd "$REPO"

current=$(git rev-parse HEAD)
if [ "$current" != "$FROZEN" ]; then
  echo "❌ HEAD 已移动（$current ≠ $FROZEN）——同侪提交了新东西，停手重算" >&2
  exit 1
fi

# 基点上的模块子树，重建时用它回落
if ! git rev-parse -q --verify "$BASE:${MODULE_PREFIX%/}" >/dev/null; then
  echo "❌ 基点上不存在 ${MODULE_PREFIX}，模块定义有误" >&2
  exit 1
fi
BASE_MODULE_TREE=$(git rev-parse "$BASE:${MODULE_PREFIX%/}")

WORK=$(mktemp -d)
MSGDIR="$WORK/msgs"; mkdir -p "$MSGDIR"
MAP="$WORK/map.tsv"; : > "$MAP"

mapfile -t COMMITS < <(git rev-list --reverse "$BASE..$FROZEN")
echo "待重建：${#COMMITS[@]} 个提交"
echo "模块前缀：$MODULE_PREFIX   基点模块树：${BASE_MODULE_TREE:0:9}"
echo

prev="$BASE"
kept=0; dropped=0; overridden=0

for c in "${COMMITS[@]}"; do
  subject=$(git log --format=%s -1 "$c")
  short=${c:0:7}

  # 每轮用一个全新的索引路径：不去删旧的（删除护栏按 token 判定，rm -f 会被拦）
  IDX=$(mktemp -u "$WORK/index-XXXXXX")
  GIT_INDEX_FILE="$IDX" git read-tree "$c"
  # --cached 只动索引不碰工作树；-f 绕开针对真实 HEAD/工作树的安全检查（此处是误报）
  GIT_INDEX_FILE="$IDX" git rm -r --cached -f -q --ignore-unmatch -- "$MODULE_PREFIX" >/dev/null
  GIT_INDEX_FILE="$IDX" git read-tree --prefix="$MODULE_PREFIX" "$BASE_MODULE_TREE"
  tree=$(GIT_INDEX_FILE="$IDX" git write-tree)

  if [ "$tree" = "$(git rev-parse "$prev^{tree}")" ]; then
    dropped=$(( dropped + 1 ))
    printf '  fold  %s %s\n' "$short" "$subject"
    echo -e "$c\tFOLDED" >> "$MAP"
    continue
  fi

  if [ -n "$MSG_OVERRIDE_DIR" ] && [ -f "$MSG_OVERRIDE_DIR/$short" ]; then
    cp "$MSG_OVERRIDE_DIR/$short" "$MSGDIR/$short"
    overridden=$(( overridden + 1 ))
    mark='rewr '
  else
    git log --format=%B -1 "$c" > "$MSGDIR/$short"
    mark='keep '
  fi

  new=$(
    GIT_AUTHOR_NAME=$(git log --format=%an -1 "$c") \
    GIT_AUTHOR_EMAIL=$(git log --format=%ae -1 "$c") \
    GIT_AUTHOR_DATE=$(git log --format=%aI -1 "$c") \
    GIT_COMMITTER_NAME=$(git log --format=%cn -1 "$c") \
    GIT_COMMITTER_EMAIL=$(git log --format=%ce -1 "$c") \
    git commit-tree "$tree" -p "$prev" -F "$MSGDIR/$short"
  )
  printf '  %s %s -> %s %s\n' "$mark" "$short" "${new:0:7}" "$subject"
  echo -e "$c\t$new" >> "$MAP"
  prev="$new"
  kept=$(( kept + 1 ))
done

# 折叠提交：携带 TARGET 树
folded=$(
  GIT_AUTHOR_NAME=$(git config user.name) \
  GIT_AUTHOR_EMAIL=$(git config user.email) \
  git commit-tree "$TARGET_TREE" -p "$prev" -F "$MSG_FILE"
)
echo -e "TARGET\t$folded" >> "$MAP"

git branch -f "$OUT_BRANCH" "$folded"

echo
echo "重建完成：保留 $kept（其中信息重写 $overridden），折叠吸收 $dropped，折叠提交 ${folded:0:7}"
echo "输出分支：$OUT_BRANCH"
echo "映射：$MAP"
echo "$WORK" > /tmp/skillfold-workdir.txt
