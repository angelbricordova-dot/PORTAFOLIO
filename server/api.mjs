// API del portafolio: datos públicos, login del admin, guardado y subida de archivos.
// Se ejecuta como función de Vercel: datos en Redis (Upstash) y archivos en Vercel Blob.
import { createHmac, createHash, timingSafeEqual, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";

const MAX_UPLOAD = 4.4 * 1024 * 1024; // las funciones de Vercel aceptan 4,5 MB por petición
const MAX_DOC = 900 * 1024;
const SESSION_DAYS = 14;
const ALLOWED_TYPES = {
  "image/webp": "webp",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/webm": "weba",
};
const DOC_KEYS = ["profile", "services", "categories", "clients", "projects", "months", "testimonials", "settings"];
const MAX_PENDING = 60;
const MAX_MESSAGES = 200;
const EXT_TYPES = Object.fromEntries(Object.entries(ALLOWED_TYPES).map(([type, ext]) => [ext, type]));

/* ---------- almacenamiento ---------- */
async function getStorage() {
  if (process.env.PORTFOLIO_LOCAL) return fileStore(join(process.cwd(), ".data"));
  const { hasVercelStorage, vercelStore } = await import("./vercel-store.mjs");
  if (!hasVercelStorage()) throw new Error("Falta conectar el almacenamiento en Vercel (Storage → Upstash Redis y Blob).");
  return vercelStore();
}

// Misma interfaz mínima, sobre disco, para probar en local.
function fileStore(dir) {
  const path = (key) => join(dir, key.replace(/[^a-zA-Z0-9._-]/g, "_"));
  const meta = (key) => path(key) + ".meta.json";
  return {
    async get(key, opts = {}) {
      try {
        const buf = await readFile(path(key));
        return opts.type === "json" ? JSON.parse(buf.toString("utf8")) : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
      } catch { return null; }
    },
    async getWithMetadata(key, opts = {}) {
      const data = await this.get(key, opts);
      if (data === null) return null;
      let metadata = {};
      try { metadata = JSON.parse(await readFile(meta(key), "utf8")); } catch {}
      return { data, metadata };
    },
    async setJSON(key, value) { await mkdir(dir, { recursive: true }); await writeFile(path(key), JSON.stringify(value)); },
    async set(key, data, opts = {}) {
      await mkdir(dir, { recursive: true });
      await writeFile(path(key), Buffer.from(data));
      if (opts.metadata) await writeFile(meta(key), JSON.stringify(opts.metadata));
    },
    async delete(key) { await rm(path(key), { force: true }); await rm(meta(key), { force: true }); },
  };
}

/* ---------- sesión ---------- */
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const secret = () => process.env.SESSION_SECRET || process.env.ADMIN_PASSWORD || "";
const sign = (payload) => createHmac("sha256", secret()).update(payload).digest("base64url");

function makeToken() {
  const payload = b64(JSON.stringify({ exp: Date.now() + SESSION_DAYS * 864e5 }));
  return `${payload}.${sign(payload)}`;
}
function verifyToken(token) {
  if (!token || !secret()) return false;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return false;
  const expected = sign(payload);
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  try { return JSON.parse(Buffer.from(payload, "base64url").toString()).exp > Date.now(); } catch { return false; }
}
function samePassword(input) {
  const real = process.env.ADMIN_PASSWORD || "";
  const h = (s) => createHash("sha256").update(String(s)).digest();
  return real.length > 0 && timingSafeEqual(h(input), h(real));
}
const isAuthed = (req) => verifyToken((req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""));

/* ---------- utilidades ---------- */
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
const fail = (status, message) => json({ error: message }, status);

function cleanDoc(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const doc = {};
  for (const key of DOC_KEYS) if (key in input) doc[key] = input[key];
  for (const key of ["services", "categories", "clients", "projects", "months", "testimonials"]) {
    if (key in doc && !Array.isArray(doc[key])) return null;
  }
  if (doc.profile && (typeof doc.profile !== "object" || Array.isArray(doc.profile))) return null;
  return doc;
}

/* ---------- Finanzas (privado: solo con sesión de administrador, nunca en /api/data) ---------- */
const MAX_FINANCE = 4 * 1024 * 1024;
const CLIENT_STATES = ["prospecto", "activo", "pausado", "terminado"];
const PAY_TYPES = ["mensual", "proyecto", "entrega"];
const money = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(Math.min(Math.max(n, 0), 1e9) * 100) / 100 : 0; };
const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : "");
const safeId = (v) => String(v ?? "").replace(/[^\w-]/g, "").slice(0, 40) || randomUUID();

