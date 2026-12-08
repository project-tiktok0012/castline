// trends: อัปเดตแนวคลิป "มาแรงสัปดาห์นี้" จากกระแส TikTok ในไทย ทุก 7 วัน
//   - pg_cron เรียกทุกวันจันทร์ 08:00 (เวลาไทย) พร้อม header x-cron-secret และ body { action: "refresh" }
//   - เจ้าของระบบ (admin) กด "อัปเดตเทรนด์ตอนนี้" ในหน้าเว็บได้ body { action: "refresh" }
// ขั้นตอน: ดึงแฮชแท็กมาแรง + คลิปยอดวิวสูงในไทย 7 วันล่าสุดผ่าน Apify (actor data_xplorer/tiktok-trends, ต้องตั้ง secret APIFY_TOKEN)
//   > ให้ AI ของเจ้าของระบบ (ai_settings) คิดแนวคลิปปักตะกร้าใหม่ 8 แนว + แนวคลิปเรียกยอดเอนเกจ 8 แนว
// ถ้าดึงจาก Apify ไม่ได้ (ไม่มี token / เครดิตหมด) จะให้ AI คิดจากความรู้ของตัวเอง และบันทึก source = "ai_only"
// ค่าใช้จ่าย Apify ประมาณ 0.11 USD ต่อครั้ง (2 run x (0.025 + 20 x 0.0015))
// ผลเก็บในตาราง trend_styles (ทุกคนที่ล็อกอินอ่านได้)
// Deploy: supabase functions deploy trends --no-verify-jwt
import { admin, cors, env, json, userFromRequest } from "../_shared/common.ts";
import { aiSettings, writeJson } from "../_shared/ai.ts";

const ACTOR = "data_xplorer~tiktok-trends";

async function apify(input: Record<string, unknown>): Promise<any[]> {
  const token = Deno.env.get("APIFY_TOKEN");
  if (!token) return [];
  try {
    const r = await fetch(`https://api.apify.com/v2/acts/${ACTOR}/run-sync-get-dataset-items?clean=true&timeout=90`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(110000),
    });
    if (!r.ok) { console.error("apify", r.status, (await r.text()).slice(0, 300)); return []; }
    const j = await r.json();
    return Array.isArray(j) ? j : [];
  } catch (e) { console.error("apify", (e as Error).message); return []; }
}
const num = (v: unknown) => (typeof v === "number" ? v : null);
async function readTrends() {
  const [h, v] = await Promise.all([
    apify({ trendType: "hashtags", countryCode: "TH", hashtagPeriod: "7", maxItems: 20 }),
    apify({ trendType: "videos", videoCountry: "TH", videoPeriod: "7", maxItems: 20 }),
  ]);
  const hashtags = h.filter((o) => o?.Hashtag).map((o) => ({
    tag: String(o.Hashtag), posts: num(o.Posts), views: num(o["Video Views"]),
    direction: o["Trend Direction"] ?? null, industry: Array.isArray(o.Industries) ? o.Industries.join(", ") : null,
  }));
  const videos = v.filter((o) => o?.Title).map((o) => ({ title: String(o.Title).slice(0, 220), views: num(o.Views) }));
  return { hashtags, videos };
}

