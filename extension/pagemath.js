// ページ側（PDF.js と同じ世界）で動くスクリプト。
// content.js（拡張の世界）からは PDF.js の文字データが見えないので、ここで読み、
// 1 行ずつ数式を TeX に直したものを CustomEvent で content.js へ返す。
//
// PDF.js の文字データには、文字列ごとにフォント名・大きさ・基線の位置が入っている。
//  - 数式のフォント（CMMI, CMSY, MSBM など）の文字 → 数式
//  - 本文より小さく、基線が上／下にずれた文字 → 上付き／下付き
// これで x_t, \mathbb{R}^{30}, v^{target}_{x} のような式を組み立て直す。

(() => {
  if (window.__plamoMath) return;
  window.__plamoMath = true;

  // 数式に使われるフォント（LaTeX の Computer Modern / AMS / newtx / STIX など）
  const MATH_FONT =
    /(CMMI|CMSY|CMEX|CMBSY|CMMIB|MSBM|MSAM|EUFM|EUSM|EUEX|RSFS|STIXMath|STIXTwoMath|STIXGeneral-Italic|CambriaMath|LatinModernMath|LMMathItalic|LMMathSymbols|LMMathExtension|txmi|txsy|txex|txsys|pxmi|pxsy|pxex|NewTXMI|NewPXMI|MTMI|MTSY|MTEX|rtxmi|rtxsy|zxlr|ntxmi|ntxsy|ntxexx)/i;
  // Computer Modern の立体（数字・= ・括弧など）。本文に使われていなければ数式とみなす
  const CM_ROMAN = /^(CMR|CMBX|CMTI|CMSS|LMRoman)\d/i;
  const BLACKBOARD = /^(MSBM)/i;
  const FRAKTUR = /^(EUFM)/i;
  const SCRIPT = /^(RSFS|EUSM)/i;

  const SYM = {
    α: "\\alpha", β: "\\beta", γ: "\\gamma", δ: "\\delta", ε: "\\varepsilon", ϵ: "\\epsilon", ζ: "\\zeta",
    η: "\\eta", θ: "\\theta", ϑ: "\\vartheta", ι: "\\iota", κ: "\\kappa", λ: "\\lambda", μ: "\\mu", ν: "\\nu",
    ξ: "\\xi", π: "\\pi", ϖ: "\\varpi", ρ: "\\rho", ϱ: "\\varrho", σ: "\\sigma", ς: "\\varsigma", τ: "\\tau",
    υ: "\\upsilon", φ: "\\varphi", ϕ: "\\phi", χ: "\\chi", ψ: "\\psi", ω: "\\omega",
    Γ: "\\Gamma", Δ: "\\Delta", Θ: "\\Theta", Λ: "\\Lambda", Ξ: "\\Xi", Π: "\\Pi", Σ: "\\Sigma",
    Υ: "\\Upsilon", Φ: "\\Phi", Ψ: "\\Psi", Ω: "\\Omega",
    "∈": "\\in ", "∉": "\\notin ", "∋": "\\ni ", "⊂": "\\subset ", "⊆": "\\subseteq ", "⊃": "\\supset ",
    "⊇": "\\supseteq ", "∪": "\\cup ", "∩": "\\cap ", "∅": "\\emptyset ", "∀": "\\forall ", "∃": "\\exists ",
    "¬": "\\neg ", "∧": "\\wedge ", "∨": "\\vee ",
    "−": "-", "∓": "\\mp ", "±": "\\pm ", "×": "\\times ", "·": "\\cdot ", "⋅": "\\cdot ", "∘": "\\circ ",
    "∗": "*", "⊙": "\\odot ", "⊗": "\\otimes ", "⊕": "\\oplus ", "÷": "\\div ",
    "≤": "\\le ", "≥": "\\ge ", "≠": "\\ne ", "≈": "\\approx ", "≃": "\\simeq ", "≅": "\\cong ",
    "≡": "\\equiv ", "∼": "\\sim ", "∝": "\\propto ", "≪": "\\ll ", "≫": "\\gg ", "≺": "\\prec ", "≻": "\\succ ",
    "→": "\\to ", "←": "\\leftarrow ", "↔": "\\leftrightarrow ", "⇒": "\\Rightarrow ", "⇐": "\\Leftarrow ",
    "⇔": "\\Leftrightarrow ", "↦": "\\mapsto ", "↑": "\\uparrow ", "↓": "\\downarrow ",
    "∞": "\\infty ", "∂": "\\partial ", "∇": "\\nabla ", "ℓ": "\\ell ", "′": "'", "″": "''",
    "∑": "\\sum ", "∏": "\\prod ", "∫": "\\int ", "∮": "\\oint ", "√": "\\sqrt ",
    "∥": "\\| ", "‖": "\\| ", "⟨": "\\langle ", "⟩": "\\rangle ", "⌈": "\\lceil ", "⌉": "\\rceil ",
    "⌊": "\\lfloor ", "⌋": "\\rfloor ", "{": "\\{", "}": "\\}", "…": "\\ldots ", "⋯": "\\cdots ",
    "⊤": "\\top ", "⊥": "\\perp ", "†": "\\dagger ", "#": "\\#", "%": "\\%", "&": "\\&", "$": "\\$",
    "ˆ": "\\hat ", "˜": "\\tilde ", "¯": "\\bar ",
  };
  // 結合文字のアクセント（q̇ など）
  const ACCENT = { "̇": "\\dot", "˙": "\\dot", "̈": "\\ddot", "¨": "\\ddot", "̂": "\\hat", "̃": "\\tilde", "̄": "\\bar", "⃗": "\\vec" };

  function conv(s, font) {
    if (BLACKBOARD.test(font)) return [...s].map((c) => (/\s/.test(c) ? "" : `\\mathbb{${c}}`)).join("");
    if (FRAKTUR.test(font)) return [...s].map((c) => (/\s/.test(c) ? "" : `\\mathfrak{${c}}`)).join("");
    if (SCRIPT.test(font)) return [...s].map((c) => (/\s/.test(c) ? "" : `\\mathcal{${c}}`)).join("");
    return [...s].map((c) => (c in ACCENT ? c : SYM[c] ?? c)).join("");
  }

  // 結合アクセントを直後（なければ直前）の文字に付ける
  function fixAccents(tex) {
    return tex
      .replace(/([̇˙̈¨̂̃̄⃗])\s*(\\[A-Za-z]+|[A-Za-z0-9])/g, (_, a, b) => `${ACCENT[a]}{${b}}`)
      .replace(/(\\[A-Za-z]+|[A-Za-z0-9])\s*([̇˙̈¨̂̃̄⃗])/g, (_, b, a) => `${ACCENT[a]}{${b}}`);
  }

  async function pageLines(pn) {
    const app = window.PDFViewerApplication;
    const doc = app?.pdfDocument;
    if (!doc) return null;
    const page = await doc.getPage(pn);
    const viewport = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    // フォント名は描画用の命令を読んだあとに取れる
    await page.getOperatorList();
    const fname = {};
    for (const f of new Set(tc.items.map((i) => i.fontName))) {
      try {
        fname[f] = (page.commonObjs.get(f)?.name || "").replace(/^[A-Z]{6}\+/, "");
      } catch {
        fname[f] = "";
      }
    }
    const items = [];
    for (const it of tc.items) {
      if (!it.str) continue;
      const [a, b, c, d, e, f] = it.transform;
      if (Math.abs(b) > Math.abs(a) * 0.2) continue; // 回転した文字（arXiv の透かし）
      const sz = Math.hypot(c, d) || Math.abs(a);
      const [vx, vy] = viewport.convertToViewportPoint(e, f);
      const [vx2] = viewport.convertToViewportPoint(e + it.width, f);
      items.push({ s: it.str, font: fname[it.fontName] || "", sz, x: vx, x2: Math.max(vx2, vx), y: vy });
    }
    if (!items.length) return [];

    // 本文の文字の大きさと、本文のフォント（数式とみなさない）
    const bySize = {};
    const byFont = {};
    for (const i of items) {
      const k = i.sz.toFixed(1);
      bySize[k] = (bySize[k] || 0) + i.s.length;
      byFont[i.font] = (byFont[i.font] || 0) + i.s.length;
    }
    const body = +Object.entries(bySize).sort((p, q) => q[1] - p[1])[0][0];
    const bodyFont = Object.entries(byFont).sort((p, q) => q[1] - p[1])[0][0];
    const isMathFont = (font) => font !== bodyFont && (MATH_FONT.test(font) || CM_ROMAN.test(font));

    // 行にまとめる（基線が近いもの。小さい添字は、上下にずれていても同じ行に入れる）
    const lines = [];
    let cur = null;
    for (const it of items) {
      const small = it.sz < body * 0.85;
      const near = cur && Math.abs(it.y - cur.y) < body * (small ? 0.8 : 0.45);
      const forward = cur && it.x > cur.x2 - (small ? body * 4 : body * 2);
      if (!(near && forward)) {
        cur = { y: it.y, x1: it.x, x2: it.x2, items: [] };
        lines.push(cur);
      }
      if (!small && cur.items.every((i) => i.small)) cur.y = it.y;
      cur.items.push({ ...it, small });
      cur.x1 = Math.min(cur.x1, it.x);
      cur.x2 = Math.max(cur.x2, it.x2);
    }

    const out = [];
    for (const L of lines) {
      const big = L.items.filter((i) => !i.small).map((i) => i.y).sort((p, q) => p - q);
      const base = big.length ? big[big.length >> 1] : L.y;
      let res = "";
      let inMath = false;
      let script = null;
      let hasMath = false;
      let bigOp = false; // Σ の上下の添字など、行に収まらない式の印
      let prev = null;
      const close = () => {
        if (script) {
          res += `${script.k}{${script.t.trim()}}`;
          script = null;
        }
      };
      L.items.forEach((it, idx) => {
        const next = L.items[idx + 1];
        let math = isMathFont(it.font) && /\S/.test(it.s);
        // 本文フォントの = ( ) , や数字が式の途中にあるとき（本文も Computer Modern の論文）
        if (!math && inMath && /^[\s=+<>()[\]|/0-9−-]+$/.test(it.s) && next && isMathFont(next.font)) math = true;
        if (/^CMEX|Extension|txex|pxex/i.test(it.font)) bigOp = true;
        const gap = prev ? it.x - prev.x2 : 0;
        if (math || (it.small && inMath)) {
          if (!inMath) {
            if (res && !/\s$/.test(res)) res += " ";
            res += "$";
            inMath = true;
            hasMath = true;
          }
          if (it.small) {
            const k = base - it.y > body * 0.12 ? "^" : "_";
            const t = conv(it.s, it.font).replace(/^\s+/, "");
            if (script && script.k === k) script.t += t;
            else {
              close();
              script = { k, t };
            }
          } else {
            close();
            res += conv(it.s, it.font);
          }
        } else {
          close();
          if (inMath) {
            res = res.replace(/\s+$/, "") + "$";
            inMath = false;
            if (!/^[\s,.;:)]/.test(it.s)) res += " ";
          } else if (gap > body * 0.2 && res && !/\s$/.test(res) && !/^\s/.test(it.s)) res += " ";
          res += it.s.replace(/\$/g, "＄");
        }
        prev = it;
      });
      close();
      if (inMath) res = res.replace(/\s+$/, "") + "$";
      res = fixAccents(res).replace(/\$\s*\$/g, "").replace(/ {2,}/g, " ").trim();
      if (!res) continue;
      out.push({
        tex: res,
        math: hasMath,
        bigOp,
        fy: base / viewport.height,
        fx1: L.x1 / viewport.width,
        fx2: L.x2 / viewport.width,
      });
    }
    return out;
  }

  document.addEventListener("plamo-math-req", async (ev) => {
    let page = 0;
    try {
      page = JSON.parse(ev.detail).page;
      const lines = await pageLines(page);
      document.dispatchEvent(new CustomEvent("plamo-math-res", { detail: JSON.stringify({ page, lines }) }));
    } catch (e) {
      document.dispatchEvent(new CustomEvent("plamo-math-res", { detail: JSON.stringify({ page, lines: null, error: String(e) }) }));
    }
  });
})();
