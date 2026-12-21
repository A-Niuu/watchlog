// line-webhook：聊天室裡的觀看紀錄機器人
// 只回應「#」或「＃」開頭的指令，平常聊天一律不理，也只回應已核准的成員。
//
//   #查 輝夜姬        查系列進度
//   #+1 輝夜姬        正在看的那一部加一集
//   #看完 輝夜姬      把正在看的那一部標記為看完
//   #觀看中           列出所有觀看中的系列
//   #說明             列出指令和 App 連結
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

async function reply(replyToken: string, text: string) {
  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ replyToken, messages: [{ type: "text", text: text.slice(0, 4900) }] }),
  });
}

// ---------- 資料 ----------
type Item = {
  id: string; sid?: string; title: string; type: string; status?: string;
  season?: number | null; ep?: number | null; total?: number | null;
  year?: number | null; order?: number | null; created?: number; updated?: number;
};
type Series = { id: string; title: string; waiting?: boolean };
type Group = { s: Series; entries: Item[]; cur: Item | null; done: number; goal: number };

const ESL: Record<string, string> = { watching: "觀看中", plan: "想看", done: "已看完", dropped: "棄坑", skip: "不打算看" };
const normSt = (s?: string) => (s === "waiting" ? "done" : s && ESL[s] ? s : "watching");
const norm = (s: string) => s.toLowerCase().replace(/[\s　・:：\-－_]/g, "");

