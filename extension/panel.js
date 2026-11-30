import { buildPrompt, detectTarget, parseGlossary, ping, translate } from "./plamo.js";

const DEFAULTS = {
  server: "http://127.0.0.1:47820",
  model: "plamo-3-translate",
  target: "auto",
  form: "",
  parallelAuto: true,
  useContext: true,
  glossary: "",
  mode: "parallel",
  autoServer: true,
  idleMinutes: 30,
};
let S = { ...DEFAULTS };

const $ = (id) => document.getElementById(id);
const list = $("list");
const tpl = $("cardTpl");

// ======================================================================
// 設定
// ======================================================================

const FIELDS = ["server", "model", "target", "form", "glossary", "idleMinutes"];
const CHECKS = ["parallelAuto", "useContext", "autoServer"];

async function loadSettings() {
  S = { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
  // 以前の既定のポート（8000）から移す
  if (S.server === "http://127.0.0.1:8000") {
    S.server = DEFAULTS.server;
    chrome.storage.local.set({ server: S.server });
  }
  for (const k of FIELDS) $(k).value = S[k];
  for (const k of CHECKS) $(k).checked = S[k];
}

function bindSettings() {
  for (const k of FIELDS) $(k).addEventListener("change", () => save(k, $(k).value.trim() || DEFAULTS[k]));
  for (const k of CHECKS) $(k).addEventListener("change", (e) => save(k, e.target.checked));
  $("settingsBtn").addEventListener("click", () => ($("settings").hidden = !$("settings").hidden));
  $("clearCache").addEventListener("click", async () => {
    const all = await chrome.storage.local.get(null);
    await chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith("tr:")));
    mem.clear();
    renderParallel();
    pumpParallel();
  });
}

function save(k, v) {
  S[k] = v;
  chrome.storage.local.set({ [k]: v });
  if (k === "server" || k === "model") checkServer();
  // 訳先・文体・用語集が変わると対訳のキーも変わるので、描き直して訳し直す
  renderParallel();
  pumpParallel();
}

// ======================================================================
// サーバー状態
// ======================================================================

let serverOk = false;
let starting = null; // 起動を待っている間の { since }
let pollTimer = null;

async function checkServer() {
  try {
    const models = await ping(S.server);
    $("dot").className = "dot ok";
    $("statusText").textContent = `${models[0] || S.model} @ ${S.server.replace(/^https?:\/\//, "")}`;
    const was = serverOk;
    serverOk = true;
    starting = null;
    if (!was) pumpParallel(); // 起動を待っていた段落を訳し始める
    return true;
  } catch {
    serverOk = false;
    if (S.autoServer && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(S.server)) return startServer();
    $("dot").className = "dot ng";
    $("statusText").textContent = `サーバーに接続できません (${S.server})`;
    return false;
  }
}

// サーバーが止まっていれば、拡張のホスト経由で起動し、つながるまで待つ
async function startServer() {
  $("dot").className = "dot";
  if (starting && Date.now() - starting.since > 5 * 60 * 1000) {
    starting = null;
    $("dot").className = "dot ng";
    $("statusText").textContent = "サーバーが起動しませんでした（.run/server.log を確認してください）";
    return false;
  }
  if (!starting) {
    starting = { since: Date.now() };
    $("statusText").textContent = "サーバーを起動しています…";
    const res = await chrome.runtime.sendMessage({ type: "server", cmd: "start", server: S.server }).catch((e) => ({ ok: false, error: String(e) }));
    if (!res?.ok) {
      starting = null;
      $("dot").className = "dot ng";
      $("statusText").textContent = res?.noHost
        ? "サーバーに接続できません（install-native-host.sh を実行すると自動で起動できます）"
        : `サーバーを起動できません: ${res?.error || "不明なエラー"}`;
      return false;
    }
  }
  const sec = Math.round((Date.now() - starting.since) / 1000);
  $("statusText").textContent = `サーバーを起動しています… ${sec} 秒（モデルの読み込みに十数秒かかります）`;
  clearTimeout(pollTimer);
  pollTimer = setTimeout(checkServer, 2000);
  return false;
}

