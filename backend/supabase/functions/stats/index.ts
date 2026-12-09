// stats: ดึงยอดเอนเกจของแต่ละช่อง (ผู้ติดตาม) และของแต่ละคลิปที่โพสต์ผ่าน Castline
//   - หน้าเว็บกด "อัปเดตยอดตอนนี้"  body { action: "refresh" }  (ต้องล็อกอิน ดึงเฉพาะช่องของตัวเอง)
//   - pg_cron เรียกวันละครั้ง พร้อม header x-cron-secret  body { action: "refresh" }  (ทุกผู้ใช้)
// ผลเก็บใน account_stats (ภาพรวมรายวันของช่อง) และ target_stats (ยอดล่าสุดของแต่ละคลิป) ผู้ใช้อ่านได้เฉพาะของตัวเอง
// สิทธิ์ที่ต้องมี: Meta instagram_manage_insights/read_insights, TikTok user.info.stats + video.list, YouTube youtube.readonly
//   ช่องที่เชื่อมก่อนเพิ่มสิทธิ์จะได้แค่บางยอด จนกว่าจะเชื่อมช่องใหม่
// Deploy: supabase functions deploy stats --no-verify-jwt
import { admin, cors, env, form, GRAPH, json, readJson, userFromRequest } from "../_shared/common.ts";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";

type Acc = { id: string; user_id: string; platform: string; external_id: string; handle: string | null; meta: Record<string, any> };
type Sec = { account_id: string; access_token: string; refresh_token: string | null; expires_at: string | null };
type Tgt = { id: string; remote_id: string; published_at: string | null };
type M = { views?: number | null; likes?: number | null; comments?: number | null; shares?: number | null; saves?: number | null; reach?: number | null; watch_rate?: number | null };
type AccStat = { followers?: number | null; total_views?: number | null; total_likes?: number | null; videos?: number | null };

const DAYS = 60;            // ดึงยอดคลิปที่ลงภายใน 60 วัน
const MAX_PER_ACC = 60;
const n = (v: unknown): number | null => (v === undefined || v === null || v === "" || isNaN(Number(v)) ? null : Number(v));
const today = () => new Date().toISOString().slice(0, 10);

// ---------- โทเคน ----------
async function tiktokToken(db: SupabaseClient, s: Sec): Promise<string> {
  if (s.expires_at && new Date(s.expires_at).getTime() > Date.now() + 5 * 60_000) return s.access_token;
  if (!s.refresh_token) throw new Error("TikTok: โทเคนหมดอายุ เชื่อมบัญชีใหม่");
  const r = await readJson(await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form({ client_key: env("TIKTOK_CLIENT_KEY"), client_secret: env("TIKTOK_CLIENT_SECRET"), grant_type: "refresh_token", refresh_token: s.refresh_token }),
  }));
  if (!r.access_token) throw new Error("TikTok: ต่ออายุโทเคนไม่ได้ เชื่อมบัญชีใหม่");
  const upd = {
    access_token: r.access_token, refresh_token: r.refresh_token ?? s.refresh_token,
    expires_at: new Date(Date.now() + r.expires_in * 1000).toISOString(),
    refresh_expires_at: r.refresh_expires_in ? new Date(Date.now() + r.refresh_expires_in * 1000).toISOString() : null,
    updated_at: new Date().toISOString(),
  };
  await db.from("account_secrets").update(upd).eq("account_id", s.account_id);
  return r.access_token;
}
async function googleToken(db: SupabaseClient, s: Sec): Promise<string> {
  if (s.expires_at && new Date(s.expires_at).getTime() > Date.now() + 5 * 60_000) return s.access_token;
  if (!s.refresh_token) throw new Error("YouTube: โทเคนหมดอายุ เชื่อมช่องใหม่");
  const r = await readJson(await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form({ client_id: env("GOOGLE_CLIENT_ID"), client_secret: env("GOOGLE_CLIENT_SECRET"), grant_type: "refresh_token", refresh_token: s.refresh_token }),
  }));
  if (!r.access_token) throw new Error("YouTube: ต่ออายุโทเคนไม่ได้ เชื่อมช่องใหม่");
  await db.from("account_secrets").update({ access_token: r.access_token, expires_at: new Date(Date.now() + r.expires_in * 1000).toISOString(), updated_at: new Date().toISOString() }).eq("account_id", s.account_id);
  return r.access_token;
}