function cleanFinance(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { clients, team, entries } = input;
  if (![clients, team, entries].every(Array.isArray)) return null;
  if (clients.length > 500 || team.length > 200 || entries.length > 20000) return null;
  const deal = (d) => ({ type: PAY_TYPES.includes(d?.type) ? d.type : "proyecto", amount: money(d?.amount) });
  return {
    currency: "USD",
    clients: clients.map((c) => ({
      id: safeId(c.id), name: clip(c.name, 80), status: CLIENT_STATES.includes(c.status) ? c.status : "activo",
      service: clip(c.service, 100), contact: clip(c.contact, 120), since: day(c.since), deal: deal(c.deal), notes: clip(c.notes, 600),
    })),
    team: team.map((w) => ({
      id: safeId(w.id), name: clip(w.name, 80), role: clip(w.role, 80), status: w.status === "inactivo" ? "inactivo" : "activo",
      pay: deal(w.pay), contact: clip(w.contact, 120), notes: clip(w.notes, 600),
      alloc: (Array.isArray(w.alloc) ? w.alloc : []).slice(0, 30).map((a) => ({ clientId: safeId(a.clientId), percent: Math.min(100, money(a.percent)) })),
    })),
    entries: entries.map((e) => ({
      id: safeId(e.id), date: day(e.date), kind: e.kind === "expense" ? "expense" : "income", amount: money(e.amount),
      status: ["cobrado", "pagado"].includes(e.status) ? e.status : "pendiente",
      clientId: e.clientId ? safeId(e.clientId) : "", workerId: e.workerId ? safeId(e.workerId) : "",
      category: clip(e.category, 60), desc: clip(e.desc, 200), method: clip(e.method, 40),
      alloc: (Array.isArray(e.alloc) ? e.alloc : []).slice(0, 30).map((a) => ({ clientId: safeId(a.clientId), amount: money(a.amount) })),
    })),
  };
}

// Límite sencillo por IP para el formulario público (por instancia; basta para frenar el spam casual).
const hits = new Map();
function throttled(req, bucket = "testi") {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "local";
  const now = Date.now();
  const k = `${bucket}:${ip}`;
  const list = (hits.get(k) || []).filter((t) => now - t < 3600e3);
  if (list.length >= 3) { hits.set(k, list); return true; }
  list.push(now); hits.set(k, list);
  if (hits.size > 500) hits.clear();
  return false;
}
const clip = (v, n) => String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, n);

