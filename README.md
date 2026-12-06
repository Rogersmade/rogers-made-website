# Rogers Made website

*Made from wood. Made with purpose.*

A fast, static website for Rogers Made, hosted on Netlify with no build step. Customers browse the shop, add pieces to a basket and send an order request from the checkout. Enquiries and order requests arrive through Netlify Forms.

## Pages

| Page | File | What it does |
| --- | --- | --- |
| Home | `index.html` | Hero, collection tiles (photos in `assets/images/collection/`), enquiry form |
| Workshop | `workshop.html` | The four stages of making and the workshop story (photos in `assets/images/workshop/`) |
| Past Projects | `past-projects.html` | Photo gallery of past work (3 columns on desktop, 2 on mobile; click a photo to see it larger). Photos are managed in the admin |
| My Story | `my-story.html` | The story behind Rogers Made (photos in `assets/images/story/`) |
| Shop | `shop.html` | All products, filterable by category (e.g. `/shop?category=lamps`) |
| Product | `product.html` | One product, e.g. `/product?id=personalised-oak-keyring`: photos, price, delivery, stock, personalisation box, quantity and Add to basket |
| Basket | `basket.html` | Items, personalisation, quantities, remove, delivery and total |
| Checkout | `checkout.html` | Customer details, delivery address, order summary and a payment placeholder |
| Thank you | `thank-you.html` | Shown if the enquiry form is sent without JavaScript |
| 404 | `404.html` | Page not found |

## Basket, delivery & checkout

- The basket is saved in the customer's browser, so it's still there if they leave and come back.
- **Delivery:** each product has its own delivery charge. An order pays **one** delivery charge: the highest charge of the items in the basket.
- Card payment uses Stripe-hosted Checkout. `/api/checkout` (`netlify/functions/create-checkout.mts`) prices the basket from the database and creates the Stripe session; `/api/stripe-webhook` (`netlify/functions/stripe-webhook.mts`) verifies Stripe's signature, marks the order paid in the `orders` table and only then reduces stock. Needs the environment variables `ROGERS_STRIPE_SECRET_KEY` (restricted key with only **Checkout Sessions: Write**) and `ROGERS_STRIPE_WEBHOOK_SECRET` (the endpoint's `whsec_` signing secret).
- **Confirming payment on return:** when the customer comes back from Stripe after paying, the checkout page calls `/api/checkout/confirm` (`netlify/functions/checkout-confirm.mts`) with the order's private code. The server asks Stripe directly whether the session was paid and, if so, confirms the order through the same `markPaid` step as the webhook: paid once, stock reduced once, emails sent once. Nothing the browser sends can mark an order paid. Deploy previews never receive Stripe's webhook, so this is how they confirm payments and send their [TEST] emails; on the live site it confirms sooner than the webhook, which remains the backup.
- **Test or live payments** are decided by the Stripe key (`paymentMode()` in `netlify/lib/orders.ts`). A test key (`rk_test_`) takes test payments anywhere. A live key (`rk_live_`) takes real payments **only on the published live site**: deploy previews, branch deploys and local development refuse it, so a preview can never charge a card. Webhook events from the other mode are refused with an error, so Stripe retries them once the keys are fixed. The checkout's "Test mode" notice and test-card instructions appear only in test mode (`/api/payment-mode`), and the admin Orders tab shows the current payment mode.
- **Going live:** in Stripe's live mode, create a restricted key (Checkout Sessions: Write only) and a webhook endpoint for `https://rogersmade.co.uk/api/stripe-webhook` with the five events below. In Netlify, set the live key and its signing secret for the **Production** context only, keeping the test values for deploy previews, then redeploy the live site.
- **Last-item protection:** when a customer goes to Stripe, their pending order reserves the items (stock itself only goes down once payment is confirmed). Anyone else trying to buy the same last piece is told it's reserved. The reservation ends when Stripe confirms payment, when the customer presses Back on Stripe (`/api/checkout/cancel` closes the Stripe session on the server), or when the session expires after about 30 minutes (Stripe's `checkout.session.expired` event). If a reservation is still pending after 2 hours, Stripe is asked what happened before anything is released; paid sessions are never released. If a paid order ever finds the stock already gone, it's flagged "Stock conflict" in the Orders tab. Checkout takes cards only (including Apple Pay and Google Pay). Shared logic: `netlify/lib/orders.ts`.
- **Payment status** is only ever set by the verified Stripe webhook: `pending` (sent to Stripe), `paid` (stock reduced, exactly once), `failed` (delayed payment declined), `expired` (checkout abandoned; shown as Failed), `refunded` (full refund made in Stripe; partial refunds are shown on the paid order). Refunds don't put stock back automatically. Every full or partial refund recorded from Stripe sends the customer a refund email and Rogers Made a private refund notification, once per refund, even if Stripe repeats or reorders the event. The Stripe webhook endpoint should send `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired` and `charge.refunded`.