// 翻訳した時刻を残す（しばらく使わなければ background がサーバーを止める）
let lastUseSaved = 0;
function markUse() {
  const now = Date.now();
  if (now - lastUseSaved < 60 * 1000) return;
  lastUseSaved = now;
  chrome.storage.local.set({ lastUse: now });
}

// ======================================================================
// 表示の切り替え
// ======================================================================

function setMode(mode) {
  S.mode = mode;
  chrome.storage.local.set({ mode });
  $("parallel").hidden = mode !== "parallel";
  $("history").hidden = mode !== "history";
  $("modeParallel").setAttribute("aria-selected", String(mode === "parallel"));
  $("modeHistory").setAttribute("aria-selected", String(mode === "history"));
  if (mode === "parallel") requestLayout();
}

function syncHeaderHeight() {
  document.documentElement.style.setProperty("--head-h", `${document.querySelector("header").offsetHeight}px`);
}

// ======================================================================
// 対訳表示
// ======================================================================

// 訳のキャッシュ。キーは原文＋訳先＋文体＋用語集のハッシュ
// 値: { status: "load" | "run" | "done" | "err", text }
const mem = new Map();
let layoutMsg = null;
let highlights = new Map(); // 段落 id → { start, end }（PDF で選んだ範囲）
let activeTabId = null;
// 2 段組で「いま読んでいる段」。PDF で文字を選んだ段落の段にする。
// 選んだページの外では左段を読んでいるとみなす
let readCol = null; // { doc, page, right }

// 2 段組のページ（右半分から始まる長い本文の段落があるページ）。
// 1 段組の中央寄せの数式や短い行を右段と取り違えないよう、長さも見る
function twoColPages(paras) {
  const s = new Set();
  for (const p of paras) if (!p.skip && !p.eq && !p.raw && p.left > 0.45 && p.text.length > 80) s.add(p.page);
  return s;
}

function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + s.length.toString(36);
}

// ページ・段をまたいでつながった段落は、つないだ全文（ttext）で訳す
const fullText = (p) => p.ttext || p.text;
// 翻訳に渡す文：数式を TeX（$...$）に直した版があればそちら
const transText = (p) => p.ttex || p.tex || fullText(p);

/** 文中の $...$ を KaTeX で描いて el に足す（描けなければ文字のまま） */
function appendRich(el, text) {
  const parts = text.split(/(\$[^$\n]+\$)/);
  for (const part of parts) {
    if (!part) continue;
    const m = part.match(/^\$([^$]+)\$$/);
    if (m && window.katex) {
      const span = document.createElement("span");
      try {
        span.innerHTML = katex.renderToString(m[1], { throwOnError: true, output: "html" });
      } catch {
        span.textContent = part;
      }
      el.append(span);
    } else el.append(part);
  }
}

// スクロールのたびに全段落のキーを計算し直さないよう、設定ごとに覚えておく
let keyMemo = { sig: "", map: new Map() };
function keyOf(text) {
  const sig = [S.target, S.form, S.glossary].join("\u0001");
  if (keyMemo.sig !== sig || keyMemo.map.size > 5000) keyMemo = { sig, map: new Map() };
  let k = keyMemo.map.get(text);
  if (!k) {
    k = fnv([text, detectTarget(text, S.target), S.form, S.glossary].join("\u0001"));
    keyMemo.map.set(text, k);
  }
  return k;
}

// スクロールだけのときは、前の layout からのずれ（dy）だけが届く。段落の位置をずらして置き直す
let scrolledDy = 0;
let scrollTimer = null;
function onScroll(msg) {
  if (activeTabId !== null && msg.tabId !== activeTabId) return;
  // 先に届いた layout をまだ処理していなければ、ずれはその layout に対するもの
  if (pendingLayout) {
    const m = pendingLayout;
    pendingLayout = null;
    applyLayout(m);
  }
  if (!layoutMsg || msg.doc !== layoutMsg.doc) return;
  const d = msg.dy - scrolledDy;
  scrolledDy = msg.dy;
  for (const p of layoutMsg.paras) {
    p.top += d;
    p.bottom += d;
  }
  // スクロール中はカードのアニメーションを止める（毎フレーム動き直して、訳が遅れて付いてくる）
  $("stage").classList.add("scrolling");
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => $("stage").classList.remove("scrolling"), 200);
  if (S.mode !== "parallel") return;
  renderParallel();
  pumpParallel();
}

