# เปิดใช้ Castline ของจริง (ชื่อชั่วคราว เปลี่ยนได้)

ตอนนี้หน้าเว็บทำงานใน **โหมดทดลอง**: กดเชื่อมช่อง, ใส่คลิป, ตั้งเวลา, ดูประวัติได้ครบ แต่ไม่ได้โพสต์จริงและข้อมูลอยู่ในเบราว์เซอร์เครื่องนั้น

ระบบนี้ใช้ **API ทางการเท่านั้น** (Meta Graph API, TikTok Content Posting API, YouTube Data API v3) ผ่านหน้ายินยอม (OAuth) ของแต่ละแพลตฟอร์ม ระบบไม่เคยเห็นรหัสผ่านโซเชียลของคุณ และไม่มีการบังคับเบราว์เซอร์ไปกดโพสต์แทน

ทุกอย่างข้างล่างฟรี ยกเว้นถ้าคลิปใหญ่กว่า 50MB (ต้องอัป Supabase เป็น Pro)

---

## 0) Supabase (ฐานข้อมูล + ที่เก็บคลิป + ตัวโพสต์) ~10 นาที
1. supabase.com > **New project** (Region: Southeast Asia (Singapore))
2. **SQL Editor** > New query > วางทั้งไฟล์ `supabase/schema.sql` > Run
3. **Authentication > Sign In / Providers > Email**: ปิด **Confirm email**
4. **Project Settings > API**: ส่ง **Project URL** กับ **anon public key** มาในเธรด (ใส่ในหน้าเว็บได้ ปลอดภัย)
   ⚠️ ห้ามส่ง `service_role` key ให้ใคร
5. หน้าเว็บต้องมี URL ถาวร เช่น GitHub Pages: สร้าง repo `castline` (public) แล้วบอกผม ผม push ให้ แล้วเปิด Pages (main, root)
   URL จะเป็น `https://project-tiktok0012.github.io/castline/` (ใช้เป็น `APP_URL` ข้างล่าง)

Redirect URI ที่ต้องกรอกในแอปของแต่ละแพลตฟอร์ม (แทน `<REF>` ด้วยรหัสโปรเจกต์ Supabase):
- Meta: `https://<REF>.supabase.co/functions/v1/connect/callback/meta`
- TikTok: `https://<REF>.supabase.co/functions/v1/connect/callback/tiktok`
- Google: `https://<REF>.supabase.co/functions/v1/connect/callback/google`

---

