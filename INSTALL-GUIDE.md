# Thavira short LPs (white + pink): install guide

Two finished landing pages for the ₹199 **Gut Clarity Call**, ready for **fitumy.in**.
Copy, design and checkout are final. **Do not change copy, sections or styling.**

| Folder | Suggested URL | `source` tag (Razorpay notes + CAPI) |
|---|---|---|
| `white/` | https://fitumy.in/white/ | `thv-lp-white` |
| `pink/`  | https://fitumy.in/pink/  | `thv-lp-pink` |

Other paths are fine. Do **not** overwrite the current homepage or `/gccb-ty/`.

## What is already built in
- **Meta Pixel** `1072765442043336`, loaded by the page itself (settings block `window.THV` in each `index.html`).
  Do **not** paste another Pixel snippet or GTM container into these pages, or events count twice.
- **Events:** PageView, ViewContent, CTAClick, AddToCart, AddOnSelected, Lead, InitiateCheckout,
  Purchase (browser), PaymentFailed, CheckoutClosed, VideoPlay, ScrollDepth.
  Each event has an event ID. The CAPI Worker sends the same ID server-side so Meta counts it once.
- **Checkout:** in-page sheet → existing `https://pay1-1.fitumy.in/create-order` (CORS already allows it, checked 20 Dec 2026)
  → Razorpay → existing n8n webhooks → redirect to `https://fitumy.in/gccb-ty/`. ₹499 add-on included.
- **Purchase:** the existing Thavira backend keeps sending the server Purchase (unchanged).
  The browser Purchase uses `razorpay_payment_id` as its event ID. The backend's server Purchase must use the same ID so the two are deduplicated.
  The Worker's own Purchase is **off** (`SEND_PURCHASE` unset).
- **No GTM** on these pages (`gtmId: ''`). Health answers are never sent to Meta.

## Step 1: upload the pages
Upload `white/` and `pink/` (each with its `images/` folder) to the fitumy.in site so that
`https://fitumy.in/white/` and `https://fitumy.in/pink/` load.

## Step 2: deploy the Conversions API Worker (Cloudflare, same account as fitumy.in)
1. Workers & Pages → Create → Worker → name `thavira-capi` → paste `capi-worker/thavira-capi-worker.js` → Deploy.
2. Worker → Settings → Variables and Secrets:
   - `PIXEL_ID` = `1072765442043336` (text)
   - `ACCESS_TOKEN` = the token in `capi-worker/ACCESS_TOKEN.txt` (type **Secret**). Never commit it to git or paste it into HTML.
   - `ALLOWED_ORIGINS` = `https://fitumy.in` (text)
   - `LP_SOURCE` = `thv-lp-white,thv-lp-pink` (text)
3. Worker → Settings → Domains & Routes → Add route: `fitumy.in/capi/*` (zone fitumy.in).
4. Open `https://fitumy.in/capi/health`. It should show `"pixels":["1072765442043336"]`.

The pages post to `/capi/event` (`capiUrl: '/capi'`). Until the Worker is live, the pages still work on the browser Pixel alone.

## Step 3: test
1. Events Manager → pixel 1072765442043336 → Test events → Website → copy the test code.
2. Add Worker variable `TEST_EVENT_CODE` = that code. Open each page, tap the CTA and open checkout.
   Expect PageView, ViewContent, AddToCart and InitiateCheckout to show as **Browser + Server**, deduplicated.
3. **Delete `TEST_EVENT_CODE` afterwards.** Events sent with it are treated as test traffic.

## Settings (top of each index.html, `window.THV`)
`pixelIds`, `gtmId`, `capiUrl`, `orderApi`, `thankYouUrl`, n8n URLs, `price` 199, `anchorPrice` 999, `bumpPrice` 499, `source`.
Prices shown on the page are display only. The backend decides the amount charged.