// layout は 1 フレームに 1 回だけ処理する。溜まった古い layout は捨てる
let pendingLayout = null;
function onLayout(msg) {
  if (activeTabId !== null && msg.tabId !== undefined && msg.tabId !== activeTabId) return;
  const first = !pendingLayout;
  pendingLayout = msg;
  if (first) requestAnimationFrame(() => {
    const m = pendingLayout;
    pendingLayout = null;
    if (m) applyLayout(m);
  });
}

function applyLayout(msg) {
  layoutMsg = msg;
  scrolledDy = 0;
  $("parallelHint").hidden = msg.paras.length > 0;
  if (S.mode !== "parallel") return;
  loadFromStorage(msg.paras);
  renderParallel();
  pumpParallel();
}

// 保存済みの訳を読み込む（論文を開き直したときにすぐ表示する）
async function loadFromStorage(paras) {
  const missing = [];
  for (const p of paras) {
    if (p.skip || p.eq || p.raw) continue;
    const k = keyOf(transText(p));
    if (!mem.has(k)) {
      mem.set(k, { status: "load", text: "" });
      missing.push(k);
    }
  }
  if (!missing.length) return;
  const got = await chrome.storage.local.get(missing.map((k) => "tr:" + k));
  for (const k of missing) {
    const hit = got["tr:" + k];
    if (hit) mem.set(k, { status: "done", text: hit });
    else if (mem.get(k)?.status === "load") mem.delete(k);
  }
  renderParallel();
  pumpParallel();
}

const cardEls = new Map(); // 段落 id → 要素
let renderQueued = false;

function renderParallel() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    drawParallel();
  });
}

