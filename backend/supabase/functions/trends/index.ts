// trends: อัปเดตแนวคลิป "มาแรงสัปดาห์นี้" จากกระแส TikTok ในไทย ทุก 7 วัน
//   - pg_cron เรียกทุกวันจันทร์ 08:00 (เวลาไทย) พร้อม header x-cron-secret และ body { action: "refresh" }
//   - เจ้าของระบบ (admin) กด "อัปเดตเทรนด์ตอนนี้" ในหน้าเว็บได้ body { action: "refresh" }
// ขั้นตอน: อ่านแฮชแท็กและเพลงมาแรงในไทยจาก TikTok Creative Center (หน้าสาธารณะ) > ให้ AI ของเจ้าของระบบ (ai_settings) คิดแนวคลิปปักตะกร้าใหม่ 8 แนว
// ถ้าอ่าน Creative Center ไม่ได้ จะให้ AI คิดจากความรู้ของตัวเอง และบันทึก source = "ai_only"
// ผลเก็บในตาราง trend_styles (ทุกคนที่ล็อกอินอ่านได้)
// Deploy: supabase functions deploy trends --no-verify-jwt
import { admin, cors, env, json, userFromRequest } from "../_shared/common.ts";
import { aiSettings, writeJson } from "../_shared/ai.ts";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const CC = "https://ads.tiktok.com/business/creativecenter/inspiration/popular";
const PAGES = {
  hashtags: `${CC}/hashtag/pc/en?region=TH&period=7`,
  songs: `${CC}/music/pc/en?region=TH&period=7`,
};

async function nextData(url: string): Promise<any | null> {
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "th-TH,th;q=0.9,en;q=0.8" }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const html = await r.text();
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    return m ? JSON.parse(m[1]) : null;
  } catch { return null; }
}
/** เดินทั้งก้อน JSON แล้วเก็บ object ที่มี key ที่ต้องการ */
function collect(root: any, pick: (o: any) => any, max = 30): any[] {
  const out: any[] = [], seen = new Set<string>();
  const walk = (o: any, d: number) => {
    if (!o || typeof o !== "object" || d > 14 || out.length >= max) return;
    if (!Array.isArray(o)) { const v = pick(o); if (v) { const k = JSON.stringify(v); if (!seen.has(k)) { seen.add(k); out.push(v); } } }
    for (const k in o) walk(o[k], d + 1);
  };
  walk(root, 0);
  return out;
}
async function readTrends() {
  const [h, s] = await Promise.all([nextData(PAGES.hashtags), nextData(PAGES.songs)]);
  const hashtags = h ? collect(h, (o) => o.hashtagName ? { tag: String(o.hashtagName), posts: o.publishCnt ?? null, views: o.videoViews ?? null, industry: o.industryInfo?.value ?? null } : null) : [];
  const songs = s ? collect(s, (o) => o.title && (o.author || o.songId || o.clipId) ? { title: String(o.title), author: o.author ?? null } : null, 20) : [];
  return { hashtags, songs };
}

const SCHEMA = {
  type: "OBJECT",
  properties: {
    summary_th: { type: "STRING", description: "2-3 Thai sentences: what is trending on TikTok Thailand this week and how sellers can use it" },
    styles: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: { type: "STRING", description: "short lowercase a-z id, unique, prefix t_" },
          label: { type: "STRING", description: "Thai name, max 24 characters" },
          desc: { type: "STRING", description: "Thai one-line description for the picker, max 80 characters" },
          brief: { type: "STRING", description: "English brief for the prompt writer: look, hook, action beats, camera; 1-2 sentences" },
          why_th: { type: "STRING", description: "Thai: which trend this follows and why it sells" },
          trend_refs: { type: "ARRAY", items: { type: "STRING" } },
        },
        required: ["id", "label", "desc", "brief", "why_th"],
      },
    },
  },
  required: ["summary_th", "styles"],
};

