// publish: ลงโพสต์ที่ถึงเวลา ไปยังทุกช่องที่เลือก
//   - pg_cron เรียกทุกนาที พร้อม header  x-cron-secret: <CRON_SECRET>
//   - หน้าเว็บเรียกทันทีหลังกด "โพสต์เลย"  body { post_id }  (ต้องล็อกอิน)
// งานที่ต้องรอแพลตฟอร์มประมวลผล (IG container, TikTok publish) จะเก็บสถานะไว้ใน post_targets.state แล้วรอบถัดไปทำต่อ
// Deploy: supabase functions deploy publish --no-verify-jwt   (เราตรวจ cron secret / JWT เอง)
import {
  admin, cors, env, envOpt, form, GRAPH, GRAPH_VERSION, json, PlatformError, readJson, sleep, userFromRequest,
} from "../_shared/common.ts";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";

type Media = { path: string; kind: "video" | "image"; mime?: string; size?: number; width?: number; height?: number; duration?: number };
type Post = { id: string; user_id: string; caption: string; media: Media[]; options: Record<string, any> };
type Account = { id: string; platform: string; external_id: string; name: string; handle: string | null; meta: Record<string, any> };
type Secret = { account_id: string; access_token: string; refresh_token: string | null; expires_at: string | null };
type Target = { id: string; post_id: string; account_id: string; platform: string; attempts: number; state: Record<string, any> };
type Ctx = { db: SupabaseClient; post: Post; acc: Account; secret: Secret; target: Target; deadline: number; urls: Map<string, string> };
type Outcome = { done: true; remote_id?: string; remote_url?: string; note?: string } | { wait: number; state: Record<string, any> };

const MAX_ATTEMPTS = 3;
const BUDGET_MS = Number(envOpt("PUBLISH_BUDGET_MS") ?? 110_000); // Edge Function แบบฟรีมีเวลา ~150 วินาที/ครั้ง

// ---------- ตัวช่วย ----------
async function signedUrl(ctx: Ctx, path: string): Promise<string> {
  const hit = ctx.urls.get(path);
  if (hit) return hit;
  const { data, error } = await ctx.db.storage.from("media").createSignedUrl(path, 6 * 3600);
  if (error || !data) throw new PlatformError("สร้างลิงก์ไฟล์ไม่ได้: " + (error?.message ?? ""), { retry: true });
  ctx.urls.set(path, data.signedUrl);
  return data.signedUrl;
}
const opt = (ctx: Ctx, p: string) => (ctx.post.options?.[p] ?? {}) as Record<string, any>;
const captionFor = (ctx: Ctx, p: string): string => (opt(ctx, p).caption ?? ctx.post.caption ?? "").trim();
const videoOf = (ctx: Ctx) => ctx.post.media.find((m) => m.kind === "video");
const imagesOf = (ctx: Ctx) => ctx.post.media.filter((m) => m.kind === "image");

// ---------- รูปปกคลิป ----------
// options.cover = { path?: รูป JPG ใน Storage, ms?: เฟรมที่เลือก (มิลลิวินาที), kind: "frame" | "image" }
type Cover = { path?: string; ms?: number; kind?: string };
const coverOf = (ctx: Ctx): Cover | null => {
  const c = ctx.post.options?.cover;
  return c && (c.path || Number.isFinite(c.ms)) ? c : null;
};
async function coverBlob(ctx: Ctx, path: string): Promise<Blob> {
  const r = await fetch(await signedUrl(ctx, path));
  if (!r.ok) throw new Error("อ่านรูปปกจาก Storage ไม่ได้");
  return await r.blob();
}
// ตั้งปกไม่สำเร็จ ไม่ทำให้โพสต์ล้ม: คืนข้อความเตือนไปแสดงในประวัติ
async function tryCover(label: string, fn: () => Promise<unknown>): Promise<string | undefined> {
  try { await fn(); return undefined; } catch (e) { return `โพสต์แล้ว แต่ตั้งรูปปก ${label} ไม่สำเร็จ: ${(e as Error).message}`.slice(0, 300); }
}
async function facebookThumb(ctx: Ctx, videoId: string, token: string) {
  const c = coverOf(ctx);
  if (!c?.path) return undefined;
  return await tryCover("Facebook", async () => {
    const fd = new FormData();
    fd.append("source", await coverBlob(ctx, c.path!), "cover.jpg");
    fd.append("is_preferred", "true");
    fd.append("access_token", token);
    // คลิปเพิ่งอัป อาจยังประมวลผลไม่เสร็จ ลองซ้ำได้ 3 ครั้ง
    let last = "";
    for (let i = 0; i < 3; i++) {
      const j = await readJson(await fetch(`${GRAPH}/${videoId}/thumbnails`, { method: "POST", body: fd }));
      if (!j.error) return;
      last = j.error.error_user_msg || j.error.message;
      if (Date.now() > ctx.deadline - 15000) break;
      await sleep(6000);
    }
    throw new Error(last);
  });
}