// ---------- Meta ----------
async function g(path: string, token: string, params: Record<string, string> = {}) {
  const j = await readJson(await fetch(`${GRAPH}/${path}?${form({ ...params, access_token: token })}`));
  if (j.error) throw new Error(`Meta: ${j.error.message} (code ${j.error.code})`);
  return j;
}
const tryG = async (path: string, token: string, params: Record<string, string> = {}) => { try { return await g(path, token, params); } catch { return null; } };
const insightVal = (j: any, name: string) => n(j?.data?.find((x: any) => x.name === name)?.values?.[0]?.value);

async function facebook(acc: Acc, s: Sec, tg: Tgt[]) {
  const tok = s.access_token, out = new Map<string, M>();
  const a = await g(acc.external_id, tok, { fields: "followers_count,fan_count" });
  for (const t of tg) {
    const isPost = t.remote_id.includes("_");
    const base = await tryG(t.remote_id, tok, { fields: isPost ? "shares,likes.summary(true).limit(0),comments.summary(true).limit(0)" : "likes.summary(true).limit(0),comments.summary(true).limit(0)" });
    if (!base) continue;
    let views: number | null = null;
    if (!isPost) views = insightVal(await tryG(`${t.remote_id}/video_insights`, tok, { metric: "total_video_views" }), "total_video_views");
    else views = insightVal(await tryG(`${t.remote_id}/insights`, tok, { metric: "post_media_view" }), "post_media_view");
    out.set(t.id, { views, likes: n(base.likes?.summary?.total_count), comments: n(base.comments?.summary?.total_count), shares: n(base.shares?.count) ?? (isPost ? 0 : null) });
  }
  return { acc: { followers: n(a.followers_count) ?? n(a.fan_count) } as AccStat, posts: out };
}

async function instagram(acc: Acc, s: Sec, tg: Tgt[]) {
  const tok = s.access_token, out = new Map<string, M>();
  const a = await g(acc.external_id, tok, { fields: "followers_count,media_count" });
  for (const t of tg) {
    const base = await tryG(t.remote_id, tok, { fields: "like_count,comments_count" });
    if (!base) continue;
    const ins = await tryG(`${t.remote_id}/insights`, tok, { metric: "views,reach,saved,shares" });
    out.set(t.id, { views: insightVal(ins, "views"), reach: insightVal(ins, "reach"), saves: insightVal(ins, "saved"), shares: insightVal(ins, "shares"), likes: n(base.like_count), comments: n(base.comments_count) });
  }
  return { acc: { followers: n(a.followers_count), videos: n(a.media_count) } as AccStat, posts: out };
}

