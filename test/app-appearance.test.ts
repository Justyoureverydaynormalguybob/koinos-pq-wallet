// @vitest-environment jsdom
// Appearance: the two extra skins (Basic, Graffiti) and the wallpaper. A saved choice is applied from the
// first screen, the Settings pickers switch and keep it, a bad saved value falls back, the built-in
// wallpapers are carried in the bundle (nothing remote), and the style sheet keeps the rules the skins
// depend on.
import { describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";

if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, "crypto", { value: webcrypto });
vi.mock("qrcode", () => ({ default: { toCanvas: async () => undefined } }));
const { App, applyTheme, applyWallpaper, networkChoices } = await import("../src/ui/app");
const { GRAFFITI_WALLPAPER, WALLPAPERS, WALL_CUSTOM, WALL_NONE, customWallpaperUrl, hasCustomWallpaper, wallpaperById } = await import("../src/core/wallpaper");
const { dictionaries } = await import("../src/i18n");

const MAIN = "main kettle orbit plank";
const html = () => document.documentElement;
const wall = (p: string) => html().style.getPropertyValue(p);
const settle = async () => {
  const root = document.getElementById("app")!;
  const deadline = Date.now() + 60_000;
  await new Promise((r) => setTimeout(r, 50));
  while (root.querySelector(".busy") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 150));
};
const click = (root: HTMLElement, action: string) => {
  const el = root.querySelector<HTMLElement>(`[data-action="${action}"]`);
  if (!el) throw new Error(`no action ${action}`);
  el.click();
};
async function submit(root: HTMLElement, form: string, fields: Record<string, string>) {
  const f = root.querySelector<HTMLFormElement>(`form[data-form="${form}"]`)!;
  for (const [k, v] of Object.entries(fields)) f.querySelector<HTMLInputElement>(`[name="${k}"]`)!.value = v;
  f.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await settle();
}
function fresh(prefs: Record<string, string> = {}) {
  localStorage.clear();
  localStorage.setItem("koinos-pq-wallet/lang", "en");
  localStorage.setItem("koinos-pq-wallet/network", "devnet");
  localStorage.setItem("koinos-pq-wallet/devnet-rpc", "http://127.0.0.1:1/");
  for (const [k, v] of Object.entries(prefs)) localStorage.setItem(`koinos-pq-wallet/${k}`, v);
  delete html().dataset.theme;
  delete html().dataset.wall;
  html().removeAttribute("style");
  document.body.innerHTML = `<div id="app"></div>`;
  return document.getElementById("app")!;
}
const pick = (root: HTMLElement, name: string, value: string) => {
  const s = root.querySelector<HTMLSelectElement>(`select[name="${name}"]`)!;
  s.value = value;
  s.dispatchEvent(new Event("change", { bubbles: true }));
};