async function graph(method: "GET" | "POST", path: string, token: string, params: Record<string, any> = {}) {
  const url = path.startsWith("http") ? path : `${GRAPH}/${path}`;
  const body = form({ ...params, access_token: token });
  const res = method === "GET" ? await fetch(`${url}?${body}`) : await fetch(url, { method, body });
  const j = await readJson(res);
  if (j.error) {
    const e = j.error;
    throw new PlatformError(`Meta: ${e.error_user_msg || e.message} (code ${e.code})`, {
      expired: e.code === 190 || e.code === 102, retry: e.code === 4 || e.code === 17 || e.code === 32 || e.code === 2 || e.is_transient,
    });
  }
  return j;
}

// ---------- Facebook Page ----------
async function publishFacebook(ctx: Ctx): Promise<Outcome> {
  const page = ctx.acc.external_id, token = ctx.secret.access_token;
  const text = captionFor(ctx, "facebook");
  const video = videoOf(ctx), images = imagesOf(ctx);
  const format = opt(ctx, "facebook").format ?? "reel";

  if (video && format === "reel") {
    const st = await graph("POST", `${page}/video_reels`, token, { upload_phase: "start" });
    const up = await fetch(`https://rupload.facebook.com/video-upload/${GRAPH_VERSION}/${st.video_id}`, {
      method: "POST", headers: { Authorization: `OAuth ${token}`, file_url: await signedUrl(ctx, video.path) },
    });
    const uj = await readJson(up);
    if (!up.ok || uj.success === false) throw new PlatformError("Facebook Reels: อัปโหลดคลิปไม่สำเร็จ " + JSON.stringify(uj.debug_info ?? uj).slice(0, 200), { retry: true });
    await graph("POST", `${page}/video_reels`, token, { upload_phase: "finish", video_id: st.video_id, video_state: "PUBLISHED", description: text });
    const note = await facebookThumb(ctx, st.video_id, token);
    return { done: true, remote_id: st.video_id, remote_url: `https://www.facebook.com/reel/${st.video_id}`, note };
  }
  if (video) {
    const r = await graph("POST", `${page}/videos`, token, { file_url: await signedUrl(ctx, video.path), description: text });
    const note = await facebookThumb(ctx, r.id, token);
    return { done: true, remote_id: r.id, remote_url: `https://www.facebook.com/${page}/videos/${r.id}`, note };
  }
  if (images.length === 1) {
    const r = await graph("POST", `${page}/photos`, token, { url: await signedUrl(ctx, images[0].path), message: text });
    return { done: true, remote_id: r.post_id ?? r.id, remote_url: `https://www.facebook.com/${r.post_id ?? r.id}` };
  }
  const params: Record<string, string> = { message: text };
  if (images.length > 1) {
    for (const [i, im] of images.entries()) {
      const p = await graph("POST", `${page}/photos`, token, { url: await signedUrl(ctx, im.path), published: false });
      params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: p.id });
    }
  } else if (!text) throw new PlatformError("Facebook: ต้องมีข้อความหรือสื่ออย่างน้อย 1 อย่าง");
  const r = await graph("POST", `${page}/feed`, token, params);
  return { done: true, remote_id: r.id, remote_url: `https://www.facebook.com/${r.id}` };
}

