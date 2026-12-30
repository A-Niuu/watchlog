// line-webhook：聊天室裡的觀看紀錄機器人
// 只回應「#」或「＃」開頭的指令，平常聊天一律不理，也只回應已核准的成員。
//
//   #查 輝夜姬        查系列進度
//   #+1 輝夜姬        正在看的那一部加一集
//   #看完 輝夜姬      把正在看的那一部標記為看完
//   #觀看中           列出所有觀看中的系列
//   #新增 動畫 名稱   新增一部想看的作品（只有名稱，詳細資料請 Claude 補）
//   #開始 名稱        把想看的作品改成觀看中
//   #讀到 書名 120    書籍記錄讀到第幾頁（+20 表示往後 20 頁）
//   #看了 名稱 5 8 12 綜藝節目逐集打勾（官方 EP 編號，也可以寫 5-8）
//   #說明 或 # 或 豆豆  叫出按鈕選單
//   #怎麼用            列出文字版指令
//   #買 牛奶、衛生紙   加進購物清單；#購物清單 叫出清單，點「買到了」打勾
//   #待辦 換燈泡、洗冷氣   加待辦事項；#待辦 叫出清單，點「做完了」打勾；#刪待辦 換燈泡
//   #紀念日 結婚 2020/5/20、#生日 媽媽 5/20、#倒數 考試 2027/3/1   #紀念日 列出倒數
//   #旅行 花蓮 2027/3/6-3/8、#行程 3/7 13:00 賞鯨   #行程、#行程 明天、#行程 全部
//   生活功能（買、待辦、紀念日、行程）也可以直接說「豆豆 買牛奶」「豆豆 明天行程」（資料表見 supabase/home.sql）
//   #行程表 連結   連結 Google 試算表，每次看行程都讀最新的
//   #通知開 / #通知關    App 有新增作品、開始看、看完時，要不要在這個群組通知（見 supabase/notify.sql）
//
// 需要的環境變數（Secrets）：
//   LINE_CHANNEL_SECRET         Messaging API Channel 的 Channel secret
//   LINE_CHANNEL_ACCESS_TOKEN   Messaging API Channel 的 Channel access token（長期）
//   LIFF_URL                    https://liff.line.me/<LIFF ID>
//   SUPABASE_URL、SUPABASE_SECRET_KEYS 由 Supabase 自動提供
//
// 部署：supabase functions deploy line-webhook --no-verify-jwt

import { createClient } from "npm:@supabase/supabase-js@2";

const SECRET = Deno.env.get("LINE_CHANNEL_SECRET")!;
const TOKEN = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN")!;
const LIFF_URL = Deno.env.get("LIFF_URL") ?? "";
// 管理金鑰：優先用 Supabase 自動提供的新版 Secret key，沒有的話才用舊版金鑰
function secretKey(): string {
  const own = Deno.env.get("SB_SECRET_KEY");
  if (own) return own;
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    const k = keys.default ?? Object.values(keys)[0];
    if (typeof k === "string" && k) return k;
  } catch { /* 改用舊版 */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}
const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  secretKey(),
  { auth: { persistSession: false, autoRefreshToken: false } },
);

// ---------- LINE ----------
async function validSignature(body: string, signature: string | null) {
  if (!signature) return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return expected === signature;
}

// deno-lint-ignore no-explicit-any
type Msg = Record<string, any>;

async function reply(replyToken: string, messages: Msg[]) {
  const res = await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ replyToken, messages: messages.slice(0, 5) }),
  });
  if (!res.ok) console.error("reply failed", res.status, await res.text());
}

// 主動發訊息（會用到官方帳號每月的免費則數，額度用完 LINE 會拒絕，不會扣錢）
async function push(to: string, messages: Msg[]) {
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, "X-Line-Retry-Key": crypto.randomUUID() };
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch("https://api.line.me/v2/bot/message/push", {
        method: "POST", headers, body: JSON.stringify({ to, messages: messages.slice(0, 5) }),
      });
      if (res.ok || res.status === 409) return;
      console.error("push failed", res.status, await res.text());
      if (res.status < 500) return;
    } catch (e) { console.error("push failed", e); }
  }
}

// ---------- 更新通知 ----------
type Note = { kind: string; who: string; title: string; type: string; status: string; sid?: string; series?: string };
function noteText(rows: Note[]): string {
  const groups = new Map<string, Note[]>();
  for (const r of rows) {
    const k = [r.kind, r.who, r.sid ?? r.title].join("|");
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const lines = [...groups.values()].map((g) => {
    const r = g[0], bk = r.type === "book";
    const name = g.length > 1 ? `「${r.series ?? r.title}」系列 ${g.length} 部` : `「${r.title}」`;
    if (r.kind === "watching") return `👀 ${r.who}開始${bk ? "讀" : "看"}${name}`;
    if (r.kind === "done") return `🎉 ${r.who}${bk ? "讀" : "看"}完了${name}`;
    const st = g.every((x) => x.status === r.status) ? r.status : "";
    const tail = st === "watching" ? (bk ? "，正在讀" : "，正在看") : st === "done" ? (bk ? "，已經讀完了" : "，已經看完了") : "";
    return `➕ ${r.who}新增了${name}${tail}`;
  });
  const more = lines.length > 15 ? `\n…還有 ${lines.length - 15} 筆` : "";
  return `汪汪！觀看紀錄有更新 🐾\n${lines.slice(0, 15).join("\n")}${more}`;
}
// 資料庫排程來叫的時候才發；還沒到時間的話 take_notifications 會回傳空的
async function flushNotes() {
  const { data, error } = await sb.rpc("take_notifications");
  if (error) return console.error("take_notifications", error.message);
  if (data?.target && data.rows?.length) await push(data.target, [txt(noteText(data.rows))]);
}
async function setNotify(on: boolean, groupId?: string): Promise<string> {
  if (!on) {
    const { error } = await sb.from("bot_settings").delete().eq("key", "notify_target");
    if (error) throw new Error("db");
    return "汪…好，App 有更新我就不出聲了。想打開再傳「#通知開」";
  }
  if (!groupId) return "汪？要在你們的群組裡傳「#通知開」才行喔，我會通知到那個群組";
  const { error } = await sb.from("bot_settings").upsert({ key: "notify_target", value: groupId });
  if (error) throw new Error("db");
  return "汪汪！通知打開了～在 App 新增作品、開始看或看完，我會等你們停手 5 分鐘，再一起跟大家說 🐾\n不想收的話傳「#通知關」";
}

// ---------- 按鈕 ----------
const cut = (t: string, n: number) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
// 點了會用使用者的名義送出一行指令
const say = (label: string, text: string) => ({ type: "message", label: cut(label, 20), text: cut(text, 300) });
const qr = (...items: { label: string; text: string }[]) => ({
  items: items.slice(0, 13).map((a) => ({ type: "action", action: say(a.label, a.text) })),
});
const MAIN_QR = () => qr({ label: "👀 觀看中", text: "#觀看中" }, { label: "🐾 選單", text: "#" });
const txt = (text: string, quickReply = MAIN_QR()): Msg => ({ type: "text", text: text.slice(0, 4900), quickReply });

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const coverUrl = (id?: string) =>
  id && /^[\w.-]+$/.test(id) ? `${SB_URL}/storage/v1/object/public/covers/${encodeURIComponent(id)}` : "";

// ---------- 資料 ----------
type Item = {
  id: string; sid?: string; title: string; type: string; status?: string;
  season?: number | null; ep?: number | null; total?: number | null;
  year?: number | null; order?: number | null; created?: number; updated?: number;
  rating?: number;
  seen?: number[]; // 綜藝：看過的集數（跳著看），存這一季的第幾集
  epFrom?: number | null; // 綜藝：這一季第一集的官方 EP 編號，顯示和輸入都用官方編號
  epNames?: (string | null)[] | null; // 綜藝：每集名稱，「｜」後面是單集標題
  // 各自記進度：per[user_id] 放每個人自己的 status、ep、rating、seen
  hidden?: string | null; // 只有這個人（user_id）看得到
  split?: boolean; per?: Record<string, { status?: string; ep?: number | null; rating?: number; seen?: number[]; updated?: number }>;
  _raw?: Item;
};
type Series = { id: string; title: string; waiting?: boolean; cover?: string };
type ItemC = Item & { cover?: string };
type Group = { s: Series; entries: Item[]; cur: Item | null; done: number; goal: number };

const ESL: Record<string, string> = { watching: "觀看中", plan: "想看", done: "已看完", dropped: "棄坑", skip: "不打算看" };
const normSt = (s?: string) => (s === "waiting" ? "done" : s && ESL[s] ? s : "watching");
const norm = (s: string) => s.toLowerCase().replace(/[\s　・:：\-－_]/g, "");

const MEMBER_NAMES = new Map<string, string>();
// 各自記進度的作品：換成這個人自己的進度
function viewFor(it: Item, uid: string | null): Item {
  if (!it.split) return it;
  const mine = (uid && it.per?.[uid]) || { status: it.status, ep: it.ep, rating: 0, seen: it.seen };
  return { ...it, status: mine.status ?? "plan", ep: mine.ep ?? 0, rating: mine.rating ?? 0, seen: mine.seen ?? [], _raw: it };
}
function otherText(it: Item, uid: string | null): string {
  const raw = it._raw ?? it;
  if (!raw.split || !raw.per) return "";
  const parts = Object.entries(raw.per).filter(([u]) => u !== uid)
    .map(([u, p]) => `${MEMBER_NAMES.get(u) ?? "對方"}：${progress({ ...raw, status: p.status ?? "plan", ep: p.ep ?? 0, seen: p.seen ?? [] })}`);
  return parts.length ? `\n（${parts.join("・")}）` : "";
}

// 各自記進度時，回覆裡標出是誰的進度
const whoPre = (it: Item, uid: string | null) => ((it._raw ?? it).split ? `${MEMBER_NAMES.get(uid ?? "") ?? "我"} ` : "");

// 設成「只有我看得到」的作品：在群組裡誰問都當作沒有，只有本人私訊時才拿得到（priv）
async function loadGroups(uid: string | null = null, priv = false): Promise<Group[]> {
  const [si, ii, mi] = await Promise.all([
    sb.from("series").select("id,data"),
    sb.from("items").select("id,data"),
    sb.from("members").select("user_id,name"),
  ]);
  if (si.error || ii.error) throw new Error("db");
  for (const m of mi.data ?? []) if (m.user_id) MEMBER_NAMES.set(m.user_id, m.name);
  const groups = new Map<string, Group>();
  const canSee = (d: { hidden?: string | null }) => !d.hidden || (priv && !!uid && d.hidden === uid);
  const hiddenSids = new Set(si.data.filter((r) => !canSee(r.data)).map((r) => r.id));
  for (const r of si.data) if (!hiddenSids.has(r.id)) groups.set(r.id, { s: { ...r.data, id: r.id }, entries: [], cur: null, done: 0, goal: 0 });
  for (const r of ii.data) {
    if (!canSee(r.data) || hiddenSids.has(r.data.sid)) continue;
    const it: Item = viewFor({ ...r.data, id: r.id }, uid);
    let g = it.sid ? groups.get(it.sid) : undefined;
    if (!g) {
      g = { s: { id: "~" + it.id, title: it.title }, entries: [], cur: null, done: 0, goal: 0 };
      groups.set(g.s.id, g);
    }
    g.entries.push(it);
  }
  for (const g of groups.values()) {
    g.entries.sort((a, b) =>
      (a.year || 9999) - (b.year || 9999) || (a.order ?? 1e9) - (b.order ?? 1e9) || (a.created || 0) - (b.created || 0)
    );
    const st = g.entries.map((e) => normSt(e.status)).filter((v) => v !== "skip");
    g.goal = st.length;
    g.done = st.filter((v) => v === "done").length;
    g.cur = g.entries.find((e) => normSt(e.status) === "watching") ??
      g.entries.find((e) => normSt(e.status) === "plan") ?? null;
  }
  return [...groups.values()].filter((g) => g.entries.length);
}

function progress(it: Item) {
  const st = normSt(it.status);
  if (it.type === "movie") return st === "done" ? "已看完" : ESL[st];
  if (it.type === "book") {
    if (st === "done") return "已讀完";
    if (st === "plan" && !it.ep) return "還沒開始讀";
    return `第 ${it.ep || 0} 頁${it.total ? `／共 ${it.total} 頁` : ""}`;
  }
  if (it.type === "variety") {
    const n = (it.seen ?? []).length;
    if (st === "done") return "已看完";
    if (!n) return "還沒看";
    return `已看 ${n} 集${it.total ? `／共 ${it.total} 集` : ""}`;
  }
  if (st === "done") return "已看完";
  if (st === "plan" && !it.ep) return "還沒開始";
  return `第 ${it.ep || 0} 集${it.total ? `／共 ${it.total} 集` : ""}`;
}
// 作品名稱；跟系列同名而且有季數時補上「第 N 季」
function label(it: Item, seriesTitle?: string) {
  const same = !seriesTitle || it.title === seriesTitle;
  return same && it.season && it.type !== "variety" && !/第.+季|season/i.test(it.title) ? `${it.title} 第 ${it.season} 季` : it.title;
}

// 找要操作的對象：先看作品名稱是否只對到一部，再看系列名稱
function find(groups: Group[], q: string): { group?: Group; item?: Item; many?: string[] } {
  const nq = norm(q);
  if (!nq) return {};
  const itemHits = groups.flatMap((g) => g.entries.filter((e) => norm(e.title).includes(nq)).map((e) => ({ g, e })));
  const seriesHits = groups.filter((g) => norm(g.s.title).includes(nq));
  const exactSeries = seriesHits.filter((g) => norm(g.s.title) === nq);
  // 系列名稱完全相同時以系列為準（才會對到正在看的那一季）
  if (exactSeries.length === 1) return { group: exactSeries[0] };
  const exactItem = itemHits.filter((h) => norm(h.e.title) === nq);
  if (exactItem.length === 1) return { group: exactItem[0].g, item: exactItem[0].e };
  if (seriesHits.length === 1) return { group: seriesHits[0] };
  const byItem = [...new Set(itemHits.map((h) => h.g))];
  if (!seriesHits.length && byItem.length === 1) {
    const inG = itemHits.filter((h) => h.g === byItem[0]);
    return inG.length === 1 ? { group: byItem[0], item: inG[0].e } : { group: byItem[0] };
  }
  const names = [...new Set([...seriesHits, ...byItem].map((g) => g.s.title))];
  return names.length ? { many: names.slice(0, 8) } : {};
}

async function saveItem(it: Item, patch: Partial<Item>, byUserId: string | null) {
  const raw = it._raw ?? it;
  const now = Date.now();
  let next: Item;
  if (raw.split && byUserId) {
    const pp: Record<string, unknown> = {}, rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) (["status", "ep", "rating", "seen"].includes(k) ? pp : rest)[k] = v;
    const mine = { ...(raw.per?.[byUserId] ?? { status: it.status, ep: it.ep, rating: it.rating ?? 0, seen: it.seen ?? [] }), ...pp, updated: now };
    next = { ...raw, ...rest, per: { ...(raw.per ?? {}), [byUserId]: mine }, updated: now };
  } else {
    next = { ...raw, ...patch, updated: now };
  }
  delete next._raw;
  const { id, ...data } = next;
  const { error } = await sb.from("items").update({ data, updated_by: byUserId }).eq("id", id);
  if (error) throw new Error("db");
}

