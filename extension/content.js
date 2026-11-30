// Paperpile の PDF ビューア（PDF.js の .textLayer）から
// 段落とその位置を取り出してパネルへ送る。選択した文章はパネルの対訳でハイライトする。

(() => {
  // 拡張機能を再読み込みすると、開いていたタブに残った古いこのスクリプトは拡張から切り離される
  // （"Extension context invalidated"）。そうなったら、エラーを出さずに自分を止める
  const life = new AbortController();
  const on = (target, type, fn, opts = {}) => target.addEventListener(type, fn, { ...opts, signal: life.signal });
  let observer = null;
  function teardown() {
    life.abort();
    observer?.disconnect();
  }
  function send(msg) {
    try {
      if (!chrome.runtime?.id) return teardown();
      chrome.runtime.sendMessage(msg).catch((e) => {
        if (String(e?.message || e).includes("context invalidated")) teardown();
      });
    } catch {
      teardown();
    }
  }

  // PDF の改行をつなぎ、行末のハイフネーションを戻す
  function cleanText(raw) {
    const lines = raw
      .replace(/­/g, "")
      .split(/\r?\n+/)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    let out = "";
    for (const line of lines) {
      if (!out) {
        out = line;
      } else if (/[a-z]-$/.test(out) && /^[a-z]/.test(line)) {
        out = out.slice(0, -1) + line; // gener- / ality → generality
      } else if (/[぀-ヿ一-鿿]$/.test(out) && /^[぀-ヿ一-鿿]/.test(line)) {
        out += line; // 日本語は空白なしでつなぐ
      } else {
        out += " " + line;
      }
    }
    return out.trim();
  }

  function textLayerOf(node) {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return el ? el.closest(".textLayer") : null;
  }

  function spanOf(node) {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return el ? el.closest(".textLayer > span, .textLayer span") : null;
  }

  // arXiv の縦書き透かしなど、回転した文字列
  function isRotated(el) {
    const t = getComputedStyle(el).transform;
    const m = t && t.match(/^matrix\(([^)]+)\)/);
    if (!m) return false;
    const [, b] = m[1].split(",").map(Number);
    return Math.abs(b) > 0.01;
  }

  function paperTitle() {
    // 1ページ目で一番大きい文字の行を論文タイトルとみなす。見つからなければタブのタイトル
    const first = document.querySelector('.page[data-page-number="1"] .textLayer');
    if (first) {
      let best = null;
      for (const s of first.querySelectorAll("span")) {
        if (s.querySelector("span") || isRotated(s)) continue;
        const size = parseFloat(getComputedStyle(s).fontSize) || 0;
        const t = s.textContent.trim();
        if (t.length < 3) continue;
        if (!best || size > best.size + 0.5) best = { size, parts: [t] };
        else if (Math.abs(size - best.size) <= 0.5 && best.parts.join(" ").length < 200) best.parts.push(t);
      }
      if (best) return cleanText(best.parts.join("\n"));
    }
    return document.title;
  }

  // PDF.js のテキスト層は行末に改行を持たないので、toString() だと
  // "discrete" + "set" → "discreteset" のようにつながる。span の位置から改行・空白を補って組み立てる
  function selectedText(range) {
    const root =
      range.commonAncestorContainer.nodeType === 1
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement;
    const scope = root.closest(".textLayer") || root;
    const spans = [...scope.querySelectorAll(".textLayer span")].filter(
      (s) => !s.querySelector("span") && range.intersectsNode(s) && !isRotated(s)
    );
    if (!spans.length) {
      const own = spanOf(range.startContainer);
      if (own) spans.push(own);
    }
    let out = "";
    let prev = null;
    for (const s of spans) {
      let t = s.textContent;
      if (s.contains(range.endContainer)) t = t.slice(0, range.endOffset);
      if (s.contains(range.startContainer)) t = t.slice(range.startOffset);
      const r = s.getBoundingClientRect();
      if (prev) {
        const sameLine = Math.abs(r.top - prev.top) < prev.height * 0.6 && r.left >= prev.left - 2;
        if (!sameLine) out += "\n";
        else if (r.left - prev.right > r.height * 0.12) out += " ";
      }
      out += t;
      prev = r;
    }
    return out;
  }

  // ---- 選択 → 対訳側でハイライト ----
  // 選択範囲が重なる段落と、その段落内での文字位置をパネルへ送る

  let lastSig = "";
  let timer = null;

  function rectsOverlap(a, b) {
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  }

  function highlightItems(range) {
    const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (!rects.length) return [];
    const selText = cleanText(selectedText(range));
    const items = [];
    for (const pageEl of document.querySelectorAll(".page[data-page-number]")) {
      const pr = pageEl.getBoundingClientRect();
      if (!rects.some((r) => r.bottom > pr.top && r.top < pr.bottom)) continue;
      for (const q of parasFor(pageEl) || []) {
        const box = {
          left: pr.left + q.fl * pr.width,
          right: pr.left + q.fr * pr.width,
          top: pr.top + q.ft * pr.height,
          bottom: pr.top + q.fb * pr.height,
        };
        if (!rects.some((r) => rectsOverlap(r, box))) continue;
        // 段落内の位置（見つからなければ段落全体）
        let start = null;
        let end = null;
        if (selText) {
          const i = q.text.indexOf(selText);
          if (i >= 0) {
            start = i;
            end = i + selText.length;
          } else {
            // 選択が段落をまたぐ: 段落の頭 or 末尾だけが重なっている
            const head = selText.slice(0, 40);
            const tail = selText.slice(-40);
            const hi = q.text.indexOf(head);
            const ti = q.text.indexOf(tail);
            if (hi >= 0) { start = hi; end = q.text.length; }
            else if (ti >= 0) { start = 0; end = ti + tail.length; }
          }
        }
        items.push({ id: q.id, start, end });
      }
    }
    return items;
  }

  function sendHighlight(items) {
    const sig = JSON.stringify(items);
    if (sig === lastSig) return;
    lastSig = sig;
    send({ type: "highlight", items });
  }

  // mouseup は Paperpile のビューアが自分で処理して止めることがあるので使わない。
  // selectionchange はページ側の処理に関係なく、選択が変わるたびに必ず届く
  function onSelectionChange() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return sendHighlight([]);
      const range = sel.getRangeAt(0);
      // PDF 本文以外（検索欄など）の選択では、前のハイライトを残さず消す
      if (!textLayerOf(range.startContainer) && !textLayerOf(range.endContainer)) return sendHighlight([]);
      sendHighlight(highlightItems(range));
    }, 180);
  }

  on(document, "selectionchange", onSelectionChange);

  // ---- パネルの訳にマウスを乗せたら、PDF 側の段落を枠で示す ----
  let outlineEl = null;
  function showOutline(id) {
    outlineEl?.remove();
    outlineEl = null;
    if (!id) return;
    const pageNo = id.split(":")[0];
    const pageEl = document.querySelector('.page[data-page-number="' + pageNo + '"]');
    const q = pageEl && (parasFor(pageEl) || []).find((x) => x.id === id);
    if (!q) return;
    outlineEl = document.createElement("div");
    Object.assign(outlineEl.style, {
      position: "absolute",
      left: (q.fl * 100 - 0.6) + "%",
      width: ((q.fr - q.fl) * 100 + 1.2) + "%",
      top: (q.ft * 100 - 0.3) + "%",
      height: ((q.fb - q.ft) * 100 + 0.6) + "%",
      border: "2px solid rgba(47,111,235,.7)",
      background: "rgba(47,111,235,.06)",
      borderRadius: "4px",
      pointerEvents: "none",
      zIndex: "10",
    });
    pageEl.append(outlineEl);
  }

  // ---- ページ内の段落と位置 ----
  // 段落の位置はページに対する割合で持つ。拡大縮小しても抽出し直さずに済む

  function median(arr) {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }

  // 翻訳する価値の低い段落（参考文献の項目、数式だけの行など）
  function skippable(text) {
    if (/^\[\d+\]\s/.test(text)) return true; // [12] Author, ...
    if (/^(https?:\/\/|arXiv:)\S+$/.test(text)) return true;
    const letters = (text.match(/[A-Za-z぀-ヿ一-鿿]/g) || []).length;
    return letters < 3 || letters / text.length < 0.45;
  }

  // 著者の所属・連絡先・研究助成の注記（1 ページ目の脚注や著者欄など）。訳しても読む価値が低い
  const NOTE = new RegExp(
    [
      String.raw`[\w}]@[\w-]+(\.[\w-]+)+`, // メールアドレス（{a,b}@example.com の形も）
      String.raw`^\{[\w.-]+(,\s*[\w.-]+)+,?$`, // {alice,bob, … （中括弧でまとめたメールアドレスの前半）
      String.raw`\b(supported|funded|sponsored)\s+(in\s+part\s+)?by\b.{0,120}?\b(NSF|DARPA|ONR|NIH|ERC|JSPS|JST|NSERC|DFG|NEDO|AMED|KAKENHI|National Science Foundation|Office of Naval Research|Research Council|Ministry of|fellowships?)\b`,
      String.raw`\b(grant|contract|award)\s+(no\.?\s*|number\s*|#\s*)?[A-Z0-9-]*\d`, // Grant No. IIS-1849343
      String.raw`\b(is|are)\s+(both\s+|all\s+)?(with|affiliated\s+with)\s+(the\s+)?.{0,80}?\b(Universit|Institut|Laborator|Department|School\s+of|College|Inc\.|Corporation)`,
      String.raw`^(Manuscript received|Digital Object Identifier|Color versions of one or more)`,
    ].join("|"),
    "i"
  );

  /**
   * 所属・連絡先・助成の注記を訳さない段落にする。
   * 中括弧でまとめたメールアドレスなどは行が細切れになり、"afern" や "}@example.edu." だけの段落が残るので、
   * 注記が本文より小さい文字なら、すぐ上下に同じ大きさの文字で続く段落もまとめて外す
   */
  function skipNotes(paras, bodyF) {
    paras.forEach((q, i) => {
      if (!NOTE.test(q.text)) return;
      q.skip = true;
      if (q.fh > bodyF * 0.95) return;
      for (const step of [-1, 1]) {
        for (let j = i + step; paras[j]; j += step) {
          const r = paras[j];
          const prev = paras[j - step];
          const gap = step > 0 ? r.ft - prev.fb : prev.ft - r.fb;
          // 脚注と本文の文字の大きさは 1 割ほどしか違わないことがある（8pt と 10pt でも、行の箱の高さでは 12.7 と 14）。
          // 本文の大きさの段落まで外さないよう、本文より小さい文字だけを対象にする
          const small = r.fh <= bodyF * 0.95 && Math.abs(r.fh - q.fh) <= q.fh * 0.05;
          if (!small || gap > q.fh * 1.5 || gap < -q.fh * 0.5) break;
          r.skip = true;
        }
      }
    });
  }

  // 人名の並び（"Alice Smith1, Bob Lee2 and Carol Wu*" など）。大文字で始まる語がほとんど
  function looksLikeNames(text) {
    if (text.length > 400) return false;
    const words = text.replace(/[\d*†‡§¶∗⋆,;]/g, " ").split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    const nameish = words.filter((w) => /^\p{Lu}/u.test(w) || /^(and|&|de|van|von|der|den|da|di|du|la|le)$/i.test(w));
    return nameish.length / words.length >= 0.85;
  }

  /**
   * 1 ページ目のタイトルの下にある著者名・所属は、訳さずに原文のまま出す（raw）。
   * アブストラクトがあれば、タイトルとアブストラクトの間（キャプションは除く）をすべて外す。
   * 見つからなければ、タイトルのすぐ後に続く人名の並びだけを外す
   */
  function markAuthors(paras) {
    const top = paras.filter((q) => q.ft < 0.4);
    if (!top.length) return;
    const title = top.reduce((a, b) => (b.fh > a.fh ? b : a));
    const abs = paras.find((q) => /^abstract\b/i.test(q.text));
    if (abs) {
      for (const q of paras) {
        // 所属欄のメールアドレスは注記として外れているが、著者情報の一部なので原文のまま出す
        if (q !== title && q.ft > title.ft && q.fb <= abs.ft + 0.005 && !CAPTION.test(q.text)) {
          q.raw = true;
          q.skip = false;
        }
      }
    } else {
      for (let j = paras.indexOf(title) + 1; paras[j] && looksLikeNames(paras[j].text); j++) paras[j].raw = true;
    }
  }

  function extractParagraphs(pageEl) {
    const layer = pageEl.querySelector(".textLayer");
    if (!layer) return [];
    const pr = pageEl.getBoundingClientRect();
    if (!pr.height) return [];
    const spans = [...layer.querySelectorAll("span")].filter(
      (s) => !s.querySelector("span") && s.textContent.trim() && !isRotated(s)
    );
    // 行にまとめる（DOM 順 = PDF の読み順）
    const lines = [];
    for (const s of spans) {
      const r = s.getBoundingClientRect();
      if (r.height === 0) continue;
      const cur = lines[lines.length - 1];
      if (cur && Math.abs(r.top - cur.top) < cur.h * 0.6 && r.left >= cur.left - 2) {
        // span の間に隙間があれば空白を補う（"Abstract:" + "Legged" など）
        const last = cur.parts[cur.parts.length - 1];
        if (r.left - cur.right > r.height * 0.12 && !/\s$/.test(last) && !/^\s/.test(s.textContent)) {
          cur.parts.push(" ");
        }
        cur.parts.push(s.textContent);
        cur.right = Math.max(cur.right, r.right);
        cur.bottom = Math.max(cur.bottom, r.bottom);
      } else {
        lines.push({ top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height, parts: [s.textContent] });
      }
    }
    if (!lines.length) return [];
    const gaps = [];
    for (let i = 1; i < lines.length; i++) {
      const g = lines[i].top - lines[i - 1].top;
      if (g > 0) gaps.push(g);
    }
    const lineGap = median(gaps) || lines[0].h * 1.2;
    const width = median(lines.map((l) => l.right - l.left));
    const bodyH = median(lines.map((l) => l.h));
    const page = Number(pageEl.dataset.pageNumber);

    const paras = [];
    let cur = [];
    const flush = () => {
      if (!cur.length) return;
      const text = cleanText(cur.map((l) => l.parts.join("")).join("\n"));
      if (text.replace(/[\d\s.]/g, "").length >= 3) {
        const first = cur[0];
        paras.push({
          id: page + ":" + paras.length,
          page,
          text,
          skip: skippable(text),
          ft: (first.top - pr.top) / pr.height,
          fb: (Math.max(...cur.map((l) => l.bottom)) - pr.top) / pr.height,
          fl: (Math.min(...cur.map((l) => l.left)) - pr.left) / pr.width,
          fr: (Math.max(...cur.map((l) => l.right)) - pr.left) / pr.width,
          fh: median(cur.map((l) => l.h)) / pr.height, // 文字の高さ
        });
      }
      cur = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const prev = lines[i - 1];
      if (prev) {
        const gap = l.top - prev.top;
        const columnJump = gap < -lineGap; // 次の段へ移った
        // 大きい文字（タイトルなど）は行間も広いので、文字の高さも基準にする
        // 段落間の空きが行間の 1.4 倍ほどしかない論文もあるので、1.3 倍を区切りにする
        // （タイトルなど本文より大きい文字の行だけは、文字の高さを基準にする）
        const bigGap = prev.h > bodyH * 1.15 ? gap > Math.max(lineGap * 1.6, prev.h * 1.9) : gap > lineGap * 1.3;
        const sizeChange = Math.abs(l.h - prev.h) > prev.h * 0.25;
        const prevText = prev.parts.join("").trim();
        const shortEnd = /[.:?!)]$/.test(prevText) && prev.right - prev.left < width * 0.8;
        // "1 Introduction" / "3.2 Method" のような節見出し
        const heading = /^(\d+(\.\d+)*|[A-Z](\.\d+)*)\.?\s+\S/.test(prevText) && prev.right - prev.left < width * 0.6;
        // 段をまたぐときは、文の途中でも区切る（訳の表示位置を段の先頭に合わせるため）
        if (columnJump || bigGap || sizeChange || shortEnd || heading) flush();
      }
      cur.push(l);
    }
    flush();
    skipNotes(paras, bodyH / pr.height);
    if (page === 1) markAuthors(paras);
    return paras;
  }

  // ---- 数式：ページ側の pagemath.js が PDF.js の文字データから TeX に直した行を受け取る ----
  const mathLines = new Map(); // ページ番号 → 行の配列 | { wait } | { fail, at }
  let mathDoc = location.search;
  function requestMath(page) {
    if (mathDoc !== location.search) {
      mathDoc = location.search;
      mathLines.clear();
    }
    const st = mathLines.get(page);
    if (Array.isArray(st) || st?.wait || (st?.fail && Date.now() - st.at < 3000)) return;
    mathLines.set(page, { wait: true });
    document.dispatchEvent(new CustomEvent("plamo-math-req", { detail: JSON.stringify({ page }) }));
  }
  on(document, "plamo-math-res", (ev) => {
    let r;
    try {
      r = JSON.parse(ev.detail);
    } catch {
      return;
    }
    // PDF の読み込み前などで取れなければ、少し待ってから取り直す
    mathLines.set(r.page, Array.isArray(r.lines) ? r.lines : { fail: true, at: Date.now() });
    relayout();
  });

  // 段落の範囲にある行の TeX をつなぎ、数式を含む段落だけ tex を付ける。
  // 数式だけの 1 行（式 (1) など）は eq として、訳さずに数式のまま出す
  function attachTex(q) {
    const lines = mathLines.get(q.page);
    if (!Array.isArray(lines) || q.texOf === lines) return;
    q.texOf = lines;
    q.tex = undefined;
    q.eq = false;
    const mine = lines.filter((l) => {
      const cx = (l.fx1 + l.fx2) / 2;
      return l.fy >= q.ft - 0.004 && l.fy <= q.fb + 0.012 && cx >= q.fl - 0.01 && cx <= q.fr + 0.01;
    });
    if (!mine.some((l) => l.math)) return;
    const tex = cleanText(mine.map((l) => l.tex).join("\n"));
    // 別の行を拾っていないか、文字数で確かめる
    const bare = (t) => t.replace(/\\[A-Za-z]+|[\s${}^_\\]/g, "").length;
    const a = bare(tex);
    const b = q.text.replace(/\s/g, "").length;
    if (a < b * 0.7 || a > b * 1.4) return;
    q.tex = tex;
    const rest = tex.replace(/\$[^$]*\$/g, "").replace(/\(\d+[a-z]?\)|[\s,.;:]/g, "");
    q.eq = !rest && mine.length === 1 && !mine[0].bigOp;
  }

  // ページ番号 → { n: span 数, paras }。PDF.js がテキスト層を描き直したら取り直す
  const pageCache = new Map();
  function parasFor(pageEl) {
    const layer = pageEl.querySelector(".textLayer");
    const n = layer ? layer.querySelectorAll("span").length : 0;
    if (!n) return pageCache.get(pageEl.dataset.pageNumber)?.paras || null;
    const hit = pageCache.get(pageEl.dataset.pageNumber);
    if (hit && hit.n === n) return hit.paras;
    const paras = extractParagraphs(pageEl);
    pageCache.set(pageEl.dataset.pageNumber, { n, paras });
    return paras;
  }

  // ---- ページ・段をまたぐ段落をつなぐ ----
  const CAPTION = /^(Figure|Fig\.|Table|Tab\.|Algorithm|Listing)\s*[A-Z]?\d+|^[図表]\s*\d+/;
  const TERMINAL = /[.!?:。！？]["')\]」』）]*$/;
  // ページ上端・下端の柱やページ番号、図表のキャプションは本文の流れに入れない
  const isBody = (q) => !q.skip && !q.raw && q.ft > 0.06 && q.fb < 0.93 && !CAPTION.test(q.text);

  /**
   * 読む順に並んだ段落のうち、文の途中で切れているもの（末尾が . などで終わらない）と、
   * 次の本文の段落（キャプションや柱は飛ばす）が小文字で始まるものをつなぐ。
   * 各段落に ttext（つないだ全文）・part（何番目の切れ端か）・head（先頭の段落 id）・off（全文中の位置）を付ける
   */
  function linkParagraphs(all) {
    const done = new Set();
    for (let i = 0; i < all.length; i++) {
      if (done.has(i)) continue;
      done.add(i);
      const head = all[i];
      let text = head.text;
      let tex = head.tex || head.text;
      Object.assign(head, { ttext: text, part: 0, head: head.id, off: 0 });
      const members = [head];
      let cur = i;
      while (isBody(all[cur]) && !TERMINAL.test(all[cur].text)) {
        let j = cur + 1;
        while (j < all.length && !isBody(all[j])) j++;
        if (j >= all.length || done.has(j)) break;
        const next = all[j];
        const hyphen = /[a-z]-$/.test(text) && /^[a-z]/.test(next.text);
        if (!hyphen && !/^[a-z(,;]/.test(next.text)) break;
        const off = hyphen ? text.length - 1 : text.length + 1;
        text = hyphen ? text.slice(0, -1) + next.text : text + " " + next.text;
        tex = hyphen ? tex.replace(/-$/, "") + (next.tex || next.text) : tex + " " + (next.tex || next.text);
        Object.assign(next, { part: members.length, head: head.id, off });
        members.push(next);
        done.add(j);
        cur = j;
      }
      const anyTex = members.some((m) => m.tex);
      for (const m of members) {
        m.ttext = text;
        if (anyTex && members.length > 1) m.ttex = tex;
      }
    }
  }

  // 画面の上下に余裕を持たせた範囲の段落と、その表示位置。
  // つながる段落を探すため、前後 1 ページ分も含めて読む順に並べてからつなぐ
  function layout() {
    const vh = window.innerHeight;
    const pages = [...document.querySelectorAll(".page[data-page-number]")];
    const near = [];
    pages.forEach((p, i) => {
      const r = p.getBoundingClientRect();
      if (r.bottom >= -vh && r.top <= vh * 2) near.push(i);
    });
    const base = { type: "layout", vh, dpr: window.devicePixelRatio, title: cachedTitle(), doc: location.search };
    if (!near.length) return { ...base, paras: [] };
    const lo = Math.max(0, near[0] - 1);
    const hi = Math.min(pages.length - 1, near[near.length - 1] + 1);
    const all = [];
    for (let i = lo; i <= hi; i++) {
      const r = pages[i].getBoundingClientRect();
      const paras = parasFor(pages[i]) || [];
      if (paras.length) requestMath(Number(pages[i].dataset.pageNumber));
      for (const q of paras) {
        attachTex(q);
        all.push({
          id: q.id, page: q.page, text: q.text, tex: q.tex, eq: q.eq || undefined,
          raw: q.raw || undefined, skip: q.skip && !q.eq, left: q.fl, ft: q.ft, fb: q.fb,
          top: r.top + q.ft * r.height, bottom: r.top + q.fb * r.height,
        });
      }
    }
    linkParagraphs(all);
    const paras = all
      .filter((x) => x.bottom >= -vh && x.top <= vh * 2)
      .map(({ ft, fb, ...x }) => x);
    last = { ref: pages[lo], top: pages[lo].getBoundingClientRect().top, vh, doc: location.search };
    dirty = false;
    return { ...base, paras };
  }

  // スクロールしただけなら段落の中身は変わらない。毎回すべての段落を送ると
  // パネル側の処理が追いつかずに溜まり、訳が数秒遅れて付いてくる。
  // そこで前回の layout からのずれ（dy）だけを送る。
  // layout は画面の上下 1 画面ぶんまで段落を含むので、ずれが画面の 4 割までなら足りる
  let last = null; // 前回の layout の基準: { ref: 先頭ページ, top, vh, doc }
  let dirty = true; // ページの描画・拡大縮小・数式の到着などで、段落を取り直す必要がある
  function scrollOnly() {
    if (dirty || !last || !last.ref.isConnected) return null;
    if (window.innerHeight !== last.vh || location.search !== last.doc) return null;
    const dy = last.ref.getBoundingClientRect().top - last.top;
    if (Math.abs(dy) > last.vh * 0.4) return null;
    return { type: "scroll", dy, doc: last.doc };
  }

  // タイトル探しは重いので、1ページ目が描画されて見つかったら覚えておく
  let titleMemo = null;
  function cachedTitle() {
    if (titleMemo) return titleMemo;
    const t = paperTitle();
    if (document.querySelector('.page[data-page-number="1"] .textLayer span')) titleMemo = t;
    return t;
  }

  let rafPending = false;
  function scheduleLayout() {
    if (rafPending || document.visibilityState !== "visible") return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      if (!life.signal.aborted) send(scrollOnly() || layout());
    });
  }
  const relayout = () => {
    dirty = true;
    scheduleLayout();
  };

  // PDF.js はウインドウではなく #viewerContainer がスクロールするので、キャプチャで拾う
  on(document, "scroll", scheduleLayout, { capture: true, passive: true });
  on(window, "resize", relayout);
  on(document, "visibilitychange", relayout);
  // ページの描画（テキスト層の追加）や拡大縮小に追従する
  let moTimer = null;
  // PDF のページの中か、ページそのものが変わったときだけ段落を取り直す（ツールバーなどの変化は無視）
  const touchesPage = (n) => n.nodeType === 1 && (n.matches(".page, .textLayer") || !!n.querySelector(".page"));
  observer = new MutationObserver((recs) => {
    const hit = recs.some(
      (r) => r.target.closest?.(".page") || [...r.addedNodes].some(touchesPage) || [...r.removedNodes].some(touchesPage)
    );
    if (!hit) return;
    dirty = true;
    clearTimeout(moTimer);
    moTimer = setTimeout(scheduleLayout, 120);
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "data-loaded"] });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "getLayout") sendResponse(layout());
    if (msg.type === "outline") showOutline(msg.id);
  });
})();