// ---------- Instagram (บัญชี Business/Creator ที่ผูกกับเพจ) ----------
async function publishInstagram(ctx: Ctx): Promise<Outcome> {
  const ig = ctx.acc.external_id, token = ctx.secret.access_token;
  const o = opt(ctx, "instagram");
  const format: "reel" | "feed" | "story" = o.format ?? (videoOf(ctx) ? "reel" : "feed");
  const st = { ...ctx.target.state };
  const media = ctx.post.media;
  if (!media.length) throw new PlatformError("Instagram: ต้องมีคลิปหรือรูปอย่างน้อย 1 ไฟล์");

  if (!st.creation_id && !st.children) {
    const caption = captionFor(ctx, "instagram");
    if (format === "story") {
      const m = media[0];
      const r = await graph("POST", `${ig}/media`, token, m.kind === "video"
        ? { media_type: "STORIES", video_url: await signedUrl(ctx, m.path) }
        : { media_type: "STORIES", image_url: await signedUrl(ctx, m.path) });
      st.creation_id = r.id;
    } else if (media.length === 1) {
      const m = media[0];
      const c = coverOf(ctx);
      // ปก Reels: รูป JPG (cover_url) หรือเฟรมจากคลิป (thumb_offset หน่วยมิลลิวินาที)
      const cover = c?.path ? { cover_url: await signedUrl(ctx, c.path) } : c && Number.isFinite(c.ms) ? { thumb_offset: String(Math.round(c.ms!)) } : {};
      const r = await graph("POST", `${ig}/media`, token, m.kind === "video"
        ? { media_type: "REELS", video_url: await signedUrl(ctx, m.path), caption, share_to_feed: o.share_to_feed !== false, ...cover }
        : { image_url: await signedUrl(ctx, m.path), caption });
      st.creation_id = r.id;
    } else {
      if (media.length > 10) throw new PlatformError("Instagram: อัลบั้มได้ไม่เกิน 10 ไฟล์");
      st.children = [];
      for (const m of media) {
        const r = await graph("POST", `${ig}/media`, token, m.kind === "video"
          ? { media_type: "VIDEO", video_url: await signedUrl(ctx, m.path), is_carousel_item: true }
          : { image_url: await signedUrl(ctx, m.path), is_carousel_item: true });
        st.children.push(r.id);
      }
      st.caption = caption;
    }
  }

  // รอให้ Instagram ประมวลผลคลิปเสร็จ (ถ้านานเกิน ให้รอบถัดไปทำต่อ)
  const waitFinished = async (ids: string[]): Promise<boolean> => {
    while (Date.now() < ctx.deadline - 8000) {
      let all = true;
      for (const id of ids) {
        const s = await graph("GET", id, token, { fields: "status_code,status" });
        if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new PlatformError(`Instagram ประมวลผลไฟล์ไม่ผ่าน: ${s.status ?? s.status_code}`);
        if (s.status_code !== "FINISHED" && s.status_code !== "PUBLISHED") all = false;
      }
      if (all) return true;
      await sleep(5000);
    }
    return false;
  };

  if (st.children && !st.creation_id) {
    if (!(await waitFinished(st.children))) return { wait: 30, state: st };
    const r = await graph("POST", `${ig}/media`, token, { media_type: "CAROUSEL", children: st.children.join(","), caption: st.caption });
    st.creation_id = r.id;
  }
  if (!(await waitFinished([st.creation_id]))) return { wait: 30, state: st };
  const pub = await graph("POST", `${ig}/media_publish`, token, { creation_id: st.creation_id });
  const info = await graph("GET", pub.id, token, { fields: "permalink" }).catch(() => ({}));
  return { done: true, remote_id: pub.id, remote_url: (info as any).permalink ?? (ctx.acc.handle ? `https://www.instagram.com/${ctx.acc.handle.replace("@", "")}/` : undefined) };
}

