// auth-line：用 LINE 身分登入觀看紀錄
// 1. 向 LINE 驗證 App 送來的 ID Token
// 2. 第一次登入的人自動加進 members（未核准）
// 3. 已核准的人：建立／找到對應的 Supabase 使用者，回傳一次性的登入代碼
//
// 需要的環境變數（Secrets）：
//   LINE_LOGIN_CHANNEL_ID   LINE Login Channel 的 Channel ID
//   SUPABASE_URL、SUPABASE_SECRET_KEYS 由 Supabase 自動提供
//
// 部署：supabase functions deploy auth-line --no-verify-jwt

import { createClient } from "npm:@supabase/supabase-js@2";

const CHANNEL_ID = Deno.env.get("LINE_LOGIN_CHANNEL_ID")!;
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

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// 每個 LINE 使用者對應一個不會收信的內部 Email，只用來建立 Supabase 使用者
const emailOf = (lineId: string) => `line-${lineId.toLowerCase()}@example.com`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  let idToken = "";
  try {
    idToken = (await req.json()).idToken ?? "";
  } catch { /* 下面會擋 */ }
  if (!idToken) return json({ error: "missing_token" }, 400);

  // 1. 向 LINE 驗證 ID Token
  const v = await fetch("https://api.line.me/oauth2/v2.1/verify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id_token: idToken, client_id: CHANNEL_ID }),
  });
  if (!v.ok) return json({ error: "invalid_token" }, 401);
  const profile = await v.json() as { sub: string; name?: string };
  const lineId = profile.sub;

  // 2. 找成員資料，沒有就建一筆待核准
  let { data: member, error } = await sb.from("members")
    .select("line_user_id,user_id,name,approved").eq("line_user_id", lineId).maybeSingle();
  if (error) return json({ error: "db" }, 500);
  if (!member) {
    const ins = await sb.from("members")
      .insert({ line_user_id: lineId, name: profile.name ?? "", approved: false })
      .select("line_user_id,user_id,name,approved").single();
    if (ins.error) return json({ error: "db" }, 500);
    member = ins.data;
  }
  if (!member.approved) return json({ status: "pending", name: member.name });

  // 3. 確保有對應的 Supabase 使用者
  const email = emailOf(lineId);
  let userId = member.user_id as string | null;
  if (!userId) {
    const created = await sb.auth.admin.createUser({
      email,
      email_confirm: true,
      user_metadata: { line_user_id: lineId },
    });
    if (created.error) return json({ error: "create_user" }, 500);
    userId = created.data.user.id;
    await sb.from("members").update({ user_id: userId }).eq("line_user_id", lineId);
  }

  // 產生一次性登入代碼，App 用 verifyOtp 換成正式的登入狀態
  const link = await sb.auth.admin.generateLink({ type: "magiclink", email });
  if (link.error) return json({ error: "link" }, 500);
  return json({ status: "ok", token_hash: link.data.properties.hashed_token, name: member.name });
});
