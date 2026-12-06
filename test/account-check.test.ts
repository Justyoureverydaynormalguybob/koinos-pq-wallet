// @vitest-environment jsdom
// The home screen warns when the chain's own record of the account (bytecode hash and the three authority
// flags) is not what this wallet's activation leaves behind. Finding the account only asks the contract who
// it answers to, and an account never locked, or on another build, answers that the same way.
// The node is a small HTTP server in this process (see app-tokens.test.ts for why).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { createServer, type Server } from "node:http";

if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, "crypto", { value: webcrypto });
// one Uint8Array realm, as in a browser (see app-burn.test.ts)
globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
vi.mock("qrcode", () => ({ default: { toCanvas: async () => undefined } }));

const { App } = await import("../src/ui/app");
const core = await import("koinos-pq-core");
const { NETWORKS, PQWALLET_ENTRY, PQWALLET_WASM_SHA256, accountSound, bootstrapAddress, bytesToHex, concat, deriveKeys, fieldBytes, fieldString, fieldVarint, hexToBytes } = core;
const { accountCheck } = await import("../src/core/accounts");
const { utils } = await import("koilib");

const SEED = Uint8Array.from({ length: 32 }, (_, i) => (i * 11 + 5) & 0xff);
const KEYS = deriveKeys(SEED);
const ACCOUNT = bootstrapAddress(KEYS);
const OLD_BUILD = "8d09f0ddb53b1317c977c78e46f9ec153752b2e7501cb22813e804fec3cc77d2"; // koinos-pq dist before the 2026-10-17 review fixes
const b64 = (u: Uint8Array) => utils.encodeBase64url(u);
const infoResult = b64(concat([fieldString(1, "ML-DSA-44 (FIPS 204), pure mode"), fieldVarint(2, 1312), fieldVarint(3, 2420), fieldString(4, "koinos/pqwallet/1"), fieldVarint(5, 1)]));

/** What the node says the chain records for the account: a hash and three flags, "none", or "flake" (a gateway error page). */
type Record_ = { sha: string; call: boolean; tx: boolean; upload: boolean } | "none" | "flake";
let record: Record_ = "none";
let metaAsked = 0;
const metaResult = (r: Exclude<Record_, "none" | "flake">) =>
  b64(fieldBytes(1, concat([fieldBytes(1, concat([Uint8Array.of(0x12, 0x20), hexToBytes(r.sha)])), ...(r.call ? [fieldVarint(3, 1)] : []), ...(r.tx ? [fieldVarint(4, 1)] : []), ...(r.upload ? [fieldVarint(5, 1)] : [])])));

const FLAKE = Symbol("flake");
function answer(req: { method: string; params: Record<string, unknown> }): unknown {
  if (req.method === "chain.get_head_info") return { head_topology: { height: "100" } };
  // only the account itself holds anything: a funded next address would bring its own notice ("Account 2 holds ...")
  if (req.method === "chain.get_account_rc") return { rc: (req.params as { account: string }).account === ACCOUNT ? "500000000" : "0" };
  if (req.method === "chain.get_chain_id") return { chain_id: "EiAHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBw==" };
  if (req.method === "chain.invoke_system_call") {
    const { id, args } = req.params as { id: number; args: string };
    if (id !== 112 || utils.encodeBase58(utils.decodeBase64url(args).subarray(2)) !== ACCOUNT) return {};
    metaAsked++;
    if (record === "flake") return FLAKE;
    return record === "none" ? {} : { value: metaResult(record) };
  }
  if (req.method === "chain.read_contract") {
    const { contract_id, entry_point } = req.params as { contract_id: string; entry_point: number };
    const ours = contract_id === ACCOUNT;
    if (entry_point === PQWALLET_ENTRY.get_info) return { result: ours ? infoResult : "" };
    if (entry_point === PQWALLET_ENTRY.get_public_key) return { result: ours ? b64(fieldBytes(1, KEYS.publicKey)) : "" };
    if (entry_point === 0x5c721497) return { result: b64(fieldVarint(1, 500000000n)) };
    return { result: "" };
  }
  return {};
}
let server: Server;
let rpc = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r = JSON.parse(body) as { id: number; method: string; params: Record<string, unknown> };
      const result = answer(r);
      if (result === FLAKE) {
        res.statusCode = 502;
        res.setHeader("content-type", "text/html");
        res.end("<html><body>Bad gateway</body></html>");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: r.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  rpc = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
});
afterAll(() => server.close());
const chain = () => new core.Chain({ ...NETWORKS.devnet!, rpc: [rpc] });