// ---------- TikTok (Content Posting API: Direct Post) ----------
async function tiktokToken(ctx: Ctx): Promise<string> {
  const s = ctx.secret;
  if (s.expires_at && new Date(s.expires_at).getTime() > Date.now() + 5 * 60_000) return s.access_token;
  if (!s.refresh_token) throw new PlatformError("TikTok: โทเคนหมดอายุ เชื่อมบัญชีใหม่", { expired: true });
  const r = await readJson(await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form({ client_key: env("TIKTOK_CLIENT_KEY"), client_secret: env("TIKTOK_CLIENT_SECRET"), grant_type: "refresh_token", refresh_token: s.refresh_token }),
  }));
  if (!r.access_token) throw new PlatformError("TikTok: ต่ออายุโทเคนไม่ได้ เชื่อมบัญชีใหม่", { expired: true });
  const upd = {
    access_token: r.access_token, refresh_token: r.refresh_token ?? s.refresh_token,
    expires_at: new Date(Date.now() + r.expires_in * 1000).toISOString(),
    refresh_expires_at: r.refresh_expires_in ? new Date(Date.now() + r.refresh_expires_in * 1000).toISOString() : null,
    updated_at: new Date().toISOString(),
  };
  await ctx.db.from("account_secrets").update(upd).eq("account_id", s.account_id);
  Object.assign(s, upd);
  return r.access_token;
}

