// Wallpapers: a faint picture behind the app. Two kinds, both local only — nothing is ever fetched or
// uploaded. Built-ins are small SVGs carried in the bundle (shown as data: URLs). The user's own picture is
// downscaled on this device and kept as a Blob in IndexedDB (too big for localStorage, and apart from the
// wallet's own prefs), shown as a blob: URL. The CSP already allows data: and blob: images.

export interface Wallpaper {
  id: string;
  /** English label; the settings screen runs it through t() */
  label: string;
  /**
   * "motif": one colour. tokens.css uses it as a mask and lets the skin's own colour show through, so the
   * same grid is ink on Light, pale on Dark and the accent on Graffiti.
   * "picture": shown in its own colours (the graffiti art; the user's own picture is this kind too).
   */
  kind: "motif" | "picture";
  /** a CSS image value: url("data:image/svg+xml,…") */
  css: string;
  /** background-size / mask-size: patterns tile at a fixed size, a single graphic is sized to the screen */
  size: string;
  repeat: string;
  position: string;
  /** how strongly to show it (0..1); always faint, the app's text sits over it */
  opacity: number;
}

const svg = (s: string): string => `url("data:image/svg+xml,${encodeURIComponent(s.replace(/\s+/g, " ").trim())}")`;
const NS = "xmlns='http://www.w3.org/2000/svg'";

// ---------- motifs: only their shape matters, the colour comes from the skin ----------
const GRID = `<svg ${NS} width='48' height='48'><path d='M48 0H0V48' fill='none' stroke='#000' stroke-width='1'/></svg>`;
const DOTS = `<svg ${NS} width='32' height='32'><circle cx='3' cy='3' r='1.8' fill='#000'/></svg>`;
const CIRCUIT = `<svg ${NS} width='120' height='120' fill='none' stroke='#000' stroke-width='2'><path d='M10 30h30v30h40M60 10v40h50M10 90h20v20M90 60v40M30 90h40v25'/><g fill='#000' stroke='none'><circle cx='40' cy='60' r='4'/><circle cx='80' cy='60' r='4'/><circle cx='60' cy='50' r='4'/><circle cx='30' cy='110' r='4'/></g></svg>`;
const WAVES = `<svg ${NS} width='160' height='80' fill='none' stroke='#000' stroke-width='1.5'><path d='M0 20c40-24 120 24 160 0M0 40c40-24 120 24 160 0M0 60c40-24 120 24 160 0'/></svg>`;
const KOINOS = `<svg ${NS} viewBox='0 0 400 400' fill='none' stroke='#000' stroke-width='12'><circle cx='200' cy='200' r='150'/><path d='M150 100v200M150 205l110-105M150 205l110 105' stroke-linecap='round'/></svg>`;
// the Bitcoin sign drawn as shapes, so it looks the same on a device without the glyph in its fonts
const BITCOIN = `<svg ${NS} viewBox='0 0 400 400'><circle cx='200' cy='200' r='150' fill='none' stroke='#000' stroke-width='12'/><path fill='#000' fill-rule='evenodd' d='M150 110h70c38 0 58 18 58 44 0 18-9 31-25 38 22 6 35 22 35 44 0 32-24 54-66 54h-72zM186 142v42h30c16 0 25-8 25-21s-9-21-25-21zM186 214v44h34c18 0 28-8 28-22s-10-22-28-22z'/><path fill='#000' d='M176 86h18v32h-18zM210 86h18v32h-18zM176 282h18v32h-18zM210 282h18v32h-18z'/></svg>`;