const settle = async (root: HTMLElement) => {
  const deadline = Date.now() + 60_000;
  await new Promise((r) => setTimeout(r, 50));
  while (root.querySelector(".busy") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));
};
async function submit(root: HTMLElement, form: string, fields: Record<string, string>) {
  const f = root.querySelector<HTMLFormElement>(`form[data-form="${form}"]`);
  if (!f) throw new Error(`no form ${form}; screen shows: ${root.querySelector("h1")?.textContent}`);
  for (const [k, v] of Object.entries(fields)) f.querySelector<HTMLInputElement>(`[name="${k}"]`)!.value = v;
  f.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await settle(root);
}

/** Imports the wallet on the fake node and shows the account's home screen. Returns the warnings on it. */
async function homeWarnings(r: Record_): Promise<{ root: HTMLElement; warnings: string[] }> {
  record = r;
  metaAsked = 0;
  localStorage.clear();
  localStorage.setItem("koinos-pq-wallet/network", "devnet");
  localStorage.setItem("koinos-pq-wallet/devnet-rpc", rpc);
  document.body.innerHTML = `<div id="app"></div>`;
  const root = document.getElementById("app")!;
  new App(root);
  root.querySelector<HTMLElement>('[data-action="import"]')!.click();
  await submit(root, "import", { seed: bytesToHex(SEED) });
  await submit(root, "passphrase", { p1: "main kettle orbit plank", p2: "main kettle orbit plank" });
  const picker = () => root.querySelector<HTMLSelectElement>('select[name="account"]');
  const mine = () => [...(picker()?.options ?? [])].find((o) => /^Your account/.test(o.textContent!.trim()));
  for (let i = 0; i < 100 && !mine(); i++) await new Promise((x) => setTimeout(x, 100));
  // on a devnet the native address comes first: choose the contract account
  picker()!.value = mine()!.value;
  picker()!.dispatchEvent(new Event("change", { bubbles: true }));
  await settle(root);
  for (let i = 0; i < 50 && metaAsked === 0; i++) await new Promise((x) => setTimeout(x, 100));
  await new Promise((x) => setTimeout(x, 400));
  expect(root.textContent!.replace(/\s+/g, "")).toContain(ACCOUNT);
  return { root, warnings: [...root.querySelectorAll(".note.warn")].map((n) => n.textContent!.trim()) };
}
const lock = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-action="lock"]')?.click();

describe("the chain's record of an account, read through the node", () => {
  it("judges the hash and the three flags", async () => {
    record = { sha: PQWALLET_WASM_SHA256, call: true, tx: true, upload: true };
    expect(accountSound(await accountCheck(chain(), ACCOUNT))).toBe(true);
    record = { sha: PQWALLET_WASM_SHA256, call: true, tx: true, upload: false };
    expect(await accountCheck(chain(), ACCOUNT)).toMatchObject({ knownContract: true, locked: false });
    record = { sha: OLD_BUILD, call: true, tx: true, upload: true };
    expect(await accountCheck(chain(), ACCOUNT)).toMatchObject({ knownContract: false, locked: true });
    record = "none";
    expect(await accountCheck(chain(), ACCOUNT)).toMatchObject({ knownContract: false, locked: false, meta: null });
  });
});

describe("the home screen (jsdom, a fake node over HTTP)", () => {
  it("says nothing about an account on this contract with all three authorities", async () => {
    const { root, warnings } = await homeWarnings({ sha: PQWALLET_WASM_SHA256, call: true, tx: true, upload: true });
    expect(metaAsked).toBeGreaterThan(0);
    expect(warnings).toEqual([]);
    lock(root);
  }, 120_000);

  it("warns when the contract was never given the upload authority", async () => {
    const { root, warnings } = await homeWarnings({ sha: PQWALLET_WASM_SHA256, call: true, tx: true, upload: false });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^Not fully locked\./);
    expect(root.querySelector('[data-action="send"]')).not.toBeNull(); // the funds can still be moved out
    lock(root);
  }, 120_000);

  it("warns when the contract is another build, and says both when that one is not locked either", async () => {
    const a = await homeWarnings({ sha: OLD_BUILD, call: true, tx: true, upload: true });
    expect(a.warnings).toHaveLength(1);
    expect(a.warnings[0]).toMatch(/a contract this wallet does not know/);
    lock(a.root);
    const b = await homeWarnings({ sha: OLD_BUILD, call: true, tx: false, upload: false });
    expect(b.warnings).toHaveLength(2);
    lock(b.root);
  }, 120_000);

  it("shows no warning it cannot back up when the node gives no answer", async () => {
    const { root, warnings } = await homeWarnings("flake");
    expect(metaAsked).toBeGreaterThan(0);
    expect(warnings).toEqual([]);
    expect(root.querySelector('[data-action="send"]')).not.toBeNull();
    lock(root);
  }, 120_000);
});