async function tiktokApi(token: string, path: string, body: unknown) {
  const j = await readJson(await fetch(`https://open.tiktokapis.com${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" }, body: JSON.stringify(body),
  }));
  const code = j.error?.code;
  if (code && code !== "ok") {
    throw new PlatformError(`TikTok: ${j.error.message || code} (${code})`, {
      expired: code === "access_token_invalid" || code === "scope_not_authorized",
      retry: code === "rate_limit_exceeded" || code === "internal_error",
    });
  }
  return j.data ?? {};
}

// กติกา TikTok: chunk 5–64MB, ไฟล์เล็กกว่า 5MB ส่งก้อนเดียว, ก้อนสุดท้ายรับส่วนที่เหลือได้ถึง 128MB
async function tiktokChunks(ctx: Ctx, video: Media) {
  const url = await signedUrl(ctx, video.path);
  let size = video.size ?? 0;
  if (!size) size = Number((await fetch(url, { method: "HEAD" })).headers.get("content-length") ?? 0);
  if (!size) throw new PlatformError("TikTok: อ่านขนาดไฟล์คลิปไม่ได้", { retry: true });
  const CHUNK = 10 * 1024 * 1024;
  const chunkSize = size <= CHUNK ? size : CHUNK;
  return { url, size, chunkSize, total: Math.max(1, Math.floor(size / chunkSize)) };
}
async function tiktokUpload(url: string, uploadUrl: string, video: Media, size: number, chunkSize: number, total: number) {
  for (let i = 0; i < total; i++) {
    const start = i * chunkSize;
    const end = i === total - 1 ? size - 1 : start + chunkSize - 1;
    const part = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
    const buf = new Uint8Array(await part.arrayBuffer());
    if (buf.byteLength !== end - start + 1) throw new PlatformError("TikTok: อ่านไฟล์จาก Storage ไม่ครบ", { retry: true });
    const put = await fetch(uploadUrl, {
      method: "PUT", body: buf,
      headers: { "Content-Type": video.mime ?? "video/mp4", "Content-Length": String(buf.byteLength), "Content-Range": `bytes ${start}-${end}/${size}` },
    });
    if (!put.ok) throw new PlatformError(`TikTok: อัปโหลดคลิปไม่สำเร็จ (HTTP ${put.status})`, { retry: true });
  }
}

// ---------- TikTok ผ่าน Ayrshare (บริการที่ผ่าน audit แล้ว) ----------
const VIS: Record<string, string> = { PUBLIC_TO_EVERYONE: "public", SELF_ONLY: "private", FOLLOWER_OF_CREATOR: "followers", MUTUAL_FOLLOW_FRIENDS: "friends" };
async function ayrCover(ctx: Ctx, isVideo: boolean): Promise<Record<string, unknown>> {
  const c = coverOf(ctx);
  if (!c || !isVideo) return {};
  if (c.kind === "image" && c.path) return { thumbNail: await signedUrl(ctx, c.path) };
  return Number.isFinite(c.ms) ? { thumbNailOffset: Math.round(c.ms!) } : {};
}
async function publishAyrshare(ctx: Ctx): Promise<Outcome> {
  const { data: k } = await ctx.db.from("integration_secrets").select("api_key").eq("user_id", ctx.post.user_id).eq("provider", "ayrshare").maybeSingle();
  if (!k?.api_key) throw new PlatformError("ยังไม่ได้ใส่ Ayrshare API Key (หน้า ช่องที่เชื่อม > TikTok ผ่าน Ayrshare)");
  const o = opt(ctx, "tiktok");
  const video = videoOf(ctx), images = imagesOf(ctx);
  if (!video && !images.length) throw new PlatformError("TikTok: ต้องมีคลิป (หรือรูป)");
  const mediaUrls = video ? [await signedUrl(ctx, video.path)] : await Promise.all(images.slice(0, 35).map((m) => signedUrl(ctx, m.path)));
  const pk = ctx.secret.access_token && ctx.secret.access_token !== "primary" ? ctx.secret.access_token : null;
  const body = {
    post: captionFor(ctx, "tiktok").slice(0, 2200), platforms: ["tiktok"], mediaUrls, isVideo: !!video,
    idempotencyKey: ctx.target.id,
    tikTokOptions: {
      draft: o.mode === "inbox",
      visibility: VIS[o.privacy_level] ?? "public",
      disableComments: !!o.disable_comment, disableDuet: !!o.disable_duet, disableStitch: !!o.disable_stitch,
      isAIGenerated: !!o.is_aigc, isBrandedContent: !!o.brand_content, isBrandOrganic: !!o.brand_organic,
      ...(await ayrCover(ctx, !!video)),
    },
  };
  const res = await fetch("https://api.ayrshare.com/api/post", {
    method: "POST",
    headers: { Authorization: `Bearer ${k.api_key}`, "Content-Type": "application/json", ...(pk ? { "Profile-Key": pk } : {}) },
    body: JSON.stringify(body),
  });
  const j = await readJson(res);
  const pid = (j.postIds ?? []).find((x: any) => x.platform === "tiktok");
  if (!res.ok || j.status === "error" || pid?.status === "error") {
    const m = j.errors?.[0]?.message ?? j.message ?? pid?.message ?? res.status;
    throw new PlatformError(`Ayrshare/TikTok: ${m}`, { retry: res.status >= 500 || res.status === 429 });
  }
  const handle = ctx.acc.handle?.replace("@", "");
  return { done: true, remote_id: j.id ?? pid?.idShare, remote_url: pid?.postUrl ?? (handle ? `https://www.tiktok.com/@${handle}` : "https://www.tiktok.com/") };
}

async function publishTiktok(ctx: Ctx): Promise<Outcome> {
  if (ctx.acc.meta?.via === "ayrshare") return publishAyrshare(ctx);
  const token = await tiktokToken(ctx);
  const o = opt(ctx, "tiktok");
  const st = { ...ctx.target.state };

  // โหมด "ส่งเป็นร่างเข้าแอป": คลิปไปอยู่ในกล่องข้อความ TikTok ให้คุณเขียนแคปชั่น ปักตะกร้า แล้วกดโพสต์ในแอปเอง
  if (o.mode === "inbox") {
    if (!st.publish_id) {
      const video = videoOf(ctx);
      if (!video) throw new PlatformError("TikTok: ส่งเป็นร่างได้เฉพาะคลิป");
      const { url, size, chunkSize, total } = await tiktokChunks(ctx, video);
      const init = await tiktokApi(token, "/v2/post/publish/inbox/video/init/", {
        source_info: { source: "FILE_UPLOAD", video_size: size, chunk_size: chunkSize, total_chunk_count: total },
      });
      await tiktokUpload(url, init.upload_url, video, size, chunkSize, total);
      st.publish_id = init.publish_id;
    }
    while (Date.now() < ctx.deadline - 6000) {
      const s = await tiktokApi(token, "/v2/post/publish/status/fetch/", { publish_id: st.publish_id });
      if (s.status === "SEND_TO_USER_INBOX" || s.status === "PUBLISH_COMPLETE") {
        return { done: true, remote_id: st.publish_id, remote_url: "https://www.tiktok.com/" };
      }
      if (s.status === "FAILED") throw new PlatformError(`TikTok ปฏิเสธคลิป: ${s.fail_reason ?? "unknown"}`);
      await sleep(5000);
    }
    return { wait: 30, state: st };
  }

  if (!st.publish_id) {
    const info = await tiktokApi(token, "/v2/post/publish/creator_info/query/", {});
    const audited = envOpt("TIKTOK_AUDITED") === "true";
    let privacy: string = o.privacy_level;
    if (!audited) privacy = "SELF_ONLY"; // แอปที่ยังไม่ผ่าน audit โพสต์ได้แค่ "ส่วนตัว"
    if (!privacy) throw new PlatformError("TikTok: ต้องเลือกว่าใครดูได้ (privacy) ก่อนโพสต์");
    if (Array.isArray(info.privacy_level_options) && !info.privacy_level_options.includes(privacy)) {
      throw new PlatformError(`TikTok: บัญชีนี้เลือก "${privacy}" ไม่ได้ (เลือกได้: ${info.privacy_level_options.join(", ")})`);
    }
    const post_info: Record<string, unknown> = {
      title: captionFor(ctx, "tiktok").slice(0, 2200), privacy_level: privacy,
      disable_comment: !!o.disable_comment || !!info.comment_disabled,
      brand_content_toggle: !!o.brand_content, brand_organic_toggle: !!o.brand_organic, is_aigc: !!o.is_aigc,
    };
    const video = videoOf(ctx), images = imagesOf(ctx);
    if (video) {
      if (info.max_video_post_duration_sec && video.duration && video.duration > info.max_video_post_duration_sec) {
        throw new PlatformError(`TikTok: คลิปยาวเกิน ${info.max_video_post_duration_sec} วินาทีสำหรับบัญชีนี้`);
      }
      post_info.disable_duet = !!o.disable_duet || !!info.duet_disabled;
      post_info.disable_stitch = !!o.disable_stitch || !!info.stitch_disabled;
      // TikTok API รับปกเป็น "เฟรมในคลิป" เท่านั้น (ใส่รูปแยกไม่ได้)
      const c = coverOf(ctx);
      if (c && Number.isFinite(c.ms)) post_info.video_cover_timestamp_ms = Math.round(c.ms!);
      const { url, size, chunkSize, total } = await tiktokChunks(ctx, video);
      const init = await tiktokApi(token, "/v2/post/publish/video/init/", {
        post_info, source_info: { source: "FILE_UPLOAD", video_size: size, chunk_size: chunkSize, total_chunk_count: total },
      });
      await tiktokUpload(url, init.upload_url, video, size, chunkSize, total);
      st.publish_id = init.publish_id;
    } else if (images.length) {
      // รูปภาพ: TikTok ต้องดึงจาก URL ที่ยืนยันความเป็นเจ้าของ (URL prefix) แล้วเท่านั้น
      const prefix = envOpt("TIKTOK_PHOTO_URL_PREFIX");
      if (!prefix) throw new PlatformError("TikTok: โพสต์รูปต้องยืนยันโดเมนก่อน (ดู SETUP-TH.md ข้อ TikTok) ตอนนี้ลงได้เฉพาะคลิป");
      const urls = images.slice(0, 35).map((m) => prefix.replace(/\/$/, "") + "/" + m.path);
      const init = await tiktokApi(token, "/v2/post/publish/content/init/", {
        post_info: { ...post_info, description: post_info.title, title: String(post_info.title).slice(0, 90), auto_add_music: true },
        source_info: { source: "PULL_FROM_URL", photo_cover_index: 0, photo_images: urls },
        post_mode: "DIRECT_POST", media_type: "PHOTO",
      });
      st.publish_id = init.publish_id;
    } else throw new PlatformError("TikTok: ต้องมีคลิป (หรือรูป)");
  }

  while (Date.now() < ctx.deadline - 6000) {
    const s = await tiktokApi(token, "/v2/post/publish/status/fetch/", { publish_id: st.publish_id });
    if (s.status === "PUBLISH_COMPLETE") {
      const pid = (s.publicaly_available_post_id ?? s.publicly_available_post_id ?? [])[0];
      const handle = ctx.acc.handle?.replace("@", "");
      return { done: true, remote_id: pid ? String(pid) : st.publish_id, remote_url: pid && handle ? `https://www.tiktok.com/@${handle}/video/${pid}` : undefined };
    }
    if (s.status === "FAILED") throw new PlatformError(`TikTok ปฏิเสธโพสต์: ${s.fail_reason ?? "unknown"}`);
    await sleep(5000);
  }
  return { wait: 30, state: st };
}

// ---------- YouTube (Data API v3, อัปโหลดแบบ resumable) ----------
async function googleToken(ctx: Ctx): Promise<string> {
  const s = ctx.secret;
  if (s.expires_at && new Date(s.expires_at).getTime() > Date.now() + 5 * 60_000) return s.access_token;
  if (!s.refresh_token) throw new PlatformError("YouTube: โทเคนหมดอายุ เชื่อมช่องใหม่", { expired: true });
  const r = await readJson(await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form({ client_id: env("GOOGLE_CLIENT_ID"), client_secret: env("GOOGLE_CLIENT_SECRET"), grant_type: "refresh_token", refresh_token: s.refresh_token }),
  }));
  if (!r.access_token) throw new PlatformError("YouTube: ต่ออายุโทเคนไม่ได้ (" + (r.error ?? "") + ") เชื่อมช่องใหม่", { expired: r.error === "invalid_grant" });
  const upd = { access_token: r.access_token, expires_at: new Date(Date.now() + r.expires_in * 1000).toISOString(), updated_at: new Date().toISOString() };
  await ctx.db.from("account_secrets").update(upd).eq("account_id", s.account_id);
  Object.assign(s, upd);
  return r.access_token;
}

