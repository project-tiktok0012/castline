// cartclip: แปะลิงก์สินค้า > อ่านหน้าสินค้า > ให้ Gemini สรุปสินค้าและเขียน prompt Veo ตามแนวที่เลือก
//   POST { action: "analyze", url?, notes?, image_paths?: string[], styles: [{id,label,brief}], voice: "real"|"ai"|"none" }
//     -> { product, ideas: [...], image_path, source }
// ต้องล็อกอิน · AI ที่ใช้คิด prompt เลือกได้ในหน้าตั้งค่า (ตาราง ai_settings): Gemini (GEMINI_API_KEY), Anthropic, หรือ API อื่นแบบ OpenAI/Anthropic
// Secrets: GEMINI_API_KEY (ตัวเดียวกับ generate), GEMINI_TEXT_MODEL (ไม่ใส่ = gemini-flash-latest), ANTHROPIC_API_KEY (ไม่บังคับ)
// Deploy: supabase functions deploy cartclip --no-verify-jwt
import { admin, cors, env, envOpt, hasFeature, json, readJson, userFromRequest } from "../_shared/common.ts";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";

const API = "https://generativelanguage.googleapis.com/v1beta";
const TEXT_MODEL = () => envOpt("GEMINI_TEXT_MODEL") ?? "gemini-flash-latest";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

// ---------- อ่านหน้าสินค้า ----------
function safeUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Error("ลิงก์ไม่ถูกต้อง"); }
  if (!/^https?:$/.test(u.protocol)) throw new Error("ใช้ได้เฉพาะลิงก์ http/https");
  const h = u.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^(\d+\.){3}\d+$/.test(h) || h.includes(":")) {
    throw new Error("ลิงก์นี้ใช้ไม่ได้ ใช้ลิงก์หน้าร้านค้าออนไลน์");
  }
  return u;
}
const shopOf = (h: string) =>
  /shopee/.test(h) ? "Shopee" : /lazada/.test(h) ? "Lazada" : /tiktok/.test(h) ? "TikTok Shop" : /amazon/.test(h) ? "Amazon" : h.replace(/^www\./, "");

async function fetchCapped(url: string, max: number, accept = "text/html,*/*") {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12_000);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, Accept: accept, "Accept-Language": "th-TH,th;q=0.9,en;q=0.8" }, redirect: "follow", signal: ctl.signal });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let n = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > max) { await reader.cancel(); break; }
      parts.push(value);
    }
    const buf = new Uint8Array(Math.min(n, max));
    let o = 0;
    for (const p of parts) { buf.set(p.subarray(0, Math.max(0, Math.min(p.byteLength, buf.byteLength - o))), o); o += p.byteLength; if (o >= buf.byteLength) break; }
    return { buf, type: res.headers.get("content-type") ?? "", finalUrl: res.url };
  } catch { return null; } finally { clearTimeout(t); }
}

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d));
function meta(html: string, key: string) {
  const re = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${key}["'][^>]*>`, "i");
  const tag = html.match(re)?.[0];
  return tag ? decode(tag.match(/content=["']([^"']*)["']/i)?.[1] ?? "") : "";
}
function extract(html: string) {
  const out: Record<string, any> = {
    title: meta(html, "og:title") || decode(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "").trim(),
    description: meta(html, "og:description") || meta(html, "description"),
    image: meta(html, "og:image") || meta(html, "twitter:image"),
    price: meta(html, "product:price:amount") || meta(html, "og:price:amount") || meta(html, "price"),
    currency: meta(html, "product:price:currency") || meta(html, "og:price:currency"),
  };
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(m[1]);
      const list = Array.isArray(data) ? data : data["@graph"] ?? [data];
      const p = list.find((x: any) => /Product/i.test(String(x?.["@type"])));
      if (p) {
        out.title ||= p.name; out.description ||= p.description;
        const imgs = (Array.isArray(p.image) ? p.image : [p.image]).map((x: any) => typeof x === "string" ? x : x?.url).filter(Boolean);
        out.images = [...(out.images ?? []), ...imgs];
        out.image ||= imgs[0];
        const offer = Array.isArray(p.offers) ? p.offers[0] : p.offers;
        out.price ||= offer?.price ?? offer?.lowPrice; out.currency ||= offer?.priceCurrency;
        out.brand = typeof p.brand === "string" ? p.brand : p.brand?.name;
      }
    } catch { /* ไม่ใช่ JSON ที่อ่านได้ */ }
  }
  out.text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 6000);
  return out;
}
// Shopee ใส่ชื่อสินค้าไว้ในลิงก์: shopee.co.th/<ชื่อสินค้า>-i.<shop>.<item>
const nameFromUrl = (u: URL) => {
  try {
    const seg = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() ?? "");
    const name = seg.replace(/-i\.\d+\.\d+$/, "").replace(/[-_]+/g, " ").trim();
    return name.length > 6 && !/^\d+$/.test(name) ? name : "";
  } catch { return ""; }
};

