// engage: ให้ AI ของผู้ใช้ (ai_settings) คิด prompt คลิป AI สำหรับเรียกยอดวิว / เอนเกจ (ไม่มีสินค้า)
//   POST { action: "ideas", topic?: string, direction?: string, signature?: {...ลายเซ็นช่อง}, styles: [{id,label,brief}], voice: "ai"|"none", duration: 4|6|8 }
//   ตอบ { ideas: [{ style, title_th, hook_type, explain_th, prompt_en, negative_prompt, dialogue_th, engage_cta_th, caption_th, hashtags[], cover_text_th }] }
// Deploy: supabase functions deploy engage --no-verify-jwt
import { admin, cors, hasFeature, json, userFromRequest } from "../_shared/common.ts";
import { aiSettings, signatureBlock, writeJson } from "../_shared/ai.ts";

const SCHEMA = {
  type: "OBJECT",
  properties: {
    ideas: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          style: { type: "STRING", description: "the style id this idea is for" },
          title_th: { type: "STRING" },
          hook_type: { type: "STRING" },
          explain_th: { type: "STRING" },
          prompt_en: { type: "STRING" },
          negative_prompt: { type: "STRING" },
          dialogue_th: { type: "STRING" },
          engage_cta_th: { type: "STRING" },
          caption_th: { type: "STRING" },
          hashtags: { type: "ARRAY", items: { type: "STRING" } },
          cover_text_th: { type: "STRING" },
        },
        required: ["style", "title_th", "prompt_en", "caption_th"],
      },
    },
  },
  required: ["ideas"],
};

const RULES = (voice: string, dur: number) => `You are a senior short-video director for TikTok / Reels / Shorts in Thailand. Plan ${dur}-second vertical 9:16 Google Flow / Veo clips whose only job is views and engagement (watch time, rewatches, comments, shares, follows). There is NO product and NO selling.
Write one idea per requested style, each a fresh concept that a Thai audience would stop scrolling for.

prompt_en (English, 100-160 words) MUST follow this exact formula, one labelled line each:
[FORMAT] Vertical 9:16 video, ${dur} seconds, {style look}.
[SUBJECT] {main character or object: clear, specific visual details}.
[SETTING] {location, Thai flavour where it fits, no brands}.
[ACTION + TIMELINE] 0-2s: {scroll-stopping hook, something unexpected happens immediately}. 2-${Math.max(dur - 2, 3)}s: {build-up}. ${Math.max(dur - 2, 3)}-${dur}s: {payoff, twist or loop point; end on a frame that invites a rewatch or a comment}. One verb per time block.
[CAMERA] {exactly one move}, {lens / depth of field}.
[LIGHT] {key light, colour mood}.
[AUDIO] ${voice === "ai"
  ? `Thai line spoken in the clip: Dialogue (Thai): "..." (natural, playful, about ${Math.round(dur * 2.2)}-${Math.round(dur * 2.8)} Thai words so it finishes within ${dur} seconds; the last words ask the viewer something they want to answer in the comments) plus fitting sound effects. Only this one voice, no music with lyrics.`
  : "Sound effects and ambience only. No dialogue, no voiceover, no music with lyrics."}
[CLEAN] No text, no subtitles, no captions, no logos, no watermark. Keep the lower 25% and right edge of the frame free of important detail.

Hard rules:
- Continuous motion from the first frame, no still image, no slideshow.
- No real people, celebrities or public figures, no copyrighted characters, brands or songs, no dangerous stunts anyone could copy, nothing sexual, no children in risky situations, no fake news or misleading claims, no health or money promises.
- Engagement must come from curiosity, emotion, humour or a question, never from bait that breaks TikTok rules (no "like or bad luck", no fake giveaways, no "comment 1 if you are not a robot").
- negative_prompt: start from "text, subtitles, captions, logos, watermark, distorted faces, warped hands, extra fingers, blurry, flicker, still image, slideshow" and add items for the style.
- ${voice === "ai" ? "dialogue_th = the exact Thai line used inside the prompt." : "dialogue_th = empty string."}
- engage_cta_th: one short Thai question or prompt the seller pins as the first comment or says at the end (e.g. ถ้าเป็นคุณจะเลือกอันไหน).
- hook_type: the hook used (curiosity, twist, relatable, cute, satisfying, question, challenge, loop).
- caption_th: 1-2 Thai lines, max 120 characters, ends with the engagement question. hashtags: 3-5 relevant tags without # (1 broad, 2 niche, 1 trend if given).
- cover_text_th: 3-5 Thai words for the cover.
- title_th: short Thai name of the idea. explain_th: 1-2 Thai sentences on what the clip shows and why people will comment or share.
Return JSON only.`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();
  const userId = await userFromRequest(db, req);
  if (!userId) return json({ error: "กรุณาเข้าสู่ระบบ" }, 401);
  if (!(await hasFeature(db, userId, "generate"))) return json({ error: "บัญชีนี้ยังไม่ได้ปลดล็อกเจนคลิป ติดต่อเจ้าของระบบ" }, 403);
  const b = await req.json().catch(() => ({}));
  if (b.action !== "ideas") return json({ error: "action ไม่ถูกต้อง" }, 400);
  try {
    const styles = (Array.isArray(b.styles) ? b.styles : []).slice(0, 4)
      .map((s: any) => ({ id: String(s.id).slice(0, 30), label: String(s.label ?? "").slice(0, 60), brief: String(s.brief ?? "").slice(0, 500) }));
    if (!styles.length) throw new Error("เลือกแนวคลิปอย่างน้อย 1 แนว");
    const voice = b.voice === "none" ? "none" : "ai";
    const dur = [4, 6, 8].includes(Number(b.duration)) ? Number(b.duration) : 8;
    const topic = String(b.topic ?? "").trim().slice(0, 300);
    const prompt = [
      RULES(voice, dur),
      topic ? `Channel niche / topic from the creator (fit every idea to it): ${topic}` : "No niche given: pick broad Thai mass-appeal subjects.",
      signatureBlock(b.signature, b.direction),
      `Styles (write exactly one idea per style, style = its id):\n${JSON.stringify(styles)}`,
    ].filter(Boolean).join("\n\n");
    const out = await writeJson(await aiSettings(db, userId), prompt, [], SCHEMA);
    let data: any;
    try { data = JSON.parse(out); } catch { throw new Error("AI ตอบกลับไม่เป็นรูปแบบที่อ่านได้ ลองใหม่อีกครั้ง"); }
    const ideas = (data.ideas ?? []).filter((i: any) => i?.prompt_en);
    if (!ideas.length) throw new Error("ยังคิดไอเดียไม่ได้ ลองใหม่อีกครั้ง");
    return json({ ideas });
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
});