async function publishYoutube(ctx: Ctx): Promise<Outcome> {
  const video = videoOf(ctx);
  if (!video) throw new PlatformError("YouTube: ต้องมีคลิป 1 คลิป");
  const token = await googleToken(ctx);
  const o = opt(ctx, "youtube");
  const strip = (s: string) => s.replace(/[<>]/g, "");
  let description = strip(captionFor(ctx, "youtube")).slice(0, 5000);
  const title = strip((o.title || ctx.post.caption.split("\n")[0] || "Untitled").trim()).slice(0, 100);
  const isShort = (o.format ?? "short") === "short";
  if (isShort && !/#shorts/i.test(title + " " + description)) description = (description + "\n\n#Shorts").trim();

  const meta = {
    snippet: { title, description, tags: Array.isArray(o.tags) ? o.tags.slice(0, 30) : undefined, categoryId: o.category_id ?? "22" },
    status: { privacyStatus: o.privacy ?? "public", selfDeclaredMadeForKids: !!o.made_for_kids, containsSyntheticMedia: !!o.synthetic },
  };
  const src = await fetch(await signedUrl(ctx, video.path));
  if (!src.ok || !src.body) throw new PlatformError("YouTube: อ่านไฟล์คลิปจาก Storage ไม่ได้", { retry: true });
  const size = Number(src.headers.get("content-length") ?? video.size ?? 0);

  const init = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": video.mime ?? "video/mp4", ...(size ? { "X-Upload-Content-Length": String(size) } : {}),
    },
    body: JSON.stringify(meta),
  });
  if (!init.ok) {
    const j = await readJson(init);
    const reason = j.error?.errors?.[0]?.reason ?? "";
    throw new PlatformError(`YouTube: ${j.error?.message ?? init.status}`, {
      retry: reason === "quotaExceeded" || reason === "rateLimitExceeded" || init.status >= 500,
      expired: init.status === 401,
    });
  }
  const loc = init.headers.get("location")!;
  const up = await fetch(loc, {
    method: "PUT", body: src.body,
    headers: { "Content-Type": video.mime ?? "video/mp4", ...(size ? { "Content-Length": String(size) } : {}) },
  });
  const j = await readJson(up);
  if (!up.ok || !j.id) throw new PlatformError(`YouTube: อัปโหลดไม่สำเร็จ ${j.error?.message ?? up.status}`, { retry: up.status >= 500 });
  // ปกเอง (thumbnails.set): ช่องต้องยืนยันตัวตนด้วยเบอร์โทรก่อน, Shorts อาจไม่แสดงปกนี้
  const c = coverOf(ctx);
  const note = c?.path ? await tryCover("YouTube", async () => {
    const r = await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${j.id}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/jpeg" }, body: await coverBlob(ctx, c.path!),
    });
    if (!r.ok) { const e = await readJson(r); throw new Error(e.error?.message ?? String(r.status)); }
  }) : undefined;
  return { done: true, remote_id: j.id, remote_url: isShort ? `https://youtube.com/shorts/${j.id}` : `https://youtu.be/${j.id}`, note };
}