## 1) Meta: Facebook เพจ + Instagram (ล็อกอินครั้งเดียวได้ทั้งสองอย่าง)
1. developers.facebook.com > My Apps > **Create App** > เลือก use case **"Manage everything on your Page"** และเพิ่ม **Instagram** (แบบ "API setup with Facebook login") > ประเภทแอป **Business**
2. ผูกแอปกับ Business Portfolio ของคุณ (business.facebook.com)
3. **Facebook Login for Business > Settings**: ใส่ Redirect URI ของ Meta ข้างบน
4. ขอสิทธิ์ (Permissions): `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `instagram_basic`, `instagram_content_publish`, `business_management`
5. **App settings > Basic**: จด **App ID** และ **App Secret**
6. Instagram ต้องเป็นบัญชี **Business หรือ Creator** และ **ผูกกับเพจ Facebook** (ตั้งในแอป IG > Account center)

**ต้องผ่าน App Review ไหม?**
- ใช้กับเพจ/IG ของคุณเอง (คุณเป็นแอดมินของแอป): **ไม่ต้อง** ใช้ได้ทันทีในโหมด Development
- ถ้าจะให้ลูกค้าคนอื่นมาเชื่อมเพจของเขา: ต้องยืนยันธุรกิจ (Business Verification) + ส่ง App Review ขอ Advanced Access ของสิทธิ์ข้างบน (อัดวิดีโอสาธิตการใช้งาน) แล้วเปลี่ยนแอปเป็น Live

ข้อจำกัด: IG ลงได้ 50 โพสต์/24 ชม. ต่อบัญชี, Reels 3 วินาที–15 นาที, สตอรี่คลิปไม่เกิน 60 วินาที, รูปโพสต์ต้องมีสัดส่วน 4:5 ถึง 1.91:1

## 2) TikTok
1. developers.tiktok.com > Manage apps > **Connect an app** (ใส่ข้อมูลแอป, ไอคอน, ลิงก์ Terms/Privacy ซึ่งผมทำหน้าให้ได้)
2. เพิ่ม Product: **Login Kit** (ใส่ Redirect URI ของ TikTok) และ **Content Posting API** แล้วเปิด **Direct Post**
3. Scopes: `user.info.basic`, `video.upload`, `video.publish`
4. ส่งแอปให้ TikTok ตรวจ (App review) แล้วจด **Client key** และ **Client secret**

**สำคัญ:** ก่อนผ่าน **Content Posting API audit**
- TikTok บังคับโพสต์เป็น **"เฉพาะฉัน" (SELF_ONLY)** และบัญชีต้องตั้งเป็น Private ตอนโพสต์
- ใช้ได้ไม่เกิน 5 บัญชีต่อ 24 ชม.
- ขอ audit ได้ในหน้า Content Posting API ของแอป หน้าเว็บนี้ทำตามกติกา UX ของ TikTok ไว้แล้ว (ให้เลือกว่าใครดูได้โดยไม่มีค่าเริ่มต้น, เปิด/ปิดคอมเมนต์ Duet Stitch, ป้ายเนื้อหาเชิงพาณิชย์, ข้อความยอมรับ Music Usage)
- ผ่านแล้ว: ตั้ง secret `TIKTOK_AUDITED=true` และในหน้าเว็บ `CONFIG.tiktokAudited = true`

โพสต์ **รูป** ลง TikTok ต้องยืนยันความเป็นเจ้าของ URL prefix ที่เก็บรูป (ต้องมีโดเมนของตัวเอง) ตอนนี้จึงเปิดเฉพาะคลิป

## 3) YouTube
1. console.cloud.google.com > สร้างโปรเจกต์ > **APIs & Services > Library** > เปิด **YouTube Data API v3**
2. **OAuth consent screen**: แบบ External, ใส่ชื่อแอป, อีเมล, เพิ่ม scope `youtube.upload` และ `youtube.readonly`, เพิ่มอีเมล Google ของคุณเป็น **Test user**
3. **Credentials > Create credentials > OAuth client ID** แบบ **Web application**, ใส่ Redirect URI ของ Google ข้างบน
4. จด **Client ID** และ **Client secret**

**สำคัญ:**
- โปรเจกต์ที่ยังไม่ผ่าน **YouTube API audit** คลิปที่อัปผ่าน API จะถูกล็อกเป็น **ส่วนตัว** ขอ audit ได้ฟรีที่แบบฟอร์ม "YouTube API Services - Audit and Quota Extension"
- ตอนแอปยังเป็น Testing: refresh token หมดอายุทุก 7 วัน (ต้องกดเชื่อมใหม่) กด **Publish app** ในหน้า consent เพื่อเลิกปัญหานี้
- โควตาเริ่มต้นประมาณ 100 คลิป/วัน/โปรเจกต์
- ช่อง Brand Account: ตอนกดเชื่อม Google จะให้เลือกช่อง เลือกได้ทีละช่อง (กดเชื่อมซ้ำเพื่อเพิ่มช่อง)
- ผ่าน audit แล้ว: ในหน้าเว็บตั้ง `CONFIG.youtubeAudited = true`


## 3.5) เจนคลิปด้วย Veo (แทน Google Flow)
Google Flow ไม่มี API ให้ต่อ เราจึงเรียก **Veo** (โมเดลเดียวกับใน Flow) ผ่าน **Gemini API** ที่เป็นช่องทางทางการ
1. aistudio.google.com > **Get API key** > Create API key (เลือกโปรเจกต์ Google Cloud เดียวกับ YouTube ก็ได้)
2. เปิด **Billing** ให้โปรเจกต์นั้น (Veo ไม่มีโควตาฟรี จ่ายตามวินาทีที่เจน)
3. ใส่ secret `GEMINI_API_KEY` แล้ว deploy: `supabase functions deploy generate --no-verify-jwt`
4. รันตาราง `generations` (อยู่ใน `schema.sql` แล้ว รันทั้งไฟล์ซ้ำได้)

ราคาโดยประมาณ (ตรวจของจริงที่ ai.google.dev/pricing): Veo 3.1 Lite ~$0.05/วิ, Fast ~$0.10/วิ, รุ่นเต็ม ~$0.40/วิ (720p)
คลิป 8 วินาทีรุ่น Fast ≈ $0.80 (~28 บาท) · ใช้เวลาเจน 1–3 นาที · กันกดรัว: เจนพร้อมกันได้ไม่เกิน 3 คลิป (`VEO_MAX_RUNNING`)
หน้าเว็บดึงรายชื่อรุ่น Veo ล่าสุดจาก API ให้เอง ถ้า Google เปลี่ยนชื่อรุ่นก็ไม่ต้องแก้โค้ด (ตั้งรุ่นเริ่มต้นได้ด้วย secret `VEO_MODEL`)
คลิปจาก Veo มีลายน้ำ SynthID แบบมองไม่เห็น · ถ้า prompt ขัดนโยบายเนื้อหา Veo จะไม่ส่งคลิปกลับ (ขึ้นเป็น "เจนไม่สำเร็จ")


## 3.6) คลิปปักตะกร้า (แปะลิงก์สินค้า > AI เขียน prompt)
- ฟังก์ชัน `cartclip` อ่านหน้าสินค้า (ชื่อ, ราคา, รูป, จุดเด่น) แล้วให้ AI เขียน prompt ภาษาอังกฤษ + คำอธิบายไทย + บทพูดไทย + แคปชั่น + แฮชแท็ก ตามแนวที่เลือก
- AI ที่ใช้คิด prompt เลือกได้ในหน้า ตั้งค่าระบบ > AI สำหรับคิด prompt:
  - **Gemini** (ค่าเริ่มต้น) ใช้ `GEMINI_API_KEY` ตัวเดียวกับ Veo
  - **Claude (Anthropic)** ใส่คีย์จาก console.anthropic.com
  - **API อื่น** เช่น fableaiapi.com: ใส่ Base URL, รูปแบบ (OpenAI หรือ Anthropic), ชื่อรุ่น, คีย์ ตามที่ผู้ให้บริการบอก
    ⚠️ ไม่ใช่ Anthropic: คีย์และข้อมูลสินค้าจะไปที่ผู้ให้บริการรายนั้น ตัวแทนขายที่ไม่ได้รับอนุญาตอาจถูกตัดได้ทุกเมื่อ
- คีย์เก็บในตาราง `ai_settings` หน้าเว็บอ่านกลับได้แค่ 4 ตัวท้าย
- Shopee/Lazada บางหน้าโหลดด้วย JavaScript ระบบจะลองให้ Gemini อ่านลิงก์เอง ถ้ายังไม่ได้ ให้พิมพ์รายละเอียดและอัปรูปสินค้าแทน
- รูปสินค้าใช้เป็นเฟรมแรกของคลิป Veo (image-to-video) ให้หน้าตาสินค้าตรงของจริง
- ปุ่ม **คัดลอก + เปิด Flow**: คัดลอก prompt แล้วเปิด Google Flow ให้วางเจนด้วยเครดิต Flow ของคุณ
- **TikTok ไม่เปิดให้ API ปักตะกร้า** เลือก "ส่งเป็นร่างเข้าแอป" ในหน้าโพสต์ คลิปจะเข้า inbox แอป TikTok ให้ใส่ลิงก์สินค้าแล้วโพสต์เอง (ใช้ scope `video.upload`, ค้างได้ไม่เกิน 5 คลิป/24 ชม.)
- Deploy: `supabase functions deploy cartclip --no-verify-jwt`

---

## 4) ใส่ Secrets และ Deploy (ผมทำให้ได้ถ้าคุณส่งค่ามา หรือทำเองด้วย Supabase CLI)
Supabase Dashboard > **Edge Functions > Secrets** ใส่:

| ชื่อ | ค่า |
|---|---|
| `APP_URL` | URL หน้าเว็บ เช่น `https://project-tiktok0012.github.io/castline/` |
| `META_APP_ID` / `META_APP_SECRET` | จากข้อ 1 |
| `TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_SECRET` | จากข้อ 2 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | จากข้อ 3 |
| `CRON_SECRET` | ตั้งเองเป็นข้อความสุ่มยาวๆ |
| `GEMINI_API_KEY` | จากข้อ 3.5 (สำหรับเจนคลิป) |
| `APIFY_TOKEN` | apify.com > Settings > API & Integrations > Personal API token (ใช้ดึงเทรนด์ TikTok ไทยทุกสัปดาห์ ไม่ใส่ = ให้ AI คิดเอง) |
| `TIKTOK_AUDITED` | `true` หลังผ่าน audit (ไม่ใส่ = false) |

