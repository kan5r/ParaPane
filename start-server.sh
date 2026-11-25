#!/bin/zsh
# PLaMo 3 Translate (MLX-4bit) を http://127.0.0.1:47820 で起動する。
# ふだんは拡張が自動で起動・停止する（install-native-host.sh を参照）。手で起動するときは:
#   ./start-server.sh             # 8B（既定）
#   ./start-server.sh 2b          # 2B / 31B / 0.8b も指定可
#   ./start-server.sh --prepare   # Python 環境とモデルの用意だけして終わる
set -euo pipefail

PREPARE=0
if [[ "${1:-}" == "--prepare" ]]; then
  PREPARE=1
  shift
fi
SIZE="${1:-8b}"
PORT="${PORT:-47820}"
REPO="pfnet/plamo-3-translate-${SIZE}-MLX-4bit"
HERE="${0:A:h}"
VENV="$HERE/.venv"

if [[ ! -x "$VENV/bin/python" ]]; then
  echo "Python 環境を作成します（初回のみ）…"
  uv venv -q --python 3.12 "$VENV"
  uv pip install -q --python "$VENV/bin/python" "mlx-lm==0.32.2" numba huggingface_hub
fi

# モデルを取得（取得済みならキャッシュを使う）
MODEL_DIR="$("$VENV/bin/hf" download "$REPO" --quiet 2>/dev/null || "$VENV/bin/hf" download "$REPO" | tail -1)"
MODEL_DIR="${MODEL_DIR%/}"
if (( PREPARE )); then
  echo "用意できました: $MODEL_DIR"
  exit 0
fi

echo "起動: $REPO → http://127.0.0.1:$PORT"
cd "$MODEL_DIR"
# モデル同梱の serve.py は同じフォルダの server.py を import する。
# HF キャッシュはシンボリックリンクなので、フォルダを明示的に import パスへ入れる
export PYTHONPATH="$MODEL_DIR"
export PLAMO_MLX_SERVED_MODEL_NAME="plamo-3-translate"
exec "$VENV/bin/python" serve.py --model "$MODEL_DIR" --trust-remote-code --host 127.0.0.1 --port "$PORT"
