// Академия УЗИ — серверная функция уведомлений (Supabase Edge Function «push»).
// ВАЖНО: в настройках функции выключить «Verify JWT»: её каждый час вызывает расписание базы.
// Доступ проверяется здесь: расписание — по секрету из push_config, люди — по входу в аккаунт.
// Ключи VAPID создаются сами при первом обращении и хранятся в push_config. Вводить ничего не нужно.
import { createClient } from "npm:@supabase/supabase-js@2";

const SITE = "https://jumagulovnm2016-ai.github.io/uzi-academy/";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// ---------- Web Push: шифрование RFC 8291 + подпись VAPID RFC 8292 ----------
const enc = new TextEncoder();
const b64u = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const join = (...a: Uint8Array[]) => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let i = 0; for (const x of a) { out.set(x, i); i += x.length; }
  return out;
};
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
async function encrypt(text: string, p256dh: string, auth: string) {
  const ua = unb64u(p256dh), salt = crypto.getRandomValues(new Uint8Array(16));
  const uaKey = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const as = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, pair.privateKey, 256));
  const ikm = await hkdf(unb64u(auth), shared, join(enc.encode("WebPush: info\0"), ua, as), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, join(enc.encode(text), new Uint8Array([2]))));
  return join(salt, new Uint8Array([0, 0, 16, 0, 65]), as, data);
}
async function vapid(endpoint: string, pub: string, priv: JsonWebKey) {
  const key = await crypto.subtle.importKey("jwk", priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = (o: unknown) => b64u(enc.encode(JSON.stringify(o)));
  const head = part({ typ: "JWT", alg: "ES256" }) + "." +
    part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE });
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head));
  return `vapid t=${head}.${b64u(sig)}, k=${pub}`;
}
type Sub = { endpoint: string; p256dh: string; auth: string };
type Keys = { pub: string; priv: JsonWebKey };
async function sendOne(sub: Sub, payload: unknown, keys: Keys, ttl: number) {
  const body = await encrypt(JSON.stringify(payload), sub.p256dh, sub.auth);
  const r = await fetch(sub.endpoint, {
    method: "POST", body, redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(ttl), Urgency: "normal",
      Authorization: await vapid(sub.endpoint, keys.pub, keys.priv) },
  });
  await r.body?.cancel();
  return r.status;
}

// ---------- ключи ----------
function serviceKey(): string | null {
  const direct = Deno.env.get("SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SECRET_KEY");
  if (direct) return direct;
  const many = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (many) {
    try {
      const v = JSON.parse(many);
      const k = (Array.isArray(v) ? v : Object.values(v)).find((x) => typeof x === "string" && x.startsWith("sb_secret_"));
      if (k) return k as string;
    } catch { if (many.startsWith("sb_secret_")) return many; }
  }
  return null;
}
// deno-lint-ignore no-explicit-any
async function vapidKeys(db: any): Promise<Keys> {
  const read = async () => {
    const { data, error } = await db.from("push_config").select("vapid_public,vapid_private").eq("id", 1).single();
    if (error) throw new Error("Запустите в Supabase скрипт 09-push.sql");
    return data.vapid_public ? { pub: data.vapid_public, priv: data.vapid_private } : null;
  };
  const have = await read(); if (have) return have;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  // записать, только если ключей ещё нет: два одновременных обращения получат один ключ
  await db.from("push_config").update({ vapid_public: b64u(await crypto.subtle.exportKey("raw", pair.publicKey)), vapid_private: { kty, crv, x, y, d } })
    .eq("id", 1).is("vapid_public", null);
  const made = await read(); if (!made) throw new Error("Не удалось создать ключи уведомлений");
  return made;
}

