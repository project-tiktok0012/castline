// connect: เชื่อมช่องด้วย OAuth ทางการของแต่ละแพลตฟอร์ม
//   POST /functions/v1/connect                 { provider: "meta" | "tiktok" | "google" }  -> { url }   (ต้องล็อกอิน)
//   GET  /functions/v1/connect/callback/<provider>?code=..&state=..                         -> กลับไปหน้าเว็บ
// Deploy: supabase functions deploy connect --no-verify-jwt   (callback ถูกเรียกจากเบราว์เซอร์โดยไม่มี JWT เราตรวจ JWT เองตอน start)
import { admin, cors, env, envOpt, form, GRAPH, GRAPH_VERSION, json, readJson, userFromRequest } from "../_shared/common.ts";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";

type Provider = "meta" | "tiktok" | "google";
const PROVIDERS: Provider[] = ["meta", "tiktok", "google"];

const META_SCOPES = [
  "pages_show_list", "pages_read_engagement", "pages_manage_posts",
  "instagram_basic", "instagram_content_publish", "business_management",
  "read_insights", "instagram_manage_insights", // หน้าสถิติ: ยอดวิว/รีช
].join(",");
const TIKTOK_SCOPES = "user.info.basic,user.info.stats,video.list,video.publish,video.upload"; // stats + list ใช้กับหน้าสถิติ
const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
].join(" ");

const redirectUri = (p: Provider) => `${env("SUPABASE_URL")}/functions/v1/connect/callback/${p}`;
const appUrl = () => env("APP_URL"); // เช่น https://tawantingle007-eng.github.io/castline/

function backToApp(params: Record<string, string>) {
  const u = new URL(appUrl());
  u.hash = "accounts?" + new URLSearchParams(params).toString();
  return new Response(null, { status: 302, headers: { Location: u.toString() } });
}

