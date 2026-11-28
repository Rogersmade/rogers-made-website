# Rogers Made website

*Made from wood. Made with purpose.*

A fast, static website for Rogers Made, hosted on Netlify with no build step. Customers browse the shop, add pieces to a basket and send an order request from the checkout. Enquiries and order requests arrive through Netlify Forms.

## Pages

| Page | File | What it does |
| --- | --- | --- |
| Home | `index.html` | Hero, collection tiles (photos in `assets/images/collection/`), enquiry form |
| Workshop | `workshop.html` | The four stages of making and the workshop story (photos in `assets/images/workshop/`) |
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
- Card payment uses Stripe-hosted Checkout in **test mode**. `/api/checkout` (`netlify/functions/create-checkout.mts`) prices the basket from the database and creates the Stripe session; `/api/stripe-webhook` (`netlify/functions/stripe-webhook.mts`) verifies Stripe's signature, marks the order paid in the `orders` table and only then reduces stock. Needs the environment variables `ROGERS_STRIPE_SECRET_KEY` (restricted `rk_test_` key, Checkout Sessions: Write) and `ROGERS_STRIPE_WEBHOOK_SECRET` (`whsec_`). Live keys are refused by the code.
- **Last-item protection:** when a customer goes to Stripe, their pending order reserves the items (stock itself only goes down once payment is confirmed). Anyone else trying to buy the same last piece is told it's reserved. The reservation ends when Stripe confirms payment, when the customer presses Back on Stripe (`/api/checkout/cancel` closes the Stripe session on the server), or when the session expires after about 30 minutes (Stripe's `checkout.session.expired` event). If a reservation is still pending after 2 hours, Stripe is asked what happened before anything is released; paid sessions are never released. If a paid order ever finds the stock already gone, it's flagged "Stock conflict" in the Orders tab. Checkout takes cards only (including Apple Pay and Google Pay). Shared logic: `netlify/lib/orders.ts`.
- **Payment status** is only ever set by the verified Stripe webhook: `pending` (sent to Stripe), `paid` (stock reduced, exactly once), `failed` (delayed payment declined), `expired` (checkout abandoned; shown as Failed), `refunded` (full refund made in Stripe; partial refunds are shown on the paid order). Refunds don't put stock back automatically. The Stripe webhook endpoint should send `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired` and `charge.refunded`.

## Admin dashboard (products, orders & homepage video)

Go to **/admin/** and log in. From there you can:

- **Products:** add, edit and delete products; change names, descriptions, prices, delivery costs, stock and the personalisation box; upload up to 5 photos per product (resized automatically before upload). Saving updates the live shop straight away.
- **Orders:** every checkout, newest first, with the order reference, date, customer name, email, phone (if given), delivery address, products, quantities, personalisation, subtotal, delivery and total. Filter by payment status (Paid, Pending, Failed, Refunded) and move paid orders through **New → Processing → Dispatched → Completed**. The tab shows how many paid orders are still New.
- **Homepage Video:** switch the video banner on or off, preview a replacement MP4 before publishing it, publish it, or go back to the original workshop video.

How it works:

- **Login** uses Netlify Identity. Only accounts with the `admin` role can use the dashboard; every change is checked on the server. No passwords or keys are in the website code.
- **Products** are stored in Netlify Database (`db/schema.ts`, migrations in `netlify/database/migrations/`). The 11 original products were imported automatically.
- **Uploaded photos and videos** are stored in Netlify Blobs and served from `/uploads/…` and `/media/video/…`.
- The shop pages load products from `/api/shop-data.js`, which is cached on Netlify's CDN and refreshed whenever you save in the admin.
- Code: `admin/index.html`, `assets/js/admin.js`, `assets/css/admin.css`, `netlify/functions/`.

Category names and descriptions are in `netlify/lib/shared.ts` (`CATEGORIES`).

## Contact details & social links

Edit **`assets/js/settings.js`** to add your email, phone and social links (Instagram, Facebook, TikTok, Pinterest, YouTube, Etsy). Anything left blank is hidden automatically.

## Enquiries

The enquiry form uses Netlify Forms. Submissions appear in the Netlify dashboard under Forms. You can turn on email notifications there too.

Buttons can pre-fill the form:
- `/?enquire=PRODUCT-ID#contact` fills in that product
- `/?type=commission#contact` selects "Custom commission"
- `/?type=sign#contact` selects "Personalised sign"

## Images

Product images are resized automatically by Netlify's Image CDN, so large phone photos are fine. Placeholder photography in `assets/images/placeholders/` comes from Pexels and Unsplash (free licences). Swap it for your own workshop photos by replacing the files with the same names, or by updating the paths in `index.html`.