// ---------- graffiti art: its own colours ----------
const PINK = "#ff2db3", CYAN = "#21e6ff", YELLOW = "#ffe14a", GREEN = "#7dff5a";
/** paint running down from the top edge */
const DRIPS = `<svg ${NS} viewBox='0 0 400 260'>
  <g fill='${PINK}'><rect width='400' height='22'/><rect x='18' width='16' height='120' rx='8'/><rect x='52' width='10' height='64' rx='5'/><rect x='86' width='22' height='190' rx='11'/><rect x='130' width='12' height='84' rx='6'/><rect x='176' width='18' height='150' rx='9'/><rect x='214' width='10' height='58' rx='5'/><rect x='252' width='24' height='220' rx='12'/><rect x='300' width='12' height='96' rx='6'/><rect x='338' width='18' height='140' rx='9'/><rect x='376' width='10' height='70' rx='5'/><circle cx='97' cy='214' r='7'/><circle cx='264' cy='246' r='8'/><circle cx='185' cy='172' r='5'/></g>
  <g fill='${CYAN}'><rect x='36' width='8' height='44' rx='4'/><rect x='112' width='10' height='110' rx='5'/><rect x='232' width='8' height='78' rx='4'/><rect x='322' width='10' height='170' rx='5'/><circle cx='327' cy='192' r='5'/></g>
  <g fill='${YELLOW}'><rect x='68' width='8' height='36' rx='4'/><rect x='154' width='8' height='52' rx='4'/><rect x='284' width='8' height='40' rx='4'/><rect x='360' width='8' height='48' rx='4'/></g>
</svg>`;
/** marker doodles: a crown, an arrow, a star, a bolt, a squiggle and two crosses, tiled */
const TAGS = `<svg ${NS} width='220' height='220' fill='none' stroke-linecap='round' stroke-linejoin='round' stroke-width='5'>
  <path d='M22 66V34l16 16 16-24 16 24 16-16v32z' stroke='${YELLOW}'/>
  <path d='M124 44h62M166 24l22 20-22 20' stroke='${CYAN}'/>
  <path d='M60 122l8 20 22 2-17 14 6 22-19-12-19 12 6-22-17-14 22-2z' stroke='${PINK}'/>
  <path d='M160 100l-22 40h20l-12 38 38-50h-20l12-28z' stroke='${GREEN}'/>
  <path d='M18 196q12-16 24 0t24 0 24 0' stroke='${CYAN}'/>
  <path d='M112 190l16 16M128 190l-16 16' stroke='${YELLOW}'/><path d='M190 176l14 14M204 176l-14 14' stroke='${PINK}'/>
  <g stroke='none'><circle cx='110' cy='96' r='4' fill='${PINK}'/><circle cx='200' cy='110' r='3' fill='${YELLOW}'/><circle cx='24' cy='112' r='3' fill='${GREEN}'/></g>
</svg>`;
/** Paint thrown at the wall: four blots, each with its spatter and a few rays. The same picture every time (fixed seed). */
function splatter(seed: number): string {
  let s = seed >>> 0;
  const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
  const n = (x: number) => x.toFixed(1);
  let out = "";
  for (const [cx, cy, colour] of [[110, 200, PINK], [300, 430, CYAN], [130, 650, YELLOW], [320, 110, GREEN]] as Array<[number, number, string]>) {
    const R = 34 + rnd() * 26;
    let g = `<circle cx='${cx}' cy='${cy}' r='${n(R)}'/>`;
    for (let i = 0; i < 46; i++) {
      const a = rnd() * Math.PI * 2, d = R * (0.7 + Math.pow(rnd(), 1.6) * 3.4);
      const r = Math.max(1.2, (1 - Math.min(1, d / (R * 4.2))) * 13 * rnd() + 1);
      g += `<circle cx='${n(cx + Math.cos(a) * d)}' cy='${n(cy + Math.sin(a) * d)}' r='${n(r)}'/>`;
    }
    for (let i = 0; i < 7; i++) {
      const a = rnd() * Math.PI * 2, d1 = R * 0.9, d2 = R * (1.5 + rnd() * 1.4);
      g += `<line x1='${n(cx + Math.cos(a) * d1)}' y1='${n(cy + Math.sin(a) * d1)}' x2='${n(cx + Math.cos(a) * d2)}' y2='${n(cy + Math.sin(a) * d2)}' stroke='${colour}' stroke-width='${n(2 + rnd() * 4)}' stroke-linecap='round'/>`;
    }
    out += `<g fill='${colour}'>${g}</g>`;
  }
  return `<svg ${NS} viewBox='0 0 400 800' preserveAspectRatio='xMidYMid slice'>${out}</svg>`;
}

