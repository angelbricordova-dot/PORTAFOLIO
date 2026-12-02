// Almacenamiento para Vercel, con la misma interfaz mínima que usa la API:
//   · datos (site, finance, pending, messages…) → Redis de Upstash (privado, vía REST)
//   · archivos subidos (media-<id>)             → Vercel Blob
// Variables que Vercel crea solo al conectar los almacenamientos:
//   KV_REST_API_URL + KV_REST_API_TOKEN (o UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)
//   BLOB_READ_WRITE_TOKEN
const PREFIX = "portfolio:";

const redisEnv = () => ({
  url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
});

export const hasVercelStorage = () => !!(redisEnv().url && redisEnv().token);

async function redis(...command) {
  const { url, token } = redisEnv();
  const res = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(command) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(`Redis: ${body.error || res.status}`);
  return body.result;
}

const mediaName = (key) => `media/${key.slice("media-".length)}`;
const isMedia = (key) => key.startsWith("media-");

async function findBlob(key) {
  const { list } = await import("@vercel/blob");
  const { blobs } = await list({ prefix: mediaName(key), limit: 5 });
  return blobs.find((b) => b.pathname === mediaName(key)) || null;
}

export function vercelStore() {
  return {
    async get(key, opts = {}) {
      if (isMedia(key)) {
        const found = await findBlob(key);
        if (!found) return null;
        const res = await fetch(found.url);
        return res.ok ? await res.arrayBuffer() : null;
      }
      const raw = await redis("GET", PREFIX + key);
      if (raw == null) return null;
      return opts.type === "json" ? JSON.parse(raw) : raw;
    },
    async getWithMetadata(key, opts = {}) {
      const data = await this.get(key, opts);
      return data === null ? null : { data, metadata: {} };
    },
    async setJSON(key, value) {
      await redis("SET", PREFIX + key, JSON.stringify(value));
    },
    async set(key, data, opts = {}) {
      if (!isMedia(key)) return redis("SET", PREFIX + key, typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
      const { put } = await import("@vercel/blob");
      await put(mediaName(key), Buffer.from(data), {
        access: "public",
        contentType: opts.metadata?.type || "application/octet-stream",
        addRandomSuffix: false,
        allowOverwrite: true,
        cacheControlMaxAge: 31536000,
      });
    },
    async delete(key) {
      if (isMedia(key)) {
        const found = await findBlob(key);
        if (found) { const { del } = await import("@vercel/blob"); await del(found.url); }
        return;
      }
      await redis("DEL", PREFIX + key);
    },
  };
}