// ---------- TikTok (ทางการ) ----------
async function tt(token: string, path: string, body: unknown) {
  const j = await readJson(await fetch(`https://open.tiktokapis.com${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" }, body: body ? JSON.stringify(body) : undefined,
  }));
  if (j.error?.code && j.error.code !== "ok") throw new Error(`TikTok: ${j.error.message || j.error.code}`);
  return j.data ?? {};
}
async function tiktok(db: SupabaseClient, s: Sec, tg: Tgt[]) {
  const tok = await tiktokToken(db, s), out = new Map<string, M>();
  let acc: AccStat = {};
  try {
    const r = await readJson(await fetch("https://open.tiktokapis.com/v2/user/info/?fields=follower_count,likes_count,video_count", { headers: { Authorization: `Bearer ${tok}` } }));
    const u = r.data?.user ?? {};
    acc = { followers: n(u.follower_count), total_likes: n(u.likes_count), videos: n(u.video_count) };
  } catch { /* ยังไม่มีสิทธิ์ user.info.stats */ }
  const ids = tg.filter((t) => /^\d{10,}$/.test(t.remote_id));
  for (let i = 0; i < ids.length; i += 20) {
    const chunk = ids.slice(i, i + 20);
    try {
      const d = await tt(tok, "/v2/video/query/?fields=id,view_count,like_count,comment_count,share_count", { filters: { video_ids: chunk.map((t) => t.remote_id) } });
      for (const v of d.videos ?? []) {
        const t = chunk.find((x) => x.remote_id === String(v.id));
        if (t) out.set(t.id, { views: n(v.view_count), likes: n(v.like_count), comments: n(v.comment_count), shares: n(v.share_count) });
      }
    } catch { /* ยังไม่มีสิทธิ์ video.list */ }
  }
  return { acc, posts: out };
}

// ---------- TikTok ผ่าน Ayrshare ----------
async function ayr(apiKey: string, pk: string | null, path: string, body: unknown) {
  const r = await fetch(`https://api.ayrshare.com/api/${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...(pk ? { "Profile-Key": pk } : {}) }, body: JSON.stringify(body),
  });
  return await readJson(r);
}
/** หาเลขจากชื่อ key ที่เป็นไปได้หลายแบบ (Ayrshare ใช้ชื่อ field ต่างกันตามรุ่น) */
function pick(o: any, keys: string[]): number | null {
  if (!o || typeof o !== "object") return null;
  for (const k of keys) if (n(o[k]) !== null) return n(o[k]);
  return null;
}
async function tiktokAyrshare(db: SupabaseClient, acc: Acc, s: Sec, tg: Tgt[]) {
  const { data: k } = await db.from("integration_secrets").select("api_key").eq("user_id", acc.user_id).eq("provider", "ayrshare").maybeSingle();
  if (!k?.api_key) throw new Error("ยังไม่ได้ใส่ Ayrshare API Key");
  const pk = s.access_token && s.access_token !== "primary" ? s.access_token : null;
  const soc = await ayr(k.api_key, pk, "analytics/social", { platforms: ["tiktok"] });
  const a = soc?.tiktok?.analytics ?? {};
  const accStat: AccStat = {
    followers: pick(a, ["followerCount", "followersCount", "follower_count", "followers"]),
    total_likes: pick(a, ["likesCount", "likeCount", "likes_count"]),
    total_views: pick(a, ["viewCountTotal", "videoViews", "viewCount"]),
    videos: pick(a, ["videoCount", "video_count"]),
  };
  const out = new Map<string, M>();
  for (const t of tg) {
    const p = await ayr(k.api_key, pk, "analytics/post", { id: t.remote_id, platforms: ["tiktok"] });
    const x = p?.tiktok?.analytics;
    if (!x) continue;
    out.set(t.id, {
      views: pick(x, ["videoViews", "viewCount"]), likes: pick(x, ["likeCount"]), comments: pick(x, ["commentsCount", "commentCount"]),
      shares: pick(x, ["shareCount", "sharesCount"]), reach: pick(x, ["reach"]), watch_rate: pick(x, ["fullVideoWatchedRate"]),
    });
  }
  return { acc: accStat, posts: out };
}

// ---------- YouTube ----------
async function youtube(db: SupabaseClient, s: Sec, tg: Tgt[]) {
  const tok = await googleToken(db, s), out = new Map<string, M>();
  const yt = async (q: string) => {
    const j = await readJson(await fetch(`https://www.googleapis.com/youtube/v3/${q}`, { headers: { Authorization: `Bearer ${tok}` } }));
    if (j.error) throw new Error(`YouTube: ${j.error.message}`);
    return j;
  };
  const ch = (await yt("channels?part=statistics&mine=true")).items?.[0]?.statistics ?? {};
  for (let i = 0; i < tg.length; i += 50) {
    const chunk = tg.slice(i, i + 50);
    const v = await yt(`videos?part=statistics&id=${chunk.map((t) => encodeURIComponent(t.remote_id)).join(",")}`);
    for (const it of v.items ?? []) {
      const t = chunk.find((x) => x.remote_id === it.id);
      if (t) out.set(t.id, { views: n(it.statistics?.viewCount), likes: n(it.statistics?.likeCount), comments: n(it.statistics?.commentCount) });
    }
  }
  return { acc: { followers: ch.hiddenSubscriberCount ? null : n(ch.subscriberCount), total_views: n(ch.viewCount), videos: n(ch.videoCount) } as AccStat, posts: out };
}