type Msg = { log_id: number; user_id: string; kind: string; title: string; body: string; url: string };
// deno-lint-ignore no-explicit-any
async function deliver(db: any, msgs: Msg[], ttl: number) {
  if (!msgs.length) return 0;
  const keys = await vapidKeys(db), by: Record<string, Sub[]> = {};
  for (let i = 0; i < msgs.length; i += 100) {
    const { data, error } = await db.from("push_subs").select("user_id,endpoint,p256dh,auth").in("user_id", msgs.slice(i, i + 100).map((m) => m.user_id));
    if (error) throw new Error(error.message);
    for (const s of data) (by[s.user_id] ||= []).push(s);
  }
  const good: number[] = [];
  for (let i = 0; i < msgs.length; i += 20) {
    await Promise.all(msgs.slice(i, i + 20).map(async (m) => {
      let ok = false;
      for (const s of by[m.user_id] || []) {
        try {
          const st = await sendOne(s, { title: m.title, body: m.body, url: m.url, id: m.log_id, tag: m.kind }, keys, ttl);
          if (st >= 200 && st < 300) ok = true;
          else if (st === 404 || st === 410) await db.from("push_subs").delete().eq("endpoint", s.endpoint);  // уведомления отключены на телефоне
          else console.error("push", new URL(s.endpoint).host, st);
        } catch (e) { console.error("push", String(e)); }
      }
      if (ok) good.push(m.log_id);
    }));
  }
  for (let i = 0; i < good.length; i += 100) await db.from("push_log").update({ ok: true }).in("id", good.slice(i, i + 100));
  return good.length;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Только POST" }, 405);
  const service = serviceKey();
  if (!service) return reply({ error: "У функции нет секретного ключа. Supabase → Edge Functions → Secrets: добавьте SERVICE_KEY = ваш Secret key (sb_secret_…)" }, 500);
  const db = createClient(Deno.env.get("SUPABASE_URL")!, service, { auth: { persistSession: false, autoRefreshToken: false } });
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return reply({ error: "Неверный запрос" }, 400); }
  const action = String(body?.action || "");

  try {
    // ---- расписание базы, раз в час ----
    if (action === "tick") {
      const { data: c } = await db.from("push_config").select("cron_secret").eq("id", 1).single();
      if (!c || req.headers.get("x-push-secret") !== c.cron_secret) return reply({ error: "Нет доступа" }, 403);
      const { data, error } = await db.rpc("push_claim");
      if (error) throw new Error(error.message);
      return reply({ due: data.length, sent: await deliver(db, data, 6 * 3600) });
    }

    // ---- остальное — только вошедшим ----
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: who, error: whoErr } = await db.auth.getUser(token);
    if (whoErr || !who?.user) return reply({ error: "Нужно войти" }, 401);
    const uid = who.user.id;
    const { data: me } = await db.from("profiles").select("role,status").eq("id", uid).single();
    if (!me || me.status !== "active") return reply({ error: "Аккаунт не активен" }, 403);

    if (action === "key") return reply({ key: (await vapidKeys(db)).pub });

    if (action === "test") {
      const since = new Date(Date.now() - 864e5).toISOString();
      const { count } = await db.from("push_log").select("id", { count: "exact", head: true }).eq("user_id", uid).eq("kind", "test").gt("sent_at", since);
      if ((count || 0) >= 5) return reply({ error: "Не больше 5 проверок в сутки" }, 429);
      const title = "Проверка уведомлений";
      const { data: l, error } = await db.from("push_log").insert({ user_id: uid, kind: "test", title }).select("id").single();
      if (error) throw new Error(error.message);
      const sent = await deliver(db, [{ log_id: l.id, user_id: uid, kind: "test", title, body: "Всё работает: напоминания будут приходить сюда.", url: "account.html" }], 600);
      return sent ? reply({ ok: true }) : reply({ error: "Уведомление не доставлено. Выключите и снова включите напоминания." }, 502);
    }

    if (action === "broadcast") {
      if (me.role !== "teacher") return reply({ error: "Только для преподавателя" }, 403);
      const title = String(body.title || "").trim().slice(0, 60), text = String(body.body || "").trim().slice(0, 180);
      const url = String(body.url || "./");
      if (!title || !text) return reply({ error: "Нужны заголовок и текст" }, 400);
      if (url !== "./" && !/^[a-z0-9-]+\.html(\?[a-z0-9=&-]*)?$/.test(url)) return reply({ error: "Неверная ссылка" }, 400);
      const ids = Array.isArray(body.user_ids) ? body.user_ids.map(String).slice(0, 1000) : [];
      const msgs: Msg[] = [];
      for (let i = 0; i < ids.length; i += 100) {
        const part = ids.slice(i, i + 100);
        const { data: subs, error: se } = await db.from("push_subs").select("user_id").in("user_id", part);
        const { data: ps, error: pe } = await db.from("profiles").select("id,access_until").in("id", part).eq("role", "student").eq("status", "active");
        if (se || pe) throw new Error((se || pe)!.message);
        const has = new Set(subs.map((s: { user_id: string }) => s.user_id));
        const rows = ps.filter((p: { id: string; access_until: string | null }) => has.has(p.id) && (!p.access_until || Date.parse(p.access_until) > Date.now()))
          .map((p: { id: string }) => ({ user_id: p.id, kind: "teacher", title }));
        if (!rows.length) continue;
        const { data: logs, error } = await db.from("push_log").insert(rows).select("id,user_id");
        if (error) throw new Error(error.message);
        for (const l of logs) msgs.push({ log_id: l.id, user_id: l.user_id, kind: "teacher", title, body: text, url });
      }
      return reply({ total: msgs.length, sent: await deliver(db, msgs, 2 * 86400) });
    }
    return reply({ error: "Неизвестное действие" }, 400);
  } catch (e) {
    console.error(e);
    return reply({ error: (e as Error).message || "Ошибка сервера" }, 500);
  }
});
