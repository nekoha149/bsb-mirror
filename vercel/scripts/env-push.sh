#!/usr/bin/env bash
# 把 .env.local 里的变量推到 Vercel 项目环境变量里（而不是随代码提交）。
#
# 用法：
#   cp vercel/.env.example vercel/.env.local && $EDITOR vercel/.env.local
#   vercel/scripts/env-push.sh                 # 推到 production
#   vercel/scripts/env-push.sh preview         # 推到 preview
#   vercel/scripts/env-push.sh production --dry-run
#
# 依赖：vercel CLI（已 `vercel login` 且项目已 link）。用 printf 写入，避免 echo 的尾随换行。

set -euo pipefail

ENV_FILE="${ENV_FILE:-$(dirname "$0")/../.env.local}"
ENVIRONMENT="${1:-production}"
DRY_RUN="no"

for arg in "$@"; do
	if [ "$arg" = "--dry-run" ]; then
		DRY_RUN="yes"
		if [ "$ENVIRONMENT" = "--dry-run" ]; then ENVIRONMENT="production"; fi
	fi
done

if [ ! -f "$ENV_FILE" ]; then
	echo "找不到 $ENV_FILE，先 cp vercel/.env.example vercel/.env.local 并填写真实值" >&2
	exit 1
fi

pushed=0
while IFS= read -r line || [ -n "$line" ]; do
	line="${line#"${line%%[![:space:]]*}"}"
	case "$line" in
	"" | \#*) continue ;;
	esac
	key="${line%%=*}"
	value="${line#*=}"
	key="$(printf '%s' "$key" | tr -d '[:space:]')"
	[ -z "$key" ] && continue
	# 去掉首尾引号
	value="${value%\"}"; value="${value#\"}"
	value="${value%\'}"; value="${value#\'}"
	[ -z "$value" ] && continue

	if [ "$DRY_RUN" = "yes" ]; then
		echo "vercel env add $key $ENVIRONMENT  # 长度 ${#value}"
		pushed=$((pushed + 1))
		continue
	fi

	# 已存在时先删后加，保证值被更新
	vercel env rm "$key" "$ENVIRONMENT" --yes >/dev/null 2>&1 || true
	printf '%s' "$value" | vercel env add "$key" "$ENVIRONMENT" >/dev/null
	echo "已写入 $key ($ENVIRONMENT)"
	pushed=$((pushed + 1))
done <"$ENV_FILE"

echo "完成：$pushed 个变量 → $ENVIRONMENT"
[ "$DRY_RUN" = "yes" ] && echo "（dry-run，未实际调用 vercel env add）"
echo "记得重新部署一次：vercel --prod"
