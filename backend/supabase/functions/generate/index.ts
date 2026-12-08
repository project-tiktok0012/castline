// generate: เจนคลิปจาก prompt ด้วย Veo ผ่าน Gemini API (ทางการ) แล้วเก็บคลิปลง Storage ให้พร้อมโพสต์
//   POST { action: "models" }                                                    -> { models: [{id, name}] }
//   POST { action: "start", prompt, model, aspect, resolution, duration, negative, image_path?, meta? } -> generation row
//   POST { action: "image", prompt, image_path?, aspect? }                       -> { image_path } (ภาพเฟรมแรกด้วย Nano Banana)
//   POST { action: "check", id }                                                 -> generation row (เสร็จแล้วจะมี media)
// ต้องล็อกอิน · Secret: GEMINI_API_KEY (จาก aistudio.google.com > Get API key, ต้องเปิด billing)
// Deploy: supabase functions deploy generate --no-verify-jwt
import { admin, cors, env, envOpt, hasFeature, json, readJson, userFromRequest } from "../_shared/common.ts";

const API = "https://generativelanguage.googleapis.com/v1beta";
const key = () => env("GEMINI_API_KEY");

// ราคาโดยประมาณ (USD/วินาที) ใช้แสดงเท่านั้น ตรวจราคาจริงที่ ai.google.dev/pricing
const PRICE: Record<string, number> = { fast: 0.10, lite: 0.05, std: 0.40 };
const priceOf = (model: string, res: string) => {
  const t = /lite/.test(model) ? "lite" : /fast/.test(model) ? "fast" : "std";
  const bump = res === "1080p" ? (t === "lite" ? 1.6 : t === "fast" ? 1.2 : 1) : res === "4k" ? 1.5 : 1;
  return PRICE[t] * bump;
};

