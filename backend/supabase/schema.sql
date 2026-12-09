-- =====================================================================
-- Castline (ชื่อชั่วคราว) : โพสต์ครั้งเดียว ลง Facebook / Instagram / TikTok / YouTube
-- โครงเดียวกับ TAWAN SHOP / Lumen API: สมาชิก (username+password) + แอดมิน
-- วิธีใช้: Supabase Dashboard > SQL Editor > New query > วางทั้งไฟล์ > Run (รันซ้ำได้)
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------- สมาชิก ----------
create table if not exists public.profiles (
  id         uuid primary key references auth.users(id) on delete cascade,
  username   text not null unique check (username ~ '^[a-z0-9_]{3,20}$'),
  is_admin   boolean not null default false,
  created_at timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, username)
  values (new.id, lower(coalesce(new.raw_user_meta_data->>'username', split_part(new.email,'@',1))));
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select is_admin from public.profiles where id = auth.uid()), false)
$$;

-- ---------- บัญชีโซเชียลที่เชื่อมไว้ (หลายช่องต่อแพลตฟอร์ม) ----------
create table if not exists public.social_accounts (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles(id) on delete cascade,
  platform     text not null check (platform in ('facebook','instagram','tiktok','youtube')),
  external_id  text not null,              -- Page ID / IG user ID / TikTok open_id / YouTube channel ID
  name         text not null,
  handle       text,
  avatar_url   text,
  meta         jsonb not null default '{}'::jsonb,
  status       text not null default 'active' check (status in ('active','expired','revoked')),
  connected_at timestamptz not null default now(),
  unique (user_id, platform, external_id)
);

-- โทเคน: หน้าเว็บอ่านไม่ได้เลย (เปิด RLS แต่ไม่มี policy) ใช้ได้เฉพาะ Edge Function (service_role)
create table if not exists public.account_secrets (
  account_id         uuid primary key references public.social_accounts(id) on delete cascade,
  access_token       text not null,
  refresh_token      text,
  expires_at         timestamptz,
  refresh_expires_at timestamptz,
  updated_at         timestamptz not null default now()
);

-- state ระหว่างไปหน้า OAuth ของแต่ละแพลตฟอร์ม (กันปลอมคำขอ)
create table if not exists public.oauth_states (
  state      text primary key,
  user_id    uuid not null references public.profiles(id) on delete cascade,
  provider   text not null check (provider in ('meta','tiktok','google')),
  verifier   text,
  created_at timestamptz not null default now()
);

-- ---------- โพสต์ ----------
-- media: [{ "path": "<uid>/<file>", "kind": "video"|"image", "mime": "...", "size": 123, "width":1080, "height":1920, "duration": 14.2 }]
-- options: { "facebook": {"caption":..., "format":"reel"|"post"}, "instagram": {"caption":..., "format":"reel"|"feed"|"story", "share_to_feed":true},
--            "tiktok": {"caption":..., "privacy_level":"PUBLIC_TO_EVERYONE", "disable_comment":false, "disable_duet":false, "disable_stitch":false,
--                       "brand_organic":false, "brand_content":false, "is_aigc":false},
--            "youtube": {"title":..., "caption":..., "privacy":"public", "made_for_kids":false, "tags":[...]} }
create table if not exists public.posts (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles(id) on delete cascade,
  caption      text not null default '',
  media        jsonb not null default '[]'::jsonb,
  options      jsonb not null default '{}'::jsonb,
  scheduled_at timestamptz,
  status       text not null default 'scheduled' check (status in ('scheduled','publishing','done','partial','failed','canceled')),
  created_at   timestamptz not null default now()
);
create index if not exists posts_user_idx on public.posts(user_id, created_at desc);

create table if not exists public.post_targets (
  id           uuid primary key default gen_random_uuid(),
  post_id      uuid not null references public.posts(id) on delete cascade,
  account_id   uuid not null references public.social_accounts(id) on delete cascade,
  platform     text not null,
  status       text not null default 'queued' check (status in ('queued','processing','published','failed','canceled')),
  run_at       timestamptz not null default now(),
  attempts     int not null default 0,
  state        jsonb not null default '{}'::jsonb,   -- งานค้าง เช่น container ของ IG / publish_id ของ TikTok
  remote_id    text,
  remote_url   text,
  error        text,
  locked_until timestamptz,
  published_at timestamptz,
  updated_at   timestamptz not null default now(),
  unique (post_id, account_id)
);
create index if not exists post_targets_due_idx on public.post_targets(status, run_at);