async function loadGroups(): Promise<Group[]> {
  const [si, ii] = await Promise.all([
    sb.from("series").select("id,data"),
    sb.from("items").select("id,data"),
  ]);
  if (si.error || ii.error) throw new Error("db");
  const groups = new Map<string, Group>();
  for (const r of si.data) groups.set(r.id, { s: { ...r.data, id: r.id }, entries: [], cur: null, done: 0, goal: 0 });
  for (const r of ii.data) {
    const it: Item = { ...r.data, id: r.id };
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
  if (st === "done") return "已看完";
  if (st === "plan" && !it.ep) return "還沒開始";
  return `第 ${it.ep || 0} 集${it.total ? `／共 ${it.total} 集` : ""}`;
}
// 作品名稱；跟系列同名而且有季數時補上「第 N 季」
function label(it: Item, seriesTitle?: string) {
  const same = !seriesTitle || it.title === seriesTitle;
  return same && it.season && !/第.+季|season/i.test(it.title) ? `${it.title} 第 ${it.season} 季` : it.title;
}

// 找要操作的對象：先看作品名稱是否只對到一部，再看系列名稱
function find(groups: Group[], q: string): { group?: Group; item?: Item; many?: string[] } {
  const nq = norm(q);
  if (!nq) return {};
  const itemHits = groups.flatMap((g) => g.entries.filter((e) => norm(e.title).includes(nq)).map((e) => ({ g, e })));
  const exactItem = itemHits.filter((h) => norm(h.e.title) === nq);
  if (exactItem.length === 1) return { group: exactItem[0].g, item: exactItem[0].e };
  const seriesHits = groups.filter((g) => norm(g.s.title).includes(nq));
  const exactSeries = seriesHits.filter((g) => norm(g.s.title) === nq);
  if (exactSeries.length === 1) return { group: exactSeries[0] };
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
  const { id, ...data } = { ...it, ...patch, updated: Date.now() };
  const { error } = await sb.from("items").update({ data, updated_by: byUserId }).eq("id", id);
  if (error) throw new Error("db");
}

// ---------- 指令 ----------
const HELP = () =>
  [
    "汪！我是豆豆，會幫你們記追劇進度 🐾",
    "",
    "#查 作品名稱　問我看到哪了",
    "#+1 作品名稱　看完一集就跟我說",
    "#看完 作品名稱　整部看完了",
    "#觀看中　我把在看的都叼出來",
    LIFF_URL ? `\n想看完整清單就點這裡汪：${LIFF_URL}` : "",
  ].join("\n").trim();

async function handle(text: string, byUserId: string | null): Promise<string | null> {
  const m = text.match(/^[#＃]\s*(.*)$/s);
  if (!m) return null;
  const body = m[1].trim();
  let mm: RegExpMatchArray | null;

  if (/^(說明|指令|help)$/i.test(body)) return HELP();

  if (/^(觀看中|在看什麼|在看)$/.test(body)) {
    const gs = (await loadGroups()).filter((g) => g.entries.some((e) => normSt(e.status) === "watching"));
    if (!gs.length) return "嗷嗚…現在沒有在看的作品耶，要不要開一部新的？";
    return "汪汪！現在在看的有：\n" + gs.map((g) => {
      const e = g.entries.find((x) => normSt(x.status) === "watching")!;
      return `・${label(e, g.s.title)}：${progress(e)}`;
    }).join("\n") + "\n\n看完一集記得跟我說喔 🐾";
  }

  if ((mm = body.match(/^(查|查詢)\s*(.+)$/))) {
    const r = find(await loadGroups(), mm[2]);
    if (r.many) return `汪？我找到好幾個，名字可以打完整一點嗎：\n${r.many.map((t) => "・" + t).join("\n")}`;
    if (!r.group) return `嗷嗚…翻遍了都找不到「${mm[2]}」耶`;
    const g = r.group;
    if (r.item && g.entries.length > 1) return `汪！${label(r.item)}：${progress(r.item)}`;
    const lines = [g.s.title];
    if (g.entries.length > 1) lines.push(`${g.done} / ${g.goal || g.entries.length} 部已看完`);
    if (g.cur) lines.push(`${normSt(g.cur.status) === "watching" ? "正在看" : "下一部"}：${label(g.cur, g.s.title)}（${progress(g.cur)}）`);
    else lines.push(g.s.waiting ? "全部看完了，嗷嗚～一起乖乖等續集 🐾" : "全部看完了，好棒！");
    return "汪！" + lines.join("\n");
  }

  if ((mm = body.match(/^(\+1|＋1)\s*(.+)$/))) {
    const r = find(await loadGroups(), mm[2]);
    if (r.many) return `汪？我找到好幾個，名字可以打完整一點嗎：\n${r.many.map((t) => "・" + t).join("\n")}`;
    const it = r.item ?? r.group?.cur;
    if (!r.group) return `嗷嗚…翻遍了都找不到「${mm[2]}」耶`;
    if (!it) return `汪？「${r.group.s.title}」沒有正在看或想看的作品耶`;
    if (it.type === "movie") return `汪，「${it.title}」是電影喔，看完傳「#看完 ${it.title}」給我就好`;
    const ep = (it.ep || 0) + 1;
    const patch: Partial<Item> = { ep };
    if (normSt(it.status) === "plan") patch.status = "watching";
    await saveItem(it, patch, byUserId);
    const next = { ...it, ...patch };
    let msg = `汪汪！記好了～${label(it)}：${progress(next)} 🐾`;
    if (it.total && ep >= it.total) msg += `\n這季是不是看完了？傳「#看完 ${it.title}」我就幫你記起來汪`;
    return msg;
  }

  if ((mm = body.match(/^(看完|看完了)\s*(.+)$/))) {
    const r = find(await loadGroups(), mm[2]);
    if (r.many) return `汪？我找到好幾個，名字可以打完整一點嗎：\n${r.many.map((t) => "・" + t).join("\n")}`;
    if (!r.group) return `嗷嗚…翻遍了都找不到「${mm[2]}」耶`;
    const it = r.item ?? r.group.cur;
    if (!it) return `汪？「${r.group.s.title}」沒有正在看的作品耶`;
    const patch: Partial<Item> = { status: "done" };
    if (it.type !== "movie" && it.total) patch.ep = it.total;
    await saveItem(it, patch, byUserId);
    return `嗷嗚～！「${it.title}」看完了，好棒棒 🐾`;
  }

  return `汪？這個我聽不懂耶…傳「#說明」看看我會什麼`;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  const body = await req.text();
  if (!(await validSignature(body, req.headers.get("x-line-signature")))) {
    return new Response("bad signature", { status: 401 });
  }
  const { events = [] } = JSON.parse(body);
  for (const ev of events) {
    try {
      if (ev.type !== "message" || ev.message?.type !== "text" || !ev.replyToken) continue;
      const text: string = ev.message.text.trim();
      if (!/^[#＃]/.test(text)) continue; // 平常聊天不理
      const lineId: string | undefined = ev.source?.userId;
      if (!lineId) continue;
      const { data: member } = await sb.from("members")
        .select("user_id,approved").eq("line_user_id", lineId).maybeSingle();
      if (!member?.approved) continue; // 不是成員就不理
      const out = await handle(text, member.user_id ?? null);
      if (out) await reply(ev.replyToken, out);
    } catch (_e) {
      if (ev.replyToken) await reply(ev.replyToken, "嗷嗚…我好像跌倒了，等一下再試一次好嗎？");
    }
  }
  return new Response("ok");
});