(`SUPABASE_URL` และ `SUPABASE_SERVICE_ROLE_KEY` Supabase ใส่ให้เอง)

Deploy ด้วย CLI (บนเครื่อง Mac ของคุณ):
```
npm i -g supabase
supabase login
supabase link --project-ref <REF>
supabase functions deploy connect --no-verify-jwt
supabase functions deploy publish --no-verify-jwt
supabase functions deploy generate --no-verify-jwt
supabase functions deploy cartclip --no-verify-jwt
```
(สั่งในโฟลเดอร์ `backend/` ที่มีโฟลเดอร์ `supabase/functions`)

## 5) ตั้งเวลาโพสต์อัตโนมัติ
Database > Extensions: เปิด `pg_cron` และ `pg_net` แล้วแก้ `<PROJECT_REF>` กับ `<CRON_SECRET>` ใน `supabase/cron.sql` แล้วรันใน SQL Editor
ระบบจะเช็กทุกนาทีและลงโพสต์ที่ถึงเวลา (ปิดหน้าเว็บได้)

## 6) ตั้งตัวเองเป็นแอดมิน
สมัครบนหน้าเว็บ แล้วรันใน SQL Editor: `update public.profiles set is_admin = true where username = 'tawan';`

---

## ขนาดคลิป
- แพ็กเกจฟรีของ Supabase รับไฟล์ไม่เกิน **50MB** ต่อไฟล์ (คลิป 1080×1920 ยาว 60 วินาทีส่วนใหญ่ไม่เกินนี้)
- Edge Function แพ็กเกจฟรีทำงานได้ ~150 วินาทีต่อรอบ คลิปใหญ่มากให้ใช้แพ็กเกจ Pro