-- สรุปสถานะโพสต์จากสถานะของแต่ละช่อง
create or replace function public.rollup_post_status()
returns trigger language plpgsql security definer set search_path = public as $$
declare n_all int; n_ok int; n_fail int; n_cancel int; n_open int; v_post uuid := coalesce(new.post_id, old.post_id);
begin
  select count(*), count(*) filter (where status='published'), count(*) filter (where status='failed'),
         count(*) filter (where status='canceled'), count(*) filter (where status in ('queued','processing'))
    into n_all, n_ok, n_fail, n_cancel, n_open
    from public.post_targets where post_id = v_post;
  update public.posts set status = case
      when n_all = n_cancel then 'canceled'
      when n_open > 0 and (n_ok + n_fail > 0 or exists (select 1 from public.post_targets where post_id=v_post and (status='processing' or attempts>0))) then 'publishing'
      when n_open > 0 then 'scheduled'
      when n_fail = 0 then 'done'
      when n_ok = 0 then 'failed'
      else 'partial' end
    where id = v_post;
  return null;
end $$;
drop trigger if exists post_targets_rollup on public.post_targets;
create trigger post_targets_rollup after insert or update of status, attempts on public.post_targets
  for each row execute function public.rollup_post_status();

-- ---------- คำสั่งที่หน้าเว็บเรียกได้ ----------

