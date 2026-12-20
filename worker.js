const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });

// Compare two strings without leaking where they differ.
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Check Meta's X-Hub-Signature-256 header against the raw request body.
async function isValidMetaSignature(rawBody, header, appSecret) {
  if (!header || !header.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const expected =
    "sha256=" +
    [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
  return safeEqual(expected, header.trim().toLowerCase());
}


// ---- Booking requests ----------------------------------------------------
const FLOOR_ROOMS = { 1: ["R1", "R2", "R3", "R4"], 2: ["R5", "R6", "R7", "R8"] };
const UNIT_LABELS = { room: "One room", floor1: "First floor", floor2: "Second floor", house: "Entire house" };
const BLOCKING = "('approved','confirmed','completed')";

function roomsFor(unit) {
  if (unit === "floor1") return FLOOR_ROOMS[1];
  if (unit === "floor2") return FLOOR_ROOMS[2];
  if (unit === "house") return [...FLOOR_ROOMS[1], ...FLOOR_ROOMS[2]];
  return []; // a single room is assigned by the owner when approving
}

// True if any of these rooms is already held for overlapping dates.
async function hasConflict(env, roomIds, checkIn, checkOut) {
  if (!roomIds.length) return false;
  const marks = roomIds.map(() => "?").join(",");
  const row = await env.DB.prepare(
    `SELECT 1 FROM booking_rooms br JOIN bookings b ON b.id = br.booking_id
     WHERE br.room_id IN (${marks}) AND b.status IN ${BLOCKING}
     AND b.check_in < ? AND b.check_out > ? LIMIT 1`
  ).bind(...roomIds, checkOut, checkIn).first();
  return Boolean(row);
}

const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const dayCount = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

async function notifyTelegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text })
    });
    if (!res.ok) console.log("Telegram alert failed", res.status);
  } catch {
    console.log("Telegram alert error");
  }
}

async function handleBookingRequest(request, env, ctx) {
  if (!env.DB) return json({ error: "Booking system not ready" }, 503);
  let body;
  try {
    const raw = await request.text();
    if (raw.length > 5000) return json({ error: "Request too large" }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid request" }, 400);
  }

  // Hidden field only bots fill in. Pretend success, store nothing.
  if (body.website) return json({ ok: true });

  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").replace(/[^\d+]/g, "");
  const unit = String(body.unit || "");
  const checkIn = String(body.check_in || "");
  const checkOut = String(body.check_out || "");
  const guests = Number(body.guests);
  const notes = String(body.notes || "").trim().slice(0, 500);

  if (name.length < 2 || name.length > 80) return json({ error: "Please enter your name." }, 400);
  if (phone.replace(/\D/g, "").length < 8 || phone.length > 16) return json({ error: "Please enter a valid phone number." }, 400);
  if (!UNIT_LABELS[unit]) return json({ error: "Please choose what you want to book." }, 400);
  if (!isDate(checkIn) || !isDate(checkOut)) return json({ error: "Please choose valid dates." }, 400);
  if (checkIn < todayIST()) return json({ error: "Check-in cannot be in the past." }, 400);
  if (checkOut <= checkIn) return json({ error: "Check-out must be after check-in." }, 400);
  if (dayCount(checkIn, checkOut) > 365) return json({ error: "For stays over a year, please message us." }, 400);
  if (!Number.isInteger(guests) || guests < 1 || guests > 40) return json({ error: "Please enter the number of guests." }, 400);

  const rooms = roomsFor(unit);
  const unitType = unit.startsWith("floor") ? "floor" : unit;
  const floor = unit === "floor1" ? 1 : unit === "floor2" ? 2 : null;

  const result = await env.DB.prepare(
    `INSERT INTO bookings (status, unit_type, floor, check_in, check_out, guests, guest_name, phone, notes, source)
     VALUES ('pending', ?, ?, ?, ?, ?, ?, ?, ?, 'website')`
  ).bind(unitType, floor, checkIn, checkOut, guests, name, phone, notes || null).run();
  const id = result.meta.last_row_id;

  if (rooms.length) {
    await env.DB.batch(rooms.map(r =>
      env.DB.prepare("INSERT INTO booking_rooms (booking_id, room_id) VALUES (?, ?)").bind(id, r)
    ));
  }

  const clash = await hasConflict(env, rooms, checkIn, checkOut);
  const text =
    `New booking request #${id}\n` +
    `${name} (${phone})\n` +
    `${UNIT_LABELS[unit]} | ${guests} guest${guests > 1 ? "s" : ""}\n` +
    `${checkIn} to ${checkOut} (${dayCount(checkIn, checkOut)} nights)` +
    (notes ? `\nNote: ${notes}` : "") +
    (clash ? "\nWARNING: overlaps a booking you already approved." : "");
  ctx.waitUntil(notifyTelegram(env, text));

  return json({ ok: true, reference: id });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Safe deployment diagnostics. Never return secret values.
    if (url.pathname === "/health" && request.method === "GET") {
      return json({
        service: "NESTOPIA HOMESTAY",
        worker: "nestopia-homestay",
        webhook_route: "/webhook",
        verify_token_configured: Boolean(env.WHATSAPP_VERIFY_TOKEN),
        app_secret_configured: Boolean(env.WHATSAPP_APP_SECRET),
        telegram_configured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
        database_configured: Boolean(env.DB),
        assets_binding_configured: Boolean(env.ASSETS)
      });
    }

    // Meta calls this once to confirm you own the webhook.
    if (url.pathname === "/webhook" && request.method === "GET") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge");

      if (
        mode === "subscribe" &&
        env.WHATSAPP_VERIFY_TOKEN &&
        token === env.WHATSAPP_VERIFY_TOKEN &&
        challenge !== null
      ) {
        return new Response(challenge, {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store"
          }
        });
      }

      return new Response("Webhook verification failed", {
        status: 403,
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }

    // Meta sends real events here. Only accept requests signed by Meta.
    if (url.pathname === "/webhook" && request.method === "POST") {
      if (!env.WHATSAPP_APP_SECRET) {
        // Fail closed: without the secret we cannot tell real from fake.
        return json({ error: "Webhook not configured" }, 503);
      }

      const rawBody = await request.text();
      const valid = await isValidMetaSignature(
        rawBody,
        request.headers.get("x-hub-signature-256"),
        env.WHATSAPP_APP_SECRET
      );
      if (!valid) return json({ error: "Invalid signature" }, 401);

      let payload;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }

      // Log only event metadata. Guest message content and phone numbers
      // must not be written to Worker logs.
      const entries = Array.isArray(payload?.entry) ? payload.entry : [];
      const changes = entries.flatMap(entry =>
        Array.isArray(entry?.changes) ? entry.changes : []
      );
      const messageCount = changes.reduce(
        (total, change) =>
          total +
          (Array.isArray(change?.value?.messages)
            ? change.value.messages.length
            : 0),
        0
      );

      console.log("WhatsApp webhook received", {
        object: payload?.object || "unknown",
        entries: entries.length,
        changes: changes.length,
        message_count: messageCount
      });

      return json({ received: true });
    }

    if (url.pathname === "/webhook") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { allow: "GET, POST" }
      });
    }

    if (url.pathname === "/api/request") {
      if (request.method === "POST") return handleBookingRequest(request, env, ctx);
      return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("NESTOPIA HOMESTAY", { status: 200 });
  }
};
