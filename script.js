(function () {
  var form = document.getElementById("f");
  var err = document.getElementById("err");
  var today = new Date().toISOString().slice(0, 10);
  form.elements.a.min = today;
  form.elements.b.min = today;

  function waLink() {
    return "https://wa.me/919086000609?text=" + encodeURIComponent("Hello Nestopia, I would like to check availability.");
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var d = new FormData(form);
    err.textContent = "";
    if (d.get("b") <= d.get("a")) { err.textContent = "Check-out must be after check-in."; return; }
    var btn = form.querySelector("button");
    btn.disabled = true;
    btn.textContent = "Sending...";
    fetch("/api/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: d.get("n"), phone: d.get("p"), check_in: d.get("a"), check_out: d.get("b"),
        guests: d.get("g"), unit: d.get("t"), notes: d.get("m"), website: d.get("website")
      })
    }).then(function (r) {
      return r.json().then(function (data) { return { ok: r.ok, data: data }; });
    }).then(function (res) {
      if (!res.ok) throw new Error(res.data.error || "Something went wrong.");
      form.innerHTML = "";
      var h = document.createElement("h3");
      h.textContent = "Request received";
      var p = document.createElement("p");
      p.textContent = "Thank you. We will check availability and contact you on the number you gave. This is not a confirmed booking yet. Your reference is #" + res.data.reference + ".";
      form.appendChild(h);
      form.appendChild(p);
    }).catch(function (ex) {
      btn.disabled = false;
      btn.textContent = "Send request";
      err.textContent = ex.message + " You can also message us on WhatsApp.";
      var a = document.createElement("a");
      a.href = waLink(); a.target = "_blank"; a.rel = "noopener"; a.textContent = " Open WhatsApp";
      err.appendChild(a);
    });
  });
})();
