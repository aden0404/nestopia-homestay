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

// ---- Admin area (password protected) --------------------------------------
const TRANSITIONS = {
  pending: ["approved", "rejected", "cancelled"],
  approved: ["confirmed", "cancelled", "pending"],
  confirmed: ["completed", "cancelled"],
  cancelled: [], rejected: [], completed: []
};
const BLOCKING_LIST = ["approved", "confirmed", "completed"];
const ROOM_IDS = ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"];
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const reply = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra }
  });

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
}
const sha256Hex = async s => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const sessionCookie = (v, age) => `nst_admin=${v}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${age}`;

async function isAdmin(request, env) {
  const m = (request.headers.get("cookie") || "").match(/(?:^|;\s*)nst_admin=([^;]+)/);
  if (!m) return false;
  const [exp, sig] = m[1].split(".");
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  return safeEqual(await hmacHex(env.ADMIN_PASSWORD, "session:" + exp), sig);
}

// Moves a booking to a status that holds rooms, only if no overlap exists.
const PROMOTE_SQL = `UPDATE bookings SET status = ?1 WHERE id = ?2
  AND EXISTS (SELECT 1 FROM booking_rooms WHERE booking_id = ?2)
  AND NOT EXISTS (SELECT 1 FROM booking_rooms mine
    JOIN booking_rooms oth ON oth.room_id = mine.room_id AND oth.booking_id <> mine.booking_id
    JOIN bookings ob ON ob.id = oth.booking_id
    WHERE mine.booking_id = ?2 AND ob.status IN ('approved','confirmed','completed')
    AND ob.check_in < bookings.check_out AND ob.check_out > bookings.check_in)`;

async function findConflict(env, id) {
  return env.DB.prepare(
    `SELECT ob.id, ob.guest_name, ob.check_in, ob.check_out FROM booking_rooms mine
     JOIN booking_rooms oth ON oth.room_id = mine.room_id AND oth.booking_id <> mine.booking_id
     JOIN bookings ob ON ob.id = oth.booking_id JOIN bookings me ON me.id = mine.booking_id
     WHERE mine.booking_id = ? AND ob.status IN ('approved','confirmed','completed')
     AND ob.check_in < me.check_out AND ob.check_out > me.check_in LIMIT 1`
  ).bind(id).first();
}
const conflictMsg = c =>
  `Overlaps booking #${c.id} (${c.guest_name}, ${c.check_in} to ${c.check_out}).`;