## Order emails

Emails are sent through Resend from `Rogers Made <orders@rogersmade.co.uk>`, with replies going to the Rogers Made inbox. They need the `RESEND_API_KEY` environment variable. Code: `netlify/lib/emails.ts` (sending), `netlify/lib/email-templates.ts` (wording and design), tests in `tests/` (`npm test`, which runs the real email, payment and admin code against an in-memory copy of the database built from the migrations; nothing is actually emailed).

- **Order confirmation:** sent to the customer only at the moment the verified Stripe webhook moves an order from pending to paid (and only if it was paid within the last hour). A private copy goes to the Rogers Made inbox, rogersrestore43@outlook.com (`OWNER_EMAIL` in `netlify/lib/email-templates.ts`). That address, which is also the reply-to on every email, is fixed in code: no setting or environment variable can change it. The owner copy shows the Stripe payment ID (`pi_…`) with a link to the payment in the Stripe dashboard, and compares Stripe's confirmed amount with the order total. If they differ, the subject starts with `CHECK PAYMENT:` and a warning appears at the top.
- **Dispatch email:** sent to the customer when a paid order is first set to **Dispatched** in the Orders tab. Optional carrier, tracking number and tracking link entered on the order are included.
- **Refund emails:** whenever the verified Stripe webhook records a new full or partial refund (`charge.refunded`), the customer gets a refund email (order reference, amount refunded, items, full or partial, and that the money normally takes 5–10 working days to appear) and the Rogers Made inbox gets a private notification (customer details, this refund, the total refunded so far, the Stripe payment link). Each refund is recorded and its two emails queued in one database transaction, and only when the event raises the refunded total, so repeated, simultaneous or out-of-order Stripe events never send them twice. Each partial refund gets its own pair. Off the live site, refund emails go to the test inbox, and only for orders paid on that preview.
- **Never twice, never for old orders:** each email is recorded in the `order_emails` table before it is sent, and Resend idempotency keys are used, so repeated Stripe events or double clicks can't send duplicates. A failed send never blocks a payment or status change. It is retried every 15 minutes (`netlify/functions/retry-order-emails.mts`, live site only), up to 5 times within 23 hours. Retries only resend emails that were already started and failed; they never start new ones, so orders paid before emails existed are never emailed automatically, and a repeated Stripe event for an already-paid order sends nothing.
- **Test mode everywhere except the live site:** only the *published production deploy* emails customers. Deploy previews, branch deploys, unpublished or older production deploys, local development and any unknown environment send every email to `rogersrestore43@outlook.com` (`TEST_RECIPIENT` in `netlify/lib/email-templates.ts`, deliberately not a setting) with `[TEST]` in the subject and a banner naming the customer it was meant for. This is decided on the server for every send and checked again right before each call to Resend.
- **Send test email** (Orders tab) sends a sample confirmation for a made-up order to `rogersrestore43@outlook.com`, marked `[TEST]`. It reads and changes nothing in the database. The Orders tab shows a **TEST MODE** banner on every site except the live one.
- The Orders tab shows whether each email was sent.

## Admin dashboard (products, orders, homepage video & past projects)

