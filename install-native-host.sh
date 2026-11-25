#!/bin/zsh
# 拡張から翻訳サーバーを自動で起動・停止できるようにする（最初に 1 回だけ実行）
#   ./install-native-host.sh               # 登録する（Python 環境とモデルの用意も行う）
#   ./install-native-host.sh --uninstall   # 登録を消す
#
# 拡張機能の ID は manifest.json の "key" で固定してあるので、どの Mac・どのフォルダでも同じ。
# プロジェクトのフォルダを移動したときだけ、もう一度実行する（登録にフォルダの場所が入るため）。
set -euo pipefail

HERE="${0:A:h}"
NAME="dev.paperpile_plamo.server"
AS="$HOME/Library/Application Support"
# Chrome 系のブラウザごとの登録先（入っているものだけに登録する）
BROWSERS=(
  "Google/Chrome" "Google/Chrome Beta" "Google/Chrome Dev" "Google/Chrome Canary"
  "Chromium" "BraveSoftware/Brave-Browser" "Microsoft Edge" "Vivaldi" "Arc/User Data"
)

if [[ "${1:-}" == "--uninstall" ]]; then
  for b in "${BROWSERS[@]}"; do
    f="$AS/$b/NativeMessagingHosts/$NAME.json"
    [[ -f "$f" ]] && rm -f "$f" && echo "削除しました: $f"
  done
  exit 0
fi

if [[ "$(uname -m)" != "arm64" ]]; then
  echo "MLX は Apple シリコンの Mac でしか動きません。" >&2
  exit 1
fi

# uv（Python 環境を作るのに使う）がなければ入れる
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v uv >/dev/null; then
  echo "uv（Python のパッケージ管理ツール）が見つかりません。"
  read -r "ans?公式のインストーラ（https://astral.sh/uv）で入れますか？ [Y/n] "
  if [[ "${ans:-y}" == [nN]* ]]; then
    echo "uv を入れてから、もう一度実行してください。" >&2
    exit 1
  fi
  curl -LsSf https://astral.sh/uv/install.sh | sh
fi

# 拡張機能の ID（manifest.json の公開鍵から決まる）
KEY="$(sed -n 's/.*"key": *"\([^"]*\)".*/\1/p' "$HERE/extension/manifest.json")"
ID="$(print -rn -- "$KEY" | base64 -D | shasum -a 256 | cut -c1-32 | tr 0-9a-f a-p)"

# Python 環境とモデルを先に用意しておく（初回の起動を速くする）
"$HERE/start-server.sh" --prepare

chmod +x "$HERE/native/plamo-host" "$HERE/native/plamo_host.py"
n=0
for b in "${BROWSERS[@]}"; do
  [[ -d "$AS/$b" ]] || continue
  dir="$AS/$b/NativeMessagingHosts"
  mkdir -p "$dir"
  cat > "$dir/$NAME.json" <<JSON
{
  "name": "$NAME",
  "description": "PLaMo Paper Side Translator: 翻訳サーバーの起動・停止",
  "path": "$HERE/native/plamo-host",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$ID/"]
}
JSON
  echo "登録しました: $b"
  n=$((n + 1))
done
if (( n == 0 )); then
  echo "Chrome 系のブラウザが見つかりませんでした。" >&2
  exit 1
fi
echo
echo "拡張機能の ID: $ID"
echo "chrome://extensions で extension フォルダを読み込む（読み込み済みなら再読み込み）と、"
echo "パネルを開いたときにサーバーが自動で起動します。"
