# Castline (ชื่อชั่วคราว): โพสต์ครั้งเดียว ลง FB / IG / TikTok / YouTube หลายช่อง

เครื่องมือของ tawan เอง เน้นคลิปแนวตั้ง (Reels / Shorts / TikTok) โพสต์รูปก็ได้

- `site/index.html` หน้าเว็บทั้งหมด ไฟล์เดียว ค่าตั้งอยู่ที่ `const CONFIG` (เว้น Supabase ว่าง = โหมดทดลอง)
- `backend/supabase/schema.sql` ฐานข้อมูล + สิทธิ์ + ที่เก็บคลิป
- `backend/supabase/functions/connect` เชื่อมช่องด้วย OAuth (Meta, TikTok, Google)
- `backend/supabase/functions/publish` ตัวโพสต์ + ทำงานต่อจากที่ค้าง + ต่ออายุโทเคน
- `backend/supabase/functions/generate` เจนคลิปจาก prompt ด้วย Veo (Gemini API) แล้วส่งเข้าหน้าโพสต์
- `backend/supabase/functions/cartclip` แปะลิงก์สินค้า > AI (Gemini / Claude / API อื่น) เขียน prompt คลิปปักตะกร้าตามแนวที่เลือก
- `backend/supabase/cron.sql` ให้ลงตามเวลาอัตโนมัติทุกนาที
- `backend/SETUP-TH.md` ขั้นตอนสมัครและตั้งค่าทุกแพลตฟอร์ม (ภาษาไทย)

ต่อยอดจากระบบสมาชิกของ TAWAN SHOP / Lumen API (สมัครด้วยชื่อผู้ใช้, แอดมิน, โหมดทดลอง)