/* ---------- rutas ---------- */
const handler = async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method;

  try {
    // Archivos subidos
    if ((path.startsWith("/media/") || path.startsWith("/api/media/")) && method === "GET") {
      const id = path.slice(path.lastIndexOf("/") + 1);
      if (!/^[a-f0-9-]{36}\.[a-z0-9]{3,4}$/.test(id)) return fail(404, "No encontrado");
      const store = await getStorage();
      const found = await store.getWithMetadata(`media-${id}`, { type: "arrayBuffer" });
      if (!found) return fail(404, "No encontrado");
      return new Response(found.data, {
        headers: {
          "content-type": found.metadata?.type || EXT_TYPES[id.split(".").pop()] || "application/octet-stream",
          // los archivos nunca cambian (cada subida tiene un id nuevo): el CDN los guarda y la función casi no se ejecuta
          "cache-control": "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        },
      });
    }

    if (path === "/api/data" && method === "GET") {
      const store = await getStorage();
      const doc = await store.get("site", { type: "json" });
      // el CDN guarda los datos 20 s: muchas visitas seguidas no ejecutan la función cada vez
      return json(doc || { empty: true }, 200, { "cache-control": "public, max-age=0, must-revalidate", "vercel-cdn-cache-control": "public, s-maxage=20" });
    }

    // Testimonio enviado por un cliente: queda pendiente hasta que Lamont lo apruebe.
    if (path === "/api/testimonials" && method === "POST") {
      const raw = await req.text();
      if (raw.length > 4000) return fail(413, "El mensaje es demasiado largo");
      let body; try { body = JSON.parse(raw); } catch { return fail(400, "Formato inválido"); }
      if (body.website) return json({ ok: true }); // campo trampa para bots
      const item = { name: clip(body.name, 80), role: clip(body.role, 100), message: clip(body.message, 700), rating: Math.min(5, Math.max(0, parseInt(body.rating, 10) || 0)) };
      if (!item.name || item.message.length < 10) return fail(400, "Escribe tu nombre y un mensaje de al menos 10 caracteres.");
      if (throttled(req)) return fail(429, "Ya enviaste varios mensajes. Inténtalo más tarde.");
      const store = await getStorage();
      const list = (await store.get("pending", { type: "json" })) || [];
      if (list.length >= MAX_PENDING) return fail(503, "Hay demasiados mensajes pendientes. Inténtalo más tarde.");
      list.push({ id: randomUUID(), ...item, createdAt: new Date().toISOString() });
      await store.setJSON("pending", list);
      return json({ ok: true });
    }

    // Mensaje del formulario de contacto: queda guardado en el panel (sección Mensajes).
    if (path === "/api/contact" && method === "POST") {
      const raw = await req.text();
      if (raw.length > 6000) return fail(413, "El mensaje es demasiado largo");
      let body; try { body = JSON.parse(raw); } catch { return fail(400, "Formato inválido"); }
      if (body.website) return json({ ok: true }); // campo trampa para bots
      const item = { name: clip(body.nombre, 80), email: clip(body.correo, 120), message: clip(body.mensaje, 2000) };
      if (!item.name || !/^\S+@\S+\.\S+$/.test(item.email) || item.message.length < 5) return fail(400, "Revisa tu nombre, tu correo y el mensaje.");
      if (throttled(req, "contact")) return fail(429, "Ya enviaste varios mensajes. Inténtalo más tarde.");
      const store = await getStorage();
      const list = (await store.get("messages", { type: "json" })) || [];
      if (list.length >= MAX_MESSAGES) return fail(503, "El buzón está lleno. Escríbeme por correo o redes.");
      list.push({ id: randomUUID(), ...item, createdAt: new Date().toISOString() });
      await store.setJSON("messages", list);
      return json({ ok: true });
    }

    if (path === "/api/login" && method === "POST") {
      if (!process.env.ADMIN_PASSWORD) return fail(503, "Falta configurar ADMIN_PASSWORD en Vercel (Settings → Environment Variables).");
      const body = await req.json().catch(() => ({}));
      if (!samePassword(body.password ?? "")) {
        await new Promise((r) => setTimeout(r, 900));
        return fail(401, "Contraseña incorrecta");
      }
      return json({ token: makeToken() });
    }

    if (path === "/api/session" && method === "GET") {
      return isAuthed(req) ? json({ ok: true }) : fail(401, "Sesión vencida");
    }

    // Todo lo de abajo requiere sesión
    if (!isAuthed(req)) return fail(401, "Necesitas iniciar sesión");

    if (path === "/api/data" && method === "PUT") {
      const raw = await req.text();
      if (raw.length > MAX_DOC) return fail(413, "Los datos son demasiado grandes");
      let parsed; try { parsed = JSON.parse(raw); } catch { return fail(400, "Formato de datos inválido"); }
      const doc = cleanDoc(parsed);
      if (!doc) return fail(400, "Formato de datos inválido");
      doc.updatedAt = new Date().toISOString();
      const store = await getStorage();
      await store.setJSON("site", doc);
      return json({ ok: true, updatedAt: doc.updatedAt });
    }

    if (path === "/api/finance" && method === "GET") {
      const store = await getStorage();
      const doc = await store.get("finance", { type: "json" });
      return json({ doc: doc || null, rev: doc?.rev || 0 }, 200, { "cache-control": "private, no-store" });
    }

    if (path === "/api/finance" && method === "PUT") {
      const raw = await req.text();
      if (raw.length > MAX_FINANCE) return fail(413, "Los datos financieros son demasiado grandes");
      let body; try { body = JSON.parse(raw); } catch { return fail(400, "Formato de datos inválido"); }
      const doc = cleanFinance(body.doc);
      if (!doc) return fail(400, "Formato de datos inválido");
      const store = await getStorage();
      const current = await store.get("finance", { type: "json" });
      const rev = current?.rev || 0;
      // si otro dispositivo guardó antes, no se pisan sus cambios
      if (Number(body.baseRev) !== rev) return fail(409, "Otro dispositivo guardó cambios más recientes. Recarga la página para verlos.");
      doc.rev = rev + 1;
      doc.updatedAt = new Date().toISOString();
      await store.setJSON("finance", doc);
      return json({ ok: true, rev: doc.rev }, 200, { "cache-control": "private, no-store" });
    }

    // Diagnóstico: comprueba que el almacenamiento (Redis + Blob) lee y escribe.
    if (path === "/api/health" && method === "GET") {
      const out = { node: process.version, password: !!process.env.ADMIN_PASSWORD, vercel: !!process.env.VERCEL, redis: !!(process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL), blob: !!process.env.BLOB_READ_WRITE_TOKEN, steps: {} };
      const step = async (name, fn) => { try { out.steps[name] = (await fn()) ?? "ok"; } catch (e) { out.steps[name] = `FALLÓ: ${e?.name}: ${String(e?.message || e).slice(0, 300)}`; } };
      let store;
      await step("abrir almacenamiento", async () => { store = await getStorage(); });
      if (store) {
        await step("escribir", () => store.setJSON("health-check", { at: Date.now() }));
        await step("leer", async () => ((await store.get("health-check", { type: "json" }))?.at ? "ok" : "no se encontró lo escrito"));
        await step("leer datos del sitio", async () => { const d = await store.get("site", { type: "json" }); return d ? `ok (${Object.keys(d).length} secciones)` : "ok (aún no hay datos publicados)"; });
        await step("borrar", () => store.delete("health-check"));
      }
      return json(out);
    }

    if (path === "/api/messages" && method === "GET") {
      const store = await getStorage();
      return json({ items: (await store.get("messages", { type: "json" })) || [] }, 200, { "cache-control": "private, no-store" });
    }

    if (path.startsWith("/api/messages/") && method === "DELETE") {
      const id = path.slice(14);
      const store = await getStorage();
      const list = ((await store.get("messages", { type: "json" })) || []).filter((x) => x.id !== id);
      await store.setJSON("messages", list);
      return json({ ok: true });
    }

    if (path === "/api/pending" && method === "GET") {
      const store = await getStorage();
      return json({ items: (await store.get("pending", { type: "json" })) || [] });
    }

    if (path.startsWith("/api/pending/") && method === "DELETE") {
      const id = path.slice(13);
      const store = await getStorage();
      const list = ((await store.get("pending", { type: "json" })) || []).filter((x) => x.id !== id);
      await store.setJSON("pending", list);
      return json({ ok: true });
    }

    if (path === "/api/upload" && method === "POST") {
      const type = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      const ext = ALLOWED_TYPES[type];
      if (!ext) return fail(415, "Formato no permitido. Usa imágenes (JPG, PNG, WebP, GIF), MP4/WebM o audio (MP3, M4A, AAC, OGG, WAV).");
      const buf = await req.arrayBuffer();
      if (!buf.byteLength) return fail(400, "Archivo vacío");
      if (buf.byteLength > MAX_UPLOAD) return fail(413, "El archivo supera 4,4 MB. Para videos largos usa un enlace de YouTube o Vimeo.");
      const id = `${randomUUID()}.${ext}`;
      const store = await getStorage();
      await store.set(`media-${id}`, buf, { metadata: { type, size: buf.byteLength } });
      return json({ url: `/media/${id}`, type, size: buf.byteLength });
    }

    if (path.startsWith("/api/media/") && method === "DELETE") {
      const id = path.slice(11);
      if (!/^[a-f0-9-]{36}\.[a-z0-9]{3,4}$/.test(id)) return fail(400, "Id inválido");
      const store = await getStorage();
      await store.delete(`media-${id}`);
      return json({ ok: true });
    }

    return fail(404, "Ruta no encontrada");
  } catch (err) {
    console.error("api error:", method, path, err);
    // el detalle técnico solo se muestra a quien tiene sesión de administrador
    const detail = isAuthed(req) ? ` (${err?.name || "Error"}: ${String(err?.message || err).slice(0, 300)})` : "";
    return fail(500, `Error del servidor${detail}`);
  }
};
export default handler;