export const WALLPAPERS: Wallpaper[] = [
  { id: "grid", label: "Grid", kind: "motif", css: svg(GRID), size: "48px 48px", repeat: "repeat", position: "center", opacity: 0.13 },
  { id: "dots", label: "Dots", kind: "motif", css: svg(DOTS), size: "32px 32px", repeat: "repeat", position: "center", opacity: 0.22 },
  { id: "circuit", label: "Circuit", kind: "motif", css: svg(CIRCUIT), size: "120px 120px", repeat: "repeat", position: "center", opacity: 0.13 },
  { id: "waves", label: "Waves", kind: "motif", css: svg(WAVES), size: "160px 80px", repeat: "repeat", position: "center", opacity: 0.16 },
  { id: "koinos", label: "Koinos", kind: "motif", css: svg(KOINOS), size: "min(80vw, 60vh)", repeat: "no-repeat", position: "center", opacity: 0.08 },
  { id: "bitcoin", label: "Bitcoin", kind: "motif", css: svg(BITCOIN), size: "min(80vw, 60vh)", repeat: "no-repeat", position: "center", opacity: 0.08 },
  { id: "drips", label: "Drips", kind: "picture", css: svg(DRIPS), size: "min(100vw, 640px) auto", repeat: "repeat-x", position: "top center", opacity: 0.32 },
  { id: "splatter", label: "Splatter", kind: "picture", css: svg(splatter(20261218)), size: "cover", repeat: "no-repeat", position: "center", opacity: 0.32 },
  { id: "tags", label: "Tags", kind: "picture", css: svg(TAGS), size: "220px 220px", repeat: "repeat", position: "center", opacity: 0.28 },
];

export const wallpaperById = (id: string): Wallpaper | undefined => WALLPAPERS.find((w) => w.id === id);

/** the two choices that are not a built-in */
export const WALL_NONE = "none";
export const WALL_CUSTOM = "custom";
/** opacity for the user's own picture: clearly there, still behind readable text */
export const CUSTOM_OPACITY = 0.3;
/** the wallpaper the Graffiti skin brings with it when none is chosen yet */
export const GRAFFITI_WALLPAPER = "drips";

// ---------- the user's own picture, in IndexedDB ----------
const DB = "koinos-pq-wallet/media";
const STORE = "media";
const KEY = "wallpaper";

function withStore<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const idb = globalThis.indexedDB;
    if (!idb) return reject(new Error("no IndexedDB"));
    const open = idb.open(DB, 1);
    open.onupgradeneeded = () => { if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE); };
    open.onerror = () => reject(open.error ?? new Error("IndexedDB open failed"));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
      tx.oncomplete = () => db.close();
      tx.onabort = () => { db.close(); reject(tx.error ?? new Error("IndexedDB transaction aborted")); };
    };
  });
}

/**
 * Shrinks the chosen picture on this device (longest side <= 1600 px) and stores the result. Keeping it small
 * means the background loads fast and the store stays well under quota. Throws if the file is not an image.
 */
export async function saveCustomWallpaper(file: Blob): Promise<void> {
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error("That file is not an image this device can read."); });
  const max = 1600;
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This device cannot process the image.");
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();
  const encode = (type: string) => new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), type, 0.85));
  // a browser without WebP hands back a PNG instead (large for a photo): take JPEG there
  let blob = await encode("image/webp");
  if (!blob || blob.type !== "image/webp") blob = await encode("image/jpeg");
  if (!blob) throw new Error("Could not read the image.");
  const stored = blob;
  await withStore("readwrite", (s) => s.put(stored, KEY));
}

export async function hasCustomWallpaper(): Promise<boolean> {
  try { return (await withStore<number>("readonly", (s) => s.count(KEY))) > 0; } catch { return false; }
}

/** An object URL for the stored picture, or null. The caller revokes the previous one it held. */
export async function customWallpaperUrl(): Promise<string | null> {
  try {
    const blob = await withStore<Blob | undefined>("readonly", (s) => s.get(KEY));
    return blob ? URL.createObjectURL(blob) : null;
  } catch {
    return null;
  }
}

export async function clearCustomWallpaper(): Promise<void> {
  try { await withStore("readwrite", (s) => s.delete(KEY)); } catch { /* nothing to clear */ }
}
