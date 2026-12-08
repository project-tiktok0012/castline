// ใช้ร่วมกันระหว่าง connect และ publish
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";

export const env = (k: string, fallback?: string): string => {
  const v = Deno.env.get(k) ?? fallback;
  if (v === undefined || v === "") throw new Error(`Missing secret ${k} (ตั้งใน Supabase > Edge Functions > Secrets)`);
  return v;
};
export const envOpt = (k: string): string | undefined => Deno.env.get(k) || undefined;

export const GRAPH_VERSION = envOpt("META_GRAPH_VERSION") ?? "v26.0";
export const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;

export const admin = (): SupabaseClient =>
  createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

/** ผู้ใช้ที่ล็อกอินอยู่จาก header Authorization (null ถ้าไม่ใช่) */
export async function userFromRequest(db: SupabaseClient, req: Request): Promise<string | null> {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return null;
  const { data, error } = await db.auth.getUser(jwt);
  if (error || !data.user) return null;
  return data.user.id;
}

/** เช็กว่าบัญชีนี้ปลดล็อกฟีเจอร์แล้ว (เจ้าของ/แอดมินผ่านทุกอย่าง) */
export async function hasFeature(db: SupabaseClient, userId: string, feature: string): Promise<boolean> {
  const { data } = await db.rpc("has_feature", { p_feature: feature, p_user: userId });
  return data === true;
}

/** ข้อผิดพลาดจากแพลตฟอร์ม: expired = ต้องเชื่อมช่องใหม่, retry = ลองใหม่ได้ภายหลัง */
export class PlatformError extends Error {
  expired: boolean;
  retry: boolean;
  constructor(message: string, opts: { expired?: boolean; retry?: boolean } = {}) {
    super(message);
    this.expired = !!opts.expired;
    this.retry = !!opts.retry;
  }
}

export async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  try { return text ? JSON.parse(text) : {}; } catch { return { raw: text.slice(0, 500) }; }
}

export const form = (o: Record<string, string | number | boolean | undefined | null>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) p.set(k, String(v));
  return p;
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