// ---------- 卡片 ----------
function menuCard(): Msg {
  const buttons = [
    { type: "button", style: "primary", color: "#C8874A", height: "sm", action: say("👀 現在在看什麼", "#觀看中") },
    { type: "button", style: "secondary", height: "sm", action: say("➕ 新增作品", "#新增") },
    { type: "button", style: "secondary", height: "sm", action: say("🛒 購物清單", "#購物清單") },
    { type: "button", style: "secondary", height: "sm", action: say("📝 待辦事項", "#待辦") },
    { type: "button", style: "secondary", height: "sm", action: say("🎂 紀念日倒數", "#紀念日") },
    { type: "button", style: "secondary", height: "sm", action: say("🧳 旅行行程", "#行程") },
    { type: "button", style: "secondary", height: "sm", action: say("📖 怎麼用", "#怎麼用") },
  ];
  if (LIFF_URL) buttons.splice(1, 0, { type: "button", style: "secondary", height: "sm", action: { type: "uri", label: "📺 打開 App", uri: LIFF_URL } } as never);
  return {
    type: "flex",
    altText: "汪！我是豆豆，要做什麼呢？",
    contents: {
      type: "bubble",
      size: "kilo",
      body: {
        type: "box", layout: "vertical", spacing: "sm",
        contents: [
          { type: "text", text: "汪！我是豆豆 🐾", weight: "bold", size: "lg" },
          { type: "text", text: "追劇、買東西、待辦、紀念日、行程我都會記，要做什麼呢？", size: "sm", color: "#888888", wrap: true },
        ],
      },
      footer: { type: "box", layout: "vertical", spacing: "sm", contents: buttons },
    },
  };
}

function watchingCarousel(gs: Group[], uid: string | null): Msg {
  const bubbles = gs.slice(0, 12).map((g) => {
    const e = g.entries.find((x) => normSt(x.status) === "watching")!;
    const cover = coverUrl(g.s.cover) || coverUrl(g.entries.map((x) => (x as ItemC).cover).find((c) => coverUrl(c)));
    const name = g.s.id.startsWith("~") ? e.title : g.s.title;
    const isMovie = e.type === "movie";
    const bubble: Msg = {
      type: "bubble",
      size: "micro",
      body: {
        type: "box", layout: "vertical", spacing: "xs",
        contents: [
          { type: "text", text: label(e, g.s.title), weight: "bold", size: "sm", wrap: true, maxLines: 2 },
          { type: "text", text: (e._raw?.split ? `${MEMBER_NAMES.get(uid ?? "") ?? "我"}：` : "") + progress(e), size: "xs", color: "#C8874A", wrap: true },
          ...(otherText(e, uid) ? [{ type: "text", text: otherText(e, uid).replace(/^\n（|）$/g, ""), size: "xxs", color: "#888888", wrap: true }] : []),
        ],
      },
      footer: {
        type: "box", layout: "vertical", spacing: "xs",
        contents: [
          ...(isMovie ? [] : e.type === "book"
            ? [{ type: "button", style: "primary", color: "#C8874A", height: "sm", action: say("+20 頁", `#讀到 ${name} +20`) }]
            : [{ type: "button", style: "primary", color: "#C8874A", height: "sm", action: say("+1 集", `#+1 ${name}`) }]),
          { type: "button", style: "secondary", height: "sm", action: say(e.type === "book" ? "讀完了" : "看完了", `#看完 ${name}`) },
        ],
      },
    };
    if (cover) bubble.hero = { type: "image", url: cover, size: "full", aspectRatio: "3:4", aspectMode: "cover" };
    return bubble;
  });
  return {
    type: "flex",
    altText: `汪汪！現在在看 ${gs.length} 部`,
    contents: { type: "carousel", contents: bubbles },
    quickReply: MAIN_QR(),
  };
}

const newId = (p: string) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const TYPE_WORDS: [RegExp, string, string][] = [
  [/^(動畫|動漫|anime|番)$/i, "anime", "動畫"],
  [/^(電影|movie|劇場版)$/i, "movie", "電影"],
  [/^(劇|電視劇|影集|連續劇|韓劇|日劇|台劇|美劇|陸劇|drama)$/i, "drama", "電視劇"],
  [/^(書|書籍|小說|book)$/i, "book", "書籍"],
  [/^(綜藝|節目|綜藝節目|實境秀|韓綜|台綜|日綜|variety)$/i, "variety", "綜藝"],
];
const TYPE_LABEL: Record<string, string> = { anime: "動畫", movie: "電影", drama: "電視劇", book: "書籍", variety: "綜藝" };
function pageHint(it: Item, nm: string): Msg[] {
  return [txt(`汪！「${it.title}」是書，用頁數記喔：${progress(it)}\n傳「#讀到 ${nm} 120」記到第 120 頁，或點下面的按鈕往後翻 🐾`, qr(
    { label: "+10 頁", text: `#讀到 ${nm} +10` }, { label: "+20 頁", text: `#讀到 ${nm} +20` }, { label: "+50 頁", text: `#讀到 ${nm} +50` },
    { label: "讀完了", text: `#看完 ${nm}` },
  ))];
}

// 「5,8,12-14」→ [5,8,12,13,14]
function parseEps(s: string): number[] {
  const out = new Set<number>();
  for (const part of s.replace(/集|EP\.?/gi, "").split(/[,，、]+/)) {
    const m = part.match(/^(\d+)(?:[\-~～](\d+))?$/);
    if (!m) continue;
    const a = +m[1], b = m[2] ? +m[2] : a;
    for (let i = Math.min(a, b); i <= Math.max(a, b) && i - Math.min(a, b) < 500; i++) if (i >= 1) out.add(i);
  }
  return [...out].sort((x, y) => x - y);
}
const epOff = (it: Item) => (it.epFrom || 1) - 1;
const inRange = (it: Item, ep: number) => ep > epOff(it) && (!it.total || ep <= epOff(it) + it.total);
// 第幾集 → 官方編號的寫法
const epName = (it: Item, e: number) => (it.epNames?.[e - 1] ?? "").split("｜")[0].trim();
const epText = (it: Item, eps: number[]) =>
  it.epNames?.length ? eps.map((e) => `第 ${e + epOff(it)} 集${epName(it, e) ? `（${epName(it, e)}）` : ""}`).join("、")
    : it.epFrom ? `EP.${eps.map((e) => e + epOff(it)).join("、")}` : `第 ${eps.join("、")} 集`;
