// Respaldo completo en UN solo archivo .zip: datos del sitio, finanzas, mensajes, testimonios pendientes
// y todas las imágenes/audios que usa el sitio. Se arma en el navegador (no hace falta ningún servicio).
// El zip se guarda "sin comprimir" (store): las imágenes y audios ya vienen comprimidos y así el lector es mínimo.

const enc = new TextEncoder(), dec = new TextDecoder();

let crcTable;
function crc32(bytes) {
  if (!crcTable) crcTable = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** files: [{ name, data: Uint8Array }] → Blob .zip */
export function makeZip(files) {
  const parts = [], central = [];
  let offset = 0;
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true); head.setUint16(8, 0, true);
    head.setUint16(10, time, true); head.setUint16(12, date, true); head.setUint32(14, crc, true);
    head.setUint32(18, size, true); head.setUint32(22, size, true); head.setUint16(26, name.length, true); head.setUint16(28, 0, true);
    parts.push(head.buffer, name, f.data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
    c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, crc, true);
    c.setUint32(20, size, true); c.setUint32(24, size, true); c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    central.push(c.buffer, name);
    offset += 30 + name.length + size;
  }
  const centralSize = central.reduce((s, p) => s + (p.byteLength ?? p.length), 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
}

/** Lee un zip creado por makeZip (sin compresión) → Map nombre → Uint8Array. */
export function readZip(buffer) {
  const bytes = new Uint8Array(buffer), v = new DataView(buffer), out = new Map();
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("zip");
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error("zip");
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true), extra = v.getUint16(p + 30, true), comment = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (method !== 0) throw new Error("zip-comprimido");
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    out.set(name, bytes.subarray(start, start + size));
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

const MEDIA_RE = /\/media\/[a-f0-9-]{36}\.[a-z0-9]{3,4}/g;
const json = (v) => enc.encode(JSON.stringify(v, null, 2));
const stamp = () => new Date().toISOString().slice(0, 10);

/**
 * Arma el zip completo. `S` es el contenido del sitio en el panel; `api` es la función de llamadas del panel.
 * Devuelve { blob, name, media, missing }.
 */
export async function buildFullBackup(S, api, onProgress = () => {}) {
  const { _source, _migrated, ...site } = S;
  const files = [];
  const warnings = [];

  files.push({ name: "sitio.json", data: json(site) });

  onProgress("Leyendo finanzas…");
  try { const f = await api("/api/finance"); files.push({ name: "finanzas.json", data: json(f.doc || { clients: [], team: [], entries: [] }) }); } catch (e) { warnings.push(`finanzas: ${e.message}`); }
  try { files.push({ name: "mensajes.json", data: json((await api("/api/messages")).items || []) }); } catch (e) { warnings.push(`mensajes: ${e.message}`); }
  try { files.push({ name: "testimonios-pendientes.json", data: json((await api("/api/pending")).items || []) }); } catch (e) { warnings.push(`pendientes: ${e.message}`); }

  const urls = [...new Set(JSON.stringify(site).match(MEDIA_RE) || [])];
  let done = 0;
  const missing = [];
  for (const url of urls) {
    onProgress(`Copiando archivos (${++done}/${urls.length})…`);
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(res.status);
      files.push({ name: `media${url.slice("/media".length)}`, data: new Uint8Array(await res.arrayBuffer()) });
    } catch { missing.push(url); }
  }

  files.push({
    name: "LEEME.txt",
    data: enc.encode(`Respaldo completo del portafolio de Lamont — ${stamp()}\n\n` +
      `sitio.json ............ trabajos, clientes, testimonios, bitácora, perfil, servicios\n` +
      `finanzas.json ......... clientes, equipo e ingresos/gastos (PRIVADO: no lo compartas)\n` +
      `mensajes.json ......... mensajes del formulario de contacto\n` +
      `testimonios-pendientes.json  testimonios que aún no aprobaste\n` +
      `media/ ................ imágenes y audios que subiste (${urls.length - missing.length} archivos)\n\n` +
      `Para restaurar: panel → Respaldo → «Restaurar respaldo completo» y elige este .zip.\n` +
      (missing.length ? `\nNo se pudieron copiar estos archivos (ya no existían):\n${missing.join("\n")}\n` : "") +
      (warnings.length ? `\nAvisos: ${warnings.join("; ")}\n` : "")),
  });

  return { blob: makeZip(files), name: `lamont-respaldo-completo-${stamp()}.zip`, media: urls.length - missing.length, missing, warnings };
}

/**
 * Restaura desde un zip. Sube de nuevo las imágenes/audios (reciben direcciones nuevas y se actualizan en los datos).
 * Devuelve { site, financeRestored, media }. El sitio queda como borrador: hay que pulsar «Publicar cambios».
 */
export async function restoreFullBackup(buffer, api, onProgress = () => {}) {
  const files = readZip(buffer);
  if (!files.has("sitio.json")) throw new Error("Este zip no tiene sitio.json: no parece un respaldo completo.");
  let siteText = dec.decode(files.get("sitio.json"));

  // 1) archivos: se suben de nuevo y se reemplazan las direcciones viejas por las nuevas
  const mediaFiles = [...files].filter(([name]) => name.startsWith("media/"));
  const TYPES = { webp: "image/webp", jpg: "image/jpeg", png: "image/png", gif: "image/gif", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", wav: "audio/wav", weba: "audio/webm" };
  let n = 0, failed = 0;
  for (const [name, data] of mediaFiles) {
    onProgress(`Subiendo archivos (${++n}/${mediaFiles.length})…`);
    const type = TYPES[name.split(".").pop()];
    if (!type) { failed++; continue; }
    try {
      const out = await api("/api/upload", { method: "POST", body: new Blob([data], { type }), type });
      siteText = siteText.split(`/${name}`).join(out.url);
    } catch { failed++; }
  }

  // 2) finanzas
  let financeRestored = false;
  if (files.has("finanzas.json")) {
    onProgress("Restaurando finanzas…");
    try {
      const doc = JSON.parse(dec.decode(files.get("finanzas.json")));
      if (Array.isArray(doc.clients) && Array.isArray(doc.team) && Array.isArray(doc.entries)) {
        const cur = await api("/api/finance");
        await api("/api/finance", { method: "PUT", body: { baseRev: cur.rev || 0, doc } });
        financeRestored = true;
      }
    } catch { /* se avisa en el resumen */ }
  }

  // 3) mensajes y pendientes no se pueden escribir desde el panel: quedan en el zip como consulta
  return { site: JSON.parse(siteText), financeRestored, media: mediaFiles.length - failed, mediaFailed: failed };
}
