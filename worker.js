const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/webhook" && request.method === "GET") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge");

      if (mode === "subscribe" && env.WHATSAPP_VERIFY_TOKEN &&
          token === env.WHATSAPP_VERIFY_TOKEN && challenge) {
        return new Response(challenge, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" }
        });
      }
      return new Response("Webhook verification failed", { status: 403 });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      let payload;
      try {
        payload = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      console.log("WhatsApp webhook event received", {
        object: payload?.object || "unknown"
      });
      return json({ received: true });
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("NESTOPIA HOMESTAY", { status: 200 });
  }
};