// 只比文字和數字，標點和引號打得不一樣也沒關係
const bare = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
async function markSeen(it: Item, g: Group, eps: number[], byUserId: string | null): Promise<Msg[]> {
  const nm = it.title; // 綜藝一年一季，用作品名稱才不會記錯年份
  const before = new Set(it.seen ?? []);
  const added = eps.filter((e) => !before.has(e));
  const seen = [...new Set([...before, ...eps])].sort((a, b) => a - b);
  const patch: Partial<Item> = { seen };
  const st = normSt(it.status);
  if (it.total && seen.length >= it.total) patch.status = "done";
  else if (st === "plan" || st === "done") patch.status = "watching";
  if (added.length) await saveItem(it, patch, byUserId);
  const next = { ...it, ...patch };
  let msg = added.length
    ? `汪汪！記好了～${whoPre(it, byUserId)}${it.title} ${epText(it, added)} 打勾了：${progress(next)} 🐾`
    : `汪！${epText(it, eps)} 本來就看過了喔：${progress(it)}`;
  if (patch.status === "done" && added.length) msg += "\n嗷嗚～這一年的全部看完了，好棒棒！";
  msg += otherText(it, byUserId);
  const miss = it.total ? Array.from({ length: it.total }, (_, i) => i + 1).filter((e) => !seen.includes(e)) : [];
  if (miss.length && miss.length <= 10) msg += it.epNames?.length ? `\n還沒看：\n${miss.map((e) => "・" + epText(it, [e])).join("\n")}` : `\n還沒看：${epText(it, miss)}`;
  return [txt(msg, qr(
    ...(miss.length ? [{ label: epName(it, miss[0]) || `看了 ${epText(it, [miss[0]])}`, text: `#看了 ${nm} ${miss[0] + epOff(it)}` }] : []),
    { label: "查進度", text: `#查 ${nm}` }, { label: "👀 觀看中", text: "#觀看中" },
  ))];
}

async function addWork(title: string, type: string, byUserId: string | null) {
  const now = Date.now();
  const sid = newId("s");
  const s = await sb.from("series").insert({
    id: sid, updated_by: byUserId,
    data: { title, type, waiting: false, note: "", cover: "", coverOrig: "", coverData: "", coverFrom: "", crop: null, created: now, updated: now },
  });
  if (s.error) throw new Error("db");
  const w = await sb.from("items").insert({
    id: newId("w"), updated_by: byUserId,
    data: {
      sid, order: 1, title, type, platform: "", status: "plan",
      season: null, ep: null, total: null, year: null, imdb: null, note: "", rating: 0,
      cover: "", coverData: "", coverOrig: "", crop: null, created: now, updated: now,
    },
  });
  if (w.error) throw new Error("db");
}

// ---------- 生活功能：購物清單、紀念日、行程 ----------
type Ctx = { uid: string | null; groupId?: string };
// deno-lint-ignore no-explicit-any
async function must<T = any>(p: PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await p;
  if (error) { console.error(error.message); throw new Error("db"); }
  return data as T;
}
const pb = (lb: string, data: string) => ({ type: "postback", label: cut(lb, 20), data });
const row = (left: Msg[], right?: Msg): Msg => ({
  type: "box", layout: "horizontal", alignItems: "center", spacing: "md",
  contents: [{ type: "box", layout: "vertical", flex: 1, contents: left }, ...(right ? [right] : [])],
});
const pill = (action: Msg, color = "#C8874A"): Msg => ({
  type: "box", layout: "vertical", flex: 0, paddingAll: "6px", paddingStart: "10px", paddingEnd: "10px", cornerRadius: "14px",
  backgroundColor: color, action, contents: [{ type: "text", text: action.label, size: "xs", color: "#FFFFFF", align: "center" }],
});
const card = (alt: string, title: string, contents: Msg[], quickReply: Msg, footer?: Msg[]): Msg => ({
  type: "flex", altText: cut(alt, 390), quickReply,
  contents: {
    type: "bubble",
    body: { type: "box", layout: "vertical", spacing: "md", contents: [{ type: "text", text: title, weight: "bold", size: "lg", wrap: true }, { type: "separator" }, ...contents] },
    ...(footer?.length ? { footer: { type: "box", layout: "vertical", spacing: "sm", contents: footer } } : {}),
  },
});

// 購物清單和待辦事項：同一張表，用 list 分開，差別只在說法
type Shop = { id: number; name: string; done: boolean };
type ListKind = "shop" | "todo";
const LISTS = {
  shop: {
    qrLabel: "🛒 購物清單", cmd: "#購物清單", name: "購物清單", icon: "🛒", verb: "要買", unit: "樣", ok: "買到了", okAll: "全部買到了",
    empty: "汪！購物清單是空的 🐾\n要買什麼就跟我說，例如「豆豆 買牛奶、衛生紙」", again: "汪！這個已經買過了喔",
  },
  todo: {
    qrLabel: "📝 待辦事項", cmd: "#待辦", name: "待辦事項", icon: "📝", verb: "要做", unit: "件", ok: "做完了", okAll: "全部做完了",
    empty: "汪！待辦事項都清空了 🐾\n有事要做就跟我說，例如「豆豆 待辦 換燈泡、洗冷氣」", again: "汪！這件已經做完了喔",
  },
};
const LIST_QR = (k: ListKind) => qr({ label: LISTS[k].qrLabel, text: LISTS[k].cmd }, { label: "🐾 選單", text: "#" });
// 有頓號、逗號、換行就照它分；都沒有才用空格分，「牛奶 2瓶」的數量跟著前面那一項
function splitItems(s: string): string[] {
  const t = s.trim();
  let parts: string[];
  if (/[、,，;；\n]/.test(t)) parts = t.split(/[、,，;；\n]+/);
  else {
    parts = [];
    for (const w of t.split(/[\s　]+/)) {
      const prev = parts[parts.length - 1];
      const qty = /^([x×*]?\s*\d+|[一二兩三四五六七八九十半]+[個瓶包盒罐條顆袋斤把片串組箱打支份])/.test(w);
      if (prev && (qty || (/^[\x21-\x7e]+$/.test(w) && /^[\x20-\x7e]+$/.test(prev)))) parts[parts.length - 1] = `${prev} ${w}`;
      else parts.push(w);
    }
  }
  return [...new Set(parts.map((x) => x.trim().slice(0, 60)).filter(Boolean))].slice(0, 30);
}
const openList = (k: ListKind) => must<Shop[]>(sb.from("shopping").select("id,name,done").eq("list", k).eq("done", false).order("id"));
async function listCard(k: ListKind, note = ""): Promise<Msg[]> {
  const list = await openList(k), L = LISTS[k];
  if (!list.length) return [txt(`${note ? note + "\n" : ""}${L.empty}`, LIST_QR(k))];
  const max = 30;
  const rows = list.slice(0, max).map((x) => row([{ type: "text", text: x.name, wrap: true, size: "md" }], pill(pb(L.ok, `${k}:done:${x.id}`))));
  if (list.length > max) rows.push({ type: "text", text: `…後面還有 ${list.length - max} ${L.unit}，完成前面的就會出現`, size: "xs", color: "#888888", wrap: true });
  const c = card(`${L.name}還有 ${list.length} ${L.unit}：${list.map((x) => x.name).join("、")}`, `${L.icon} 還${L.verb} ${list.length} ${L.unit}`, rows, LIST_QR(k),
    list.length > 1 ? [{ type: "button", style: "secondary", height: "sm", action: pb(L.okAll, `${k}:all:${Math.max(...list.map((x) => x.id))}`) }] : []);
  return note ? [txt(note, LIST_QR(k)), c] : [c];
}
async function listAdd(k: ListKind, raw: string, ctx: Ctx): Promise<Msg[]> {
  const names = splitItems(raw);
  if (!names.length) return listCard(k);
  const has = new Set((await openList(k)).map((x) => norm(x.name)));
  const add = names.filter((n) => !has.has(norm(n)));
  if (add.length) await must(sb.from("shopping").insert(add.map((name) => ({ name, list: k, by_user: ctx.uid }))));
  const dup = names.filter((n) => !add.includes(n));
  return listCard(k, `${add.length ? `汪汪！記下來了～${LISTS[k].verb}${add.map((n) => `「${n}」`).join("")} 🐾` : "汪！"}${dup.length ? `${add.length ? "\n" : ""}${dup.map((n) => `「${n}」`).join("")}本來就在清單上了` : ""}`);
}
async function listByName(k: ListKind, raw: string, del: boolean): Promise<Msg[]> {
  const list = await openList(k), hit: Shop[] = [], miss: string[] = [];
  for (const n of splitItems(raw)) {
    const nn = norm(n), ex = list.filter((x) => norm(x.name) === nn), part = list.filter((x) => norm(x.name).includes(nn));
    const f = ex.length ? ex : part;
    if (f.length === 1) hit.push(f[0]);
    else if (f.length > 1) return [txt(`汪？「${n}」有好幾樣：${f.map((x) => x.name).join("、")}\n名字打完整一點好嗎`, LIST_QR(k))];
    else miss.push(n);
  }
  const ids = [...new Set(hit.map((x) => x.id))];
  if (ids.length) {
    await must(del ? sb.from("shopping").delete().in("id", ids) : sb.from("shopping").update({ done: true, done_at: new Date().toISOString() }).in("id", ids));
  }
  const names = [...new Set(hit.map((x) => `「${x.name}」`))].join("");
  return listCard(k, [ids.length ? `汪汪！${names}${del ? "從清單拿掉了" : LISTS[k].ok} 🐾` : "", miss.length ? `清單上沒有${miss.map((n) => `「${n}」`).join("")}耶` : ""].filter(Boolean).join("\n"));
}
async function listPostback(k: ListKind, op: string, id: number): Promise<Msg[]> {
  const undo = (ids: number[]) => ({ items: [{ type: "action", action: pb("↩️ 按錯了，放回去", `${k}:undo:${ids.join(",")}`.slice(0, 300)) }, ...LIST_QR(k).items] });
  const q = sb.from("shopping").update({ done: true, done_at: new Date().toISOString() }).eq("list", k).eq("done", false);
  // 「全部」只算按鈕出現當時的東西，之後才加的不會被一起打勾
  const got = await must<Shop[]>((op === "all" ? q.lte("id", id) : q.eq("id", id)).select("id,name,done"));
  const out = await listCard(k, got.length ? `汪汪！${cut(got.map((x) => `「${x.name}」`).join(""), 300)}${LISTS[k].ok} 🐾` : LISTS[k].again);
  if (got.length && got.length <= 30) out[out.length - 1].quickReply = undo(got.map((x) => x.id));
  return out;
}

