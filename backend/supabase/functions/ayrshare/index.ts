// ayrshare: เชื่อมบัญชี TikTok ผ่าน Ayrshare (บริการที่ผ่านการตรวจกับ TikTok แล้ว โพสต์สาธารณะได้)
//   POST { action: "status" }                                   -> { has_key, key_hint }
//   POST { action: "save_key", api_key }                        -> { has_key, key_hint }   (ตรวจคีย์กับ Ayrshare ก่อนเก็บ)
//   POST { action: "remove_key" }                               -> { has_key:false }
//   POST { action: "add_profile", profile_key?, title? }        -> { account }  (ว่าง = Primary Profile)
// คีย์เก็บใน integration_secrets (หน้าเว็บอ่านไม่ได้) · ต้องล็อกอิน
// Deploy: supabase functions deploy ayrshare --no-verify-jwt
import { admin, cors, json, readJson, userFromRequest } from "../_shared/common.ts";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";

const API = "https://api.ayrshare.com/api";

export async function ayrUser(apiKey: string, profileKey?: string | null) {
  const res = await fetch(`${API}/user`, {
    headers: { Authorization: `Bearer ${apiKey}`, ...(profileKey ? { "Profile-Key": profileKey } : {}) },
  });
  const j = await readJson(res);
  if (!res.ok || j.status === "error") throw new Error(`Ayrshare: ${j.message ?? j.errors?.[0]?.message ?? res.status}`);
  return j;
}

async function getKey(db: SupabaseClient, userId: string): Promise<string | null> {
  const { data } = await db.from("integration_secrets").select("api_key").eq("user_id", userId).eq("provider", "ayrshare").maybeSingle();
  return data?.api_key ?? null;
}
const hint = (k: string | null) => (k ? "••••" + k.slice(-4) : null);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();
  const userId = await userFromRequest(db, req);
  if (!userId) return json({ error: "กรุณาเข้าสู่ระบบ" }, 401);
  const b = await req.json().catch(() => ({}));
  try {
    if (b.action === "status") {
      const k = await getKey(db, userId);
      return json({ has_key: !!k, key_hint: hint(k) });
    }
    if (b.action === "save_key") {
      const k = String(b.api_key ?? "").trim();
      if (k.length < 10 || k.length > 200) throw new Error("API Key ไม่ถูกต้อง");
      await ayrUser(k); // ตรวจว่าคีย์ใช้ได้จริง
      const { error } = await db.from("integration_secrets").upsert({ user_id: userId, provider: "ayrshare", api_key: k, updated_at: new Date().toISOString() });
      if (error) throw new Error(error.message);
      return json({ has_key: true, key_hint: hint(k) });
    }
    if (b.action === "remove_key") {
      await db.from("integration_secrets").delete().eq("user_id", userId).eq("provider", "ayrshare");
      return json({ has_key: false });
    }
    if (b.action === "add_profile") {
      const k = await getKey(db, userId);
      if (!k) throw new Error("ใส่ Ayrshare API Key ก่อน");
      const pk = b.profile_key ? String(b.profile_key).trim().slice(0, 200) : null;
      const u = await ayrUser(k, pk);
      const tt = (u.displayNames ?? []).find((d: any) => d.platform === "tiktok");
      if (!tt && !(u.activeSocialAccounts ?? []).includes("tiktok")) {
        throw new Error("Profile นี้ยังไม่ได้ผูก TikTok ใน Ayrshare (ไปที่ Social Accounts ในหน้า Ayrshare แล้วกดเชื่อม TikTok ก่อน)");
      }
      const handle = tt?.username ? "@" + String(tt.username).replace(/^@/, "") : null;
      const name = String(tt?.displayName ?? tt?.username ?? b.title ?? u.title ?? "TikTok (Ayrshare)").slice(0, 120);
      const ext = "ayrshare:" + String(tt?.id ?? tt?.username ?? pk ?? "primary").slice(0, 120);
      const { data: acc, error } = await db.from("social_accounts").upsert({
        user_id: userId, platform: "tiktok", external_id: ext, name, handle, avatar_url: tt?.userImage ?? null,
        meta: { via: "ayrshare", profile_title: u.title ?? b.title ?? null, profile_url: tt?.profileUrl ?? null },
        status: "active", connected_at: new Date().toISOString(),
      }, { onConflict: "user_id,platform,external_id" }).select().single();
      if (error) throw new Error(error.message);
      const s = await db.from("account_secrets").upsert({ account_id: acc.id, access_token: pk ?? "primary", updated_at: new Date().toISOString() });
      if (s.error) throw new Error(s.error.message);
      return json({ account: acc });
    }
    return json({ error: "action ไม่ถูกต้อง" }, 400);
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
});