describe("skins and wallpaper (jsdom)", () => {
  it("the built-in wallpapers are in the bundle, named in every language, and nothing in them is remote", () => {
    expect(WALLPAPERS.length).toBeGreaterThanOrEqual(5);
    expect(new Set(WALLPAPERS.map((w) => w.id)).size).toBe(WALLPAPERS.length);
    for (const w of WALLPAPERS) {
      expect(w.css.startsWith('url("data:image/svg+xml,'), w.id).toBe(true);
      expect(decodeURIComponent(w.css), w.id).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/); // only the SVG namespace
      expect(w.opacity).toBeGreaterThan(0);
      expect(w.opacity).toBeLessThanOrEqual(0.5);
      expect([WALL_NONE, WALL_CUSTOM]).not.toContain(w.id);
      for (const d of Object.values(dictionaries)) expect(d[w.label], `${w.id} label`).toBeTypeOf("string");
    }
    expect(wallpaperById("grid")?.repeat).toBe("repeat");
    expect(wallpaperById("nope")).toBeUndefined();
    // one-colour motifs take the skin's colour; the graffiti art keeps its own
    expect(WALLPAPERS.filter((w) => w.kind === "motif").map((w) => w.id)).toEqual(["grid", "dots", "circuit", "waves", "koinos", "bitcoin"]);
    expect(WALLPAPERS.filter((w) => w.kind === "picture").map((w) => w.id)).toEqual(["drips", "splatter", "tags"]);
    expect(wallpaperById(GRAFFITI_WALLPAPER)?.kind).toBe("picture");
    // the splatter is drawn by code from a fixed seed: the same picture on every device and at every start
    expect(wallpaperById("splatter")!.css.length).toBeGreaterThan(5000);
  });

  it("applyTheme sets the attribute for a skin and clears it for the system", () => {
    applyTheme("graffiti");
    expect(html().dataset.theme).toBe("graffiti");
    applyTheme("basic");
    expect(html().dataset.theme).toBe("basic");
    applyTheme("system");
    expect(html().dataset.theme).toBeUndefined();
  });

  it("applyWallpaper sets the properties and the kind, and clears them for none, an unknown id, or custom without a picture", () => {
    applyWallpaper("dots");
    expect(wall("--wall-image")).toContain("data:image/svg+xml");
    expect(wall("--wall-repeat")).toBe("repeat");
    expect(Number(wall("--wall-opacity"))).toBeGreaterThan(0);
    expect(html().dataset.wall).toBe("motif");
    applyWallpaper("drips");
    expect(wall("--wall-position")).toBe("top center");
    expect(html().dataset.wall).toBe("picture");
    applyWallpaper(WALL_CUSTOM, "blob:https://wallet.example/1234");
    expect(wall("--wall-image")).toBe('url("blob:https://wallet.example/1234")');
    expect(wall("--wall-size")).toBe("cover");
    expect(html().dataset.wall).toBe("picture"); // the user's own picture keeps its colours in every skin
    for (const off of [WALL_NONE, "nope", WALL_CUSTOM]) {
      applyWallpaper("grid");
      applyWallpaper(off);
      for (const p of ["--wall-image", "--wall-opacity", "--wall-size", "--wall-repeat", "--wall-position"]) expect(wall(p), `${off} ${p}`).toBe("");
      expect(html().dataset.wall, off).toBeUndefined();
    }
  });

  it("a saved skin and wallpaper are there from the first screen; bad saved values fall back", async () => {
    new App(fresh({ theme: "graffiti", wallpaper: "bitcoin" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(html().dataset.theme).toBe("graffiti");
    expect(wall("--wall-image")).toContain("data:image/svg+xml");
    expect(wall("--wall-repeat")).toBe("no-repeat");

    new App(fresh({ theme: "neon", wallpaper: "https://evil.example/x.png" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(html().dataset.theme).toBeUndefined();
    expect(wall("--wall-image")).toBe("");
  });

  it("the user's own picture: without one stored, a saved 'custom' falls back to none and is forgotten", async () => {
    expect(await hasCustomWallpaper()).toBe(false); // no IndexedDB here, as after clearing site data
    expect(await customWallpaperUrl()).toBeNull();
    new App(fresh({ wallpaper: "custom" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(wall("--wall-image")).toBe("");
    expect(localStorage.getItem("koinos-pq-wallet/wallpaper")).toBe("none");
  });

  it("Settings: the pickers switch skin and wallpaper and keep the choice", async () => {
    const root = fresh();
    new App(root);
    click(root, "create");
    const words = [...root.querySelectorAll("ol.words li")].map((li) => li.textContent!.trim());
    click(root, "wrote-down");
    const labels = [...root.querySelectorAll<HTMLLabelElement>("form[data-form=confirm] label")].map((l) => Number(/Word number (\d+)/.exec(l.textContent!)![1]) - 1);
    await submit(root, "confirm", { w0: words[labels[0]!]!, w1: words[labels[1]!]!, w2: words[labels[2]!]! });
    await submit(root, "passphrase", { p1: MAIN, p2: MAIN });
    click(root, "settings");

    const themes = [...root.querySelectorAll<HTMLOptionElement>('select[name="theme"] option')].map((o) => o.value);
    expect(themes).toEqual(["system", "light", "dark", "basic", "graffiti"]);
    const walls = [...root.querySelectorAll<HTMLOptionElement>('select[name="wallpaper"] option')].map((o) => o.value);
    expect(walls).toEqual([WALL_NONE, ...WALLPAPERS.map((w) => w.id)]); // no "your own picture" until one is stored
    const file = root.querySelector<HTMLInputElement>('input[type="file"][name="wallpaper-file"]')!;
    expect(file.accept).toBe("image/*");
    expect(root.querySelector('[data-action="wallpaper-remove"]')).toBeNull();

    pick(root, "theme", "basic");
    expect(html().dataset.theme).toBe("basic");
    expect(localStorage.getItem("koinos-pq-wallet/theme")).toBe("basic");
    pick(root, "wallpaper", "dots");
    await new Promise((r) => setTimeout(r, 20));
    expect(wall("--wall-image")).toContain("data:image/svg+xml");
    expect(localStorage.getItem("koinos-pq-wallet/wallpaper")).toBe("dots");
    pick(root, "wallpaper", WALL_NONE);
    await new Promise((r) => setTimeout(r, 20));
    expect(wall("--wall-image")).toBe("");
    expect(localStorage.getItem("koinos-pq-wallet/wallpaper")).toBe("none");
    pick(root, "theme", "system");
    expect(html().dataset.theme).toBeUndefined();

    // Graffiti brings its paint when no wallpaper is chosen, and the picker shows it; one already chosen is left alone
    pick(root, "theme", "graffiti");
    await new Promise((r) => setTimeout(r, 20));
    expect(localStorage.getItem("koinos-pq-wallet/wallpaper")).toBe(GRAFFITI_WALLPAPER);
    expect(root.querySelector<HTMLSelectElement>('select[name="wallpaper"]')!.value).toBe(GRAFFITI_WALLPAPER);
    expect(html().dataset.wall).toBe("picture");
    pick(root, "wallpaper", "bitcoin");
    pick(root, "theme", "light");
    pick(root, "theme", "graffiti");
    await new Promise((r) => setTimeout(r, 20));
    expect(localStorage.getItem("koinos-pq-wallet/wallpaper")).toBe("bitcoin");
    expect(html().dataset.wall).toBe("motif");
  }, 60_000);
});

// Basic is more than colours: it changes what the screens show. Checked with a watched address, which
// gives the home screen an account without needing a node.
describe("the Basic skin's screens (jsdom)", () => {
  const WATCHED = "1LQYsdpGuA3nwU5G1jANCnMWs3yYWfHwkQ";
  const text = (root: HTMLElement) => root.textContent ?? "";
  const goHome = async (root: HTMLElement) => {
    click(root, "back-home");
    await settle();
  };
  /** the account picker on the home screen, when the wallet shows more than one account */
  const choose = async (root: HTMLElement, label: string) => {
    const sel = root.querySelector<HTMLSelectElement>('select[name="account"]');
    if (!sel) return; // one account only: it is the one shown
    sel.value = [...sel.options].find((o) => o.textContent!.includes(label))!.value;
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
  };

  it("home: name, short address that copies the whole one, mana as a bar, the actions; none of the readouts. The detailed look is as it was", async () => {
    const root = fresh();
    new App(root);
    click(root, "create");
    const words = [...root.querySelectorAll("ol.words li")].map((li) => li.textContent!.trim());
    click(root, "wrote-down");
    const labels = [...root.querySelectorAll<HTMLLabelElement>("form[data-form=confirm] label")].map((l) => Number(/Word number (\d+)/.exec(l.textContent!)![1]) - 1);
    await submit(root, "confirm", { w0: words[labels[0]!]!, w1: words[labels[1]!]!, w2: words[labels[2]!]! });
    await submit(root, "passphrase", { p1: MAIN, p2: MAIN });
    click(root, "settings");
    await submit(root, "watch", { address: WATCHED, label: "Cold" });
    await submit(root, "save", { passphrase: MAIN }); // a change to the wallet is saved with the passphrase
    await goHome(root);
    await choose(root, "Cold");

    // the detailed look (the default): every readout is there, and none of Basic's pieces
    expect(root.querySelector(".sec .hexstrip")).not.toBeNull();
    expect(text(root)).toContain("Signature");
    expect(root.querySelector(".addr")!.textContent!.replace(/\s/g, "")).toBe(WATCHED);
    expect(root.querySelector(".chip")).toBeNull();
    expect(root.querySelector("#home-mana-bar")).toBeNull();
    expect(root.querySelector("details.more")).toBeNull();
    expect(root.querySelector("#ticker-head")).not.toBeNull();

    click(root, "settings");
    pick(root, "theme", "basic");
    await goHome(root);
    expect(html().dataset.theme).toBe("basic");
    const chip = root.querySelector<HTMLElement>(".chip")!;
    expect(chip.textContent).toContain("1LQY…HwkQ");
    expect(chip.dataset.action).toBe("copy");
    expect(chip.dataset.copy).toBe(WATCHED); // a tap copies the whole address, not the short form
    expect(root.querySelector(".acct-head .name")!.textContent).toBe("Cold");
    expect(root.querySelector("#home-mana-bar")).not.toBeNull();
    expect(root.querySelector("#home-mana")!.textContent).toBe("…"); // no node answered: unknown, never a made-up 0%
    expect(text(root)).toContain("Mana pays for your transactions and refills by itself.");
    expect(text(root)).not.toContain("Signature");
    expect(text(root)).not.toContain("ML-DSA-44");
    expect(root.querySelector(".sec .hexstrip")).toBeNull();
    expect(root.querySelector(".card .addr")).toBeNull(); // the spelled-out address is not on the home card…
    expect(root.querySelector('details.more form[data-form="add-token"]')).not.toBeNull();
    expect(root.querySelector('details.more form[data-form="add-collection"]')).not.toBeNull();
    expect(root.querySelector('details.more input[name="hideZero"]')).not.toBeNull();
    expect(text(root)).toContain("No collectibles yet.");
    expect(text(root)).not.toContain("KCS-5");
    expect(root.querySelector('[data-action="receive"]')).not.toBeNull();

    // …it is on Receive, whole
    click(root, "receive");
    await settle();
    expect(root.querySelector(".addr.box")!.textContent!.replace(/\s/g, "")).toBe(WATCHED);

    // and back: the detailed look returns with nothing lost
    await goHome(root);
    click(root, "settings");
    pick(root, "theme", "light");
    await goHome(root);
    expect(text(root)).toContain("Signature");
    expect(root.querySelector(".chip")).toBeNull();
  }, 120_000);

  it("Burn for VHP: on the home card in the detailed look, under Settings in Basic. The tester's page is not in Basic's dapp list", async () => {
    const { NETWORKS } = await import("koinos-pq-core");
    const devnet = NETWORKS.devnet!;
    const saved = { pob: devnet.pob, vhp: devnet.vhp };
    Object.assign(devnet, { pob: NETWORKS.mainnet!.pob, vhp: NETWORKS.mainnet!.vhp }); // a network where burning exists
    try {
      const root = fresh();
      new App(root);
      click(root, "create");
      const words = [...root.querySelectorAll("ol.words li")].map((li) => li.textContent!.trim());
      click(root, "wrote-down");
      const labels = [...root.querySelectorAll<HTMLLabelElement>("form[data-form=confirm] label")].map((l) => Number(/Word number (\d+)/.exec(l.textContent!)![1]) - 1);
      await submit(root, "confirm", { w0: words[labels[0]!]!, w1: words[labels[1]!]!, w2: words[labels[2]!]! });
      await submit(root, "passphrase", { p1: MAIN, p2: MAIN });

      // the detailed look: the button is on the home card, Settings has no Mining section, the list has the test page
      expect(root.querySelector('.card [data-action="burn"]')).not.toBeNull();
      click(root, "tab-dapps");
      await settle();
      expect(text(root)).toContain("Test dapp");
      click(root, "settings");
      await settle();
      expect(root.querySelector('[data-action="burn"]')).toBeNull();
      expect(text(root)).not.toContain("Mining");

      // Basic: it moves to Settings, with a sentence saying what it is for and that it cannot be undone
      pick(root, "theme", "basic");
      expect(text(root)).toContain("Mining");
      expect(text(root)).toContain("to take part in producing blocks (mining). Burning cannot be undone.");
      expect(root.querySelector('[data-action="burn"]')).not.toBeNull();
      await goHome(root);
      expect(root.querySelector('[data-action="burn"]')).toBeNull();
      expect(root.querySelector('.card [data-action="send"]')).not.toBeNull();
      expect(root.querySelector('.card [data-action="receive"]')).not.toBeNull();
      click(root, "tab-dapps");
      await settle();
      expect(text(root)).not.toContain("Test dapp");
      expect(text(root)).toContain("KoinDX"); // the real dapps are all there
      expect(root.querySelector('form[data-form="dapp-open"]')).not.toBeNull(); // and any address can still be opened

      // the Settings button opens the same Burn screen, with its warning
      click(root, "settings");
      await settle();
      click(root, "burn");
      await settle();
      expect(root.querySelector('form[data-form="burn"]')).not.toBeNull();
      expect(text(root)).toContain("This cannot be undone.");
    } finally {
      Object.assign(devnet, saved);
    }
  }, 120_000);
});

describe("the Basic skin's wording, screen by screen (jsdom)", () => {
  // what only an engineer reads; the Advanced fold is left as it is (it is advanced by name) and so is not counted
  const JARGON = /ML-DSA|FIPS|secp256k1|KCS-\d|window\.kondor|\bRPC\b|\bhex\b|post-quantum check|public key|entry point|command-line|0x[0-9a-f]{6}/i;
  const shown = (root: HTMLElement) => {
    const copy = root.cloneNode(true) as HTMLElement;
    for (const d of copy.querySelectorAll("details.adv")) d.remove();
    return copy.textContent ?? "";
  };
  const clean = (root: HTMLElement, screen: string) => expect(JARGON.exec(shown(root))?.[0], `${screen}: ${JARGON.exec(shown(root))?.[0]}`).toBeUndefined();

  it("first run, activation, settings, backup and dapps say it in everyday words; the fold marked Advanced keeps the rest", async () => {
    const root = fresh({ theme: "basic" });
    new App(root);
    expect(shown(root)).toContain("protected by a new kind of key that quantum computers cannot break");
    clean(root, "welcome");

    click(root, "create");
    clean(root, "the 24 words");
    const words = [...root.querySelectorAll("ol.words li")].map((li) => li.textContent!.trim());
    click(root, "wrote-down");
    clean(root, "checking the note");
    const labels = [...root.querySelectorAll<HTMLLabelElement>("form[data-form=confirm] label")].map((l) => Number(/Word number (\d+)/.exec(l.textContent!)![1]) - 1);
    await submit(root, "confirm", { w0: words[labels[0]!]!, w1: words[labels[1]!]!, w2: words[labels[2]!]! });
    clean(root, "choosing a passphrase");
    await submit(root, "passphrase", { p1: MAIN, p2: MAIN });

    // home (on the devnet the wallet opens on its account straight away)
    expect(root.querySelector(".chip")).not.toBeNull();
    expect(root.querySelector("#ticker-head")!.textContent).toBe(""); // the network's name, no block number
    clean(root, "home");

    // the activation screen, from Settings: the address, what to send, and the one caution, all in plain words
    click(root, "settings");
    await settle();
    click(root, "setup");
    await settle();
    expect(shown(root)).toContain("Good to know: this address is the same on every Koinos network");
    expect(shown(root)).toContain("Do not keep funds at this address on a network where you have not activated it."); // the caution itself is kept
    expect(root.querySelector(".addr.box")).not.toBeNull(); // and the whole address, to send to
    clean(root, "activation");

    click(root, "setup-cancel");
    await settle();
    const net = root.querySelector<HTMLSelectElement>('select[name="network"]')!;
    expect(net.closest("label")!.querySelector("span")!.textContent).toBe("Network");
    expect([...net.options].map((o) => o.textContent)).toEqual(["Mainnet", "Testnet", "Devnet"]); // the devnet shows because this test runs on it
    expect(root.querySelector('details.adv form[data-form="wc-project"]')).not.toBeNull(); // the project id moved under Advanced
    expect(root.querySelectorAll('form[data-form="wc-project"]').length).toBe(1);
    expect(shown(root)).toContain("Your keys never leave this device.");
    expect(root.querySelector('[data-action="delete-wallet"]')).not.toBeNull();
    clean(root, "settings");

    // the backup shows the 24 words and not the same secret a second time in hex
    click(root, "export");
    await submit(root, "export", { passphrase: MAIN });
    expect(root.querySelectorAll("ol.words li").length).toBe(24);
    expect(root.querySelector("code.address")).toBeNull();
    clean(root, "backup");

    click(root, "settings");
    click(root, "tab-dapps");
    await settle();
    clean(root, "dapps");
  }, 120_000);

  it("on a public network Basic does not offer the developers' devnet; the detailed look lists all three as before", () => {
    expect(networkChoices(true, "mainnet")).toEqual([["mainnet", "Mainnet"], ["testnet", "Testnet"]]);
    expect(networkChoices(true, "testnet")).toEqual([["mainnet", "Mainnet"], ["testnet", "Testnet"]]);
    expect(networkChoices(true, "devnet")).toEqual([["mainnet", "Mainnet"], ["testnet", "Testnet"], ["devnet", "Devnet"]]); // never left on a network the picker does not list
    for (const current of ["mainnet", "testnet", "devnet"]) expect(networkChoices(false, current)).toEqual([["mainnet", "mainnet"], ["testnet", "testnet (Harbinger)"], ["devnet", "devnet"]]);
  });
});

describe("the style sheet", () => {
  // the tests run from the project folder (in jsdom, import.meta.url is a page address, not a file)
  const css = readFileSync("src/ui/tokens.css", "utf8").replace(/\r\n/g, "\n");
  it("lets the system's dark mode recolour only the system theme, so a skin keeps its own colours on a dark phone", () => {
    expect(css).toContain(":root:not([data-theme]) {");
    expect(css).not.toContain(':root:not([data-theme="light"])');
  });
  it("Basic hides the section numbers, the address bytes, the wordmark's hex and the head block number", () => {
    for (const sel of [".sec .n", ".hexstrip", ".mark .hex", "#ticker-head"]) expect(css, sel).toContain(`:root[data-theme="basic"] ${sel}`);
    expect(/:root\[data-theme="basic"\] \.sec \.n,[^{]*\{ display: none; \}/.test(css)).toBe(true);
  });
  it("has a palette for every skin the picker offers", () => {
    for (const t of ["dark", "basic", "graffiti"]) expect(css, t).toContain(`:root[data-theme="${t}"] {`);
  });
  it("paints the wallpaper under the app and leaves the body transparent so it shows", () => {
    const layer = /html::before \{[^}]*\}/.exec(css)![0];
    expect(layer).toContain("z-index: -1");
    expect(layer).toContain("pointer-events: none");
    expect(layer).toContain("var(--wall-image, none)");
    expect(/\nbody \{[^}]*\}/.exec(css)![0]).toContain("background: transparent");
    // a motif is a mask filled with the skin's colour; nothing recolours a picture
    const motif = /html\[data-wall="motif"\]::before \{[^}]*\}/.exec(css)![0];
    expect(motif).toContain("background: var(--wall-tint)");
    expect(motif).toContain("mask-image: var(--wall-image, none)");
    expect(css).not.toContain("mix-blend-mode");
  });
});