-- สร้างโพสต์ + เลือกหลายช่อง (ตรวจว่าทุกช่องเป็นของผู้ใช้คนนี้)
create or replace function public.create_post(p_caption text, p_media jsonb, p_options jsonb, p_account_ids uuid[], p_scheduled_at timestamptz default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_post uuid; v_run timestamptz := coalesce(p_scheduled_at, now()); n int;
begin
  if auth.uid() is null then raise exception 'กรุณาเข้าสู่ระบบ'; end if;
  if p_account_ids is null or cardinality(p_account_ids) = 0 then raise exception 'เลือกอย่างน้อย 1 ช่อง'; end if;
  if jsonb_typeof(coalesce(p_media,'[]'::jsonb)) <> 'array' then raise exception 'media ไม่ถูกต้อง'; end if;
  if exists (select 1 from jsonb_array_elements(coalesce(p_media,'[]'::jsonb)) m
             where (m->>'path') is null or split_part(m->>'path','/',1) <> auth.uid()::text) then
    raise exception 'ไฟล์สื่อไม่ใช่ของคุณ';
  end if;
  select count(*) into n from public.social_accounts
    where id = any(p_account_ids) and user_id = auth.uid() and status = 'active';
  if n <> cardinality(p_account_ids) then raise exception 'มีช่องที่ไม่ใช่ของคุณหรือหลุดการเชื่อมต่อ'; end if;

  insert into public.posts (user_id, caption, media, options, scheduled_at, status)
    values (auth.uid(), coalesce(p_caption,''), coalesce(p_media,'[]'::jsonb), coalesce(p_options,'{}'::jsonb), p_scheduled_at, 'scheduled')
    returning id into v_post;
  insert into public.post_targets (post_id, account_id, platform, run_at)
    select v_post, a.id, a.platform, v_run from public.social_accounts a where a.id = any(p_account_ids);
  return v_post;
end $$;

-- ยกเลิกโพสต์ที่ยังไม่ได้ลง
create or replace function public.cancel_post(p_post uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.posts where id = p_post and user_id = auth.uid()) then raise exception 'ไม่พบโพสต์'; end if;
  update public.post_targets set status='canceled', updated_at=now()
    where post_id = p_post and status = 'queued' and state = '{}'::jsonb;
end $$;

-- ลองใหม่เฉพาะช่องที่ล้มเหลว
create or replace function public.retry_target(p_target uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.post_targets t set status='queued', run_at=now(), error=null, state='{}'::jsonb, locked_until=null, updated_at=now()
    from public.posts p
    where t.id = p_target and t.post_id = p.id and p.user_id = auth.uid() and t.status = 'failed';
  if not found then raise exception 'ลองใหม่ไม่ได้'; end if;
end $$;

-- เลิกเชื่อมช่อง (ลบโทเคนด้วย)
create or replace function public.disconnect_account(p_account uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  delete from public.social_accounts where id = p_account and user_id = auth.uid();
  if not found then raise exception 'ไม่พบช่องนี้'; end if;
end $$;

-- ---------- ใช้ภายใน Edge Function เท่านั้น ----------
-- จองงานที่ถึงเวลา (กันสองตัวทำงานซ้ำด้วย skip locked + locked_until)
create or replace function public.claim_due_targets(p_limit int default 5, p_post uuid default null)
returns setof public.post_targets language plpgsql security definer set search_path = public as $$
begin
  return query
  update public.post_targets t set status='processing', locked_until = now() + interval '5 minutes',
         attempts = attempts + 1, updated_at = now()
   where t.id in (
     select id from public.post_targets
      where ((status = 'queued' and run_at <= now()) or (status='processing' and locked_until < now()))
        and (p_post is null or post_id = p_post)
      order by run_at
      limit p_limit
      for update skip locked)
  returning t.*;
end $$;

-- ---------- สิทธิ์ ----------
alter table public.profiles        enable row level security;
alter table public.social_accounts enable row level security;
alter table public.account_secrets enable row level security;
alter table public.oauth_states    enable row level security;
alter table public.posts           enable row level security;
alter table public.post_targets    enable row level security;

drop policy if exists "own profile"  on public.profiles;
drop policy if exists "own accounts" on public.social_accounts;
drop policy if exists "own posts"    on public.posts;
drop policy if exists "own targets"  on public.post_targets;
create policy "own profile"  on public.profiles        for select using (id = auth.uid() or public.is_admin());
create policy "own accounts" on public.social_accounts for select using (user_id = auth.uid());
create policy "own posts"    on public.posts           for select using (user_id = auth.uid());
create policy "own targets"  on public.post_targets    for select using (exists (select 1 from public.posts p where p.id = post_id and p.user_id = auth.uid()));
-- account_secrets / oauth_states: ไม่มี policy = หน้าเว็บอ่าน/เขียนไม่ได้

revoke execute on function public.handle_new_user(), public.rollup_post_status(), public.claim_due_targets(int,uuid) from public, anon, authenticated;
grant  execute on function public.claim_due_targets(int,uuid) to service_role;
revoke execute on function public.create_post(text,jsonb,jsonb,uuid[],timestamptz), public.cancel_post(uuid),
  public.retry_target(uuid), public.disconnect_account(uuid) from public, anon;
grant  execute on function public.create_post(text,jsonb,jsonb,uuid[],timestamptz), public.cancel_post(uuid),
  public.retry_target(uuid), public.disconnect_account(uuid), public.is_admin() to authenticated;


-- ---------- เจนคลิปด้วย Veo (Gemini API) ----------
create table if not exists public.generations (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles(id) on delete cascade,
  prompt      text not null,
  negative    text,
  model       text not null,
  aspect      text not null default '9:16',
  resolution  text not null default '720p',
  duration    int  not null default 8,
  status      text not null default 'running' check (status in ('running','done','failed')),
  operation   text,
  media       jsonb,
  error       text,
  est_usd     numeric(10,2),
  created_at  timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists generations_user_idx on public.generations(user_id, created_at desc);
alter table public.generations enable row level security;
drop policy if exists "own generations" on public.generations;
create policy "own generations" on public.generations for select using (user_id = auth.uid());

alter table public.generations add column if not exists image_path text;
alter table public.generations add column if not exists meta jsonb not null default '{}'::jsonb;

-- ---------- AI สำหรับคิด prompt (เลือกผู้ให้บริการเองได้) ----------
-- คีย์เขียนได้อย่างเดียว หน้าเว็บอ่านกลับได้แค่ 4 ตัวท้าย Edge Function (service_role) อ่านตัวเต็มได้
create table if not exists public.ai_settings (
  user_id    uuid primary key references public.profiles(id) on delete cascade,
  provider   text not null default 'gemini' check (provider in ('gemini','anthropic','custom')),
  format     text not null default 'openai' check (format in ('openai','anthropic')),
  base_url   text,
  model      text,
  api_key    text,
  updated_at timestamptz not null default now()
);
alter table public.ai_settings enable row level security;

create or replace function public.get_ai_settings()
returns json language sql stable security definer set search_path = public as $$
  select json_build_object('provider', coalesce(s.provider,'gemini'), 'format', coalesce(s.format,'openai'), 'base_url', s.base_url, 'model', s.model,
         'key_hint', case when s.api_key is null then null else '••••' || right(s.api_key, 4) end)
  from (select 1) x left join public.ai_settings s on s.user_id = auth.uid()
$$;

create or replace function public.set_ai_settings(p_provider text, p_format text, p_base_url text, p_model text, p_api_key text default null)
returns json language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'กรุณาเข้าสู่ระบบ'; end if;
  if p_base_url is not null and p_base_url <> '' and p_base_url !~ '^https://[a-zA-Z0-9.-]+(:[0-9]+)?(/.*)?$' then raise exception 'Base URL ต้องขึ้นต้นด้วย https://'; end if;
  insert into public.ai_settings (user_id, provider, format, base_url, model, api_key, updated_at)
    values (auth.uid(), p_provider, coalesce(p_format,'openai'), nullif(p_base_url,''), nullif(p_model,''), nullif(p_api_key,''), now())
  on conflict (user_id) do update set provider = excluded.provider, format = excluded.format, base_url = excluded.base_url,
    model = excluded.model, api_key = coalesce(nullif(p_api_key,''), public.ai_settings.api_key), updated_at = now();
  return public.get_ai_settings();
end $$;
revoke execute on function public.get_ai_settings(), public.set_ai_settings(text,text,text,text,text) from public, anon;
grant  execute on function public.get_ai_settings(), public.set_ai_settings(text,text,text,text,text) to authenticated;

-- ---------- ที่เก็บไฟล์ (คลิป/รูป) ----------
-- bucket แบบ private: ผู้ใช้อัปโหลดลงโฟลเดอร์ <uid>/ ของตัวเอง
-- Edge Function สร้างลิงก์ชั่วคราว (signed URL) ให้ Meta ดึงไฟล์ไปเอง
-- ขนาดไฟล์สูงสุดใช้ตามค่าโปรเจกต์ (แพ็กเกจฟรี 50MB/ไฟล์ ปรับได้ใน Storage > Settings เมื่อเป็น Pro)
insert into storage.buckets (id, name, public)
  values ('media', 'media', false)
  on conflict (id) do nothing;

drop policy if exists "media own read"   on storage.objects;
drop policy if exists "media own upload" on storage.objects;
drop policy if exists "media own delete" on storage.objects;
create policy "media own read"   on storage.objects for select to authenticated using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "media own upload" on storage.objects for insert to authenticated with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "media own delete" on storage.objects for delete to authenticated using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);

-- ---------- สิทธิ์รายฟีเจอร์ (เจ้าของ/แอดมินใช้ได้ทุกอย่าง) ----------
-- generate = หน้าเจนคลิป, cart = คลิปปักตะกร้า, auto = ปุ่ม ⚡ เจนแล้วส่งเลย, flow = เจนผ่าน Google Flow บน Mac
alter table public.profiles add column if not exists features text[] not null default '{}';

create or replace function public.has_feature(p_feature text, p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select is_admin or p_feature = any(features) from public.profiles where id = p_user), false)
$$;

create or replace function public.my_profile()
returns json language sql stable security definer set search_path = public as $$
  select json_build_object('username', username, 'is_admin', is_admin,
    'features', case when is_admin then array['generate','cart','auto','flow'] else features end)
  from public.profiles where id = auth.uid()
$$;

create or replace function public.admin_list_members()
returns table (id uuid, username text, is_admin boolean, features text[], created_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'เฉพาะเจ้าของระบบ'; end if;
  return query select p.id, p.username, p.is_admin, p.features, p.created_at from public.profiles p order by p.created_at;
end $$;

create or replace function public.admin_set_features(p_user uuid, p_features text[])
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'เฉพาะเจ้าของระบบ'; end if;
  if exists (select 1 from unnest(coalesce(p_features,'{}')) f where f not in ('generate','cart','auto','flow')) then raise exception 'ฟีเจอร์ไม่ถูกต้อง'; end if;
  update public.profiles set features = (select coalesce(array_agg(distinct f), '{}') from unnest(coalesce(p_features,'{}')) f) where id = p_user;
end $$;

-- คลิปที่เจนจาก Google Flow บน Mac: หน้าเว็บอัปไฟล์เข้า media/<uid>/gen/ แล้วบันทึกเป็น generation
create or replace function public.add_flow_generation(p_prompt text, p_media jsonb, p_aspect text, p_duration int, p_image_path text, p_meta jsonb)
returns json language plpgsql security definer set search_path = public as $$
declare g public.generations;
begin
  if auth.uid() is null then raise exception 'กรุณาเข้าสู่ระบบ'; end if;
  if not public.has_feature('flow') then raise exception 'บัญชีนี้ยังไม่ได้ปลดล็อก Flow'; end if;
  if coalesce(p_media->>'path','') not like auth.uid()::text || '/%' then raise exception 'ไฟล์ไม่ใช่ของบัญชีนี้'; end if;
  insert into public.generations (user_id, prompt, model, aspect, duration, status, media, image_path, meta, est_usd, finished_at)
    values (auth.uid(), left(p_prompt, 4000), 'google-flow', coalesce(p_aspect,'9:16'), coalesce(p_duration,8), 'done', p_media, p_image_path,
            coalesce(p_meta,'{}'::jsonb) || '{"via":"flow"}'::jsonb, 0, now())
    returning * into g;
  return row_to_json(g);
end $$;

revoke execute on function public.has_feature(text,uuid), public.my_profile(), public.admin_list_members(), public.admin_set_features(uuid,text[]),
  public.add_flow_generation(text,jsonb,text,int,text,jsonb) from public, anon;
grant  execute on function public.my_profile(), public.admin_list_members(), public.admin_set_features(uuid,text[]),
  public.add_flow_generation(text,jsonb,text,int,text,jsonb) to authenticated;
grant  execute on function public.has_feature(text,uuid) to service_role;

-- ขั้นสุดท้าย: สมัครบนเว็บก่อน แล้วรัน = บัญชีเจ้าของ ปลดล็อกทุกอย่าง (เปลี่ยนชื่อเป็นของคุณ)
-- update public.profiles set is_admin = true where username = 'tawan';

-- ===================== Ayrshare (โพสต์ TikTok ผ่านบริการที่ผ่าน audit แล้ว) =====================
-- คีย์ของบริการภายนอก: หน้าเว็บอ่าน/เขียนไม่ได้ (เปิด RLS ไม่มี policy) ใช้ผ่าน Edge Function เท่านั้น
create table if not exists public.integration_secrets (
  user_id    uuid not null references public.profiles(id) on delete cascade,
  provider   text not null check (provider in ('ayrshare')),
  api_key    text not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);
alter table public.integration_secrets enable row level security;

-- ===================== แนวคลิปมาแรงรายสัปดาห์ (ฟังก์ชัน trends เขียน ทุกคนที่ล็อกอินอ่านได้) =====================
create table if not exists public.trend_styles (
  id         uuid primary key default gen_random_uuid(),
  week       text not null,
  source     text not null check (source in ('creative_center','apify','ai_only')),
  summary_th text,
  styles     jsonb not null default '[]'::jsonb,
  raw        jsonb,
  created_at timestamptz not null default now()
);
alter table public.trend_styles enable row level security;
alter table public.trend_styles add column if not exists engage_styles jsonb not null default '[]'::jsonb;
alter table public.trend_styles drop constraint if exists trend_styles_source_check;
alter table public.trend_styles add constraint trend_styles_source_check check (source in ('creative_center','apify','ai_only'));
drop policy if exists "read trends" on public.trend_styles;
create policy "read trends" on public.trend_styles for select to authenticated using (true);

-- ===================== ลายเซ็นช่อง (ตัวละครประจำ โทนภาพ น้ำเสียง คำติดปาก แนวของฉัน) ผู้ใช้แก้ของตัวเองได้ =====================
create table if not exists public.channel_signature (
  user_id    uuid primary key references auth.users(id) on delete cascade default auth.uid(),
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.channel_signature enable row level security;
drop policy if exists "own signature" on public.channel_signature;
create policy "own signature" on public.channel_signature for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ===================== สถิติเอนเกจ (ฟังก์ชัน stats เขียน ผู้ใช้อ่านได้เฉพาะของตัวเอง) =====================
create table if not exists public.account_stats (
  account_id     uuid not null references public.social_accounts(id) on delete cascade,
  user_id        uuid not null references public.profiles(id) on delete cascade,
  day            date not null,
  followers      bigint,
  total_views    bigint,
  total_likes    bigint,
  videos         bigint,
  posts_tracked  int,
  posts_views    bigint,
  posts_likes    bigint,
  posts_comments bigint,
  posts_shares   bigint,
  error          text,
  updated_at     timestamptz not null default now(),
  primary key (account_id, day)
);
create index if not exists account_stats_user_idx on public.account_stats(user_id, day);
alter table public.account_stats enable row level security;
drop policy if exists "own account stats" on public.account_stats;
create policy "own account stats" on public.account_stats for select to authenticated using (user_id = auth.uid());

create table if not exists public.target_stats (
  target_id  uuid primary key references public.post_targets(id) on delete cascade,
  account_id uuid not null references public.social_accounts(id) on delete cascade,
  user_id    uuid not null references public.profiles(id) on delete cascade,
  views      bigint,
  likes      bigint,
  comments   bigint,
  shares     bigint,
  saves      bigint,
  reach      bigint,
  watch_rate numeric,
  updated_at timestamptz not null default now()
);
create index if not exists target_stats_user_idx on public.target_stats(user_id);
alter table public.target_stats enable row level security;
drop policy if exists "own target stats" on public.target_stats;
create policy "own target stats" on public.target_stats for select to authenticated using (user_id = auth.uid());