// 日期：2020/5/20、2020-5-20、2020年5月20日、5/20。找不到回傳 null
type YMD = { y: number | null; m: number; d: number };
const DATE_RE = /(?:(\d{4})\s*[\/\-.年]\s*)?(\d{1,2})\s*[\/\-.月]\s*(\d{1,2})\s*[日號]?/;
const validYMD = (y: number, m: number, d: number) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
function parseDate(s: string): (YMD & { rest: string }) | null {
  const m = s.match(DATE_RE);
  if (!m) return null;
  const y = m[1] ? +m[1] : null;
  if (!validYMD(y ?? 2000, +m[2], +m[3])) return null;
  return { y, m: +m[2], d: +m[3], rest: (s.slice(0, m.index) + " " + s.slice(m.index! + m[0].length)).replace(/\s+/g, " ").trim() };
}
const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const todayISO = (add = 0) => new Date(Date.now() + 8 * 3600e3 + add * 864e5).toISOString().slice(0, 10);
const md = (s: string) => `${+s.slice(5, 7)}/${+s.slice(8, 10)}（${"日一二三四五六"[new Date(s + "T00:00:00Z").getUTCDay()]}）`;
const daysTo = (s: string) => Math.round((Date.parse(s) - Date.parse(todayISO())) / 864e5);

// 紀念日
type Day = { id: number; name: string; kind: string; d: string; next: string; days_left: number; years: number | null };
const DAY_ICON: Record<string, string> = { birthday: "🎂", day: "💝", once: "⏳" };
const DAY_QR = () => qr({ label: "🎂 紀念日", text: "#紀念日" }, { label: "🐾 選單", text: "#" });
const dayTail = (x: Day) => (x.years ? (x.kind === "birthday" ? `，滿 ${x.years} 歲` : `，滿 ${x.years} 年`) : "");
const leftText = (n: number) => (n === 0 ? "就是今天！" : n === 1 ? "明天" : `還有 ${n} 天`);
async function dayList(note = ""): Promise<Msg[]> {
  const list = await must<Day[]>(sb.rpc("list_special_days"));
  const how = "像這樣跟我說就會記：\n#生日 媽媽 5/20\n#紀念日 結婚紀念日 2020/5/20\n#倒數 考試 2027/3/1（只有一次的）\n要刪掉的話：#刪紀念日 名稱";
  if (!list.length) return [txt(`${note ? note + "\n" : ""}汪！還沒有記任何日子\n${how}`, DAY_QR())];
  const rows = list.slice(0, 25).map((x) => row([
    { type: "text", text: `${DAY_ICON[x.kind]} ${x.name}`, wrap: true, size: "md" },
    { type: "text", text: `${x.next.slice(0, 4)}/${md(x.next)}${dayTail(x)}`, size: "xs", color: "#888888", wrap: true },
  ], { type: "text", text: leftText(x.days_left), size: "sm", weight: "bold", color: x.days_left <= 7 ? "#D9480F" : "#C8874A", flex: 0, align: "end" }));
  const c = card(`最近的日子：${list[0].name}${leftText(list[0].days_left)}`, "🎂 紀念日倒數", rows, DAY_QR(),
    [{ type: "button", style: "secondary", height: "sm", action: say("怎麼新增、刪除", "#紀念日 怎麼用") }]);
  return note ? [txt(note, DAY_QR()), c] : [c];
}
async function dayAdd(raw: string, word: string, ctx: Ctx): Promise<Msg[]> {
  const p = parseDate(raw);
  let name = (p?.rest ?? "").replace(/^(是|在|的)\s*|\s*(是|在)$/g, "").trim().slice(0, 40);
  const kind = word === "生日" || /生日$/.test(name) ? "birthday" : word === "倒數" ? "once" : "day";
  if (!p || !name) return [txt("汪？要有名稱和日期喔，像這樣：\n#生日 媽媽 5/20\n#紀念日 結婚紀念日 2020/5/20\n#倒數 考試 2027/3/1", DAY_QR())];
  if (kind === "birthday" && !/生日$/.test(name)) name += name.endsWith("的") ? "生日" : "的生日";
  let y = p.y ?? 2000;
  if (kind === "once") {
    y = p.y ?? +todayISO().slice(0, 4);
    if (!p.y && iso(y, p.m, p.d) < todayISO()) y++;
    if (!validYMD(y, p.m, p.d)) return [txt(`汪？${y} 年沒有 ${p.m}/${p.d} 耶`, DAY_QR())];
    if (iso(y, p.m, p.d) < todayISO()) return [txt("汪？這一天已經過了耶，每年都要記的話用「#紀念日」", DAY_QR())];
  }
  const all = await must<{ id: number; name: string }[]>(sb.from("special_days").select("id,name"));
  const old = all.find((x) => norm(x.name) === norm(name));
  const data = { name, d: iso(y, p.m, p.d), has_year: kind === "once" || p.y !== null, kind };
  await must(old ? sb.from("special_days").update(data).eq("id", old.id) : sb.from("special_days").insert(data));
  // 第一次在群組記的時候，就用這個群組當提醒的地方
  const cur = await must<{ key: string; value: string }[]>(sb.from("bot_settings").select("key,value"));
  const has = (k: string) => cur.some((x) => x.key === k);
  let tail = "7 天前和前一天早上 9 點，我會在群組提醒";
  if (has("remind_off")) tail = "提醒目前是關的，要打開傳「#提醒開」";
  else if (!has("remind_target")) {
    if (ctx.groupId) await must(sb.from("bot_settings").upsert({ key: "remind_target", value: ctx.groupId }));
    else tail = "想要提前提醒的話，在你們的群組傳一次「#提醒開」就可以了";
  }
  return dayList(`汪汪！${old ? "改好了" : "記住了"}～${DAY_ICON[kind]}「${name}」${p.y || kind === "once" ? y + "/" : ""}${p.m}/${p.d} 🐾\n${tail}`);
}
async function dayDel(raw: string): Promise<Msg[]> {
  const all = await must<{ id: number; name: string }[]>(sb.from("special_days").select("id,name"));
  const k = norm(raw), ex = all.filter((x) => norm(x.name) === k), hit = ex.length ? ex : k ? all.filter((x) => norm(x.name).includes(k)) : [];
  if (!hit.length) return [txt(`嗷嗚…找不到「${raw}」這個日子耶`, DAY_QR())];
  if (hit.length > 1) return [txt("汪？要刪哪一個呢？", qr(...hit.map((x) => ({ label: x.name, text: `#刪紀念日 ${x.name}` }))))];
  await must(sb.from("special_days").delete().eq("id", hit[0].id));
  return dayList(`汪，「${hit[0].name}」刪掉了`);
}
async function setRemind(on: boolean, ctx: Ctx): Promise<Msg[]> {
  if (!on) {
    await must(sb.from("bot_settings").upsert({ key: "remind_off", value: "1" }));
    await must(sb.from("bot_settings").delete().eq("key", "remind_target"));
    return [txt("汪…好，紀念日我就不主動提醒了。想打開再傳「#提醒開」", DAY_QR())];
  }
  if (!ctx.groupId) return [txt("汪？要在你們的群組裡傳「#提醒開」才行喔", DAY_QR())];
  await must(sb.from("bot_settings").upsert({ key: "remind_target", value: ctx.groupId }));
  await must(sb.from("bot_settings").delete().eq("key", "remind_off"));
  return [txt("汪汪！紀念日的 7 天前和前一天早上 9 點，我會在這個群組提醒 🐾", DAY_QR())];
}
async function flushReminders() {
  const { data, error } = await sb.rpc("take_reminders");
  if (error) return console.error("take_reminders", error.message);
  if (!data?.target || !data.rows?.length) return;
  const lines = (data.rows as Day[]).map((x) => `${DAY_ICON[x.kind]} ${x.days_left === 1 ? "明天" : `${x.days_left} 天後`}（${md(x.next).replace("（", " 週").replace("）", "")}）是「${x.name}」${dayTail(x)}`);
  await push(data.target, [txt(`汪汪！提醒你們 🐾\n${lines.join("\n")}`, DAY_QR())]);
}

// 行程
type Trip = { id: number; name: string; start_d: string; end_d: string; sheet?: string | null };
type Plan = { id: number; trip_id: number; d: string; t: string | null; note: string; src?: string };
const TRIP_QR = (...x: { label: string; text: string }[]) => qr(...x, { label: "📋 全部行程", text: "#行程 全部" }, { label: "🐾 選單", text: "#" });
const TRIP_HOW = "先建旅行：#旅行 花蓮 2027/3/6-3/8\n再加行程：#行程 3/7 13:00 賞鯨\n（沒有時間的可以不寫）\n刪掉：#刪行程 3/7 2（那天的第 2 項）、#刪旅行 花蓮";
const loadTrips = () => must<Trip[]>(sb.from("trips").select("id,name,start_d,end_d,sheet").order("start_d"));
async function loadPlans(t: Trip): Promise<Plan[]> {
  if (t.sheet) await syncSheet(t);
  const all = await must<Plan[]>(sb.from("trip_plans").select("id,trip_id,d,t,note,src").eq("trip_id", t.id).order("id"));
  const chat = all.filter((p) => p.src !== "sheet").sort((a, b) => a.d.localeCompare(b.d) || planKey(a).localeCompare(planKey(b)) || a.id - b.id);
  // 試算表的照表上的順序，群組裡加的再依時間插進去
  const out = all.filter((p) => p.src === "sheet").sort((a, b) => a.d.localeCompare(b.d) || a.id - b.id);
  for (const c of chat) {
    const i = out.findIndex((p) => p.d > c.d || (p.d === c.d && p.src === "sheet" && (p.t ?? (/^🏨/u.test(p.note) ? "30" : "")) > planKey(c)));
    out.splice(i < 0 ? out.length : i, 0, c);
  }
  return out;
}