Go to **/admin/** and log in. From there you can:

- **Products:** add, edit and delete products; change names, descriptions, prices, delivery costs, stock and the personalisation box; upload up to 5 photos per product (resized automatically before upload). Saving updates the live shop straight away.
- **Orders:** every checkout, newest first, with the order reference, date, customer name, email, phone (if given), delivery address, products, quantities, personalisation, subtotal, delivery and total. Filter by payment status (Paid, Pending, Failed, Refunded) and move paid orders through **New → Processing → Dispatched → Completed** (Dispatched emails the customer, with optional tracking details). The tab shows how many paid orders are still New.
- **Homepage Video:** switch the video banner on or off, preview a replacement MP4 before publishing it, publish it, or go back to the original workshop video.
- **Past Projects:** the photo gallery on `/past-projects` (up to 60 photos, no captions). Upload one or several photos at once (new ones appear first), replace or delete any photo, and see how many of the 60 spaces are used. Photos are resized in the browser before upload, like product photos, and the page serves right-sized versions through Netlify Image CDN. They are stored in the same Netlify Blobs storage as product photos (served from `/uploads/…`); the ordered list is the `past_projects` row in `site_settings`. Changes show on the page straight away (`/api/past-projects.json`, cache tag `past-projects`). Off the live site, uploads stay in that deploy's own storage and live photo files are never deleted.

How it works:

- **Login** uses Netlify Identity. Only accounts with the `admin` role can use the dashboard; every change is checked on the server. No passwords or keys are in the website code.
- **Products** are stored in Netlify Database (`db/schema.ts`, migrations in `netlify/database/migrations/`). The 11 original products were imported automatically.
- **Uploaded photos and videos** are stored in Netlify Blobs and served from `/uploads/…` and `/media/video/…`.
- The shop pages load products from `/api/shop-data.js`, which is cached on Netlify's CDN and refreshed whenever you save in the admin.
- Code: `admin/index.html`, `assets/js/admin.js`, `assets/css/admin.css`, `netlify/functions/`.

Category names and descriptions are in `netlify/lib/shared.ts` (`CATEGORIES`).

### Preview customer-data clean-up

Every deploy preview gets a copy of the live database, including real customers' details. `netlify/lib/preview-cleanup.ts` replaces those details in the preview's own copy with fictional test data (Test Customer 1, customer1@example.invalid, and so on). It runs once per preview database, in one transaction, the first time the preview's Admin API or checkout is used. It changes only names, emails, phones, addresses, delivery and personalisation notes, Stripe payment references, and email-record recipients and errors. Products, stock, order references, items, totals, statuses, tracking and the copied-order email markers are untouched. It never sends emails or contacts Stripe.

It only writes when two independent checks agree: Netlify reports an **unpublished Deploy Preview**, and the database server reports a branch ID that is valid and **different from the live database's** (`PRODUCTION_DB_BRANCH_ID`). `PREVIEW_CLEANUP_ENABLED` must also be exactly `true`, but that is only an off switch. `PRODUCTION_DB_BRANCH_ID` holds the live database's branch ID, read from the live site's Admin; its format is checked when the code starts, and if it is ever missing or invalid the clean-up refuses everywhere. The Orders tab shows the database branch ID (admins only).

## Contact details & social links

Edit **`assets/js/settings.js`** to add your email, phone and social links (Instagram, Facebook, TikTok, Pinterest, YouTube, Etsy). Anything left blank is hidden automatically.

The same file holds the **business details** required by UK law for an online shop: trading name, owner's name, postal address and returns address. They appear on the **Terms of Sale** (`/terms`), **Privacy Policy** (`/privacy`) and **Delivery & Returns** (`/delivery-returns`) pages, which are linked from every footer and from checkout. Until a detail is filled in, those pages show "To be confirmed". Have the policy wording checked before taking live payments.

`robots.txt` keeps search engines out of the admin, API, basket and checkout, and `/sitemap.xml` (`netlify/functions/sitemap.mts`) lists the pages and current products. `netlify.toml` redirects the old netlify.app address to rogersmade.co.uk and stops the server code and project files from being downloadable.

## Enquiries

The enquiry form uses Netlify Forms. Submissions appear in the Netlify dashboard under Forms. You can turn on email notifications there too.

Buttons can pre-fill the form:
- `/?enquire=PRODUCT-ID#contact` fills in that product
- `/?type=commission#contact` selects "Custom commission"
- `/?type=sign#contact` selects "Personalised sign"

## Images

Product images are resized automatically by Netlify's Image CDN, so large phone photos are fine. Placeholder photography in `assets/images/placeholders/` comes from Pexels and Unsplash (free licences). Swap it for your own workshop photos by replacing the files with the same names, or by updating the paths in `index.html`.
