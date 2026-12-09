-- ตั้งเวลาให้ระบบลงโพสต์ที่ตั้งเวลาไว้ (รันหลัง deploy ฟังก์ชัน publish แล้ว)
-- 1) Database > Extensions: เปิด pg_cron และ pg_net
-- 2) แก้ 2 ค่าข้างล่าง แล้ววางทั้งไฟล์ใน SQL Editor > Run
--    <PROJECT_REF>  = รหัสโปรเจกต์ (อยู่ใน Project URL https://<PROJECT_REF>.supabase.co)
--    <CRON_SECRET>  = ค่าเดียวกับ secret CRON_SECRET ที่ตั้งไว้ใน Edge Functions
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('castline-publish') where exists (select 1 from cron.job where jobname = 'castline-publish');
select cron.schedule('castline-publish', '* * * * *', $$
  select net.http_post(
    url     := 'https://<PROJECT_REF>.supabase.co/functions/v1/publish',
    headers := jsonb_build_object('Content-Type','application/json','x-cron-secret','<CRON_SECRET>'),
    body    := '{}'::jsonb,
    timeout_milliseconds := 150000
  );
$$);

-- อัปเดตแนวคลิป "มาแรงสัปดาห์นี้" ทุกวันจันทร์ 08:00 เวลาไทย (01:00 UTC)
select cron.unschedule('castline-trends') where exists (select 1 from cron.job where jobname = 'castline-trends');
select cron.schedule('castline-trends', '0 1 * * 1', $$
  select net.http_post(
    url     := 'https://<PROJECT_REF>.supabase.co/functions/v1/trends',
    headers := jsonb_build_object('Content-Type','application/json','x-cron-secret','<CRON_SECRET>'),
    body    := '{"action":"refresh"}'::jsonb,
    timeout_milliseconds := 150000
  );
$$);

-- สถิติเอนเกจ: ดึงยอดช่องและยอดคลิปทุกวัน 06:00 เวลาไทย (23:00 UTC)
select cron.unschedule('castline-stats') where exists (select 1 from cron.job where jobname = 'castline-stats');
select cron.schedule('castline-stats', '0 23 * * *', $$
  select net.http_post(
    url     := 'https://<PROJECT_REF>.supabase.co/functions/v1/stats',
    headers := jsonb_build_object('Content-Type','application/json','x-cron-secret','<CRON_SECRET>'),
    body    := '{"action":"refresh"}'::jsonb,
    timeout_milliseconds := 150000
  );
$$);
