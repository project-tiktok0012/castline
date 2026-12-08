# Castline: owner account + Google Flow helper on Mac (design, approved by tawan 2026-12-07)

## Why
tawan uses Castline alone for now and may open it to others later. He wants his own account to unlock everything,
and wants to spend the Google Flow credits he already has instead of paying for the Veo API.

## Approaches considered (Flow)
- A. Castline (open in a browser on the Mac) talks to a helper on http://127.0.0.1:7788. PICKED by tawan: no Supabase needed, testable now.
- B. Supabase job queue that the helper polls (later, for sending jobs from a phone).
- C. Standalone queue like mj-stock-queue, clips to a folder (no auto-post).

## 1. Owner account and per-feature unlocks
- profiles gets `features text[]`; is_owner = is_admin. Owner/admin can use everything.
- Features: generate, cart, auto, flow. Members get none by default (compose/queue/history/accounts are always on).
- RPC admin_list_members(), admin_set_features(user, features[]) (admin only). generate/cartclip functions refuse when the caller lacks the feature.
- Make tawan owner: `update public.profiles set is_admin = true where username = 'tawan';`
- Site: locked nav items show a lock and an explanation; new page "สมาชิก" (admin only) with toggles per member.
- Demo: username `tawan` is the owner; other demo users are members.

## 2. Flow helper (A)
- Node + Playwright, persistent Chrome profile, installed at ~/Claude/castline-flow, start.command to launch. One job at a time.
- HTTP API on 127.0.0.1:7788, CORS `*` + `Access-Control-Allow-Private-Network: true`:
  - GET /status -> {ok:true, version, logged_in, busy, queued}
  - POST /jobs {prompt, aspect:"9:16"|"16:9", duration, image_base64?, image_mime?, meta?} -> {id}
  - GET /jobs/:id -> {id, status: queued|running|done|failed, error?, progress?}
  - GET /jobs/:id/video -> video/mp4
- Flow steps: open the Flow project, choose image-to-video when an image is given (else text-to-video), paste prompt, set 9:16,
  generate, wait, download the mp4. Stop and report on captcha, out-of-credits, login lost or a changed page. Never bypass.
- Castline: a "เจนด้วย: Veo / Flow บน Mac" switch on the cart page (idea cards and the ⚡ card) and on the generate page,
  with a helper online/offline dot. Flow jobs appear in the generation list; the finished mp4 is uploaded to storage like a Veo clip,
  so "use this clip" and ⚡ auto-post work unchanged.

## Non-goals / anti-goals
- No captcha or anti-bot bypass. No credit sharing. ToS risk accepted by tawan (account may be limited).

## Left to the builder
- Exact Flow selectors (inspect live on tawan's Mac). Timeouts. Whether Flow's 8s/720p is the only setting.
