# NESTOPIA HOMESTAY

Responsive static website for NESTOPIA HOMESTAY, Rajbagh, Srinagar, Kashmir.

## Website files
- `index.html` — website content and sections
- `styles.css` — responsive visual design
- `script.js` — mobile navigation and booking enquiry form

## Cloudflare Pages deployment
1. Open Cloudflare Dashboard → Workers & Pages → Create application → Pages → Connect to Git.
2. Select `aden0404/nestopia-homestay`.
3. Framework preset: **None**.
4. Build command: leave blank.
5. Build output directory: `/`.
6. Save and deploy.

No build step is required; this is plain HTML, CSS and JavaScript.

## Before public launch
- Add the actual NESTOPIA property photographs. The current image areas are deliberately placeholders, not representations of the property.
- Add the homestay WhatsApp number in `script.js` (international format, digits only) to activate the enquiry form.
- Review the listing details and approximate distances.
- Configure the Cloudflare Pages project and desired domain.

The enquiry form does not confirm bookings, show live availability or process payments. Availability and rates are confirmed directly with the homestay.