function drawParallel() {
  const stage = $("stage");
  if (!layoutMsg || S.mode !== "parallel") return;
  const scale = (layoutMsg.dpr || 1) / window.devicePixelRatio;
  const headH = document.querySelector("header").offsetHeight;
  const vh = window.innerHeight;
  // サイドパネルは上に Chrome のタイトル行があるぶん、タブより中身の始まりが低い。
  // どちらもウインドウの下端までなので、高さの差がそのずれになる
  const shift = Math.max(0, (layoutMsg.vh || 0) * scale - vh);
  const Y = (v) => v * scale - shift;

  // 画面とその少し外の段落を、読む順（PDF の並び順）で置く
  const shown = layoutMsg.paras.filter(
    (p) => !p.skip && Y(p.bottom) > headH - vh * 0.5 && Y(p.top) < vh * 1.3
  );

  // つながった段落は、訳を文単位で切れ端ごとに分け、それぞれの切れ端の横に出す
  // ハイライトを、訳を表示しているカードの位置（つないだ全文の中の文字位置）に付け替える
  const byId = new Map(layoutMsg.paras.map((p) => [p.id, p]));
  const hmap = new Map();
  for (const [id, h] of highlights) {
    const p = byId.get(id);
    if (!p) continue;
    const off = p.off || 0;
    const cur = { start: h.start == null ? null : h.start + off, end: h.end == null ? null : h.end + off };
    const key = p.id;
    const prev = hmap.get(key);
    if (!prev) hmap.set(key, cur);
    else if (prev.start == null || cur.start == null) hmap.set(key, { start: null, end: null });
    else hmap.set(key, { start: Math.min(prev.start, cur.start), end: Math.max(prev.end, cur.end) });
  }

  const keep = new Set();
  const placed = [];
  for (const p of shown) {
    keep.add(p.id);
    let el = cardEls.get(p.id);
    if (!el) {
      el = document.createElement("div");
      el.className = "pcard";
      const id = p.id;
      el.addEventListener("mouseenter", () => sendOutline(id));
      el.addEventListener("mouseleave", () => sendOutline(null));
      stage.append(el);
      cardEls.set(p.id, el);
    }
    if (p.raw) {
      // 著者名・所属など：訳さずに原文のまま出す
      el.className = `pcard raw${p.left > 0.45 ? " col2" : ""}`;
      const sig = "raw\u0001" + p.text;
      if (el.dataset.sig !== sig) {
        el.dataset.sig = sig;
        el.textContent = p.text;
      }
      el.title = "";
      placed.push({ p, el, h: 0, want: Y(p.top) });
      continue;
    }
    if (p.eq) {
      // 数式だけの行：訳さずに数式を描く
      el.className = `pcard eq${p.left > 0.45 ? " col2" : ""}`;
      const sig = "eq\u0001" + p.tex;
      if (el.dataset.sig !== sig) {
        el.dataset.sig = sig;
        el.textContent = "";
        appendRich(el, p.tex);
      }
      el.title = p.text;
      placed.push({ p, el, h: 0, want: Y(p.top) });
      continue;
    }
    const src = fullText(p);
    const entry = mem.get(keyOf(transText(p)));
    const status = entry?.status || "wait";
    const joined = p.part !== undefined && p.ttext && p.ttext !== p.text;
    const text = status === "err" ? `訳せませんでした: ${entry.text}` : entry?.text || "";
    const hl = hmap.get(p.id);
    let marked = hl && status === "done" ? markSentences(src, text, hl) : null;
    let shownText = text;
    let note = null;
    if (joined) {
      if (status !== "done") {
        // 訳し終わるまでは、先頭の切れ端だけに途中経過を出す
        if (p.part > 0) note = "↑ 前から続く段落（訳しています…）";
      } else {
        const [t0, t1] = fragmentSlice(p, src, text);
        shownText = text.slice(t0, t1).trim();
        if (marked) marked = clipParts(marked, t0, t1);
        if (!shownText) note = p.part > 0 ? "↑ 前から続く段落（この部分の訳は上）" : "↓ 次へ続く段落（この部分の訳は下）";
      }
    }
    if (note) {
      el.className = `pcard cont${p.left > 0.45 ? " col2" : ""}`;
      if (el.dataset.sig !== note) {
        el.dataset.sig = note;
        el.textContent = note;
      }
      el.title = src;
      placed.push({ p, el, h: 0, want: Y(p.top) });
      continue;
    }
    el.className = `pcard ${status === "done" ? "" : status}${p.left > 0.45 ? " col2" : ""}${joined ? " joined" : ""}`;
    if (hl && !marked?.some((x) => x.on)) {
      // 文の対応が取れないとき（この切れ端に印が入らないときも）は段落ごと
      marked = null;
      el.classList.add("hl");
    }
    const sig = shownText + "\u0001" + JSON.stringify(marked);
    if (el.dataset.sig !== sig) {
      el.dataset.sig = sig;
      el.textContent = "";
      if (marked) {
        for (const part of marked) {
          if (part.on) {
            const m = document.createElement("mark");
            appendRich(m, part.text);
            el.append(m);
          } else appendRich(el, part.text);
        }
      } else appendRich(el, shownText);
    }
    el.title = src;
    placed.push({ p, el, h: 0, want: Y(p.top) });
  }

  // 訳文は原文より縦に長くなりがちなので、上から積むと下に行くほどずれる。
  // そこで「いま読んでいる段落」（選択中の段落、なければ画面の上から 3 割の位置にある段落）を
  // 原文とぴったり同じ高さに置き、その上下の訳は重ならないように押し広げる
  // パネルは 1 段なので、2 段組では訳を読む順（左段 → 右段）に積む。
  // そろえる段落は「読んでいる段」から選ぶ。左段を読んでいれば右段の訳は左段の訳の下に続き、
  // 右段を読んでいれば左段の訳は上へ押し出される
  // カードの高さは、中身を全部書き換えてからまとめて測る（1 枚ずつ測ると、そのたびに再レイアウトが走る）
  for (const x of placed) x.h = x.el.offsetHeight;
  if (placed.length) {
    const focusY = headH + (vh - headH) * 0.3;
    const twoCol = twoColPages(layoutMsg.paras);
    const sel = readCol && readCol.doc === layoutMsg.doc ? readCol : null;
    const onRight = (p) => twoCol.has(p.page) && p.left > 0.45;
    const reading = (p) => onRight(p) === (sel?.page === p.page && sel.right);
    let a = placed.findIndex((x) => hmap.has(x.p.id));
    let t = 0;
    if (a >= 0) {
      // 選んだ段落は、訳の先頭を原文の先頭にそろえる
      placed[a].y = placed[a].want;
    } else {
      // 読んでいる段のうち、画面の上から 3 割の位置（読んでいる位置）のすぐ上から始まる段落を選ぶ。
      // その位置が段落の何割目にあるかを見て、訳の同じ割合の位置をそこにそろえる。
      // スクロールに合わせて訳が連続的に動く
      for (let i = 0; i < placed.length; i++) {
        const x = placed[i];
        if (reading(x.p) && x.want <= focusY && (a < 0 || x.want >= placed[a].want)) a = i;
      }
      if (a < 0) {
        a = Math.max(0, placed.findIndex((x) => reading(x.p)));
        placed[a].y = placed[a].want;
      } else {
        const x = placed[a];
        const top = x.want;
        const bottom = Math.max(Y(x.p.bottom), top + 1);
        t = Math.min(1, Math.max(0, (focusY - top) / (bottom - top)));
        // 訳が原文より長いぶんだけ、読み進めるにつれて上へずらす。
        // 段落の先頭では訳の先頭が、末尾では訳の末尾が原文とそろう（短い訳は先頭にそろえたまま）
        x.y = top - Math.max(0, x.h - (bottom - top)) * t;
      }
    }
    const anchor = placed[a];
    for (let i = a + 1; i < placed.length; i++) {
      const prev = placed[i - 1];
      placed[i].y = Math.max(placed[i].want, prev.y + prev.h + 6);
    }
    for (let i = a - 1; i >= 0; i--) {
      const next = placed[i + 1];
      placed[i].y = Math.min(placed[i].want, next.y - placed[i].h - 6);
    }
    for (const x of placed) x.el.style.top = `${Math.round(x.y)}px`;
  }
  for (const [id, el] of cardEls) {
    if (!keep.has(id)) {
      el.remove();
      cardEls.delete(id);
    }
  }
}

