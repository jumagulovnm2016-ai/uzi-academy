// Напоминания курсанту (push). Сервер: supabase/09-push.sql и supabase/functions/push.
// Пока сервер не настроен, блок не показывается и ничего на сайте не меняется.
//   <section id="push" data-view="card">     — предложение включить, на главной
//   <section id="push" data-view="settings"> — настройки в личном кабинете
(function () {
"use strict";
const A = window.AcadAccount, box = document.getElementById("push");
if (!A || !A.client || !box) return;
const sb = A.client, settings = box.dataset.view === "settings";
const ua = navigator.userAgent || "";
const ios = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const standalone = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
const inApp = /Telegram|WhatsApp|Instagram|FBAN|FBAV|FB_IAB|Line\/|wv\)/i.test(ua);
const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const LATER = "acad-push-later";
let state = null, message = "", bad = false;

async function call(body) {
  const { data, error } = await sb.functions.invoke("push", { body });
  if (error) { let m = ""; try { m = (await error.context.json()).error; } catch (e) {} throw new Error(m || "Сервер уведомлений недоступен. Попробуйте позже."); }
  return data;
}
async function rpc(name, args) { const { data, error } = await sb.rpc(name, args); if (error) throw new Error(A.ru(error)); return data; }
// на страницах, где service worker ещё не установился, не ждать бесконечно
const worker = () => Promise.race([navigator.serviceWorker.ready, new Promise((_, no) => setTimeout(() => no(new Error("Приложение ещё загружается. Обновите страницу и повторите.")), 10000))]);
const current = async () => { const r = supported && await navigator.serviceWorker.getRegistration(); return r ? r.pushManager.getSubscription() : null; };
const bytes = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const store = s => { const j = s.toJSON(); return rpc("push_subscribe", { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth }); };

async function enable() {
  if (await Notification.requestPermission() !== "granted") throw new Error("Разрешение не выдано.");
  const reg = await worker(), { key } = await call({ action: "key" });
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) });
  await store(sub);
  message = "Напоминания включены.";
}
async function disable() {
  const sub = await current();
  if (sub) { await rpc("push_unsubscribe", { p_endpoint: sub.endpoint }); await sub.unsubscribe(); }
  message = "Напоминания выключены.";
}

function el(tag, props, ...kids) { const n = Object.assign(document.createElement(tag), props || {}); kids.forEach(k => k && n.append(k)); return n; }
function button(text, fn, primary) {
  const b = el("button", { type: "button", className: primary ? "btn primary" : "btn", textContent: text });
  b.onclick = async () => {
    box.querySelectorAll("button,select").forEach(x => x.disabled = true); message = ""; bad = false;
    try { await fn(); } catch (e) { message = e.message || String(e); bad = true; }
    await refresh();
  };
  return b;
}
function render() {
  const later = (() => { try { return +localStorage.getItem(LATER) || 0; } catch (e) { return 0; } })();
  // на главной — только предложение; включённые напоминания и отказ живут в личном кабинете
  if (!settings && !message && (state.on || (supported && Notification.permission === "denied") || Date.now() - later < 14 * 864e5)) { box.hidden = true; return; }
  const row = el("div"); row.style.cssText = "display:flex;gap:10px;flex-wrap:wrap;align-items:center";
  let text;
  if (state.on) {
    text = "Придёт, только если есть что повторить, вы не заходили 3 дня или заканчивается доступ. Не чаще раза в день и 4 раз в неделю.";
    if (settings) {
      const sel = el("select", { id: "push-hour" });
      sel.style.cssText = "font:inherit;padding:8px 10px;border-radius:8px;border:1.5px solid var(--line);background:var(--paper);color:var(--ink)";
      for (let h = 7; h <= 22; h++) sel.append(el("option", { value: h, textContent: h + ":00", selected: h === state.hour }));
      sel.onchange = async () => { bad = false; try { await rpc("push_set_hour", { p_hour: +sel.value }); message = "Время сохранено."; } catch (e) { message = e.message; bad = true; } await refresh(); };
      row.append(el("label", { htmlFor: "push-hour", textContent: "Время (по Бишкеку):" }), sel,
        button("Проверить", async () => { await call({ action: "test" }); message = "Отправлено. Уведомление придёт в течение минуты."; }),
        button("Выключить", disable));
    }
  } else if (inApp) text = "Здесь уведомления не работают. Откройте Академию в браузере Chrome или Safari.";
  else if (ios && !standalone) text = "На iPhone и iPad уведомления работают только у приложения на экране «Домой» (iOS 16.4 и новее). В Safari нажмите «Поделиться» → «На экран „Домой“», откройте Академию с иконки и включите напоминания там.";
  else if (!supported) text = "Этот браузер не поддерживает уведомления.";
  else if (Notification.permission === "denied") text = "Уведомления для Академии запрещены. Разрешите их в настройках телефона или браузера и обновите страницу.";
  else {
    text = "Телефон напомнит, когда пора повторить вопросы. Не чаще раза в день, время выбираете сами, выключить можно в личном кабинете.";
    row.append(button("Включить", enable, true));
  }
  if (!settings && !state.on) row.append(button("Не сейчас", async () => { try { localStorage.setItem(LATER, Date.now()); } catch (e) {} }));
  const title = el(settings ? "h2" : "b", { textContent: state.on ? "Напоминания включены" : "Напоминания о занятиях" });
  const note = message && !(message === "Напоминания включены." && state.on) ? el("p", { textContent: message, className: bad ? "err" : "ok" }) : null;
  if (note) note.setAttribute("role", "status");
  box.replaceChildren(title, el("p", { textContent: text, className: "muted" }), row, note || "");
  box.hidden = false;
}
async function refresh() {
  const p = A.profile;
  if (!p || !A.active() || !navigator.onLine) { box.hidden = true; return; }
  try {
    const sub = await current(), granted = supported && Notification.permission === "granted";
    const { data, error } = await sb.rpc("push_state", { p_endpoint: sub ? sub.endpoint : "" });
    if (error) { box.hidden = true; return; }                       // скрипт 09 ещё не запущен
    state = { on: !!(sub && granted && data.on), hour: data.hour };
    render();
  } catch (e) { box.hidden = true; }
}
A.ready.then(refresh); A.onChange(refresh);
})();