const isoWeek = (d = new Date()) => {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = t.getUTCFullYear(), w = Math.ceil(((t.getTime() - Date.UTC(y, 0, 1)) / 86400000 + 1) / 7);
  return `${y}-W${String(w).padStart(2, "0")}`;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();
  const b = await req.json().catch(() => ({}));
  const cronOk = req.headers.get("x-cron-secret") === env("CRON_SECRET");
  let ownerId: string | null = null;
  if (!cronOk) {
    const uid = await userFromRequest(db, req);
    if (!uid) return json({ error: "กรุณาเข้าสู่ระบบ" }, 401);
    const { data: p } = await db.from("profiles").select("is_admin").eq("id", uid).single();
    if (!p?.is_admin) return json({ error: "เฉพาะเจ้าของระบบ" }, 403);
    ownerId = uid;
  }
  if (b.action !== "refresh") return json({ error: "action ไม่ถูกต้อง" }, 400);
  try {
    if (!ownerId) {
      // cron: ใช้ AI ที่เจ้าของระบบตั้งไว้ (admin คนแรกที่ตั้ง ai_settings)
      const { data: admins } = await db.from("profiles").select("id").eq("is_admin", true);
      const ids = (admins ?? []).map((a: any) => a.id);
      const { data: s } = ids.length ? await db.from("ai_settings").select("user_id").in("user_id", ids).limit(1) : { data: [] as any[] };
      ownerId = s?.[0]?.user_id ?? ids[0] ?? null;
      if (!ownerId) throw new Error("ยังไม่มีบัญชีเจ้าของระบบ");
    }
    const t = await readTrends();
    const source = t.hashtags.length || t.songs.length ? "creative_center" : "ai_only";
    const prompt = [
      "You are a TikTok Shop Thailand creative strategist. Create 8 NEW pinned-basket product clip styles for this week that sellers can apply to almost any product.",
      "Each style must be filmable as an 8-second vertical 9:16 Google Flow / Veo 3.1 clip, product visible in the first 2 seconds, no on-screen text, no real celebrities, no other brands, no copyrighted characters or songs reproduced, no dangerous or misleading content.",
      source === "creative_center"
        ? `Base the styles on these real trends from TikTok Creative Center, Thailand, last 7 days (adapt the vibe or format, do not copy other creators):\nHashtags: ${JSON.stringify(t.hashtags.slice(0, 30))}\nSongs (use only as mood reference, never reproduce the music): ${JSON.stringify(t.songs.slice(0, 15))}`
        : "Live trend data was not available this week. Use well-known, current TikTok Thailand formats and say so in summary_th.",
      "Avoid these existing styles: reveal, before/after, curiosity, price shock, ASMR, problem-solution, luxury ad, demo, unboxing, scale proof, satisfying cleaning, cooking, exploded view, mascot, body-part cartoon, ingredient cartoon, anime, claymation, AI reviewer, live seller, POV, grandma review, street interview, pet reaction, K-drama, giant product FOOH, miniature people, transition, horror twist.",
      "ids: prefix t_ and only a-z and _. trend_refs: the hashtags or song titles each style follows.",
    ].join("\n\n");
    const out = await writeJson(await aiSettings(db, ownerId), prompt, [], SCHEMA);
    let data: any;
    try { data = JSON.parse(out); } catch { throw new Error("AI ตอบกลับไม่เป็นรูปแบบที่อ่านได้"); }
    const styles = (data.styles ?? []).filter((x: any) => x?.label && x?.brief).slice(0, 10).map((x: any, i: number) => ({
      id: ("t_" + String(x.id ?? i).replace(/^t_/, "").toLowerCase().replace(/[^a-z_]/g, "")).slice(0, 30) || `t_${i}`,
      label: String(x.label).slice(0, 40), desc: String(x.desc ?? "").slice(0, 140), brief: String(x.brief).slice(0, 500),
      why_th: String(x.why_th ?? "").slice(0, 300), trend_refs: (x.trend_refs ?? []).slice(0, 6).map(String),
    }));
    if (!styles.length) throw new Error("AI ยังคิดแนวใหม่ไม่ได้");
    const row = { week: isoWeek(), source, summary_th: String(data.summary_th ?? "").slice(0, 600), styles, raw: t };
    const { data: saved, error } = await db.from("trend_styles").insert(row).select("id,week,source,summary_th,styles,created_at").single();
    if (error) throw new Error(error.message);
    return json(saved);
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
});
