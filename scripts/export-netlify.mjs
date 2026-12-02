// Copia TODO lo guardado en Netlify Blobs (datos, finanzas, pendientes e imágenes/audios) a una carpeta local.
// Solo LEE de Netlify: no borra ni cambia nada.
//
// Uso:
//   npm install
//   NETLIFY_SITE_ID=xxxx NETLIFY_TOKEN=xxxx node scripts/export-netlify.mjs [carpeta]
//
// NETLIFY_SITE_ID: Site configuration → Site details → «Project ID» (un UUID).
// NETLIFY_TOKEN:   User settings → Applications → Personal access tokens → New access token.
// La carpeta por defecto es ./netlify-export (no se sube a Git).

import { getStore } from "@netlify/blobs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const siteID = process.env.NETLIFY_SITE_ID;
const token = process.env.NETLIFY_TOKEN;
const out = process.argv[2] || "netlify-export";

if (!siteID || !token) {
  console.error("Faltan NETLIFY_SITE_ID y NETLIFY_TOKEN. Mira las instrucciones al inicio de este archivo.");
  process.exit(1);
}

const store = getStore({ name: "portfolio", siteID, token, consistency: "strong" });
await mkdir(join(out, "media"), { recursive: true });

const { blobs } = await store.list();
console.log(`Encontré ${blobs.length} elementos en el almacén «portfolio».`);
if (!blobs.length) console.log("Está vacío: revisa que el Project ID sea el del sitio correcto.");

const manifest = { exportedAt: new Date().toISOString(), siteID, items: [] };
let ok = 0, failed = 0;

for (const { key } of blobs) {
  try {
    const found = await store.getWithMetadata(key, { type: "arrayBuffer" });
    if (!found) throw new Error("vacío");
    const buf = Buffer.from(found.data);
    const isMedia = key.startsWith("media-");
    const file = isMedia ? join("media", key.slice("media-".length)) : `${key}.json`;
    await writeFile(join(out, file), buf);
    manifest.items.push({ key, file, bytes: buf.byteLength, metadata: found.metadata || {} });
    ok++;
    console.log(`  ✓ ${key}  (${(buf.byteLength / 1024).toFixed(0)} KB)`);
  } catch (e) {
    failed++;
    manifest.items.push({ key, error: String(e?.message || e) });
    console.log(`  ✗ ${key}: ${e?.message || e}`);
  }
}

await writeFile(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`\nListo: ${ok} copiados, ${failed} con error. Carpeta: ${out}/`);
if (failed) process.exitCode = 2;