function authUrl(p: Provider, state: string): string {
  if (p === "meta") {
    const q = form({
      client_id: env("META_APP_ID"), redirect_uri: redirectUri(p), state, response_type: "code",
      scope: META_SCOPES, config_id: envOpt("META_LOGIN_CONFIG_ID"),
    });
    return `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?${q}`;
  }
  if (p === "tiktok") {
    const q = form({ client_key: env("TIKTOK_CLIENT_KEY"), scope: TIKTOK_SCOPES, response_type: "code", redirect_uri: redirectUri(p), state });
    return `https://www.tiktok.com/v2/auth/authorize/?${q}`;
  }
  const q = form({
    client_id: env("GOOGLE_CLIENT_ID"), redirect_uri: redirectUri(p), response_type: "code", scope: GOOGLE_SCOPES,
    access_type: "offline", prompt: "consent select_account", include_granted_scopes: "true", state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

type Acc = {
  platform: "facebook" | "instagram" | "tiktok" | "youtube";
  external_id: string; name: string; handle?: string | null; avatar_url?: string | null; meta?: Record<string, unknown>;
  access_token: string; refresh_token?: string | null; expires_at?: string | null; refresh_expires_at?: string | null;
};

async function saveAccounts(db: SupabaseClient, userId: string, accs: Acc[]) {
  for (const a of accs) {
    const { data, error } = await db.from("social_accounts").upsert({
      user_id: userId, platform: a.platform, external_id: a.external_id, name: a.name,
      handle: a.handle ?? null, avatar_url: a.avatar_url ?? null, meta: a.meta ?? {}, status: "active",
      connected_at: new Date().toISOString(),
    }, { onConflict: "user_id,platform,external_id" }).select("id").single();
    if (error) throw new Error(error.message);
    const { error: e2 } = await db.from("account_secrets").upsert({
      account_id: data.id, access_token: a.access_token, refresh_token: a.refresh_token ?? null,
      expires_at: a.expires_at ?? null, refresh_expires_at: a.refresh_expires_at ?? null, updated_at: new Date().toISOString(),
    });
    if (e2) throw new Error(e2.message);
  }
}

const inSeconds = (s?: number) => (s ? new Date(Date.now() + s * 1000).toISOString() : null);

// ---------- Meta: เพจ Facebook + Instagram ที่ผูกกับเพจ (ได้หลายช่องจากการล็อกอินครั้งเดียว) ----------
async function metaAccounts(code: string): Promise<Acc[]> {
  const id = env("META_APP_ID"), secret = env("META_APP_SECRET");
  const t1 = await readJson(await fetch(`${GRAPH}/oauth/access_token?${form({ client_id: id, client_secret: secret, redirect_uri: redirectUri("meta"), code })}`));
  if (!t1.access_token) throw new Error(t1.error?.message ?? "Meta token exchange failed");
  // แลกเป็นโทเคนอายุยาว: Page token ที่ได้จากโทเคนนี้จะไม่หมดอายุ
  const t2 = await readJson(await fetch(`${GRAPH}/oauth/access_token?${form({ grant_type: "fb_exchange_token", client_id: id, client_secret: secret, fb_exchange_token: t1.access_token })}`));
  const userToken = t2.access_token ?? t1.access_token;

  const fields = "id,name,access_token,picture.type(large){url},instagram_business_account{id,username,name,profile_picture_url}";
  const out: Acc[] = [];
  let next: string | null = `${GRAPH}/me/accounts?${form({ fields, limit: 100, access_token: userToken })}`;
  while (next) {
    const r = await readJson(await fetch(next));
    if (r.error) throw new Error(r.error.message);
    for (const pg of r.data ?? []) {
      out.push({
        platform: "facebook", external_id: pg.id, name: pg.name, avatar_url: pg.picture?.data?.url ?? null,
        meta: { page_id: pg.id }, access_token: pg.access_token,
      });
      const ig = pg.instagram_business_account;
      if (ig?.id) {
        out.push({
          platform: "instagram", external_id: ig.id, name: ig.name || ig.username, handle: ig.username ? "@" + ig.username : null,
          avatar_url: ig.profile_picture_url ?? null, meta: { page_id: pg.id, page_name: pg.name }, access_token: pg.access_token,
        });
      }
    }
    next = r.paging?.next ?? null;
  }
  if (!out.length) throw new Error("ไม่พบเพจ Facebook ที่คุณเป็นแอดมิน (ตอนกดยินยอม ต้องติ๊กเลือกเพจด้วย)");
  return out;
}

// ---------- TikTok: 1 การล็อกอิน = 1 บัญชี (เชื่อมซ้ำเพื่อเพิ่มบัญชี) ----------
async function tiktokAccounts(code: string): Promise<Acc[]> {
  const r = await readJson(await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form({ client_key: env("TIKTOK_CLIENT_KEY"), client_secret: env("TIKTOK_CLIENT_SECRET"), code, grant_type: "authorization_code", redirect_uri: redirectUri("tiktok") }),
  }));
  if (!r.access_token) throw new Error(r.error_description ?? r.error ?? "TikTok token exchange failed");
  const u = await readJson(await fetch("https://open.tiktokapis.com/v2/user/info/?fields=open_id,avatar_url,display_name", {
    headers: { Authorization: `Bearer ${r.access_token}` },
  }));
  const user = u.data?.user ?? {};
  return [{
    platform: "tiktok", external_id: r.open_id ?? user.open_id, name: user.display_name ?? "TikTok", avatar_url: user.avatar_url ?? null,
    meta: { scope: r.scope }, access_token: r.access_token, refresh_token: r.refresh_token,
    expires_at: inSeconds(r.expires_in), refresh_expires_at: inSeconds(r.refresh_expires_in),
  }];
}

// ---------- Google / YouTube: ตอนยินยอม Google ให้เลือกช่อง (รวม Brand Account) ได้ทีละช่อง ----------
async function googleAccounts(code: string): Promise<Acc[]> {
  const r = await readJson(await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form({ client_id: env("GOOGLE_CLIENT_ID"), client_secret: env("GOOGLE_CLIENT_SECRET"), code, grant_type: "authorization_code", redirect_uri: redirectUri("google") }),
  }));
  if (!r.access_token) throw new Error(r.error_description ?? r.error ?? "Google token exchange failed");
  const ch = await readJson(await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
    headers: { Authorization: `Bearer ${r.access_token}` },
  }));
  if (ch.error) throw new Error(ch.error.message);
  const items = ch.items ?? [];
  if (!items.length) throw new Error("บัญชี Google นี้ยังไม่มีช่อง YouTube");
  return items.map((c: any) => ({
    platform: "youtube" as const, external_id: c.id, name: c.snippet?.title ?? "YouTube",
    handle: c.snippet?.customUrl ?? null, avatar_url: c.snippet?.thumbnails?.default?.url ?? null,
    meta: {}, access_token: r.access_token, refresh_token: r.refresh_token ?? null, expires_at: inSeconds(r.expires_in),
  }));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();
  const url = new URL(req.url);
  const cb = url.pathname.match(/\/callback\/(meta|tiktok|google)\/?$/);

  // ----- ขากลับจากหน้า OAuth -----
  if (cb) {
    const provider = cb[1] as Provider;
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code");
    const err = url.searchParams.get("error_description") ?? url.searchParams.get("error");
    try {
      const { data: st } = await db.from("oauth_states").delete().eq("state", state).eq("provider", provider).select().maybeSingle();
      if (!st) throw new Error("ลิงก์เชื่อมต่อหมดอายุ ลองกดเชื่อมใหม่");
      if (Date.now() - new Date(st.created_at).getTime() > 15 * 60_000) throw new Error("ลิงก์เชื่อมต่อหมดอายุ ลองกดเชื่อมใหม่");
      if (err || !code) throw new Error(err ?? "ยกเลิกการเชื่อมต่อ");
      const accs = provider === "meta" ? await metaAccounts(code) : provider === "tiktok" ? await tiktokAccounts(code) : await googleAccounts(code);
      await saveAccounts(db, st.user_id, accs);
      return backToApp({ connected: String(accs.length), provider });
    } catch (e) {
      return backToApp({ error: (e as Error).message, provider });
    }
  }

  // ----- เริ่มเชื่อมต่อ -----
  if (req.method !== "POST") return json({ error: "not found" }, 404);
  const userId = await userFromRequest(db, req);
  if (!userId) return json({ error: "กรุณาเข้าสู่ระบบ" }, 401);
  const { provider } = await req.json().catch(() => ({}));
  if (!PROVIDERS.includes(provider)) return json({ error: "provider ไม่ถูกต้อง" }, 400);
  try {
    const state = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
    await db.from("oauth_states").delete().lt("created_at", new Date(Date.now() - 3600_000).toISOString());
    const { error } = await db.from("oauth_states").insert({ state, user_id: userId, provider });
    if (error) throw new Error(error.message);
    return json({ url: authUrl(provider, state) });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
