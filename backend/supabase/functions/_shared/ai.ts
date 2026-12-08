// ตัวช่วย AI ที่ใช้ร่วมกัน (cartclip, trends): เลือกผู้ให้บริการตาม ai_settings ของผู้ใช้
import { envOpt, readJson } from "./common.ts";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";

const API = "https://generativelanguage.googleapis.com/v1beta";
const TEXT_MODEL = () => envOpt("GEMINI_TEXT_MODEL") ?? "gemini-flash-latest";

export function safeUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Error("ลิงก์ไม่ถูกต้อง"); }
  if (!/^https?:$/.test(u.protocol)) throw new Error("ใช้ได้เฉพาะลิงก์ http/https");
  const h = u.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^(\d+\.){3}\d+$/.test(h) || h.includes(":")) {
    throw new Error("ลิงก์นี้ใช้ไม่ได้ ใช้ลิงก์หน้าร้านค้าออนไลน์");
  }
  return u;
}

// ---------- Gemini ----------
export async function gemini(body: unknown) {
  const res = await fetch(`${API}/models/${TEXT_MODEL()}:generateContent`, {
    method: "POST", headers: { "x-goog-api-key": envOpt("GEMINI_API_KEY") ?? (() => { throw new Error("ยังไม่ได้ตั้ง AI ที่ใช้คิด prompt: ไปหน้า ตั้งค่า > AI แล้วใส่คีย์ fableai (หรือใส่ GEMINI_API_KEY ใน Supabase)"); })(), "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await readJson(res);
  if (!res.ok || j.error) throw new Error(`Gemini: ${j.error?.message ?? res.status}`);
  return (j.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("");
}

// ---------- เลือก AI ที่ใช้คิด prompt: Gemini (ค่าเริ่มต้น) / Anthropic ทางการ / API อื่นที่รองรับรูปแบบ OpenAI หรือ Anthropic ----------
export type AI = { provider: "gemini" | "anthropic" | "custom"; format: "openai" | "anthropic"; base_url?: string; model?: string; api_key?: string };
export async function aiSettings(db: SupabaseClient, userId: string): Promise<AI> {
  const { data } = await db.from("ai_settings").select("*").eq("user_id", userId).maybeSingle();
  return (data ?? { provider: "gemini", format: "openai" }) as AI;
}
export const stripFence = (t: string) => t.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
export type Img = { mime_type: string; data: string };

export async function anthropicLike(url: string, key: string, model: string, text: string, images: Img[], official: boolean) {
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
export async function openaiLike(url: string, key: string, model: string, text: string, images: Img[]) {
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
export async function writeJson(ai: AI, text: string, images: Img[], SCHEMA: unknown): Promise<string> {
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


const LOOKS: Record<string, string> = {
  cinematic: "cinematic film look, shallow depth of field, rich colour grade",
  "3d": "polished 3D animated film look, soft global illumination, rounded friendly shapes",
  anime: "Japanese anime look, clean line art, vivid flat colours",
  clay: "claymation stop-motion look, handmade clay texture, slight frame jitter",
  phone: "realistic handheld smartphone footage, natural light, authentic UGC feel",
};
/** ลายเซ็นช่อง: ทำให้ทุกไอเดียเป็นแนวของผู้ใช้เอง (เทรนด์เป็นแค่แรงบันดาลใจ) */
export function signatureBlock(sig: any, direction?: string): string {
  const t = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n);
  const lines: string[] = [];
  if (sig && typeof sig === "object" && sig.enabled !== false) {
    const look = [LOOKS[t(sig.look, 20)] ?? "", t(sig.look_note, 300)].filter(Boolean).join(", ");
    const pairs: [string, string][] = [
      ["Channel name", t(sig.name, 80)],
      ["Recurring character (appears in every clip with exactly the same look; describe it identically in [SUBJECT] every time)", t(sig.character, 600)],
      ["Visual look for every clip ([FORMAT] and [LIGHT] must follow it)", look],
      ["Voice persona: every Thai line is written in this voice", [t(sig.persona, 80), t(sig.speech, 300)].filter(Boolean).join(". ")],
      ["Catchphrase (work it into the spoken line or end with it when it fits the time; keep it word for word)", t(sig.catchphrase, 120)],
      ["Signature element visible in every clip", t(sig.prop, 300)],
      ["Never include", t(sig.avoid, 300)],
    ];
    for (const [k, v] of pairs) if (v) lines.push(`- ${k}: ${v}`);
  }
  const dir = t(direction, 500);
  if (!lines.length && !dir) return "";
  return [
    "CHANNEL SIGNATURE (highest priority after safety rules): every idea must feel unmistakably like this creator's own channel. Styles and trends are only inspiration for the format: remix them into this signature, never copy another creator's clip, prompt, character, joke or line.",
    ...lines,
    dir ? `Creator's direction for this batch (follow it): ${dir}` : "",
  ].filter(Boolean).join("\n");
}