// 画面に入っている段落 → その下 → その上 の順に、同時 2 件まで訳す
let parallelActive = 0;
const PARALLEL_MAX = 2;

function nextParagraph() {
  if (!layoutMsg) return null;
  const vh = layoutMsg.vh;
  const rank = (p) => (p.bottom > 0 && p.top < vh ? 0 : p.top >= vh ? 1 : 2);
  const cands = layoutMsg.paras
    .filter((p) => !p.skip && !p.eq && !p.raw && !mem.has(keyOf(transText(p))))
    .sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? b.top - a.top : a.top - b.top));
  return cands[0] || null;
}

function previousPair(p) {
  // 同じ論文で直前に並ぶ段落の訳を履歴として渡し、訳語をそろえる
  const paras = layoutMsg?.paras || [];
  const i = paras.findIndex((q) => q.id === p.id);
  for (let j = i - 1; j >= 0 && j >= i - 4; j--) {
    const q = paras[j];
    if (q.skip || q.eq || q.raw || q.head === p.head) continue; // 同じ段落の切れ端は飛ばす
    const e = mem.get(keyOf(transText(q)));
    if (e?.status === "done") return [{ source: transText(q), translation: e.text }];
  }
  return [];
}

function pumpParallel() {
  if (!S.parallelAuto || S.mode !== "parallel" || !serverOk) return;
  while (parallelActive < PARALLEL_MAX) {
    const p = nextParagraph();
    if (!p) return;
    const src = transText(p);
    const key = keyOf(src);
    const entry = { status: "run", text: "" };
    mem.set(key, entry);
    parallelActive++;
    const target = detectTarget(src, S.target);
    const prompt = buildPrompt({
      text: src,
      target,
      form: S.form,
      context: S.useContext && layoutMsg.title ? `論文: ${layoutMsg.title}` : "",
      glossary: parseGlossary(S.glossary),
      history: previousPair(p),
    });
    markUse();
    translate({
      server: S.server,
      model: S.model,
      prompt,
      maxTokens: Math.min(4096, Math.max(256, Math.ceil(src.length * 2))),
      onDelta: (s) => {
        entry.text = s;
        renderParallel();
      },
    })
      .then((out) => {
        entry.status = "done";
        entry.text = out;
        chrome.storage.local.set({ ["tr:" + key]: out });
      })
      .catch((e) => {
        entry.status = "err";
        entry.text = e.message;
        checkServer();
        // サーバーが落ちているときに延々と再試行しないよう、30 秒後に消して再挑戦できるようにする
        setTimeout(() => mem.get(key) === entry && mem.delete(key), 30000);
      })
      .finally(() => {
        parallelActive--;
        renderParallel();
        pumpParallel();
      });
  }
}