## ทำงานยังไง
1. กดโพสต์ > หน้าเว็บอัปคลิปไปที่ Storage (โฟลเดอร์ของคุณ, private)
2. สร้างโพสต์ + รายการช่องที่เลือก (`post_targets`)
3. ฟังก์ชัน `publish` สร้างลิงก์ชั่วคราวให้ Meta ดึงไฟล์เอง, อัปโหลดคลิปไป TikTok/YouTube โดยตรง แล้วเช็กสถานะจนขึ้นโพสต์
4. ถ้าช่องไหนพลาด เห็น error ในหน้าประวัติ กด "ลองใหม่" ได้เฉพาะช่องนั้น ข้อผิดพลาดชั่วคราว (rate limit, โควตา) ระบบลองใหม่เองสูงสุด 3 ครั้ง
5. โทเคนเก็บในตาราง `account_secrets` ที่หน้าเว็บอ่านไม่ได้ (ใช้ได้เฉพาะฟังก์ชันหลังบ้าน) TikTok/YouTube ต่ออายุโทเคนอัตโนมัติ

## ทดสอบแล้ว
- `schema.sql` รันบน Postgres 16 จริงสองรอบ (รันซ้ำได้): สมัคร > สร้างโปรไฟล์, หน้าเว็บอ่านโทเคนไม่ได้, กันใช้ช่องหรือไฟล์ของคนอื่น, กันแก้สถานะตรงๆ, สรุปสถานะโพสต์ (ลงครบ/บางช่อง/ยกเลิก), ลองใหม่, ยกเลิก
- Edge Functions ผ่าน `deno check` (type check)
- ยังไม่ได้ยิงไปที่ API จริงของ Meta / TikTok / Google เพราะต้องใช้แอปและบัญชีของคุณ ต้องทดสอบรอบแรกด้วยกันหลังตั้งค่าเสร็จ


## 7. บัญชีเจ้าของ (ปลดล็อกทุกอย่าง)
1. สมัครบนเว็บด้วยชื่อผู้ใช้ของคุณ (เช่น `tawan`)
2. Supabase > SQL Editor รัน: `update public.profiles set is_admin = true where username = 'tawan';`
3. ออกแล้วล็อกอินใหม่ บัญชีนี้จะใช้ได้ทุกหน้า และเห็นเมนู "สมาชิก" ไว้ปลดล็อกฟีเจอร์ให้คนอื่นรายคน
สมาชิกใหม่ทุกคนเริ่มที่ โพสต์ / คิว / ประวัติ / เชื่อมช่อง เท่านั้น (Edge Function เจนคลิปและคลิปปักตะกร้าเช็กสิทธิ์ซ้ำฝั่งเซิร์ฟเวอร์)

## 8. ตัวช่วย Google Flow บน Mac
- อยู่ที่ `~/Claude/castline-flow` เปิดด้วย `start.command` ครั้งแรกล็อกอิน Google ในหน้าต่าง Chrome ของตัวช่วย
- ทำงานที่ `http://127.0.0.1:7788` เฉพาะในเครื่อง เว็บ Castline ต้องเปิดบน Mac เครื่องเดียวกัน
- ถ้าตั้งพอร์ตอื่น ใส่ `flowHelper: "http://127.0.0.1:<พอร์ต>"` ใน CONFIG ของ site/index.html
- ผิดข้อตกลงของ Google มีความเสี่ยงบัญชีถูกจำกัด ไม่ข้าม captcha
