// Sube a Vercel lo que `export-netlify.mjs` copió de Netlify: datos del sitio, finanzas, pendientes,
// y todas las imágenes/audios con LA MISMA dirección (/media/<id>), para que nada se rompa.
//
// Uso (desde la carpeta del proyecto, con las variables de Vercel descargadas en .env.local):
//   npx vercel link && npx vercel env pull .env.local
//   node --env-file=.env.local scripts/import-to-vercel.mjs [carpeta]      # carpeta por defecto: netlify-export
//
// Es seguro repetirlo: vuelve a escribir lo mismo. Al final comprueba que todo se puede leer.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hasVercelStorage, vercelStore } from "../server/vercel-store.mjs";

const dir = process.argv[2] || "netlify-export";
if (!hasVercelStorage() || !process.env.BLOB_READ_WRITE_TOKEN) {
  console.error("Faltan las variables de Vercel (KV_REST_API_URL/TOKEN y BLOB_READ_WRITE_TOKEN). Ejecuta antes: npx vercel env pull .env.local");
  process.exit(1);
}

const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
const store = vercelStore();
const JSON_KEYS = new Set(["site", "finance", "pending", "messages"]);
let ok = 0, skipped = 0, failed = 0;

for (const item of manifest.items) {
  if (item.error || item.key === "health-check") { skipped++; continue; }
  try {
    const buf = await readFile(join(dir, item.file));
    if (JSON_KEYS.has(item.key)) {
      await store.setJSON(item.key, JSON.parse(buf.toString("utf8")));
      const back = await store.get(item.key, { type: "json" });
      if (!back) throw new Error("no se pudo volver a leer");
    } else if (item.key.startsWith("media-")) {
      await store.set(item.key, buf, { metadata: item.metadata });
      const back = await store.get(item.key, { type: "arrayBuffer" });
      if (!back || back.byteLength !== buf.byteLength) throw new Error("el archivo subido no coincide");
    } else { skipped++; console.log(`  – ${item.key}: omitido`); continue; }
    ok++;
    console.log(`  ✓ ${item.key}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${item.key}: ${e?.message || e}`);
  }
}

console.log(`\nListo: ${ok} subidos y verificados, ${skipped} omitidos, ${failed} con error.`);
if (failed) process.exitCode = 2;