// 行程表（Google 試算表，要開「知道連結的人都能看」）。欄位照標題列找：Date、時間、行程、需處理、備註
const CAT_ICON: [RegExp, string][] = [[/交通/, "🚌"], [/餐|宵夜/, "🍴"], [/茶|咖啡/, "☕"], [/住宿/, "🏨"], [/購物/, "🛍️"], [/景點|活動/, "📍"]];
function parseCSV(s: string): string[][] {
  const rows: string[][] = [[]];
  let cell = "", q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === "," || c === "\n") { rows[rows.length - 1].push(cell.trim()); cell = ""; if (c === "\n") rows.push([]); }
    else if (c !== "\r") cell += c;
  }
  rows[rows.length - 1].push(cell.trim());
  return rows;
}
function parseSheet(csv: string, t: Trip): { d: string; t: string | null; note: string }[] {
  const rows = parseCSV(csv), h = rows.findIndex((r) => r.includes("行程"));
  if (h < 0) return [];
  const col = (re: RegExp) => rows[h].findIndex((x) => re.test(x));
  const cd = Math.max(0, col(/^(date|日期)$/i)), ci = col(/^行程$/), ct = col(/^時間$/), cs = col(/^需處理$/), cn = col(/^備註$/);
  const out: { d: string; t: string | null; note: string }[] = [], hotels = new Set<string>();
  let d = "";
  for (const r of rows.slice(h + 1)) {
    if (r[cd]) { const p = parseDate(r[cd]); d = (p && resolveDate(p, [t])?.d) || ""; } // 「行前」之類的不算日期
    const item = (r[ci] ?? "").replace(/\s+/g, " ");
    if (!d || !item) continue;
    const mid = ct >= 0 ? r.slice(ct, ci) : [];
    const tm = mid.map((x) => x.match(/^([01]?\d|2[0-3])[:：]([0-5]\d)/)).find(Boolean);
    const cat = mid.find((x) => CAT_ICON.some(([re]) => re.test(x))) ?? "";
    if (/住宿/.test(cat)) hotels.add(item);
    const icon = hotels.has(item) ? "🏨" : /交通/.test(cat) && /國際機場$/.test(item) ? "✈️" : CAT_ICON.find(([re]) => re.test(cat))?.[1] ?? "📍";
    const todo = cs >= 0 && /需要|待|未/.test(r[cs] ?? "") ? `（⚠️ ${r[cs]}）` : "";
    const memo = cn >= 0 && r[cn] ? `｜${r[cn]}` : "";
    const note = cut(`${icon} ${item}${todo}${memo}`.replace(/\s+/g, " "), 200);
    const time = tm ? `${tm[1].padStart(2, "0")}:${tm[2]}` : null;
    // 早上、下午各寫一次的同一個地方，列一次就好
    if (!time && out.some((x) => x.d === d && !x.t && x.note === note)) continue;
    out.push({ d, t: time, note });
  }
  return out.slice(0, 300);
}
const sheetUrl = (x: string, csv = false) => {
  const [id, gid] = x.split(":");
  return `https://docs.google.com/spreadsheets/d/${id}/${csv ? `export?format=csv&gid=${gid}` : `edit?gid=${gid}#gid=${gid}`}`;
};
const SYNCED = new Map<number, number>();
// 讀最新的行程表；讀不到就沿用上次的，回傳有沒有成功
async function syncSheet(t: Trip, force = false): Promise<boolean> {
  if (!t.sheet) return false;
  if (!force && Date.now() - (SYNCED.get(t.id) ?? 0) < 15e3) return true;
  try {
    const res = await fetch(sheetUrl(t.sheet, true), { signal: AbortSignal.timeout(8000) });
    if (!res.ok || !/csv/.test(res.headers.get("content-type") ?? "")) { await res.body?.cancel(); throw new Error("sheet " + res.status); }
    const rows = parseSheet(await res.text(), t);
    if (!rows.length) throw new Error("sheet empty");
    const { error } = await sb.rpc("replace_sheet_plans", { p_trip: t.id, p_rows: rows });
    if (error) throw new Error(error.message);
    SYNCED.set(t.id, Date.now());
    return true;
  } catch (e) { console.error("syncSheet", e); return false; }
}
const STALE = "嗷嗚…現在讀不到行程表，先給你看上次的內容";
const stale = (t: Trip) => !!t.sheet && Date.now() - (SYNCED.get(t.id) ?? 0) > 60e3;
async function tripSheet(raw: string): Promise<Msg[]> {
  const t = curTrip(await loadTrips());
  if (!t) return [txt("汪？要先有一趟旅行，才能連行程表喔\n" + TRIP_HOW, TRIP_QR())];
  if (/^(關|取消|解除)$/.test(raw)) {
    await must(sb.from("trips").update({ sheet: null }).eq("id", t.id));
    return [txt(`汪，「${t.name}」不再讀行程表了，目前的內容會留著`, TRIP_QR())];
  }
  const m = raw.match(/docs\.google\.com\/spreadsheets\/d\/([\w-]{20,})/);
  if (m) {
    const next = { ...t, sheet: `${m[1]}:${raw.match(/[?#&]gid=(\d+)/)?.[1] ?? "0"}` };
    if (!(await syncSheet(next, true))) return [txt("嗷嗚…這份表我讀不到。要確認兩件事：\n1. 共用設定是「知道連結的任何人」都能檢視\n2. 連結是從那趟旅行的分頁複製的，表上有「行程」這一欄，日期也在旅行期間內", TRIP_QR())];
    await must(sb.from("trips").update({ sheet: next.sheet }).eq("id", t.id));
    return tripAll(next, "汪汪！連好了～以後改行程表就好，我每次都會讀最新的 🐾");
  }
  if (!t.sheet) return [txt(`汪！「${t.name}」還沒有連行程表，把 Google 試算表的連結貼給我就好：\n#行程表 連結`, TRIP_QR())];
  return [{
    type: "flex", altText: "打開行程表", quickReply: TRIP_QR(),
    contents: { type: "bubble", size: "kilo", body: { type: "box", layout: "vertical", spacing: "sm", contents: [
      { type: "text", text: `📄 ${t.name}行程表`, weight: "bold", size: "md", wrap: true },
      { type: "text", text: "在表上改好，再問我行程就是最新的", size: "sm", color: "#888888", wrap: true },
    ] }, footer: { type: "box", layout: "vertical", contents: [{ type: "button", style: "primary", color: "#C8874A", height: "sm", action: { type: "uri", label: "打開行程表", uri: sheetUrl(t.sheet) } }] } },
  }];
}
// 有時間的照時間；「早上／下午／晚上」開頭的放在大概的位置；住宿放最後
function planKey(p: Plan) {
  if (p.t) return p.t;
  if (/^(住|🏨)/u.test(p.note)) return "30";
  if (/^(早上|上午|早餐)/.test(p.note)) return "08:00";
  if (/^(中午|午餐)/.test(p.note)) return "12:00";
  if (/^下午/.test(p.note)) return "14:00";
  if (/^(晚上|晚餐|傍晚)/.test(p.note)) return "18:00";
  return "00";
}
const curTrip = (ts: Trip[]) => ts.find((t) => t.end_d >= todayISO());
const inTrip = (t: Trip, d: string) => d >= t.start_d && d <= t.end_d;
// 沒寫年份的日期：挑旅行期間裡的那一年，跨年的旅行也對得到
function resolveDate(p: YMD, ts: Trip[]): { d: string; t: Trip } | null {
  const order = [...ts.filter((t) => t.end_d >= todayISO()), ...ts.filter((t) => t.end_d < todayISO()).reverse()];
  for (const t of order) {
    const ys = p.y ? [p.y] : [...new Set([+t.start_d.slice(0, 4), +t.end_d.slice(0, 4)])];
    for (const y of ys) if (validYMD(y, p.m, p.d) && inTrip(t, iso(y, p.m, p.d))) return { d: iso(y, p.m, p.d), t };
  }
  return null;
}
const planLine = (p: Plan, i: number): Msg => ({
  type: "box", layout: "horizontal", spacing: "sm",
  contents: [
    { type: "text", text: `${i + 1}.`, size: "sm", color: "#AAAAAA", flex: 0 },
    ...(p.t ? [{ type: "text", text: p.t, size: "sm", weight: "bold", color: "#C8874A", flex: 0 }] : []),
    { type: "text", text: p.note, size: "sm", wrap: true, flex: 1 },
  ],
});
function dayNo(t: Trip, d: string) { return Math.round((Date.parse(d) - Date.parse(t.start_d)) / 864e5) + 1; }
async function tripDay(t: Trip, d: string, note = ""): Promise<Msg[]> {
  const ps = (await loadPlans(t)).filter((p) => p.d === d);
  if (stale(t)) note = [note, STALE].filter(Boolean).join("\n");
  const nx = new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10);
  const q = TRIP_QR(...(inTrip(t, nx) ? [{ label: `▶️ ${+nx.slice(5, 7)}/${+nx.slice(8)} 行程`, text: `#行程 ${nx.replaceAll("-", "/")}` }] : []));
  const c = card(`${md(d)} ${t.name}行程`, `🧳 ${t.name} 第 ${dayNo(t, d)} 天 ${md(d)}`,
    ps.length ? ps.slice(0, 30).map(planLine) : [{ type: "text", text: `這天還沒排行程，加的方式：\n#行程 ${+d.slice(5, 7)}/${+d.slice(8)} 10:00 要做的事`, size: "sm", color: "#888888", wrap: true }], q);
  return note ? [txt(note, q), c] : [c];
}
async function tripAll(t: Trip, note = ""): Promise<Msg[]> {
  const ps = await loadPlans(t), left = daysTo(t.start_d);
  if (stale(t)) note = [note, STALE].filter(Boolean).join("\n");
  const days = [...new Set(ps.map((p) => p.d))];
  const lines = [`🧳 ${t.name} ${md(t.start_d)}～${md(t.end_d)}`, left > 0 ? `還有 ${left} 天出發！` : daysTo(t.end_d) >= 0 ? `今天是第 ${dayNo(t, todayISO())} 天` : "已經結束的旅行"];
  for (const d of days) lines.push("", `【${md(d)}】`, ...ps.filter((p) => p.d === d).map((p, i) => `${i + 1}. ${p.t ? p.t + " " : ""}${p.note}`));
  if (!days.length) lines.push("", "還沒有排行程，加的方式：", `#行程 ${+t.start_d.slice(5, 7)}/${+t.start_d.slice(8)} 10:00 要做的事`);
  const q = TRIP_QR(...days.slice(0, 11).map((d) => ({ label: `${+d.slice(5, 7)}/${+d.slice(8)}`, text: `#行程 ${d.replaceAll("-", "/")}` })));
  return [txt((note ? note + "\n\n" : "") + lines.join("\n"), q)];
}
async function trip(raw: string): Promise<Msg[]> {
  const arg = raw.trim(), ts = await loadTrips(), cur = curTrip(ts);
  if (/^(怎麼用|用法|新增)$/.test(arg)) return [txt("汪！行程是這樣記的：\n" + TRIP_HOW, TRIP_QR())];
  if (!ts.length) return [txt("汪！還沒有記任何旅行\n" + TRIP_HOW, qr({ label: "🐾 選單", text: "#" }))];
  if (!arg || /^(全部|列表|清單)$/.test(arg)) {
    if (!cur) return [txt("汪！目前沒有接下來的旅行\n" + TRIP_HOW, qr({ label: "🐾 選單", text: "#" }))];
    if (!arg && inTrip(cur, todayISO())) return tripDay(cur, todayISO());
    const out = await tripAll(cur), later = ts.filter((t) => t.end_d >= todayISO() && t.id !== cur.id);
    if (later.length) {
      out[0].text += `\n\n之後還有：\n${later.map((t) => `・${t.name} ${md(t.start_d)}～${md(t.end_d)}`).join("\n")}`;
      out[0].quickReply.items = [...later.slice(0, 3).map((t) => ({ type: "action", action: say(`🧳 ${t.name}`, `#行程 ${t.name}`) })), ...out[0].quickReply.items].slice(0, 13);
    }
    return out;
  }
  const rel = arg.match(/^(今天|今日|明天|明日|後天)$/);
  if (rel) {
    const d = todayISO(/^今/.test(rel[1]) ? 0 : /^明/.test(rel[1]) ? 1 : 2);
    const t = ts.find((x) => inTrip(x, d));
    if (t) return tripDay(t, d);
    return cur ? tripAll(cur, `汪！${rel[1]}沒有在旅行喔，下一趟是這個：`) : [txt(`汪！${rel[1]}沒有行程喔`, TRIP_QR())];
  }
  const p = parseDate(arg);
  if (p) {
    const r = resolveDate(p, ts);
    if (!r) return [txt(`汪？${p.m}/${p.d} 不在已經記的旅行裡耶：\n${ts.filter((t) => t.end_d >= todayISO()).map((t) => `・${t.name} ${md(t.start_d)}～${md(t.end_d)}`).join("\n") || "（目前沒有）"}\n\n${TRIP_HOW}`, TRIP_QR())];
    if (!p.rest) return tripDay(r.t, r.d);
    const tm = p.rest.match(/^([01]?\d|2[0-3])[:：]([0-5]\d)\s*/);
    const note = (tm ? p.rest.slice(tm[0].length) : p.rest).trim().slice(0, 200);
    if (!note) return [txt("汪？這個時間要做什麼呢？像這樣：\n#行程 3/7 13:00 賞鯨", TRIP_QR())];
    await must(sb.from("trip_plans").insert({ trip_id: r.t.id, d: r.d, t: tm ? `${tm[1].padStart(2, "0")}:${tm[2]}` : null, note }));
    return tripDay(r.t, r.d, `汪汪！${md(r.d)}加上「${note}」了 🐾`);
  }
  const hit = ts.filter((t) => norm(t.name).includes(norm(arg)));
  if (hit.length) return tripAll(hit[hit.length - 1]);
  return [txt("汪？這個行程我看不懂耶\n" + TRIP_HOW, TRIP_QR())];
}
async function tripNew(raw: string): Promise<Msg[]> {
  const bad = [txt("汪？要有名稱和日期喔，像這樣：\n#旅行 花蓮 2027/3/6-3/8", TRIP_QR())];
  const a = parseDate(raw.replace(/[~～–—至到]/g, "-").replace(/\s*-\s*(?=\d)/g, "-").replace(/(\d{4})-(\d{1,2})-(\d{1,2})/g, "$1/$2/$3").replace(/(\d{1,2}[\/月]\d{1,2}[日號]?)-(?=\d)/g, "$1 → "));
  if (!a) return bad;
  const b = parseDate(a.rest.includes("→") ? a.rest.slice(a.rest.indexOf("→")) : "");
  const name = (a.rest.split("→")[0] + " " + (b ? b.rest.replace("→", "") : "")).replace(/\s+/g, " ").trim().slice(0, 40);
  if (!name) return bad;
  let y = a.y ?? +todayISO().slice(0, 4);
  if (!a.y && iso(y, a.m, a.d) < todayISO()) y++;
  const s = iso(y, a.m, a.d);
  let e = s;
  if (b) { e = iso(b.y ?? y, b.m, b.d); if (!b.y && e < s) e = iso(y + 1, b.m, b.d); }
  if (e < s || Date.parse(e) - Date.parse(s) > 120 * 864e5) return bad;
  const old = (await loadTrips()).find((t) => norm(t.name) === norm(name) && t.end_d >= todayISO());
  const data = { name, start_d: s, end_d: e };
  await must(old ? sb.from("trips").update(data).eq("id", old.id) : sb.from("trips").insert(data));
  const t = (await loadTrips()).find((x) => norm(x.name) === norm(name) && x.start_d === s)!;
  return tripAll(t, `汪汪！${old ? "日期改好了" : "記住了"}～出去玩記得帶伴手禮 🐾`);
}
async function tripDel(raw: string): Promise<Msg[]> {
  const sure = /\s確定$/.test(raw), name = raw.replace(/\s確定$/, "").trim();
  const t = (await loadTrips()).find((x) => norm(x.name) === norm(name));
  if (!t) return [txt(`嗷嗚…找不到「${name}」這趟旅行耶，名稱要打完整喔`, TRIP_QR())];
  if (!sure) return [txt(`汪？「${t.name}」${md(t.start_d)}～${md(t.end_d)} 和裡面的行程都會刪掉，救不回來喔，確定嗎？`, qr({ label: "確定刪掉", text: `#刪旅行 ${t.name} 確定` }, { label: "先不要", text: "#行程" }))];
  await must(sb.from("trips").delete().eq("id", t.id));
  return [txt(`汪，「${t.name}」刪掉了`, TRIP_QR())];
}
async function planDel(raw: string): Promise<Msg[]> {
  const p = parseDate(raw), n = p ? parseInt(p.rest, 10) : NaN;
  const r = p && resolveDate(p, await loadTrips());
  if (!r) return [txt("汪？要這樣傳：#刪行程 3/7 2（那天的第 2 項）", TRIP_QR())];
  const ps = (await loadPlans(r.t)).filter((x) => x.d === r.d);
  const x = ps[n - 1];
  if (!x) return tripDay(r.t, r.d, "汪？要刪第幾項呢？在後面加上編號就好");
  if (x.src === "sheet" && r.t.sheet) return [txt(`汪！「${x.note}」是行程表上的，要到表上刪喔`, qr({ label: "📄 行程表", text: "#行程表" }, { label: "📋 全部行程", text: "#行程 全部" }))];
  await must(sb.from("trip_plans").delete().eq("id", x.id));
  return tripDay(r.t, r.d, `汪，${md(r.d)}的「${x.note}」刪掉了`);
}

