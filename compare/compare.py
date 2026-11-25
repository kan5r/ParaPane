"""PLaMo 3 Translate 2B / 8B (MLX-4bit) を同じ文章で比べるスクリプト.

使い方: python compare.py [2b 8b ...]
結果は results.json に書き出す.
"""
import json
import sys
import time
from pathlib import Path

import mlx.core as mx
from mlx_lm import load, stream_generate
from mlx_lm.sample_utils import make_sampler

HERE = Path(__file__).parent
STOPS = ("<|plamo:tag|>", "<|plamo:bos|>")


def pfml3(text: str, target: str) -> str:
    return (
        "<|plamo:tag|>dataset<|plamo:msg|>translation"
        f"<|plamo:tag|>input<|plamo:msg|>{text}"
        f"<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>{target}<|plamo:msg|>"
    )


def translate(model, tok, text, target, max_tokens=1024):
    prompt = pfml3(text, target)
    ids = tok.encode(prompt)  # tokenizer が BOS を付ける
    sampler = make_sampler(temp=0.0)
    out, ttft, last = "", None, None
    t0 = time.perf_counter()
    for r in stream_generate(model, tok, ids, max_tokens=max_tokens, sampler=sampler):
        if ttft is None:
            ttft = time.perf_counter() - t0
        out += r.text
        last = r
        if any(s in out for s in STOPS) or r.finish_reason:
            break
    total = time.perf_counter() - t0
    for s in STOPS:
        out = out.split(s)[0]
    return {
        "output": out.strip(),
        "ttft_s": round(ttft, 3),
        "total_s": round(total, 3),
        "prompt_tokens": last.prompt_tokens,
        "gen_tokens": last.generation_tokens,
        "gen_tps": round(last.generation_tps, 1),
        "peak_mem_gb": round(last.peak_memory, 2),
    }


def main():
    sizes = sys.argv[1:] or ["2b", "8b"]
    samples = json.loads((HERE / "samples.json").read_text())
    res_path = HERE / "results.json"
    results = json.loads(res_path.read_text()) if res_path.exists() else {}
    for size in sizes:
        repo = f"pfnet/plamo-3-translate-{size}-MLX-4bit"
        t0 = time.perf_counter()
        model, tok = load(repo, trust_remote_code=True, tokenizer_config={"trust_remote_code": True})
        load_s = time.perf_counter() - t0
        # 特殊トークンが1トークンとして扱われるか確認
        print(size, "tag tokens:", tok.encode("<|plamo:tag|>", add_special_tokens=False))
        translate(model, tok, "Hello.", "ja", 16)  # ウォームアップ
        rows = {}
        for s in samples:
            r = translate(model, tok, s["text"], s["target"])
            rows[s["id"]] = r
            print(f"[{size}] {s['id']}: {r['total_s']}s {r['gen_tps']}tok/s\n  {r['output']}\n")
        results[size] = {"load_s": round(load_s, 1), "rows": rows}
        res_path.write_text(json.dumps(results, ensure_ascii=False, indent=2))
        del model, tok
        mx.clear_cache()


if __name__ == "__main__":
    main()