// ---------- Gemini ----------
async function gemini(body: unknown) {
  const res = await fetch(`${API}/models/${TEXT_MODEL()}:generateContent`, {
    method: "POST", headers: { "x-goog-api-key": envOpt("GEMINI_API_KEY") ?? (() => { throw new Error("ยังไม่ได้ตั้ง AI ที่ใช้คิด prompt: ไปหน้า ตั้งค่า > AI แล้วใส่คีย์ fableai (หรือใส่ GEMINI_API_KEY ใน Supabase)"); })(), "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await readJson(res);
  if (!res.ok || j.error) throw new Error(`Gemini: ${j.error?.message ?? res.status}`);
  return (j.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("");
}

// ---------- เลือก AI ที่ใช้คิด prompt: Gemini (ค่าเริ่มต้น) / Anthropic ทางการ / API อื่นที่รองรับรูปแบบ OpenAI หรือ Anthropic ----------
type AI = { provider: "gemini" | "anthropic" | "custom"; format: "openai" | "anthropic"; base_url?: string; model?: string; api_key?: string };
async function aiSettings(db: SupabaseClient, userId: string): Promise<AI> {
  const { data } = await db.from("ai_settings").select("*").eq("user_id", userId).maybeSingle();
  return (data ?? { provider: "gemini", format: "openai" }) as AI;
}
const stripFence = (t: string) => t.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
type Img = { mime_type: string; data: string };

async function anthropicLike(url: string, key: string, model: string, text: string, images: Img[], official: boolean) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01", ...(official ? {} : { Authorization: `Bearer ${key}` }) },
    body: JSON.stringify({
      model, max_tokens: 8192,
      messages: [{ role: "user", content: [...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime_type, data: i.data } })), { type: "text", text }] }],
    }),
  });
  const j = await readJson(res);
  if (!res.ok) throw new Error(`AI: ${j.error?.message ?? j.message ?? res.status}`);
  return (j.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
}
async function openaiLike(url: string, key: string, model: string, text: string, images: Img[]) {
  const res = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model, response_format: { type: "json_object" },
      messages: [{ role: "user", content: [...images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mime_type};base64,${i.data}` } })), { type: "text", text }] }],
    }),
  });
  const j = await readJson(res);
  if (!res.ok) throw new Error(`AI: ${j.error?.message ?? j.message ?? res.status}`);
  return j.choices?.[0]?.message?.content ?? "";
}
/** ส่งงานไปให้ AI ที่ผู้ใช้เลือก แล้วได้ JSON กลับมา */
async function writeJson(ai: AI, text: string, images: Img[]): Promise<string> {
  const ask = text + "\n\nReturn only one JSON object matching this JSON schema (no markdown):\n" + JSON.stringify(SCHEMA);
  if (ai.provider === "anthropic") {
    const key = ai.api_key || envOpt("ANTHROPIC_API_KEY");
    if (!key) throw new Error("ยังไม่ได้ใส่ Anthropic API key ในหน้าตั้งค่า");
    return stripFence(await anthropicLike("https://api.anthropic.com/v1/messages", key, ai.model || "claude-sonnet-5-5", ask, images, true));
  }
  if (ai.provider === "custom") {
    if (!ai.base_url || !ai.api_key || !ai.model) throw new Error("ตั้งค่า API อื่นให้ครบ: Base URL, API key และชื่อรุ่น");
    const base = safeUrl(ai.base_url).toString().replace(/\/+$/, "");
    const v1 = /\/v1$/.test(base) ? base : base + "/v1";
    return stripFence(ai.format === "anthropic"
      ? await anthropicLike(`${v1}/messages`, ai.api_key, ai.model, ask, images, false)
      : await openaiLike(`${v1}/chat/completions`, ai.api_key, ai.model, ask, images));
  }
  return gemini({
    contents: [{ parts: [{ text }, ...images.map((i) => ({ inline_data: i }))] }],
    generationConfig: { responseMimeType: "application/json", responseSchema: SCHEMA, temperature: 0.9 },
  });
}

const SCHEMA = {
  type: "OBJECT",
  properties: {
    product: {
      type: "OBJECT",
      properties: {
        name: { type: "STRING" }, brand: { type: "STRING" }, price: { type: "STRING" }, category: { type: "STRING" },
        key_points: { type: "ARRAY", items: { type: "STRING" } }, audience: { type: "STRING" }, problem_solved: { type: "STRING" },
        look: { type: "STRING", description: "English description of how the product physically looks (shape, colours, packaging) so a video model can draw it" },
      },
      required: ["name", "key_points", "look"],
    },
    ideas: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          style: { type: "STRING" }, title_th: { type: "STRING" }, explain_th: { type: "STRING" },
          hook_type: { type: "STRING", description: "before_after | asmr | reveal | problem | curiosity | price_shock | pov | unboxing" },
          keyword_th: { type: "STRING", description: "main Thai search keyword people really type" },
          on_screen_th: { type: "ARRAY", items: { type: "STRING" }, description: "1-3 Thai on-screen text lines, max 7 words each, added later in the editor" },
          voiceover_th: { type: "STRING", description: "Thai script for a real person to record over the clip" },
          negative_prompt: { type: "STRING" },
          flow_mode: { type: "STRING", description: "ingredients | frames_first | text" },
          cover_text_th: { type: "STRING" },
          compliance_flags: { type: "ARRAY", items: { type: "OBJECT", properties: { where: { type: "STRING" }, text: { type: "STRING" }, fix: { type: "STRING" } } } },
          prompt_en: { type: "STRING" }, image_prompt_en: { type: "STRING", description: "Only for template styles that have template_image; otherwise empty string" }, dialogue_th: { type: "STRING" }, caption_th: { type: "STRING" },
          hashtags: { type: "ARRAY", items: { type: "STRING" } },
        },
        required: ["style", "title_th", "explain_th", "hook_type", "keyword_th", "on_screen_th", "voiceover_th", "negative_prompt", "prompt_en", "caption_th", "hashtags"],
      },
    },
  },
  required: ["product", "ideas"],
};

const RULES = (voice: string, dur: number) => `You are a senior TikTok Shop (Thailand) affiliate video director. You plan ${dur}-second vertical 9:16 Google Flow / Veo 3.1 clips for a pinned-basket product video.
Write one idea per requested style. Each idea keeps the style's look but is built like a professional selling clip.

prompt_en (English, 110-170 words) MUST follow this exact formula, one labelled line each:
[FORMAT] Vertical 9:16 product video, ${dur} seconds, {style look}.
[SUBJECT] {product as it looks in the reference photos / product.look: shape, colour, material, size cue. Visible facts only, no ad words like premium or best}.
[SETTING] {safe, brand-free location}.
[ACTION + TIMELINE] 0-2s: {hook action, product visible immediately}. 2-5s: {one real feature in action}. 5-${dur}s: {payoff / hero pose, end on a clean frame}. One verb per time block.
[CAMERA] {exactly one move: slow dolly-in | orbit | macro push | handheld POV | top-down}, {lens / depth of field}.
[LIGHT] {key light, rim light, colour mood}.
[AUDIO] ${voice === "ai"
  ? `Thai voiceover spoken in the clip: Dialogue (Thai): "..." (natural, friendly, about ${Math.round(dur * 2.4)}-${Math.round(dur * 3)} Thai words so it finishes within ${dur} seconds, says the product name or keyword in the first 3 seconds, ends with a call to tap the basket) plus ambient product sounds. Only this one voice, no music with lyrics.`
  : "Ambient sound only: {product sounds, room tone}. No dialogue, no voiceover, no narration, no music with lyrics."}
[LOCK] Keep the product's shape, color, size, parts and count exactly as in the reference images.
[CLEAN] No text, no subtitles, no captions, no logos, no brand badges, no watermark. Keep the lower 25% and right edge of the frame free of important detail.

Hard rules:
- The product appears in the first 1-2 seconds. Continuous motion, no still image, no loop.
- Never show a feature, result, accessory, price or claim that is not in the source data or photos. No other brands, car emblems, shop watermarks or copyrighted characters. No illegal or dangerous use (vehicles: studio or private lot, never a public road). Children never sell or handle small parts alone.
- negative_prompt: start from "text, subtitles, captions, logos, brand badges, watermark, extra products, duplicated product, distorted product, warped hands, extra fingers, blurry product, flicker, still image, slideshow" and add category items (cars: public road, moving traffic, pedestrians; beauty: before-after skin transformation, medical setting; kids: child alone with small parts).
- hook_type: pick the hook that fits the style best. on_screen_th: 1-3 Thai lines, max 7 words each, the first line contains keyword_th. cover_text_th: 3-5 Thai words with the keyword.
- flow_mode: "ingredients" when product photos exist (default), "frames_first" if the clip should start exactly from the product photo, "text" only for mood shots without a clear product.
- ${voice === "real"
  ? `voiceover_th: natural Thai script for a REAL person to record (TikTok Shop does not allow AI voiceover in selling videos), about ${Math.round(dur * 2.6)}-${Math.round(dur * 3)} Thai words for ${dur} seconds, says the product name or keyword in the first 3 seconds, ends with "กดตะกร้าเหลืองด้านล่างได้เลย" or similar. dialogue_th = empty string.`
  : voice === "ai"
  ? "dialogue_th = the same Thai line used inside the prompt. voiceover_th = empty string."
  : "voiceover_th and dialogue_th = empty strings."}
- caption_th: first line = keyword_th + benefit + who it is for, max 150 characters total, ends with a call to tap the basket (ตะกร้า). hashtags: 3-5, no # sign (1 broad category, 2 product-specific, 1 occasion), only relevant tags.
- Banned words anywhere (script, on-screen, caption): อันดับ 1, ดีที่สุด, ถูกที่สุด, 100%, ของแท้ (without proof), รักษา, หาย, หายขาด, ลดน้ำหนัก X กก., ขาวใน X วัน, รับประกันผล, fake full price, coupons or countdowns that are not in the source, buying outside TikTok (LINE, other sites, bank transfer). compliance_flags lists every risky item you still had to mention or anything the seller must check (where, text, fix in Thai); empty array if clean.
- For a human presenter style the presenter is a fictional adult and the caption must not pretend to be a real customer review.
- title_th: short Thai name of the idea. explain_th: 1-2 Thai sentences on what the finished clip shows and how to use it (AI clip = B-roll for hook / product shots; film a real hand or face for the demo and CTA when possible).
TEMPLATE STYLES (a style that carries template_image / template_video): these override the length, language and dialogue rules above.
- image_prompt_en = template_image copied word for word, except: replace the object she holds (the 1 Baht coin and every detail describing it: embossing, its text, "the coin") with the real product exactly as product.look (shape, colours, packaging, label facing the viewer), held in the same pose. Keep the marker <<<image_1>>> right after the product description (it stands for the attached product photo). Change nothing else.
- prompt_en = template_video copied with every line and header kept, including persona, energy, pace, lip sync and the final NO TEXT line. Rewrite only the "Context / Situation" line and the quoted spoken line for this product.
- The new spoken line keeps the same character voice and slang register as the template line (casual, cheeky Thai, may use the same pronouns as the template), opens with a hook question, then twists to this product's real price or its main benefit from the source, and must be speakable in ${dur} seconds at fast pace (about 18-28 Thai words). Never invent a price or a claim; if the price is unknown, twist to the main benefit. Put the same line in dialogue_th.
- For other styles, image_prompt_en = empty string.
Return JSON only.`;

async function loadImage(db: SupabaseClient, path: string) {
  const { data } = await db.storage.from("media").download(path);
  if (!data) return null;
  const buf = new Uint8Array(await data.arrayBuffer());
  if (buf.byteLength > 4_000_000) return null;
  let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { mime_type: data.type || "image/jpeg", data: btoa(s) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();
  const userId = await userFromRequest(db, req);
  if (!userId) return json({ error: "กรุณาเข้าสู่ระบบ" }, 401);
  if (!(await hasFeature(db, userId, "cart"))) return json({ error: "บัญชีนี้ยังไม่ได้ปลดล็อกคลิปปักตะกร้า ติดต่อเจ้าของระบบ" }, 403);
  const b = await req.json().catch(() => ({}));
  if (b.action !== "analyze") return json({ error: "action ไม่ถูกต้อง" }, 400);

  try {
    const styles = (Array.isArray(b.styles) ? b.styles : []).slice(0, 6)
      .map((s: any) => ({
        id: String(s.id).slice(0, 30), label: String(s.label ?? "").slice(0, 60), brief: String(s.brief ?? "").slice(0, 500),
        ...(s.template_image ? { template_image: String(s.template_image).slice(0, 4000) } : {}),
        ...(s.template_video ? { template_video: String(s.template_video).slice(0, 6000) } : {}),
      }));
    if (!styles.length) throw new Error("เลือกแนวคลิปอย่างน้อย 1 แนว");
    const notes = String(b.notes ?? "").slice(0, 2000);
    const dur = [4, 6, 8].includes(Number(b.duration)) ? Number(b.duration) : 8;
    const imagePaths: string[] = (Array.isArray(b.image_paths) ? b.image_paths : [])
      .filter((p: string) => typeof p === "string" && p.startsWith(userId + "/")).slice(0, 3);

    // 1) อ่านหน้าสินค้า
    let page: Record<string, any> = {};
    let source: Record<string, string> = {};
    let imagePath: string | null = imagePaths[0] ?? null;
    const linkImages: string[] = [];
    if (b.url) {
      const u = safeUrl(String(b.url));
      source = { url: u.toString(), shop: shopOf(u.hostname) };
      const got = await fetchCapped(u.toString(), 2_500_000);
      if (got && /html/.test(got.type)) page = extract(new TextDecoder().decode(got.buf));
      page.url_name = nameFromUrl(new URL(got?.finalUrl || u.toString()));
      // เก็บรูปสินค้าไว้ใช้เป็นเฟรมแรกของคลิป
      // ดูดรูปสินค้าจากลิงก์ (สูงสุด 3 รูป) รูปแรกใช้เป็นเฟรมแรกของคลิป ทุกรูปส่งให้ AI ดู
      if (imagePaths.length < 3) {
        const urls = [...new Set([page.image, ...(page.images ?? [])].filter(Boolean).map((x: string) => { try { return new URL(x, u).toString(); } catch { return ""; } }).filter(Boolean))].slice(0, 3 - imagePaths.length);
        for (const iu of urls) {
          try {
            const img = await fetchCapped(iu, 4_000_000, "image/*");
            if (img && /^image\/(jpeg|png|webp)/.test(img.type)) {
              const ext = img.type.includes("png") ? "png" : img.type.includes("webp") ? "webp" : "jpg";
              const p = `${userId}/products/${crypto.randomUUID()}.${ext}`;
              const up = await db.storage.from("media").upload(p, img.buf, { contentType: img.type.split(";")[0] });
              if (!up.error) { linkImages.push(p); imagePath ??= p; }
            }
          } catch { /* ไม่มีรูปก็ไปต่อได้ */ }
        }
      }
    }

    // 2) ถ้าหน้าเว็บอ่านไม่ได้ (เช่น Shopee โหลดด้วย JavaScript) ให้ Gemini อ่านลิงก์เองด้วย URL context
    let summary = "";
    if (b.url && !page.title && !page.description && envOpt("GEMINI_API_KEY")) {
      summary = await gemini({
        contents: [{ parts: [{ text: `Read this product page and describe the product in English: name, brand, price, what it looks like, key features, who it is for. ${source.url}` }] }],
        tools: [{ url_context: {} }],
      }).catch(() => "");
    }
    const hasInfo = page.title || page.description || page.url_name || summary || notes || imagePath;
    if (!hasInfo) throw new Error("อ่านข้อมูลจากลิงก์นี้ไม่ได้ ลองพิมพ์ชื่อสินค้าและจุดเด่นในช่องรายละเอียด หรืออัปรูปสินค้า");

    // 3) ให้ Gemini สรุปสินค้า + เขียน prompt ตามแนว
    const prompt = [
        RULES(["real", "ai", "none"].includes(b.voice) ? b.voice : "ai", dur),
        `Source shop: ${source.shop ?? "-"}`,
        `Page data: ${JSON.stringify({ title: page.title, description: page.description, price: page.price, currency: page.currency, brand: page.brand, name_in_link: page.url_name, page_text: page.text?.slice(0, 4000) })}`,
        summary ? `Page summary: ${summary.slice(0, 3000)}` : "",
        notes ? `Seller notes (Thai, trust these): ${notes}` : "",
        `Styles to write (one idea each, keep this order, put the id in "style"): ${JSON.stringify(styles)}`,
      ].filter(Boolean).join("\n\n");
    const images: Img[] = [];
    for (const p of [...new Set([...imagePaths, ...linkImages])].slice(0, 3)) {
      const img = await loadImage(db, p);
      if (img) images.push(img);
    }
    const out = await writeJson(await aiSettings(db, userId), prompt, images);
    let data: any;
    try { data = JSON.parse(out); } catch { throw new Error("AI ตอบกลับไม่เป็นรูปแบบที่อ่านได้ ลองใหม่อีกครั้ง"); }
    data.ideas = (data.ideas ?? []).filter((i: any) => i?.prompt_en);
    for (const i of data.ideas) {
      const st = styles.find((x: any) => x.id === i.style);
      if (!st?.template_image) delete i.image_prompt_en; // แนวปกติไม่ต้องทำภาพก่อน
      else if (!i.image_prompt_en) i.image_prompt_en = st.template_image; // กันพลาด: AI ไม่ส่งมาก็ใช้เทมเพลตเดิม
    }
    if (!data.ideas.length) throw new Error("ยังเขียน prompt ไม่ได้ ลองเพิ่มรายละเอียดสินค้า");
    return json({ ...data, image_path: imagePath, source });
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
});