const HANDLERS: Record<string, (c: Ctx) => Promise<Outcome>> = {
  facebook: publishFacebook, instagram: publishInstagram, tiktok: publishTiktok, youtube: publishYoutube,
};

// ---------- ตัวคุมงาน ----------
async function runTarget(db: SupabaseClient, t: Target, deadline: number, urls: Map<string, string>) {
  const now = () => new Date().toISOString();
  try {
    const [{ data: post }, { data: acc }, { data: secret }] = await Promise.all([
      db.from("posts").select("id,user_id,caption,media,options").eq("id", t.post_id).single(),
      db.from("social_accounts").select("id,platform,external_id,name,handle,meta,status").eq("id", t.account_id).single(),
      db.from("account_secrets").select("*").eq("account_id", t.account_id).single(),
    ]);
    if (!post || !acc) throw new PlatformError("ไม่พบโพสต์หรือช่อง");
    if (!secret || acc.status !== "active") throw new PlatformError("ช่องนี้หลุดการเชื่อมต่อ กรุณาเชื่อมใหม่", { expired: true });
    const out = await HANDLERS[t.platform]({ db, post, acc, secret, target: t, deadline, urls });
    if ("done" in out) {
      await db.from("post_targets").update({
        status: "published", remote_id: out.remote_id ?? null, remote_url: out.remote_url ?? null, error: out.note ?? null,
        state: {}, locked_until: null, published_at: now(), updated_at: now(),
      }).eq("id", t.id);
    } else {
      await db.from("post_targets").update({
        status: "queued", state: out.state, run_at: new Date(Date.now() + out.wait * 1000).toISOString(),
        attempts: Math.max(0, t.attempts - 1), locked_until: null, updated_at: now(),
      }).eq("id", t.id);
    }
  } catch (e) {
    const err = e instanceof PlatformError ? e : new PlatformError((e as Error).message ?? String(e), { retry: true });
    if (err.expired) await db.from("social_accounts").update({ status: "expired" }).eq("id", t.account_id);
    const again = err.retry && t.attempts < MAX_ATTEMPTS;
    await db.from("post_targets").update({
      status: again ? "queued" : "failed", error: err.message.slice(0, 1000), locked_until: null, updated_at: now(),
      run_at: again ? new Date(Date.now() + 2 ** t.attempts * 60_000).toISOString() : undefined,
    }).eq("id", t.id);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();
  const started = Date.now();
  const deadline = started + BUDGET_MS;

  let postId: string | null = null;
  const cronOk = req.headers.get("x-cron-secret") === env("CRON_SECRET");
  if (!cronOk) {
    const userId = await userFromRequest(db, req);
    if (!userId) return json({ error: "unauthorized" }, 401);
    postId = (await req.json().catch(() => ({}))).post_id ?? null;
    if (!postId) return json({ error: "post_id required" }, 400);
    const { data } = await db.from("posts").select("id").eq("id", postId).eq("user_id", userId).maybeSingle();
    if (!data) return json({ error: "ไม่พบโพสต์" }, 404);
  }

  let done = 0;
  const urls = new Map<string, string>();
  while (Date.now() < deadline - 20_000) {
    const { data: batch, error } = await db.rpc("claim_due_targets", { p_limit: 4, p_post: postId });
    if (error) return json({ error: error.message }, 500);
    if (!batch?.length) break;
    // ช่องต่างกันทำพร้อมกันได้
    await Promise.all((batch as Target[]).map((t) => runTarget(db, t, deadline, urls)));
    done += batch.length;
  }
  return json({ processed: done, ms: Date.now() - started });
});
