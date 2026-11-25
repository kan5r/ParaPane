// PLaMo 3 Translate の PFML3 プロンプト組み立てと、ローカルサーバーへのストリーミング呼び出し。

const T = "<|plamo:tag|>";
const M = "<|plamo:msg|>";
const K = "<|plamo:key|>";
const V = "<|plamo:val|>";
const STOPS = ["<|plamo:tag|>", "<|plamo:bos|>"];

const sanitize = (s) => String(s).replace(/<\|plamo:[a-z]+\|>/g, "").trim();

export function detectTarget(text, target) {
  if (target && target !== "auto") return target;
  return /[぀-ヿ一-鿿]/.test(text) ? "en" : "ja";
}

/** 例: "policy => 方策" を 1 行ずつ。# で始まる行は無視 */
export function parseGlossary(text) {
  return String(text || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && l.includes("=>"))
    .map((l) => {
      const [source, ...rest] = l.split("=>");
      return { source: source.trim(), target: rest.join("=>").trim() };
    })
    .filter((g) => g.source && g.target);
}

/**
 * PFML3 プロンプトを作る。順序はモデルカードどおり:
 * dataset → context → (履歴の input/output) → glossary → input → output
 */
export function buildPrompt({ text, target, form, context, glossary = [], history = [] }) {
  let p = `${T}dataset${M}translation`;
  if (context && sanitize(context)) p += `${T}context${M}${sanitize(context)}`;
  for (const h of history) {
    p += `${T}input${M}${sanitize(h.source)}`;
    p += `${T}output${K}lang${V}${target}${M}${sanitize(h.translation)}`;
  }
  // 原文に含まれる用語だけ渡す
  const used = glossary.filter((g) => text.toLowerCase().includes(g.source.toLowerCase()));
  if (used.length) {
    p += `${T}glossary`;
    for (const g of used) p += `<|plamo:index|>${sanitize(g.source)}<|plamo:item|>${sanitize(g.target)}`;
  }
  p += `${T}input${M}${sanitize(text)}`;
  p += `${T}output${K}lang${V}${target}`;
  if (form && target === "ja") p += `${K}form${V}${form}`;
  p += M;
  return p;
}

/** ストリーミングで翻訳。onDelta(全文) を逐次呼ぶ。最終的な訳文を返す */
export async function translate({ server, model, prompt, maxTokens, signal, onDelta }) {
  const res = await fetch(`${server.replace(/\/$/, "")}/v1/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      prompt,
      max_tokens: maxTokens,
      temperature: 0,
      stop: STOPS,
      stream: true,
    }),
    signal,
  });
  if (!res.ok) throw new Error(`サーバーエラー ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let out = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue; // ": keepalive" などは無視
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        const j = JSON.parse(data);
        const t = j.choices?.[0]?.text ?? "";
        if (t) {
          out += t;
          const stopAt = STOPS.map((s) => out.indexOf(s)).filter((x) => x >= 0);
          if (stopAt.length) {
            out = out.slice(0, Math.min(...stopAt));
            onDelta?.(out);
            reader.cancel().catch(() => {});
            return out.trim();
          }
          onDelta?.(out);
        }
      } catch {
        /* 途中の行は読み飛ばす */
      }
    }
  }
  return out.trim();
}

export async function ping(server) {
  const res = await fetch(`${server.replace(/\/$/, "")}/v1/models`, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(String(res.status));
  const j = await res.json();
  return j.data?.map((m) => m.id) ?? [];
}