// ---------- 選択範囲のハイライト ----------

function onHighlight(msg) {
  if (activeTabId !== null && msg.tabId !== activeTabId) return;
  highlights = new Map(msg.items.map((i) => [i.id, i]));
  // 選択を消しても、読んでいる段は覚えておく。段をまたぐ選択では、選び終えた側の段にする
  const last = msg.items.length && layoutMsg?.paras.find((p) => p.id === msg.items[msg.items.length - 1].id);
  if (last) {
    const right = twoColPages(layoutMsg.paras).has(last.page) && last.left > 0.45;
    readCol = { doc: layoutMsg.doc, page: last.page, right };
  }
  for (const el of cardEls.values()) el.classList.remove("hl");
  renderParallel();
}

const ABBR = /(?:\b(?:e\.g|i\.e|et al|Fig|Figs|Eq|Eqs|Sec|Tab|vs|cf|resp|approx|No|Ref|Refs|Dr|Mr|Ms)\.|\b[A-Z]\.)$/;

/** 文に分ける。[{ text, start, end }] */
function sentences(text) {
  const out = [];
  if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(text) && (text.match(/[。！？]/g) || []).length) {
    const re = /[^。！？]*[。！？]+[」』）)]*|[^。！？]+$/g;
    let m;
    while ((m = re.exec(text))) if (m[0].trim()) out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
    return out;
  }
  let start = 0;
  const re = /[.!?]+["')\]]*\s+(?=[A-Z0-9("'\[])/g;
  let m;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].length;
    if (ABBR.test(text.slice(start, m.index + 1))) continue;
    out.push({ text: text.slice(start, end), start, end });
    start = end;
  }
  if (start < text.length) out.push({ text: text.slice(start), start, end: text.length });
  return out;
}

/**
 * 原文で選ばれた文に対応する訳文の文に印を付ける。
 * 原文と訳文の文の数が同じときだけ対応が取れるとみなす（違えば null を返し、段落ごと強調する）
 */
function markSentences(source, translation, { start, end }) {
  if (start === null || start === undefined) return null;
  const src = sentences(source);
  const dst = sentences(translation);
  if (!src.length || !dst.length) return null;
  const on = new Set();
  if (src.length === dst.length) {
    src.forEach((s, i) => {
      if (s.start < end && start < s.end) on.add(i);
    });
  } else {
    // 文の数が違う（訳で文が分かれた・まとまった）ときは、選択を原文の文単位に広げ、
    // 段落内で同じ相対位置にある訳文の文（中央がその範囲に入るもの）に印を付ける
    const hit = src.filter((s) => s.start < end && start < s.end);
    if (!hit.length) return null;
    const a = hit[0].start / source.length;
    const b = hit[hit.length - 1].end / source.length;
    dst.forEach((d, i) => {
      const mid = (d.start + d.end) / 2 / translation.length;
      if (a <= mid && mid < b) on.add(i);
    });
  }
  if (!on.size) return null;
  const parts = [];
  let pos = 0;
  dst.forEach((d, i) => {
    if (d.start > pos) parts.push({ text: translation.slice(pos, d.start), on: false });
    parts.push({ text: d.text, on: on.has(i) });
    pos = d.end;
  });
  if (pos < translation.length) parts.push({ text: translation.slice(pos), on: false });
  return parts;
}