async function gemini(path: string, init: RequestInit = {}) {
  const res = await fetch(`${API}/${path}`, { ...init, headers: { "x-goog-api-key": key(), "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const j = await readJson(res);
  if (!res.ok || j.error) throw new Error(`Veo: ${j.error?.message ?? res.status}`);
  return j;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();
  const userId = await userFromRequest(db, req);
  if (!userId) return json({ error: "กรุณาเข้าสู่ระบบ" }, 401);
  if (!(await hasFeature(db, userId, "generate")) && !(await hasFeature(db, userId, "cart"))) return json({ error: "บัญชีนี้ยังไม่ได้ปลดล็อกการเจนคลิป ติดต่อเจ้าของระบบ" }, 403);
  const body = await req.json().catch(() => ({}));

  try {
    if (body.action === "models") {
      const j = await gemini("models?pageSize=1000");
      const models = (j.models ?? [])
        .filter((m: any) => /veo/i.test(m.name) && (m.supportedGenerationMethods ?? []).includes("predictLongRunning"))
        .map((m: any) => ({ id: m.name.replace(/^models\//, ""), name: m.displayName ?? m.name }));
      return json({ models });
    }

    if (body.action === "start") {
      const prompt = String(body.prompt ?? "").trim();
      if (prompt.length < 3) throw new Error("พิมพ์ prompt ก่อน");
      if (prompt.length > 4000) throw new Error("prompt ยาวเกินไป");
      const model = String(body.model || envOpt("VEO_MODEL") || "veo-3.1-fast-generate-preview");
      if (!/^veo-[a-z0-9.\-]+$/.test(model)) throw new Error("ชื่อรุ่นไม่ถูกต้อง");
      const aspect = body.aspect === "16:9" ? "16:9" : "9:16";
      const resolution = ["720p", "1080p", "4k"].includes(body.resolution) ? body.resolution : "720p";
      const duration = [4, 6, 8].includes(Number(body.duration)) ? Number(body.duration) : 8;
      const negative = body.negative ? String(body.negative).slice(0, 1000) : undefined;

      // กันกดรัวจนเปลืองเงิน: งานที่ยังเจนอยู่ได้ไม่เกิน 3 งานต่อคน
      const { count } = await db.from("generations").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("status", "running");
      if ((count ?? 0) >= Number(envOpt("VEO_MAX_RUNNING") ?? 3)) throw new Error("มีคลิปกำลังเจนอยู่ 3 คลิปแล้ว รอให้เสร็จก่อน");

      // ใช้รูปสินค้าเป็นเฟรมแรก (image-to-video) ถ้าส่ง image_path มา
      const instance: Record<string, unknown> = { prompt };
      const imagePath = typeof body.image_path === "string" && body.image_path.startsWith(userId + "/") ? body.image_path : null;
      if (imagePath) {
        const { data: img } = await db.storage.from("media").download(imagePath);
        if (img && img.size < 8_000_000) {
          const buf = new Uint8Array(await img.arrayBuffer());
          let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          instance.image = { bytesBase64Encoded: btoa(s), mimeType: img.type || "image/jpeg" };
        }
      }
      const meta = body.meta && typeof body.meta === "object" ? JSON.parse(JSON.stringify(body.meta).slice(0, 4000) || "{}") : {};
      const op = await gemini(`models/${model}:predictLongRunning`, {
        method: "POST",
        body: JSON.stringify({ instances: [instance], parameters: { aspectRatio: aspect, resolution, durationSeconds: duration, ...(negative ? { negativePrompt: negative } : {}) } }),
      });
      const { data, error } = await db.from("generations").insert({
        user_id: userId, prompt, negative: negative ?? null, model, aspect, resolution, duration,
        operation: op.name, status: "running", image_path: imagePath, meta, est_usd: +(priceOf(model, resolution) * duration).toFixed(2),
      }).select().single();
      if (error) throw new Error(error.message);
      return json(data);
    }

    if (body.action === "image") {
      // ทำภาพนิ่งด้วย Nano Banana (Gemini image) จากรูปสินค้า ใช้เป็นเฟรมแรกของคลิปแนวเทมเพลต
      const prompt = String(body.prompt ?? "").trim();
      if (prompt.length < 3 || prompt.length > 6000) throw new Error("prompt ภาพไม่ถูกต้อง");
      const parts: any[] = [];
      const ref = typeof body.image_path === "string" && body.image_path.startsWith(userId + "/") ? body.image_path : null;
      if (ref) {
        const { data: img } = await db.storage.from("media").download(ref);
        if (img && img.size < 8_000_000) {
          const buf = new Uint8Array(await img.arrayBuffer());
          let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          parts.push({ inline_data: { mime_type: img.type || "image/jpeg", data: btoa(s) } });
        }
      }
      parts.push({ text: prompt.replaceAll("<<<image_1>>>", ref ? "(the product must look exactly like the attached product photo)" : "") });
      const aspect = body.aspect === "16:9" ? "16:9" : "9:16";
      const req = { contents: [{ parts }], generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: aspect } } };
      const models = [envOpt("IMAGE_MODEL") ?? "gemini-3.1-flash-image", "gemini-3.1-flash-image-preview", "gemini-2.5-flash-image"];
      let j: any = null, lastErr = "";
      for (const m of [...new Set(models)]) {
        try { j = await gemini(`models/${m}:generateContent`, { method: "POST", body: JSON.stringify(req) }); break; }
        catch (e) { lastErr = (e as Error).message; if (!/not found|404|not supported/i.test(lastErr)) break; }
      }
      if (!j) throw new Error(lastErr.replace(/^Veo/, "Nano Banana") || "ทำภาพไม่สำเร็จ");
      const out = (j.candidates?.[0]?.content?.parts ?? []).find((p: any) => p.inlineData ?? p.inline_data);
      const d = out?.inlineData ?? out?.inline_data;
      if (!d?.data) throw new Error("Nano Banana ไม่ส่งภาพกลับมา (prompt อาจขัดนโยบายเนื้อหา ลองแก้ prompt ภาพ)");
      const bin = Uint8Array.from(atob(d.data), (c) => c.charCodeAt(0));
      const mime = d.mimeType ?? d.mime_type ?? "image/png";
      const path = `${userId}/gen/frame-${crypto.randomUUID()}.${mime.includes("jpeg") ? "jpg" : "png"}`;
      const up = await db.storage.from("media").upload(path, bin, { contentType: mime });
      if (up.error) throw new Error(up.error.message);
      return json({ image_path: path });
    }

    if (body.action === "check") {
      const { data: g } = await db.from("generations").select("*").eq("id", body.id).eq("user_id", userId).maybeSingle();
      if (!g) return json({ error: "ไม่พบงานนี้" }, 404);
      if (g.status !== "running") return json(g);

      const op = await gemini(g.operation);
      if (!op.done) return json(g);
      const fail = async (msg: string) => {
        const { data } = await db.from("generations").update({ status: "failed", error: msg, finished_at: new Date().toISOString() }).eq("id", g.id).select().single();
        return json(data);
      };
      if (op.error) return fail(`Veo: ${op.error.message}`);
      const r = op.response?.generateVideoResponse ?? op.response ?? {};
      const uri = r.generatedSamples?.[0]?.video?.uri ?? r.generatedVideos?.[0]?.video?.uri;
      if (!uri) return fail(r.raiMediaFilteredReasons?.join(" ") || "Veo ไม่ส่งคลิปกลับมา (prompt อาจขัดนโยบายเนื้อหา ลองเขียนใหม่)");

      const vid = await fetch(uri, { headers: { "x-goog-api-key": key() }, redirect: "follow" });
      if (!vid.ok) throw new Error(`ดาวน์โหลดคลิปจาก Veo ไม่ได้ (HTTP ${vid.status})`);
      const bytes = new Uint8Array(await vid.arrayBuffer());
      const path = `${userId}/gen/${g.id}.mp4`;
      const up = await db.storage.from("media").upload(path, bytes, { contentType: "video/mp4", upsert: true });
      if (up.error) throw new Error(up.error.message);
      const [w, h] = g.aspect === "9:16" ? [9, 16] : [16, 9];
      const scale = g.resolution === "1080p" ? 120 : g.resolution === "4k" ? 240 : 80;
      const media = { path, kind: "video", mime: "video/mp4", size: bytes.byteLength, width: w * scale, height: h * scale, duration: g.duration };
      const { data } = await db.from("generations").update({ status: "done", media, finished_at: new Date().toISOString() }).eq("id", g.id).select().single();
      return json(data);
    }

    return json({ error: "action ไม่ถูกต้อง" }, 400);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