// ---------- รวม ----------
async function refreshAccount(db: SupabaseClient, acc: Acc) {
  const { data: s } = await db.from("account_secrets").select("account_id,access_token,refresh_token,expires_at").eq("account_id", acc.id).maybeSingle();
  if (!s) throw new Error("ไม่พบโทเคนของช่องนี้");
  const since = new Date(Date.now() - DAYS * 86400_000).toISOString();
  const { data: rows } = await db.from("post_targets").select("id,remote_id,published_at")
    .eq("account_id", acc.id).eq("status", "published").not("remote_id", "is", null).gte("published_at", since)
    .order("published_at", { ascending: false }).limit(MAX_PER_ACC);
  const tg = (rows ?? []) as Tgt[];
  const r = acc.platform === "facebook" ? await facebook(acc, s, tg)
    : acc.platform === "instagram" ? await instagram(acc, s, tg)
    : acc.platform === "youtube" ? await youtube(db, s, tg)
    : acc.meta?.via === "ayrshare" ? await tiktokAyrshare(db, acc, s, tg)
    : await tiktok(db, s, tg);
  const now = new Date().toISOString();
  const postRows = [...r.posts.entries()].map(([target_id, m]) => ({ target_id, account_id: acc.id, user_id: acc.user_id, ...m, updated_at: now }));
  if (postRows.length) await db.from("target_stats").upsert(postRows);
  const sum = (k: keyof M) => postRows.reduce((a, x) => a + (Number(x[k]) || 0), 0);
  await db.from("account_stats").upsert({
    account_id: acc.id, user_id: acc.user_id, day: today(), ...r.acc,
    posts_tracked: tg.length, posts_views: sum("views"), posts_likes: sum("likes"), posts_comments: sum("comments"), posts_shares: sum("shares"),
    error: null, updated_at: now,
  }, { onConflict: "account_id,day" });
  return { account_id: acc.id, ok: true, posts: postRows.length, tracked: tg.length };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();
  const b = await req.json().catch(() => ({}));
  const cronOk = req.headers.get("x-cron-secret") === env("CRON_SECRET");
  let uid: string | null = null;
  if (!cronOk) {
    uid = await userFromRequest(db, req);
    if (!uid) return json({ error: "กรุณาเข้าสู่ระบบ" }, 401);
  }
  if (b.action !== "refresh") return json({ error: "action ไม่ถูกต้อง" }, 400);
  let q = db.from("social_accounts").select("id,user_id,platform,external_id,handle,meta").eq("status", "active");
  if (uid) q = q.eq("user_id", uid);
  const { data: accs } = await q;
  const results = [];
  const deadline = Date.now() + 120_000;
  for (const acc of (accs ?? []) as Acc[]) {
    if (Date.now() > deadline) { results.push({ account_id: acc.id, ok: false, error: "หมดเวลา รอบหน้าจะดึงต่อ" }); continue; }
    try { results.push(await refreshAccount(db, acc)); }
    catch (e) {
      const msg = (e as Error).message.slice(0, 300);
      await db.from("account_stats").upsert({ account_id: acc.id, user_id: acc.user_id, day: today(), error: msg, updated_at: new Date().toISOString() }, { onConflict: "account_id,day", ignoreDuplicates: false });
      results.push({ account_id: acc.id, ok: false, error: msg });
    }
  }
  return json({ results, at: new Date().toISOString() });
});