async function handleAdmin(request, env, url) {
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 12 || !env.DB)
    return reply({ error: "Admin is not set up yet." }, 503);
  const path = url.pathname.slice("/api/admin".length);
  const method = request.method;

  if (method !== "GET") {
    const origin = request.headers.get("origin");
    if (!origin || new URL(origin).host !== url.host) return reply({ error: "Bad origin" }, 403);
  }

  if (path === "/login" && method === "POST") {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND ts > ?")
      .bind(ip, Date.now() - 15 * 60 * 1000).first();
    if (recent.n >= 5) return reply({ error: "Too many attempts. Try again in 15 minutes." }, 429);
    let b;
    try { b = await request.json(); } catch { return reply({ error: "Invalid request" }, 400); }
    const ok = safeEqual(await sha256Hex(String(b.password || "")), await sha256Hex(env.ADMIN_PASSWORD));
    if (!ok) {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO login_attempts (ip, ts) VALUES (?, ?)").bind(ip, Date.now()),
        env.DB.prepare("DELETE FROM login_attempts WHERE ts < ?").bind(Date.now() - 24 * 3600 * 1000)
      ]);
      return reply({ error: "Wrong password." }, 401);
    }
    const exp = Date.now() + 8 * 3600 * 1000;
    const token = exp + "." + await hmacHex(env.ADMIN_PASSWORD, "session:" + exp);
    return reply({ ok: true }, 200, { "set-cookie": sessionCookie(token, 8 * 3600) });
  }
  if (path === "/logout" && method === "POST") return reply({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });

  if (!(await isAdmin(request, env))) return reply({ error: "Not signed in" }, 401);
  if (path === "/me" && method === "GET") return reply({ ok: true });

  if (path === "/bookings" && method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT b.*, (SELECT group_concat(room_id) FROM booking_rooms WHERE booking_id = b.id) AS rooms
       FROM bookings b ORDER BY CASE b.status WHEN 'pending' THEN 0 ELSE 1 END, b.check_in LIMIT 500`
    ).all();
    return reply({ bookings: results });
  }

  if (path === "/calendar" && method === "GET") {
    const start = url.searchParams.get("start") || "";
    const days = Math.min(62, Math.max(1, Number(url.searchParams.get("days")) || 30));
    if (!isDate(start)) return reply({ error: "Bad start date" }, 400);
    const end = new Date(Date.parse(start) + days * 86400000).toISOString().slice(0, 10);
    const { results } = await env.DB.prepare(
      `SELECT br.room_id, b.id, b.guest_name, b.status, b.check_in, b.check_out
       FROM booking_rooms br JOIN bookings b ON b.id = br.booking_id
       WHERE b.status IN ('pending','approved','confirmed','completed') AND b.check_in < ? AND b.check_out > ?`
    ).bind(end, start).all();
    return reply({ start, days, items: results });
  }

  if (path === "/bookings" && method === "POST") {
    let b;
    try { b = await request.json(); } catch { return reply({ error: "Invalid request" }, 400); }
    const name = String(b.name || "").trim();
    const phone = String(b.phone || "").replace(/[^\d+]/g, "");
    const unit = String(b.unit || "");
    const roomId = String(b.room_id || "");
    const checkIn = String(b.check_in || ""), checkOut = String(b.check_out || "");
    const guests = Number(b.guests) || 1;
    const total = Math.round(Number(b.total_amount) || 0), advance = Math.round(Number(b.advance_paid) || 0);
    const target = String(b.status || "pending");
    const source = ["phone", "whatsapp", "walkin", "other"].includes(b.source) ? b.source : "phone";
    const notes = String(b.notes || "").trim().slice(0, 500);
    if (name.length < 2) return reply({ error: "Enter the guest name." }, 400);
    if (!UNIT_LABELS[unit]) return reply({ error: "Choose what is being booked." }, 400);
    if (unit === "room" && !ROOM_IDS.includes(roomId)) return reply({ error: "Choose the room." }, 400);
    if (!isDate(checkIn) || !isDate(checkOut) || checkOut <= checkIn) return reply({ error: "Check the dates." }, 400);
    if (!["pending", "approved", "confirmed"].includes(target)) return reply({ error: "Bad status." }, 400);
    if (total < 0 || advance < 0 || (total && advance > total)) return reply({ error: "Check the amounts." }, 400);
    if (target === "confirmed" && advance <= 0) return reply({ error: "Enter the advance paid to mark it confirmed." }, 400);

    const rooms = unit === "room" ? [roomId] : roomsFor(unit);
    const unitType = unit.startsWith("floor") ? "floor" : unit;
    const floor = unit === "floor1" ? 1 : unit === "floor2" ? 2 : null;
    const ins = await env.DB.prepare(
      `INSERT INTO bookings (status, unit_type, floor, check_in, check_out, guests, guest_name, phone, notes, total_amount, advance_paid, source)
       VALUES ('pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(unitType, floor, checkIn, checkOut, guests, name, phone, notes || null, total || null, advance, source).run();
    const id = ins.meta.last_row_id;
    await env.DB.batch(rooms.map(r => env.DB.prepare("INSERT INTO booking_rooms (booking_id, room_id) VALUES (?, ?)").bind(id, r)));
    if (target !== "pending") {
      const r = await env.DB.prepare(PROMOTE_SQL).bind(target, id).run();
      if (!r.meta.changes) {
        const c = await findConflict(env, id);
        await env.DB.batch([
          env.DB.prepare("DELETE FROM booking_rooms WHERE booking_id = ?").bind(id),
          env.DB.prepare("DELETE FROM bookings WHERE id = ?").bind(id)
        ]);
        return reply({ error: c ? conflictMsg(c) : "Could not hold those rooms." }, 409);
      }
    }
    return reply({ ok: true, id });
  }

  const m = path.match(/^\/bookings\/(\d+)\/(status|assign|payment|edit)$/);
  if (m && method === "POST") {
    const id = Number(m[1]);
    let b;
    try { b = await request.json(); } catch { return reply({ error: "Invalid request" }, 400); }
    const cur = await env.DB.prepare("SELECT * FROM bookings WHERE id = ?").bind(id).first();
    if (!cur) return reply({ error: "Booking not found" }, 404);

    if (m[2] === "assign") {
      if (cur.unit_type !== "room") return reply({ error: "Only single-room bookings need a room." }, 400);
      if (["cancelled", "rejected", "completed"].includes(cur.status)) return reply({ error: "This booking is closed." }, 400);
      if (!ROOM_IDS.includes(b.room_id)) return reply({ error: "Choose a room." }, 400);
      if (cur.status === "pending") {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM booking_rooms WHERE booking_id = ?").bind(id),
          env.DB.prepare("INSERT INTO booking_rooms (booking_id, room_id) VALUES (?, ?)").bind(id, b.room_id)
        ]);
        return reply({ ok: true });
      }
      // Booking already holds rooms: swap only if the new room is free.
      const old = await env.DB.prepare("SELECT room_id FROM booking_rooms WHERE booking_id = ?").bind(id).all();
      const res = await env.DB.batch([
        env.DB.prepare("DELETE FROM booking_rooms WHERE booking_id = ?1").bind(id),
        env.DB.prepare(
          `INSERT INTO booking_rooms (booking_id, room_id) SELECT ?1, ?2 WHERE NOT EXISTS (
             SELECT 1 FROM booking_rooms oth JOIN bookings ob ON ob.id = oth.booking_id
             WHERE oth.room_id = ?2 AND oth.booking_id <> ?1 AND ob.status IN ('approved','confirmed','completed')
             AND ob.check_in < ?3 AND ob.check_out > ?4)`
        ).bind(id, b.room_id, cur.check_out, cur.check_in)
      ]);
      if (!res[1].meta.changes) {
        await env.DB.batch(old.results.map(r => env.DB.prepare("INSERT INTO booking_rooms (booking_id, room_id) VALUES (?, ?)").bind(id, r.room_id)));
        return reply({ error: "That room is already booked for these dates." }, 409);
      }
      return reply({ ok: true });
    }

    if (m[2] === "edit") {
      if (["cancelled", "rejected", "completed"].includes(cur.status)) return reply({ error: "This booking is closed and cannot be edited." }, 400);
      const name = String(b.name || "").trim();
      const phone = String(b.phone || "").replace(/[^\d+]/g, "");
      const guests = Number(b.guests) || 1;
      const notes = String(b.notes || "").trim().slice(0, 500);
      const ci = String(b.check_in || ""), co = String(b.check_out || "");
      if (name.length < 2) return reply({ error: "Enter the guest name." }, 400);
      if (!isDate(ci) || !isDate(co) || co <= ci) return reply({ error: "Check the dates." }, 400);
      const sql = BLOCKING_LIST.includes(cur.status)
        ? `UPDATE bookings SET guest_name = ?1, phone = ?2, guests = ?3, notes = ?4, check_in = ?5, check_out = ?6 WHERE id = ?7
           AND NOT EXISTS (SELECT 1 FROM booking_rooms mine
             JOIN booking_rooms oth ON oth.room_id = mine.room_id AND oth.booking_id <> mine.booking_id
             JOIN bookings ob ON ob.id = oth.booking_id
             WHERE mine.booking_id = ?7 AND ob.status IN ('approved','confirmed','completed')
             AND ob.check_in < ?6 AND ob.check_out > ?5)`
        : "UPDATE bookings SET guest_name = ?1, phone = ?2, guests = ?3, notes = ?4, check_in = ?5, check_out = ?6 WHERE id = ?7";
      const r = await env.DB.prepare(sql).bind(name, phone, guests, notes || null, ci, co, id).run();
      if (!r.meta.changes) return reply({ error: "Those dates overlap another booking for the same room(s). Check the calendar." }, 409);
      return reply({ ok: true });
    }

    if (m[2] === "payment") {
      const total = Math.round(Number(b.total_amount) || 0), advance = Math.round(Number(b.advance_paid) || 0);
      if (total < 0 || advance < 0 || (total && advance > total)) return reply({ error: "Check the amounts." }, 400);
      await env.DB.prepare("UPDATE bookings SET total_amount = ?, advance_paid = ? WHERE id = ?")
        .bind(total || null, advance, id).run();
      return reply({ ok: true });
    }

    const next = String(b.status || "");
    if (!(TRANSITIONS[cur.status] || []).includes(next))
      return reply({ error: `A ${cur.status} booking cannot become ${next}.` }, 400);
    if (next === "confirmed" && !(cur.advance_paid > 0))
      return reply({ error: "Record the advance payment before confirming." }, 400);
    if (BLOCKING_LIST.includes(next)) {
      const r = await env.DB.prepare(PROMOTE_SQL).bind(next, id).run();
      if (!r.meta.changes) {
        const has = await env.DB.prepare("SELECT 1 FROM booking_rooms WHERE booking_id = ?").bind(id).first();
        if (!has) return reply({ error: "Assign a room first." }, 400);
        const c = await findConflict(env, id);
        return reply({ error: c ? conflictMsg(c) : "Those rooms are not free." }, 409);
      }
    } else {
      await env.DB.prepare("UPDATE bookings SET status = ? WHERE id = ?").bind(next, id).run();
    }
    return reply({ ok: true });
  }
  return reply({ error: "Not found" }, 404);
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
        admin_configured: Boolean(env.ADMIN_PASSWORD && env.ADMIN_PASSWORD.length >= 12),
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

    if (url.pathname.startsWith("/api/admin/")) return handleAdmin(request, env, url);

    if (url.pathname === "/api/request") {
      if (request.method === "POST") return handleBookingRequest(request, env, ctx);
      return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("NESTOPIA HOMESTAY", { status: 200 });
  }
};