// 生活功能的指令；不是的話回傳 null，交給後面的觀看紀錄指令
// chat：不打 # 的聊天說法，沒寫日期的（例如「生日快樂」）就不當成指令
async function home(body: string, ctx: Ctx, chat = false): Promise<Msg[] | null> {
  let m: RegExpMatchArray | null;
  if (/^(購物清單|採買清單|買什麼|要買什麼|買(完|到|好)了?|買了)$/.test(body)) return listCard("shop");
  if ((m = body.match(/^(買到了?|買了|買好了|買完了?)[\s:：]*(.+)$/s))) return listByName("shop", m[2], false);
  if ((m = body.match(/^(不買了?|不用買了?)[\s:：]*(.+)$/s))) return listByName("shop", m[2], true);
  if ((m = body.match(/^(?:要買|幫我買|買)[\s:：]*(.*)$/s))) return listAdd("shop", m[1], ctx);
  // 「代辦」是常見的打法，一起認
  if ((m = body.match(/^(?:刪|刪除|刪掉)\s*[待代]辦(?:事項)?[\s:：]*(.+)$/s))) return listByName("todo", m[1], true);
  if (/^(做完|完成|做好)了?$/.test(body)) return listCard("todo");
  if ((m = body.match(/^(?:做完了?|完成了?|做好了)[\s:：]*(.+)$/s))) return listByName("todo", m[1], false);
  if ((m = body.match(/^(?:(?:新增|加入|加|記)\s*)?[待代]辦(?:事項|清單)?[\s:：]*(.*)$/s))) return listAdd("todo", m[1], ctx);
  if ((m = body.match(/^提醒\s*(開|關)$/))) return setRemind(m[1] === "開", ctx);
  if ((m = body.match(/^(?:刪|刪除|刪掉)\s*(?:紀念日|生日|倒數)\s*(.+)$/))) return dayDel(m[1]);
  if ((m = body.match(/^(紀念日|生日|倒數)\s*(.*)$/s))) {
    if (/^(怎麼用|用法|新增)$/.test(m[2])) return [txt("汪！日子是這樣記的：\n#生日 媽媽 5/20（有寫年份會算幾歲）\n#紀念日 結婚紀念日 2020/5/20\n#倒數 考試 2027/3/1（只有一次的）\n\n刪掉：#刪紀念日 名稱\n提前提醒：#提醒開／#提醒關\n（日期都用國曆）", DAY_QR())];
    if (chat && m[2] && !parseDate(m[2])) return null;
    return m[2] ? dayAdd(m[2], m[1], ctx) : dayList();
  }
  if ((m = body.match(/^(?:刪|刪除|刪掉)\s*行程\s*(.+)$/))) return planDel(m[1]);
  if ((m = body.match(/^(?:刪|刪除|刪掉)\s*(?:旅行|旅遊)\s*(.+)$/))) return tripDel(m[1]);
  if ((m = body.match(/^行程表\s*(.*)$/s))) return tripSheet(m[1].trim());
  if ((m = body.match(/^行程\s*(.*)$/s))) return trip(m[1]);
  if ((m = body.match(/^(今天|今日|明天|明日|後天|(?:\d{4}\/)?\d{1,2}\/\d{1,2})\s*的?\s*行程$/))) return trip(m[1]);
  if ((m = body.match(/^(?:旅行|旅遊)\s*(.*)$/s))) return m[1] ? tripNew(m[1]) : trip("全部");
  return null;
}

// ---------- 指令 ----------
// 訊息裡提到名字就叫出選單
const CALL_NAMES = ["豆豆", "阿豆", "小豆仔"];
const isCall = (t: string) => CALL_NAMES.some((n) => t.includes(n));
const HELP = () =>
  [
    "汪！我是豆豆，我會記這些 🐾",
    "",
    "【生活】不打 # 也可以，像「豆豆 買牛奶」「豆豆 明天行程」",
    "#買 牛奶、衛生紙　加進購物清單",
    "#購物清單　叫出清單，買到就點一下",
    "#待辦 換燈泡、洗冷氣　加待辦事項（#待辦 叫出清單）",
    "#生日 媽媽 5/20　#紀念日 結婚 2020/5/20　#倒數 考試 2027/3/1",
    "#紀念日　看還有幾天（#提醒開／#提醒關 提前提醒）",
    "#旅行 花蓮 2027/3/6-3/8　先建一趟旅行",
    "#行程 3/7 13:00 賞鯨　加行程",
    "#行程　#行程 明天　#行程 全部　看行程",
    "#行程表 Google 試算表連結　連起來就讀表上的（#行程表 打開）",
    "",
    "【追劇和讀書】",
    "#查 作品名稱　問我看到哪了",
    "#+1 作品名稱　看完一集就跟我說",
    "#看完 作品名稱　整部看完了",
    "#觀看中　我把在看的都叼出來",
    "#新增 動畫／劇／綜藝／電影／書 名稱　加一部想看的",
    "#開始 作品名稱　開始看想看的那一部",
    "#讀到 書名 120（或 +20）　記錄讀到第幾頁",
    "#看了 節目名 5 8 12（或 5-8）　綜藝跳著看，照官方 EP 編號記",
    "#各自 作品名稱　兩個人各自記進度（#共用 改回一起記）",
    "#通知開／#通知關　App 有更新時要不要通知",
    "#（或叫「豆豆」「阿豆」「小豆仔」）　叫出按鈕選單",
    LIFF_URL ? `\n想看完整清單就點這裡汪：${LIFF_URL}` : "",
  ].join("\n").trim();