/**
 * つながった段落の切れ端 p に対応する訳文の範囲 [t0, t1) を返す。
 * 原文の切れ目をまたぐ文は、文字の多い側の切れ端に入れる。
 * 原文と訳文の文の数が同じなら文の番号で、違えば段落内の相対位置に近い文の切れ目で分ける
 */
function fragmentSlice(p, full, translation) {
  const members = layoutMsg.paras.filter((q) => q.head === p.head && q.ttext === p.ttext);
  const next = members.find((q) => q.part === p.part + 1);
  const b0 = p.off || 0;
  let b1 = next ? next.off : b0 + p.text.length;
  if (!next && b1 >= full.length - 3) b1 = full.length;
  const S = sentences(full);
  const D = sentences(translation);
  const cutSrc = (b) => {
    if (b <= 0) return 0;
    if (b >= full.length) return full.length;
    const k = S.find((x) => x.start <= b && b < x.end);
    if (!k) return b;
    return b - k.start >= k.end - b ? k.end : k.start;
  };
  const cutDst = (c) => {
    if (c <= 0) return 0;
    if (c >= full.length) return translation.length;
    if (S.length === D.length) {
      const n = S.filter((x) => x.end <= c).length;
      return n === 0 ? 0 : D[n - 1].end;
    }
    const target = (c / full.length) * translation.length;
    let best = 0;
    for (const x of [0, ...D.map((d) => d.end)]) if (Math.abs(x - target) < Math.abs(best - target)) best = x;
    return best;
  };
  return [cutDst(cutSrc(b0)), cutDst(cutSrc(b1))];
}

/** markSentences の結果を訳文の範囲 [t0, t1) に切り詰める */
function clipParts(parts, t0, t1) {
  const out = [];
  let pos = 0;
  for (const x of parts) {
    const a = Math.max(pos, t0);
    const b = Math.min(pos + x.text.length, t1);
    if (a < b) out.push({ text: x.text.slice(a - pos, b - pos), on: x.on });
    pos += x.text.length;
  }
  if (out.length) {
    out[0].text = out[0].text.replace(/^\s+/, "");
    out[out.length - 1].text = out[out.length - 1].text.replace(/\s+$/, "");
  }
  return out;
}

function sendOutline(id) {
  if (activeTabId !== null) chrome.tabs.sendMessage(activeTabId, { type: "outline", id }).catch(() => {});
}

async function requestLayout() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab?.id ?? null;
    const res = tab && (await chrome.tabs.sendMessage(tab.id, { type: "getLayout" }));
    if (res) onLayout({ ...res, tabId: tab.id });
    else throw new Error("no layout");
  } catch {
    layoutMsg = null;
    for (const el of cardEls.values()) el.remove();
    cardEls.clear();
    $("parallelHint").hidden = false;
  }
}

// ======================================================================
// 選んだ文章の翻訳（履歴カード）
// ======================================================================

const queue = [];
let running = 0;
function enqueue(job, { front = false } = {}) {
  front ? queue.unshift(job) : queue.push(job);
  pump();
}
function pump() {
  while (running < 2 && queue.length) {
    const job = queue.shift();
    running++;
    job().finally(() => {
      running--;
      pump();
    });
  }
}

function makeCard({ text, where }) {
  const node = tpl.content.firstElementChild.cloneNode(true);
  node.querySelector(".src").textContent = text;
  node.querySelector(".where").textContent = where || "";
  node.querySelector(".src").addEventListener("click", (e) => e.currentTarget.classList.toggle("open"));
  return node;
}