const ITEM = {
  type: "OBJECT",
  properties: {
    id: { type: "STRING", description: "short lowercase a-z id, unique, prefix t_" },
    label: { type: "STRING", description: "Thai name, max 24 characters" },
    desc: { type: "STRING", description: "Thai one-line description for the picker, max 80 characters" },
    brief: { type: "STRING", description: "English brief for the prompt writer: look, hook, action beats, camera; 1-2 sentences" },
    why_th: { type: "STRING", description: "Thai: which trend this follows and why it works" },
    trend_refs: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["id", "label", "desc", "brief", "why_th"],
};

const SCHEMA = {
  type: "OBJECT",
  properties: {
    summary_th: { type: "STRING", description: "2-3 Thai sentences: what is trending on TikTok Thailand this week and how sellers can use it" },
    styles: { type: "ARRAY", items: ITEM, description: "8 pinned-basket product clip styles" },
    engage_styles: { type: "ARRAY", items: ITEM, description: "8 no-product clip styles made only for views, comments and shares" },
  },
  required: ["summary_th", "styles", "engage_styles"],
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
    const source = t.hashtags.length || t.videos.length ? "apify" : "ai_only";
    const prompt = [
      "You are a TikTok Shop Thailand creative strategist. Create two lists for this week: styles = 8 NEW pinned-basket product clip styles that sellers can apply to almost any product; engage_styles = 8 NEW no-product clip styles made only to win views, rewatches, comments and shares (funny, cute, surprising, relatable, question-driven), each with an id prefix t_e_ and a brief that works for any channel niche.",
      "Each style must be filmable as an 8-second vertical 9:16 Google Flow / Veo 3.1 clip, product visible in the first 2 seconds, no on-screen text, no real celebrities, no other brands, no copyrighted characters or songs reproduced, no dangerous or misleading content.",
      source === "apify"
        ? `Base the styles on these real TikTok Thailand trends from the last 7 days (adapt the format or vibe, never copy other creators, brands or ads):\nTrending hashtags: ${JSON.stringify(t.hashtags.slice(0, 20))}\nTop-viewed videos (captions; many are brand ads, learn the hook and format only): ${JSON.stringify(t.videos.slice(0, 15))}`
        : "Live trend data was not available this week. Use well-known, current TikTok Thailand formats and say so in summary_th.",
      "Avoid these existing product styles: reveal, before/after, curiosity, price shock, ASMR, problem-solution, luxury ad, demo, unboxing, scale proof, satisfying cleaning, cooking, exploded view, mascot, body-part cartoon, ingredient cartoon, anime, claymation, AI reviewer, live seller, POV, grandma review, street interview, pet reaction, K-drama, giant product FOOH, miniature people, transition, horror twist.",
      "Avoid these existing engagement styles: wait-for-the-end twist, guess-what macro, spot the difference, perfect loop, cute animal, satisfying ASMR, impossible physics, healing cozy scene, this-or-that choice, relatable Thai POV, debate question, part 1 cliffhanger, talking animal, funny grandma, miniature world, did-you-know fact.",
      "ids: prefix t_ and only a-z and _. trend_refs: the hashtags or video formats each style follows.",
    ].join("\n\n");
    const out = await writeJson(await aiSettings(db, ownerId), prompt, [], SCHEMA);
    let data: any;
    try { data = JSON.parse(out); } catch { throw new Error("AI ตอบกลับไม่เป็นรูปแบบที่อ่านได้"); }
    const clean = (arr: any[], pre: string) => (arr ?? []).filter((x: any) => x?.label && x?.brief).slice(0, 10).map((x: any, i: number) => ({
      id: (pre + String(x.id ?? i).replace(/^t_(e_)?/, "").toLowerCase().replace(/[^a-z_]/g, "")).slice(0, 30) || `${pre}${i}`,
      label: String(x.label).slice(0, 40), desc: String(x.desc ?? "").slice(0, 140), brief: String(x.brief).slice(0, 500),
      why_th: String(x.why_th ?? "").slice(0, 300), trend_refs: (x.trend_refs ?? []).slice(0, 6).map(String),
    }));
    const styles = clean(data.styles, "t_");
    const engage_styles = clean(data.engage_styles, "t_e_");
    if (!styles.length) throw new Error("AI ยังคิดแนวใหม่ไม่ได้");
    const row = { week: isoWeek(), source, summary_th: String(data.summary_th ?? "").slice(0, 600), styles, engage_styles, raw: t };
    const { data: saved, error } = await db.from("trend_styles").insert(row).select("id,week,source,summary_th,styles,engage_styles,created_at").single();
    if (error) throw new Error(error.message);
    return json(saved);
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
});