async function handle(text: string, byUserId: string | null, groupId?: string, priv = false): Promise<Msg[] | string | null> {
  const m = text.match(/^[#＃]\s*(.*)$/s);
  if (!m) return null;
  const body = m[1].trim();
  let mm: RegExpMatchArray | null;

  if (body === "" || /^(說明|選單|指令|help|menu|豆豆|阿豆|小豆仔)$/i.test(body)) return [menuCard()];
  if (/^(怎麼用|用法)$/.test(body)) return HELP();
  const life = await home(body, { uid: byUserId, groupId });
  if (life) return life;

  if (/^(觀看中|在看什麼|在看)$/.test(body)) {
    const gs = (await loadGroups(byUserId, priv)).filter((g) => g.entries.some((e) => normSt(e.status) === "watching"));
    if (!gs.length) return "嗷嗚…現在沒有在看的作品耶，要不要開一部新的？";
    const out: Msg[] = [watchingCarousel(gs, byUserId)];
    if (gs.length > 12) {
      out.unshift(txt("汪汪！在看的太多了，先叼前 12 部出來 🐾\n" + gs.slice(12).map((g) => "・" + g.s.title).join("\n")));
    }
    return out;
  }

  if ((mm = body.match(/^(查|查詢)\s*(.+)$/))) {
    const r = find(await loadGroups(byUserId, priv), mm[2]);
    if (r.many) return `汪？我找到好幾個，名字可以打完整一點嗎：\n${r.many.map((t) => "・" + t).join("\n")}`;
    if (!r.group) return `嗷嗚…翻遍了都找不到「${mm[2]}」耶`;
    const g = r.group;
    if (r.item && g.entries.length > 1) return `汪！${whoPre(r.item, byUserId)}${label(r.item)}：${progress(r.item)}${otherText(r.item, byUserId)}`;
    const lines = [g.s.title];
    if (g.entries.length > 1) lines.push(`${g.done} / ${g.goal || g.entries.length} 部已看完`);
    if (g.cur) lines.push(`${whoPre(g.cur, byUserId)}${normSt(g.cur.status) === "watching" ? (g.cur.type === "book" ? "正在讀" : "正在看") : "下一部"}：${label(g.cur, g.s.title)}（${progress(g.cur)}）${otherText(g.cur, byUserId)}`);
    else lines.push(g.s.waiting ? "全部看完了，嗷嗚～一起乖乖等續集 🐾" : "全部看完了，好棒！");
    const nm = g.s.id.startsWith("~") ? (g.cur?.title ?? g.s.title) : g.s.title;
    return [txt("汪！" + lines.join("\n"), g.cur
      ? qr(...(g.cur.type === "movie" ? [] : g.cur.type === "book" ? [{ label: "+20 頁", text: `#讀到 ${nm} +20` }] : [{ label: "+1 集", text: `#+1 ${nm}` }]),
        { label: g.cur.type === "book" ? "讀完了" : "看完了", text: `#看完 ${nm}` }, { label: "👀 觀看中", text: "#觀看中" })
      : MAIN_QR())];
  }

  if ((mm = body.match(/^(\+1|＋1)\s*(.+)$/))) {
    const r = find(await loadGroups(byUserId, priv), mm[2]);
    if (r.many) return `汪？我找到好幾個，名字可以打完整一點嗎：\n${r.many.map((t) => "・" + t).join("\n")}`;
    const it = r.item ?? r.group?.cur;
    if (!r.group) return `嗷嗚…翻遍了都找不到「${mm[2]}」耶`;
    if (!it) return `汪？「${r.group.s.title}」沒有正在看或想看的作品耶`;
    if (it.type === "movie") return `汪，「${it.title}」是電影喔，看完傳「#看完 ${it.title}」給我就好`;
    if (it.type === "book") return pageHint(it, r.group.s.id.startsWith("~") ? it.title : r.group.s.title);
    if (it.type === "variety") {
      const seen = it.seen ?? [];
      let nx = seen.length ? Math.max(...seen) + 1 : 1;
      if (it.total && nx > it.total) nx = Array.from({ length: it.total }, (_, i) => i + 1).find((e) => !seen.includes(e)) ?? it.total;
      return markSeen(it, r.group, [nx], byUserId);
    }
    const ep = (it.ep || 0) + 1;
    const patch: Partial<Item> = { ep };
    if (normSt(it.status) === "plan") patch.status = "watching";
    await saveItem(it, patch, byUserId);
    const next = { ...it, ...patch };
    let msg = `汪汪！記好了～${whoPre(it, byUserId)}${label(it)}：${progress(next)} 🐾${otherText(it, byUserId)}`;
    if (it.total && ep >= it.total) msg += `\n這季是不是看完了？傳「#看完 ${it.title}」我就幫你記起來汪`;
    const nm = r.group.s.id.startsWith("~") ? it.title : r.group.s.title;
    return [txt(msg, qr({ label: "再 +1", text: `#+1 ${nm}` }, { label: "看完了", text: `#看完 ${nm}` }, { label: "👀 觀看中", text: "#觀看中" }))];
  }

  if ((mm = body.match(/^(看完|看完了)\s*(.+)$/))) {
    const r = find(await loadGroups(byUserId, priv), mm[2]);
    if (r.many) return `汪？我找到好幾個，名字可以打完整一點嗎：\n${r.many.map((t) => "・" + t).join("\n")}`;
    if (!r.group) return `嗷嗚…翻遍了都找不到「${mm[2]}」耶`;
    const it = r.item ?? r.group.cur;
    if (!it) return `汪？「${r.group.s.title}」沒有正在看的作品耶`;
    const patch: Partial<Item> = { status: "done" };
    if (it.type !== "movie" && it.total) patch.ep = it.total;
    if (it.type === "variety" && it.total) patch.seen = Array.from({ length: it.total }, (_, i) => i + 1);
    await saveItem(it, patch, byUserId);
    return `嗷嗚～！「${it.title}」${it.type === "book" ? "讀" : "看"}完了，好棒棒 🐾`;
  }

  if ((mm = body.match(/^(看了|看過|打勾)\s*(.*)$/))) {
    const toks = mm[2].trim().split(/\s+/).filter(Boolean);
    const groups = await loadGroups(byUserId, priv);
    // 只打了作品名稱（例如「節目名 2026」），沒說是哪幾集
    const whole = groups.flatMap((g) => g.entries).find((e) => norm(e.title) === norm(mm![2]));
    if (whole?.type === "variety") {
      const o = epOff(whole);
      if (whole.epNames?.length) {
        const n = Math.max(whole.total ?? 0, whole.epNames.length);
        const all = Array.from({ length: n }, (_, i) => i + 1), seen = whole.seen ?? [];
        const left = all.filter((e) => !seen.includes(e));
        return [txt(`汪？「${whole.title}」看了哪幾集呢？\n${all.map((e) => `${seen.includes(e) ? "✅" : "⬜"} ${e + o}. ${epName(whole, e) || `第 ${e + o} 集`}`).join("\n")}\n\n點下面的按鈕，或傳：#看了 ${whole.title} ${(left[0] ?? 1) + o}`,
          qr(...left.slice(0, 13).map((e) => ({ label: epName(whole, e) || `第 ${e + o} 集`, text: `#看了 ${whole.title} ${e + o}` })), ...(left.length ? [] : [{ label: "🐾 選單", text: "#" }])))];
      }
      return `汪？「${whole.title}」看了哪幾集呢？${whole.total ? `這一年是${whole.epFrom ? " EP." : "第 "}${o + 1}～${o + whole.total}${whole.epFrom ? "" : " 集"}，` : ""}像這樣傳：\n#看了 ${whole.title} ${o + 1}`;
    }
    // 直接打單集名稱（例如 BTS in Toronto EP.1）
    const want = bare(mm[2]);
    for (const g of groups) {
      for (const e of want ? g.entries : []) {
        const i = e.type === "variety" ? (e.epNames ?? []).findIndex((_, x) => bare(epName(e, x + 1)) === want) : -1;
        if (i >= 0) return markSeen(e, g, [i + 1], byUserId);
      }
    }
    for (let k = 1; k < toks.length; k++) {
      const epToks = toks.slice(toks.length - k);
      if (!epToks.every((t) => /^(EP\.?)?[\d,，、\-~～]+集?$/i.test(t))) break;
      const r = find(groups, toks.slice(0, toks.length - k).join(" "));
      if (r.many) return `汪？我找到好幾個，名字可以打完整一點嗎：\n${r.many.map((t) => "・" + t).join("\n")}`;
      if (!r.group) continue;
      const nums = parseEps(epToks.join(","));
      if (!nums.length) break;
      let it = r.item;
      if (!it) {
        // 只打節目名稱：用 EP 編號判斷是哪一年；每年都從 EP.1 開始的年份會重複，要問一下
        const vs = r.group.entries.filter((e) => e.type === "variety");
        const hit = vs.filter((e) => nums.every((n) => inRange(e, n)));
        if (hit.length > 1) {
          return [txt(`汪？好幾年都有這個集數，是哪一年的呢？`, qr(
            ...hit.map((e) => ({ label: e.title.length > 20 ? String(e.year ?? e.title.slice(-20)) : e.title, text: `#看了 ${e.title} ${epToks.join(" ")}` })),
          ))];
        }
        it = hit[0] ?? (vs.length > 1 ? undefined : r.group.cur ?? r.group.entries[0]);
        if (!it) return `嗷嗚…「${r.group.s.title}」找不到同時有這些集數的年份耶，不同年份的要分開傳喔`;
      }
      if (it.type !== "variety") return it.type === "book" ? pageHint(it, it.title) : `汪，「${it.title}」不是綜藝喔，用「#+1 ${it.title}」一集一集記就好 🐾`;
      const cur = it;
      const ok = nums.filter((n) => inRange(cur, n));
      const range = cur.total ? `${cur.epFrom ? "EP." : "第 "}${epOff(cur) + 1}～${epOff(cur) + cur.total}${cur.epFrom ? "" : " 集"}` : "";
      if (!ok.length) return `汪？「${cur.title}」只有 ${range} 喔`;
      const out = await markSeen(cur, r.group, ok.map((n) => n - epOff(cur)), byUserId);
      if (ok.length < nums.length) out[0].text += `\n（「${cur.title}」只有 ${range}，其他的我先跳過了）`;
      return out;
    }
    return "汪？要像這樣傳：#看了 GOING SEVENTEEN 150 153\n（照官方的 EP 編號，連續的可以寫 150-153）";
  }

  if ((mm = body.match(/^(讀到|看到|頁)\s*(.+?)\s*([+＋]?\d+)\s*頁?$/))) {
    const r = find(await loadGroups(byUserId, priv), mm[2]);
    if (r.many) return `汪？我找到好幾個，名字可以打完整一點嗎：\n${r.many.map((t) => "・" + t).join("\n")}`;
    if (!r.group) return `嗷嗚…翻遍了都找不到「${mm[2]}」耶`;
    const it = r.item ?? r.group.cur;
    if (!it) return `汪？「${r.group.s.title}」沒有正在讀的書耶`;
    const nm = r.group.s.id.startsWith("~") ? it.title : r.group.s.title;
    const raw = mm[3].replace("＋", "+");
    let ep = raw.startsWith("+") ? (it.ep || 0) + parseInt(raw.slice(1), 10) : parseInt(raw, 10);
    if (it.total) ep = Math.min(ep, it.total);
    const patch: Partial<Item> = { ep };
    if (normSt(it.status) === "plan") patch.status = "watching";
    await saveItem(it, patch, byUserId);
    const next = { ...it, ...patch };
    let msg = `汪汪！記好了～${whoPre(it, byUserId)}${it.title}：${progress(next)} 🐾${otherText(it, byUserId)}`;
    if (it.total && ep >= it.total) msg += `\n是不是讀完了？傳「#看完 ${nm}」我就幫你記起來汪`;
    return [txt(msg, qr(
      { label: "+10 頁", text: `#讀到 ${nm} +10` }, { label: "+20 頁", text: `#讀到 ${nm} +20` }, { label: "+50 頁", text: `#讀到 ${nm} +50` },
      { label: "讀完了", text: `#看完 ${nm}` },
    ))];
  }
  if ((mm = body.match(/^(讀到)\s*(.+)$/))) {
    const r = find(await loadGroups(byUserId, priv), mm[2]);
    const it = r.item ?? r.group?.cur;
    if (r.group && it) return pageHint(it, r.group.s.id.startsWith("~") ? it.title : r.group.s.title);
    return "汪？要像這樣傳：#讀到 書名 120（或 +20 表示往後 20 頁）";
  }

  if ((mm = body.match(/^(新增|加入|加)\s*(.*)$/s))) {
    let rest = mm[2].trim();
    let type = "";
    const first = rest.split(/\s+/)[0] ?? "";
    for (const [re, t] of TYPE_WORDS) if (re.test(first)) { type = t; rest = rest.slice(first.length).trim(); break; }
    if (!rest) return "汪？要新增哪一部呢？像這樣傳：\n#新增 動畫 葬送的芙莉蓮\n#新增 電影 沙丘\n#新增 劇 黑暗榮耀";
    const title = rest.slice(0, 80);
    const groups = await loadGroups(byUserId, priv);
    const nq = norm(title);
    const dup = groups.find((g) => norm(g.s.title) === nq || g.entries.some((e) => norm(e.title) === nq));
    if (dup) {
      const nm = dup.s.id.startsWith("~") ? dup.entries[0].title : dup.s.title;
      return [txt(`汪！「${nm}」已經在清單裡了喔 🐾`, qr({ label: "查進度", text: `#查 ${nm}` }, { label: "👀 觀看中", text: "#觀看中" }))];
    }
    if (!type) {
      return [txt(`汪？「${title}」是哪一種呢？`, qr(
        { label: "📺 動畫", text: `#新增 動畫 ${title}` },
        { label: "🎬 電視劇", text: `#新增 劇 ${title}` },
        { label: "🎤 綜藝", text: `#新增 綜藝 ${title}` },
        { label: "🍿 電影", text: `#新增 電影 ${title}` },
        { label: "📚 書籍", text: `#新增 書 ${title}` },
      ))];
    }
    await addWork(title, type, byUserId);
    return [txt(
      `汪汪！記下來了～「${title}」（${TYPE_LABEL[type]}）放進${type === "book" ? "想讀" : "想看"}清單了 🐾\n${type === "book" ? "作者、頁數" : "季數、集數"}和封面可以請 Claude 幫忙補齊喔`,
      qr({ label: type === "book" ? "▶️ 開始讀" : "▶️ 開始看", text: `#開始 ${title}` }, { label: "👀 觀看中", text: "#觀看中" }),
    )];
  }

  if ((mm = body.match(/^(各自|分開|共用|一起)\s*(.+)$/))) {
    const split = /各自|分開/.test(mm[1]);
    const r = find(await loadGroups(byUserId, priv), mm[2]);
    if (r.many) return `汪？我找到好幾個，名字可以打完整一點嗎：\n${r.many.map((t) => "・" + t).join("\n")}`;
    if (!r.group) return `嗷嗚…翻遍了都找不到「${mm[2]}」耶`;
    const targets = r.item ? [r.item] : r.group.entries;
    const now = Date.now();
    for (const e of targets) {
      const raw = e._raw ?? e;
      if (!!raw.split === split) continue;
      let next: Item;
      if (split) {
        const per: NonNullable<Item["per"]> = {};
        for (const u of MEMBER_NAMES.keys()) per[u] = { status: raw.status ?? "plan", ep: raw.ep ?? 0, rating: raw.rating ?? 0, seen: raw.seen ?? [], updated: now };
        next = { ...raw, split: true, per, updated: now };
      } else {
        const mine = (byUserId && raw.per?.[byUserId]) || {};
        next = { ...raw, ...mine, split: false, updated: now };
        delete next.per;
      }
      delete next._raw;
      const { id, ...data } = next;
      const { error } = await sb.from("items").update({ data, updated_by: byUserId }).eq("id", id);
      if (error) throw new Error("db");
    }
    const nm = r.item ? r.item.title : r.group.s.title;
    return split
      ? `汪汪！「${nm}」改成各自記進度了 🐾\n之後誰傳指令就記誰的，我回覆時也會告訴你對方到哪了`
      : `汪！「${nm}」改回一起記了，現在用的是傳指令的人的進度 🐾`;
  }

  if ((mm = body.match(/^(開始|開始看)\s*(.+)$/))) {
    const r = find(await loadGroups(byUserId, priv), mm[2]);
    if (r.many) return `汪？我找到好幾個，名字可以打完整一點嗎：\n${r.many.map((t) => "・" + t).join("\n")}`;
    if (!r.group) return `嗷嗚…翻遍了都找不到「${mm[2]}」耶`;
    const it = r.item ?? r.group.cur;
    if (!it) return `汪？「${r.group.s.title}」沒有想看的作品耶`;
    const nm = r.group.s.id.startsWith("~") ? it.title : r.group.s.title;
    if (normSt(it.status) === "watching") {
      if (it.type === "book") return pageHint(it, nm);
      return [txt(`汪！「${label(it)}」本來就在看了喔：${progress(it)}`, qr({ label: "+1 集", text: `#+1 ${nm}` }, { label: "👀 觀看中", text: "#觀看中" }))];
    }
    await saveItem(it, { status: "watching" }, byUserId);
    if (it.type === "book") {
      return [txt(`汪汪！開始讀「${it.title}」囉～讀到哪跟我說 🐾`, qr(
        { label: "+10 頁", text: `#讀到 ${nm} +10` }, { label: "+20 頁", text: `#讀到 ${nm} +20` }, { label: "👀 觀看中", text: "#觀看中" },
      ))];
    }
    return [txt(`汪汪！開始看「${label(it)}」囉～看完一集記得跟我說 🐾`, qr(
      ...(it.type === "movie" ? [] : [{ label: "+1 集", text: `#+1 ${nm}` }]),
      { label: "看完了", text: `#看完 ${nm}` }, { label: "👀 觀看中", text: "#觀看中" },
    ))];
  }

  return [txt("汪？這個我聽不懂耶…點下面的按鈕看看我會什麼 🐾"), menuCard()];
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  if (new URL(req.url).searchParams.has("flush")) {
    await flushNotes();
    return new Response("ok");
  }
  if (new URL(req.url).searchParams.has("remind")) {
    await flushReminders();
    const t = curTrip(await loadTrips().catch(() => []));
    if (t?.sheet) await syncSheet(t); // 順便存一份最新的行程表，之後讀不到時有得用
    return new Response("ok");
  }
  const body = await req.text();
  if (!(await validSignature(body, req.headers.get("x-line-signature")))) {
    return new Response("bad signature", { status: 401 });
  }
  const { events = [] } = JSON.parse(body);
  for (const ev of events) {
    try {
      const isPb = ev.type === "postback" && typeof ev.postback?.data === "string";
      if (!isPb && (ev.type !== "message" || ev.message?.type !== "text") || !ev.replyToken) continue;
      const text: string = isPb ? "" : ev.message.text.trim();
      if (!isPb && !/^[#＃]/.test(text) && !isCall(text)) continue; // 平常聊天不理
      const lineId: string | undefined = ev.source?.userId;
      if (!lineId) continue;
      const { data: member } = await sb.from("members")
        .select("user_id,approved").eq("line_user_id", lineId).maybeSingle();
      if (!member?.approved) continue; // 不是成員就不理
      if (isPb) {
        const u = ev.postback.data.match(/^(shop|todo):undo:([\d,]+)$/), p = ev.postback.data.match(/^(shop|todo):(done|all):(\d+)$/);
        if (u) {
          await must(sb.from("shopping").update({ done: false, done_at: null }).in("id", u[2].split(",").map(Number)));
          await reply(ev.replyToken, await listCard(u[1] as ListKind, "汪！放回清單了"));
        } else if (p) await reply(ev.replyToken, await listPostback(p[1] as ListKind, p[2], +p[3]));
        continue;
      }
      // 「豆豆 買牛奶」：叫名字開頭，後面接生活功能的話就直接做；其他的照舊叫出選單
      const call = text.match(/^(?:豆豆|阿豆|小豆仔)[\s　,，、!！~～:：]*(.+)$/s);
      if (call) {
        const life = await home(call[1].trim(), { uid: member.user_id ?? null, groupId: ev.source?.groupId }, true);
        if (life) { await reply(ev.replyToken, life); continue; }
      }
      const nt = text.match(/^[#＃]\s*通知\s*(開|關)?/);
      if (nt) {
        await reply(ev.replyToken, [txt(nt[1] ? await setNotify(nt[1] === "開", ev.source?.groupId) : "汪？傳「#通知開」或「#通知關」",
          qr({ label: "🔔 通知開", text: "#通知開" }, { label: "🔕 通知關", text: "#通知關" }, { label: "🐾 選單", text: "#" }))]);
        continue;
      }
      const out = await handle(/^[#＃]/.test(text) ? text : "#", member.user_id ?? null, ev.source?.groupId, ev.source?.type === "user");
      if (out) await reply(ev.replyToken, typeof out === "string" ? [txt(out)] : out);
    } catch (_e) {
      console.error(_e);
      if (ev.replyToken) await reply(ev.replyToken, [txt("嗷嗚…我好像跌倒了，等一下再試一次好嗎？")]);
    }
  }
  return new Response("ok");
});