function runCard(card, { text, context }) {
  const dst = card.querySelector(".dst");
  const time = card.querySelector(".time");
  let ctrl = null;
  const job = async () => {
    ctrl = new AbortController();
    card.classList.add("running");
    dst.className = "dst pending";
    dst.textContent = "";
    const t0 = performance.now();
    try {
      markUse();
      const out = await translate({
        server: S.server,
        model: S.model,
        prompt: buildPrompt({
          text,
          target: detectTarget(text, S.target),
          form: S.form,
          context: S.useContext ? context : "",
          glossary: parseGlossary(S.glossary),
        }),
        maxTokens: Math.min(4096, Math.max(256, Math.ceil(text.length * 2))),
        signal: ctrl.signal,
        onDelta: (s) => (dst.textContent = s),
      });
      dst.textContent = out;
      card.dataset.translation = out;
      dst.className = "dst";
      time.textContent = `${((performance.now() - t0) / 1000).toFixed(1)}秒`;
    } catch (e) {
      if (e.name === "AbortError") {
        dst.className = "dst";
        time.textContent = "停止";
      } else {
        dst.className = "dst error";
        dst.textContent = `翻訳できませんでした: ${e.message}\nサーバーが起動しているか確認してください。`;
        checkServer();
      }
    } finally {
      card.classList.remove("running");
    }
  };
  card.querySelector(".stop").onclick = () => ctrl?.abort();
  card.querySelector(".retry").onclick = () => enqueue(job, { front: true });
  card.querySelector(".copy").onclick = () => navigator.clipboard.writeText(card.dataset.translation || "");
  card.classList.add("running");
  enqueue(job, { front: true });
}

function contextFor({ title, context }) {
  return [title && `論文: ${title}`, context].filter(Boolean).join("\n");
}

// 右クリックメニューや入力欄からの翻訳は、履歴に出す
function translateSelection(msg) {
  setMode("history");
  const card = makeCard({ text: msg.text, where: msg.page ? `p.${msg.page}` : "" });
  list.prepend(card);
  window.scrollTo({ top: 0 });
  runCard(card, { text: msg.text, context: contextFor(msg) });
}

// ======================================================================
// 起動
// ======================================================================

async function main() {
  await loadSettings();
  bindSettings();
  syncHeaderHeight();
  new ResizeObserver(() => {
    syncHeaderHeight();
    renderParallel();
  }).observe(document.querySelector("header"));
  window.addEventListener("resize", renderParallel);

  checkServer();
  setInterval(checkServer, 15000);

  $("modeParallel").addEventListener("click", () => setMode("parallel"));
  $("modeHistory").addEventListener("click", () => setMode("history"));
  setMode(S.mode);

  const win = await chrome.windows.getCurrent();
  const port = chrome.runtime.connect({ name: "panel" });
  port.postMessage({ type: "hello", windowId: win.id });
  port.onMessage.addListener((msg) => {
    if (msg.type === "selection") translateSelection(msg);
  });
  // 段落の位置と選択は、background を通さずに content script から直接受け取る（中継のぶん遅れるため）
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (!sender.tab || sender.tab.windowId !== win.id) return;
    const m = { ...msg, tabId: sender.tab.id };
    if (msg.type === "layout") onLayout(m);
    else if (msg.type === "scroll") onScroll(m);
    else if (msg.type === "highlight") onHighlight(m);
  });

  // タブを切り替えたら、そのタブの段落を取り直す
  chrome.tabs.onActivated.addListener(({ windowId }) => {
    if (windowId === win.id) requestLayout();
  });
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (tabId === activeTabId && info.status === "complete") requestLayout();
  });

  // 右クリックメニューからパネルを開いた場合
  const { pending } = await chrome.storage.session.get("pending");
  if (pending) {
    chrome.storage.session.remove("pending");
    translateSelection(pending);
  }

  $("clearBtn").addEventListener("click", () => (list.textContent = ""));
  $("input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      const text = $("input").value.trim();
      if (text) translateSelection({ text });
    }
  });
}

main();
