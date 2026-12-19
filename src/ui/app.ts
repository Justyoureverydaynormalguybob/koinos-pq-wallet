// The whole UI: a small state machine rendering HTML strings into #app, no framework. The markup comes
// from components.ts on the design system in tokens.css.
//
// Flow for a new user: create (24 words, check, passphrase) -> "Activate your account": one address
// to fund; once it holds enough, the wallet installs the post-quantum contract and registers the key
// by itself -> home. The account's address is derived from the seed, so importing the 24 words finds
// it again on any network with no extra input.
//
// Signed-in screens sit under a four-tab bar: Account, Activity, Dapps (native shells only, the
// extension plays that role on the web) and Settings. Onboarding and unlock are a linear flow without it.
import QRCode from "qrcode";
import {
  Chain, NETWORKS, formatKoin, isAddress, short, type HistoryItem, type Network, deriveKeys, mnemonicToSeed, newMnemonic, parseSeedInput,
  seedToMnemonic, bytesToHex, hexToBytes, wipe, type PqKeys, bootstrapAddress, UnconfirmedSendError, estimateSetupCosts, pqwalletInfo, setupPqwalletAccount,
  type AccountCheck, type SetupCosts, type SetupResult, type SetupStatus,
} from "koinos-pq-core";
import {
  decryptVault, deriveSlotKeyBytes, encryptVault, localVaultStore, MAX_ACCOUNTS, MIN_PASSPHRASE_LENGTH, needsRewrite, newFile, openVault, reencryptVault, SLOT_COUNT, toFile, withSlot,
  type AccountRecord, type VaultData, type VaultFile,
} from "../core/vault";
import { MAX_DERIVED_ACCOUNTS, accountCheck, accountKeys, accountName, canSign, detectAccounts, displayLabel, nextAccountKey, walletAccounts, wipeAccountKeys, type FoundAccount } from "../core/accounts";
import { nodeSaid } from "../core/approval";
import { AddressBook, addressBookNamespace, localBookStore, type Assessment } from "../core/addressbook";
import { SealedStore, fillerValue, lengthen, seal, storeKeyFrom } from "../core/sealed-store";
import { WcBridge, type WcSession, wipeWcStorage } from "./wc-bridge";
import { CLIPBOARD_WIPE_SECONDS, copyWithWipe } from "../core/clipboard";
import { CustomTokens, allTokens, customTokensNamespace, findToken, formatUnits, parseUnits, type Token } from "../core/tokens";
import {
  addressStrip, balance, button, card, check, esc, field, fmtAmount, fmtInt, header, hexStrip, input, linkButton, list, listRow, notice, section, shortAddr, stat, tabBar,
  ticker, tile, words, type Tab,
} from "./components";
import { isExtension, isNative } from "./platform";
import { AccountNames } from "../core/names";
import { CUSTOM_OPACITY, GRAFFITI_WALLPAPER, WALLPAPERS, WALL_CUSTOM, WALL_NONE, clearCustomWallpaper, customWallpaperUrl, hasCustomWallpaper, saveCustomWallpaper, wallpaperById } from "../core/wallpaper";
import { fmtDuration, fmtUsd, koinUsd, manaFullIn, usdValue } from "../core/price";
import { LANGUAGES, currentLanguage, initLanguage, isLang, setLanguage, t as tr } from "../i18n";
import { scanAddress, type Scanner } from "./scan";
import { biometricUnlock, biometricsEnabled, disableBiometrics, enableBiometrics, followPassphraseChange, localBlobStore, nativeBiometry, nativeKeyStore, type BioDeps } from "../core/biometrics";
import { SitePermissions, permissionsNamespace } from "../core/permissions";
import { dictionariesSettled, loadDictionaries, passphraseStrength, STRENGTH_LABELS } from "../core/passphrase";
import { Collections, NFT_ENTRY, collectionCandidates, collectionInfo, collectionsNamespace, encodeNftTransferArgs, loadMetadata, metadataOf, tokenUri, tokensOf, type Collection, type NftMetadata, type NftToken } from "../core/nfts";
import { DappHost, type PendingApproval } from "./dapp-host";
import { describePlan } from "./approval-view";
import { PqBrowser, type PqBrowserPlugin } from "../native/pq-browser";
import dappList from "../data/dapps.json";

type Screen =
  | "welcome" | "create" | "confirm" | "passphrase" | "import" | "unlock" | "home" | "send" | "send-confirm" | "sent" | "receive" | "history"
  | "dapps" | "settings" | "export" | "setup" | "save" | "contacts" | "duress-words" | "change-pass" | "bio-enable" | "nfts" | "nft" | "nft-send" | "burn";

/** Screens that live under the tab bar, and which tab they belong to. */
const TAB_OF: Partial<Record<Screen, string>> = {
  home: "account", send: "account", "send-confirm": "account", sent: "account", receive: "account", setup: "account", nfts: "account", nft: "account", "nft-send": "account", burn: "account",
  history: "activity",
  dapps: "dapps",
  settings: "settings", export: "settings", save: "settings", contacts: "settings", "change-pass": "settings", "bio-enable": "settings",
};

interface SetupState {
  /** the number of the account being activated (0: the wallet's first) */
  key: number;
  account: string;
  network: string;
  /** live-priced budgets, null until the node has answered */
  costs: SetupCosts | null;
  /** the contract is already on the address (an interrupted activation): only the registration is left */
  deployed: boolean;
  mana: bigint | null;
  status: SetupStatus | null;
  result: SetupResult | null;
  running: boolean;
  failed: string | null;
  timer: number | undefined;
}

interface Account extends AccountRecord {
  index: number;
  /** found from the seed on this network, not stored in the vault */
  derived?: boolean;
  /** the number of the key that signs for it (0, the wallet's own, when absent) */
  key?: number;
}

/** A change to the stored vault, applied only after the passphrase has been typed (and checked). */
interface PendingChange {
  title: string;
  detail: string;
  apply: (v: VaultData) => void;
}

/** A send waiting for the user to confirm the recipient (first-time or look-alike address). */
interface SendCheck {
  to: string;
  amount: string;
  token: Token;
  /** set when it is a collectible being sent (amount is then "1") */
  nft?: NftToken;
  assessment: Assessment;
}

interface NftState {
  /** per collection address: the tokens the current account holds (null: not loaded) */
  tokens: Record<string, NftToken[] | null>;
  /** per "collection:idHex": the token's metadata (null: none or not allowed) */
  meta: Record<string, NftMetadata | null | undefined>;
  collection: string | null;
  token: NftToken | null;
}
const emptyNft = (): NftState => ({ tokens: {}, meta: {}, collection: null, token: null });

type Theme = "system" | "light" | "dark" | "basic" | "graffiti";
const THEMES: Theme[] = ["system", "light", "dark", "basic", "graffiti"];
const asTheme = (x: string | null | undefined): Theme => (THEMES.includes(x as Theme) ? (x as Theme) : "system");

interface DappState {
  open: boolean;
  url: string;
  title: string;
  canGoBack: boolean;
  /** desktop layout requested for the page (a way out of phone layouts that cannot be used) */
  desktop: boolean;
  /** the page stays loaded but hidden while the Dapps list (WalletConnect, the curated sites) is shown */
  minimised: boolean;
  /** a page asked to pair through WalletConnect without a tap: the wallet asks before doing anything */
  wcOffer?: { uri: string; origin: string } | null;
  approval: PendingApproval | null;
}
const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};
const emptyDapp = (): DappState => ({ open: false, url: "", title: "", canGoBack: false, desktop: false, minimised: false, approval: null });

interface State {
  screen: Screen;
  /** the stored file (all slots); null when no wallet is saved in this browser */
  file: VaultFile | null;
  /** which slot the current passphrase opened */
  slot: number;
  vault: VaultData | null;
  book: AddressBook | null;
  /** tokens added by address on this wallet */
  tokens: CustomTokens | null;
  /** per listed token (by contract): base-unit balance, null when the read failed, missing when not read yet */
  balances: Record<string, bigint | null>;
  /** which network:account the balances belong to */
  balancesFor: string;
  hideZero: boolean;
  /** the token picked on the Send screen (contract address), "" for KOIN */
  sendToken: string;
  /** recipient pre-filled from the activity list ("send back"); cleared when the Send tab is opened normally */
  sendTo: string | null;
  /** sites allowed to see this wallet's accounts (in-app browser) */
  sites: SitePermissions | null;
  dapp: DappState;
  /** WalletConnect sessions of the open wallet (for the Dapps tab) */
  wcSessions: WcSession[];
  /** the last WalletConnect steps, newest last ("HH:MM text") */
  wcLog: string[];
  /** the key the side stores are sealed under (from the slot key); wiped on lock */
  storeKey: Uint8Array | null;
  /** NFT collections added by address on this wallet */
  collections: Collections | null;
  nft: NftState;
  keys: PqKeys | null;
  networkName: string;
  accountIndex: number;
  busy: string | null;
  error: string | null;
  notice: string | null;
  pendingMnemonic: string | null;
  pendingSeed: Uint8Array | null;
  pendingAccounts: AccountRecord[];
  confirmIdx: number[];
  balance: bigint | null;
  mana: bigint | null;
  head: string | null;
  history: HistoryItem[] | null;
  sent: { txId: string; bytes: number; rcUsed: string; block: string | null; waiting: boolean; amount: string; symbol: string; burned?: boolean } | null;
  exportWords: string | null;
  autolockMinutes: number;
  lockOnHide: boolean;
  clipboardWipe: boolean;
  /** Android: FLAG_SECURE all the time (off by default); the 24-words screens are always covered */
  blockCapture: boolean;
  theme: Theme;
  /** "none", a built-in wallpaper's id, or "custom" */
  wallpaper: string;
  /** 24 words of a decoy wallet being set up */
  pendingDecoy: string | null;
  sendCheck: SendCheck | null;
  setup: SetupState | null;
  /** a burn that was signed and sent but got no clear answer from the node: no new burn from that account until it is settled */
  unconfirmed: Record<string, { txId: string; amount: string; symbol: string; burned: boolean; at: number }>;
  /** per network: the activated account found from the seed (null: none; missing: not checked yet) */
  detected: Record<string, FoundAccount[]>;
  /** per network, per address: the chain's own record of the account, judged (missing: not asked yet, or no answer) */
  checks: Record<string, Record<string, AccountCheck>>;
  /** per network: the next account of these words when it holds funds but is not activated (null: it holds nothing; missing: not checked) */
  waiting: Record<string, { key: number; address: string; mana: bigint } | null>;
  waitingAt: Record<string, number>;
  /** the names the user gave the accounts (sealed side store of the open wallet) */
  names: AccountNames | null;
  /** the address of the account being renamed in Settings */
  renaming: string | null;
  /** dollars per KOIN by network, read from the chain; `at` is when (ms) */
  koinUsd: Record<string, { price: number | null; at: number }>;
  /** the accounts ticked on the sheet for the "see your accounts" request with this key */
  dappPick: { key: string; addresses: string[] } | null;
  change: PendingChange | null;
}

const PREF_NETWORK = "koinos-pq-wallet/network";
const PREF_DEVNET_RPC = "koinos-pq-wallet/devnet-rpc";
const PREF_AUTOLOCK = "koinos-pq-wallet/autolock-minutes";
const PREF_LOCK_ON_HIDE = "koinos-pq-wallet/lock-on-hide";
const PREF_CLIPBOARD_WIPE = "koinos-pq-wallet/clipboard-wipe";
const PREF_BLOCK_CAPTURE = "koinos-pq-wallet/block-capture";
const PREF_THEME = "koinos-pq-wallet/theme";
/** "none", a built-in's id, or "custom" (the picture itself is in IndexedDB, see core/wallpaper.ts) */
const PREF_WALLPAPER = "koinos-pq-wallet/wallpaper";
const PREF_HIDE_ZERO = "koinos-pq-wallet/hide-zero";
const PREF_WC_PROJECT = "koinos-pq-wallet/wc-project-id";
/** the Reown project id (a public identifier, not a secret): VITE_WC_PROJECT_ID at build time, else the project's own; Settings overrides it */
const WC_PROJECT_DEFAULT = ((import.meta.env?.VITE_WC_PROJECT_ID as string | undefined) || "d43868eb23db2fcc678234dc12a60eea").trim();
/** how long after the approval sheet appears before Approve accepts a tap (a tap meant for the page must not land on it) */
const APPROVE_DELAY_MS = 800;

// The per-wallet side stores (contacts, added tokens, allowed sites, collections) are kept per vault slot,
// sealed under that slot's key (src/core/sealed-store.ts), and every slot's entries exist from the first
// unlock on as filler of the same size, so local storage looks the same whether one wallet lives on the
// device or two, and says nothing about either. (Until 0.14 they were plain JSON keyed by a hash of the
// seed: readable by anyone with the storage, and a second key set was a tell that a duress wallet existed.)
type StoreKind = "book" | "tokens" | "sites" | "collections" | "names";
const STORE_KINDS: StoreKind[] = ["book", "tokens", "sites", "collections", "names"];
const emptyStore = (_kind: StoreKind) => fillerValue();
const storeKey = (kind: StoreKind, ns: string) => `koinos-pq-wallet/${kind}/${ns}`;
function ensureStored(key: string, empty: string) {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return;
    const have = ls.getItem(key);
    if (have === null) {
      ls.setItem(key, empty);
      return;
    }
    // a value from the 1 KiB padding (before 0.19): made the one size every entry has now, for every slot
    // alike (it takes no key), so the sizes say nothing about which slot holds a used wallet
    const sized = lengthen(have);
    if (sized !== have) ls.setItem(key, sized);
  } catch {
    /* a blocked store: nothing persists, the wallet still works */
  }
}
function moveStored(from: string, to: string) {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return;
    const v = ls.getItem(from);
    if (v === null) return;
    if (ls.getItem(to) === null) ls.setItem(to, v);
    ls.removeItem(from);
  } catch {
    /* as above */
  }
}
/** Deleting the wallet takes every slot's side stores with it; preferences (language, theme, node) stay. */
function clearWalletStores() {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return;
    const doomed: string[] = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k && /^koinos-pq-wallet\/(book|tokens|sites|collections|names)\//.test(k)) doomed.push(k);
    }
    for (const k of doomed) ls.removeItem(k);
  } catch {
    /* as above */
  }
}
/**
 * A user-facing reason to refuse a newly chosen passphrase, or null to accept it. Only ever called when
 * a passphrase is set (new wallet, duress wallet), never at unlock, so an existing weak passphrase still
 * opens its wallet. The length check is done by the caller first.
 */
function weakPassphraseError(passphrase: string): string | null {
  const s = passphraseStrength(passphrase);
  if (s.score >= 2) return null;
  return tr("That passphrase is too easy to guess ({rating}). {why}", { rating: tr(STRENGTH_LABELS[s.score]).toLowerCase(), why: strengthReason(s) });
}
/** Why a passphrase is rated as it is: what was recognised in it, when something was, then the advice. */
function strengthReason(s: ReturnType<typeof passphraseStrength>): string {
  const advice = tr(s.warning ?? "Add unrelated words.");
  if (!s.found?.length) return advice;
  return tr("It contains {what}, which is tried first.", { what: s.found.map((k) => tr(k)).join(", ") }) + " " + tr("Make it longer or less predictable.");
}
/** "Strength: Fair." and the reason when there is one, for the line under a passphrase being chosen. */
function strengthLine(passphrase: string): string {
  if (!passphrase) return "";
  const s = passphraseStrength(passphrase);
  return tr("Strength: {rating}.", { rating: tr(STRENGTH_LABELS[s.score]) }) + (s.warning ? " " + strengthReason(s) : "");
}
/**
 * What a burn always leaves behind, in base units (10 KOIN). Mana comes only from KOIN and every transaction
 * spends some: on mainnet the burn itself used 6.1 mana and a transfer afterwards 3.1 (2026-11-23; Harbinger
 * charged 0.78 for the burn). With less left the burn could not pay for itself, let alone a later transfer.
 */
const BURN_KEEP = 1_000_000_000n;
/**
 * What "Max" on Send leaves behind when the token is KOIN, in base units (4 KOIN): the transfer's own fee is
 * paid in mana, and sent KOIN takes its mana with it. A transfer from a pqwallet account used 3.1 to 3.2 mana
 * on mainnet (2026-11-23).
 */
const SEND_KEEP = 400_000_000n;
/** how long a KOIN price read from the chain is shown before it is read again */
/** How long "the next account holds nothing" is believed before its address is read again. */
const WAITING_RECHECK_MS = 60_000;
/** Two origins of the same site: the same host, or one a subdomain of the other ("koindx.com" and "app.koindx.com"). */
export function sameSite(a: string, b: string): boolean {
  try {
    const x = new URL(a).hostname.toLowerCase(), y = new URL(b).hostname.toLowerCase();
    return x === y || x.endsWith("." + y) || y.endsWith("." + x);
  } catch {
    return false;
  }
}
/** How long a banner message stays: long enough to read it (about 50 ms a character), 6 to 12 seconds, an error 3 s more. */
export function bannerMs(text: string, kind: "notice" | "error"): number {
  return Math.min(12_000, Math.max(6_000, 4_000 + 50 * text.length)) + (kind === "error" ? 3_000 : 0);
}
/** How long an unanswered send or burn blocks another one from the same account (a node drops a waiting transaction well before this). */
const UNCONFIRMED_HOLD_MS = 10 * 60_000;
const PRICE_TTL_MS = 5 * 60_000;
/** how long a hidden tab may stay unlocked */
const HIDDEN_LOCK_SECONDS = 60;
/** foreground poll of head, balance and mana (three ~400-byte reads); the activity list is re-read only when the balance moved */
const LIVE_POLL_MS = 10_000;

const pref = {
  get(k: string): string | null {
    try {
      return globalThis.localStorage?.getItem(k) ?? null;
    } catch {
      return null;
    }
  },
  set(k: string, v: string) {
    try {
      globalThis.localStorage?.setItem(k, v);
    } catch {
      /* ignore */
    }
  },
};

/** Light and dark follow the system unless Settings says otherwise; the choice is a data attribute tokens.css reads. */
export function applyTheme(theme: Theme) {
  const el = document.documentElement;
  if (theme === "system") delete el.dataset.theme;
  else el.dataset.theme = theme;
}

/**
 * The networks the Settings picker offers, as [value, label]. The detailed look lists all three as they are
 * named in the code. Basic offers the two public ones by name; the developers' devnet only shows while it is
 * the one in use, so nobody is left on a network the picker does not list.
 */
export function networkChoices(basic: boolean, current: string): Array<[string, string]> {
  const names = Object.keys(NETWORKS);
  if (!basic) return names.map((n) => [n, n === "testnet" ? "testnet (Harbinger)" : n]);
  return names.filter((n) => n !== "devnet" || current === "devnet").map((n) => [n, n.charAt(0).toUpperCase() + n.slice(1)]);
}

const WALL_PROPS = ["--wall-image", "--wall-opacity", "--wall-size", "--wall-repeat", "--wall-position"];
/**
 * The wallpaper is these custom properties and a data-wall attribute, which tokens.css reads on html::before.
 * `customUrl` is the blob: URL of the user's own picture when `id` is "custom". An unknown id, or "custom"
 * with no picture, shows nothing.
 */
export function applyWallpaper(id: string, customUrl: string | null = null) {
  const el = document.documentElement, st = el.style;
  const builtin = wallpaperById(id);
  const image = builtin ? builtin.css : id === WALL_CUSTOM && customUrl ? `url("${customUrl}")` : null;
  if (!image) {
    for (const p of WALL_PROPS) st.removeProperty(p);
    delete el.dataset.wall;
    return;
  }
  st.setProperty("--wall-image", image);
  st.setProperty("--wall-opacity", String(builtin ? builtin.opacity : CUSTOM_OPACITY));
  st.setProperty("--wall-size", builtin ? builtin.size : "cover");
  st.setProperty("--wall-repeat", builtin ? builtin.repeat : "no-repeat");
  st.setProperty("--wall-position", builtin ? builtin.position : "center");
  // a motif is painted in the skin's own colour; a picture (the graffiti art, the user's own) keeps its colours
  el.dataset.wall = builtin ? builtin.kind : "picture";
}

export interface AppOptions {
  /** live poll period in ms; 0 turns it off (tests) */
  livePollMs?: number;
  /** the camera scanner to use (tests pass a fake); the plugin by default */
  scanner?: Scanner;
  /** the keystore and biometric prompt (tests pass fakes); the plugins by default */
  bio?: Partial<BioDeps>;
  /** the dapp browser plugin (tests pass a fake) and the script it injects (the built inpage bundle by default) */
  browser?: PqBrowserPlugin;
  bridgeScript?: () => Promise<string>;
  /** whether to show what only a native shell has (the Dapps tab, the QR scan button); detected by default */
  native?: boolean;
  /** ms after the approval sheet appears before Approve takes a tap; tests pass 0 */
  approveDelayMs?: number;
}

export class App {
  private s: State;
  private root: HTMLElement;
  private lockTimer: number | undefined;
  private hideTimer: number | undefined;
  /** when the app was last used, and when it was hidden (0: it is not): the lock deadlines are worked out from these */
  private usedAt = 0;
  private hiddenAt = 0;
  private liveTimer: number | undefined;
  private noticeTimer: number | undefined;
  private liveBusy = false;
  private liveTicks = 0;
  /** "network:contract" already tried as a collection this session */
  private probed = new Set<string>();
  private readonly scanner: Scanner | undefined;
  private readonly native: boolean;
  private readonly bio: BioDeps;
  /** whether the device offers biometrics (checked once per unlock screen on native) */
  private bioAvailable: boolean | null = null;
  private bioChecking = false;
  private readonly browser: PqBrowserPlugin;
  private readonly bridgeScript: (() => Promise<string>) | undefined;
  private host: DappHost | null = null;
  private readonly wc = new WcBridge();
  /** a wc: link that arrived while locked, paired once the wallet opens */
  private pendingWcUri: string | null = null;
  private approveDelayMs: number;
  /** the approval the sheet currently shows and when it appeared */
  private sheetKey = "";
  private sheetShownAt = 0;
  /** what the window flag was last set to (null = never set) */
  private secureOn: boolean | null = null;
  /** the blob: URL of the user's own wallpaper while it is shown, and whether such a picture is stored */
  private wallUrl: string | null = null;
  private ownWall = false;

  constructor(root: HTMLElement, opts: AppOptions = {}) {
    this.root = root;
    this.approveDelayMs = opts.approveDelayMs ?? APPROVE_DELAY_MS;
    this.scanner = opts.scanner;
    this.native = opts.native ?? isNative();
    this.bio = { blobs: opts.bio?.blobs ?? localBlobStore, keys: opts.bio?.keys ?? nativeKeyStore, biometry: opts.bio?.biometry ?? nativeBiometry };
    this.browser = opts.browser ?? PqBrowser;
    this.bridgeScript = opts.bridgeScript;
    const stored = localVaultStore.load();
    const theme = asTheme(pref.get(PREF_THEME));
    const wall = pref.get(PREF_WALLPAPER) ?? WALL_NONE;
    this.s = {
      screen: stored ? "unlock" : "welcome",
      file: null,
      slot: 0,
      vault: null,
      book: null,
      tokens: null,
      balances: {},
      balancesFor: "",
      hideZero: pref.get(PREF_HIDE_ZERO) !== "0",
      sendToken: "",
      sendTo: null,
      sites: null,
      dapp: emptyDapp(),
      collections: null,
      nft: emptyNft(),
      keys: null,
      networkName: pref.get(PREF_NETWORK) ?? "testnet",
      accountIndex: 0,
      busy: null,
      error: null,
      notice: null,
      pendingMnemonic: null,
      pendingSeed: null,
      pendingAccounts: [],
      confirmIdx: [],
      balance: null,
      mana: null,
      head: null,
      history: null,
      sent: null,
      exportWords: null,
      autolockMinutes: Number(pref.get(PREF_AUTOLOCK) ?? 10) || 10,
      lockOnHide: pref.get(PREF_LOCK_ON_HIDE) !== "0",
      clipboardWipe: pref.get(PREF_CLIPBOARD_WIPE) !== "0",
      blockCapture: pref.get(PREF_BLOCK_CAPTURE) === "1",
      theme,
      wallpaper: wall === WALL_CUSTOM || wallpaperById(wall) ? wall : WALL_NONE,
      pendingDecoy: null,
      sendCheck: null,
      setup: null,
      wcSessions: [],
      wcLog: [],
      storeKey: null,
      unconfirmed: {},
      detected: {},
      checks: {},
      waiting: {},
      waitingAt: {},
      names: null,
      renaming: null,
      koinUsd: {},
      dappPick: null,
      change: null,
    };
    if (!NETWORKS[this.s.networkName]) this.s.networkName = "testnet";
    applyTheme(this.s.theme);
    void this.showWallpaper();
    initLanguage();
    if (this.native) {
      // the hardware back button on Android (no-op elsewhere); the plugin is loaded on demand
      void import("@capacitor/app").then(({ App: CapApp }) => {
        void CapApp.addListener("backButton", () => {
          void this.handleBack().then((r) => {
            if (r === "minimize") void CapApp.minimizeApp();
          });
        });
        // the app came back to the front: the same clock check as when the page becomes visible (not every
        // web view reports that after a long sleep)
        void CapApp.addListener("resume", () => {
          this.lockIfOverdue();
        });
        // a WalletConnect link from a dapp or a QR app: paired now, or right after the next unlock
        void CapApp.addListener("appUrlOpen", ({ url }) => {
          if (!/^wc:/i.test(url)) return;
          if (this.unlocked() && this.s.keys) void this.run("Connecting", () => this.pairWc(url));
          else this.pendingWcUri = url;
        });
      }).catch(() => undefined);
    }
    root.addEventListener("click", (e) => this.onClick(e));
    root.addEventListener("submit", (e) => this.onSubmit(e));
    root.addEventListener("change", (e) => this.onChange(e));
    // The app starts locked. Anything the WalletConnect client left behind (the app was killed while
    // unlocked, or a version before 0.18.3 kept sessions across locks) goes before anything can read it.
    void wipeWcStorage();
    root.addEventListener("input", (e) => this.onInput(e));
    for (const ev of ["pointerdown", "keydown"]) {
      document.addEventListener(ev, () => {
        if (!this.lockIfOverdue()) this.touch();
      }, { passive: true });
    }
    window.addEventListener("resize", () => this.placeDapp());
    // a tab that is hidden (another tab, minimised, screen off) locks after HIDDEN_LOCK_SECONDS
    const livePollMs = opts.livePollMs ?? LIVE_POLL_MS;
    if (livePollMs > 0) this.liveTimer = window.setInterval(() => void this.liveTick(), livePollMs);
    document.addEventListener("visibilitychange", () => {
      window.clearTimeout(this.hideTimer);
      if (document.visibilityState === "hidden") {
        if (!this.hiddenAt) this.hiddenAt = Date.now();
        if (this.s.lockOnHide && this.unlocked()) {
          this.hideTimer = window.setTimeout(() => {
            if (document.visibilityState === "hidden") this.lockIfOverdue();
          }, HIDDEN_LOCK_SECONDS * 1000);
        }
        return;
      }
      // Back in view. A phone suspends a hidden web view, and a suspended timer does not fire: the lock above
      // may never have run. So the deadlines are checked against the clock here, before anything is shown.
      const locked = this.lockIfOverdue();
      this.hiddenAt = 0;
      if (!locked && livePollMs > 0) void this.liveTick();
    });
    this.render();
  }
  private unlocked(): boolean {
    return !!(this.s.keys || this.s.pendingMnemonic || this.s.pendingSeed);
  }
  /** Addresses that belong to this wallet (for the recipient check). */
  private ownAddresses(): string[] {
    return this.accounts().map((a) => a.address);
  }

  // ---------- derived ----------
  /**
   * The Basic skin is more than colours: the screens leave out what only an engineer reads (block numbers,
   * address bytes, signature sizes, transaction ids) and say the rest in everyday words. Nothing is hidden
   * that a decision depends on: warnings, confirmations and the full address on Receive are the same.
   */
  private get basic(): boolean {
    return this.s.theme === "basic";
  }
  private get network(): Network {
    const n = NETWORKS[this.s.networkName]!;
    if (n.name === "devnet") {
      const rpc = pref.get(PREF_DEVNET_RPC);
      if (rpc) return { ...n, rpc: [rpc] };
    }
    return n;
  }
  private chain(): Chain {
    return new Chain(this.network);
  }
  /** Every account the wallet knows (index 0 is the native address of the key). */
  private accounts(): Account[] {
    const out: Account[] = [];
    if (this.s.keys) out.push({ index: 0, label: "Post-quantum address (native)", mode: "native", address: this.s.keys.address });
    for (const a of this.s.vault?.accounts ?? []) out.push({ index: out.length, ...a, label: displayLabel(a.label) });
    for (const f of this.s.detected[this.network.name] ?? []) {
      const have = out.find((a) => a.address === f.address);
      if (have) have.key = f.key;
      else out.push({ index: out.length, label: f.key === 0 ? accountName(0) : tr("Account {n}", { n: f.key + 1 }), mode: "pqwallet", address: f.address, derived: true, key: f.key });
    }
    // the user's own names win over the default ones
    for (const a of out) {
      const mine = this.s.names?.get(a.address);
      if (mine) a.label = mine;
    }
    return out;
  }
  /** What the user is offered: the native address only on the devnet, since today's nodes cannot spend from it. */
  private visibleAccounts(): Account[] {
    return this.accounts().filter((a) => a.mode !== "native" || this.network.name === "devnet");
  }
  private account(): Account | null {
    const vis = this.visibleAccounts();
    return vis.find((a) => a.index === this.s.accountIndex) ?? vis[0] ?? null;
  }
  /** The keys that sign for an account: the wallet's own for the first, a derived pair for each further one. */
  private keysFor(a: Account): PqKeys {
    if (!this.s.keys) throw new Error(tr("locked"));
    return accountKeys(this.s.keys, a.key ?? 0);
  }
  private unit(): string {
    return this.network.name === "testnet" ? "tKOIN" : "KOIN";
  }
  /** The curated tokens of this network plus the wallet's additions; KOIN first. */
  private tokenList(): Token[] {
    return allTokens(this.network.name, this.s.tokens);
  }
  private koinToken(): Token {
    return this.tokenList()[0]!;
  }
  private currentSendToken(): Token {
    return findToken(this.tokenList(), this.s.sendToken) ?? this.koinToken();
  }
  /** A token's balance for the current account: KOIN's comes with the main refresh, the rest from fillTokenBalances. */
  private tokenBalance(t: Token): bigint | null | undefined {
    return t.address === this.network.koin ? this.s.balance ?? undefined : this.s.balances[t.address];
  }
  private tokenAmount(t: Token): string {
    const v = this.tokenBalance(t);
    return v === undefined ? "…" : v === null ? "?" : fmtAmount(formatUnits(v, t.decimals));
  }

  // ---------- lifecycle ----------
  private touch() {
    // the 24 words on the create screens count as unlocked too
    if (!this.s.keys && !this.s.pendingMnemonic && !this.s.pendingSeed) return;
    this.usedAt = Date.now();
    window.clearTimeout(this.lockTimer);
    this.lockTimer = window.setTimeout(() => {
      if (this.s.setup?.running) return this.touch(); // never pull the key out from under an activation
      this.lock("Locked after inactivity.");
    }, this.s.autolockMinutes * 60_000);
  }
  /**
   * Locks when a lock deadline has passed by the clock, whether or not its timer fired: hidden for longer
   * than HIDDEN_LOCK_SECONDS (with that setting on), or unused for longer than the auto-lock time. The timers
   * are only the usual way there; a suspended web view does not run them, and then this is what locks, at
   * the first moment the app runs again. Returns true when it locked.
   */
  private lockIfOverdue(): boolean {
    if (!this.unlocked() || this.s.setup?.running) return false;
    const now = Date.now();
    if (this.s.lockOnHide && this.hiddenAt && now - this.hiddenAt >= HIDDEN_LOCK_SECONDS * 1000) {
      this.lock("Locked while the tab was hidden.");
      return true;
    }
    if (this.usedAt && now - this.usedAt >= this.s.autolockMinutes * 60_000) {
      this.lock("Locked after inactivity.");
      return true;
    }
    return false;
  }
  private lock(notice?: string) {
    this.wc.detach();
    void this.wc.endAll(); // sessions never outlive an unlocked wallet: nothing of them stays on the device
    if (this.s.keys) {
      wipeAccountKeys(this.s.keys);
      wipe(this.s.keys.secretKey, this.s.keys.seed);
    }
    if (this.s.storeKey) wipe(this.s.storeKey);
    this.s.storeKey = null;
    this.s.wcSessions = [];
    if (this.s.pendingSeed) wipe(this.s.pendingSeed);
    this.s.keys = null;
    this.s.vault = null;
    this.s.pendingSeed = null;
    this.s.pendingMnemonic = null;
    this.s.pendingAccounts = [];
    this.s.exportWords = null;
    this.s.balance = this.s.mana = null;
    this.s.history = null;
    this.s.sent = null;
    this.s.detected = {};
    this.s.checks = {};
    this.s.waiting = {};
    this.s.waitingAt = {};
    this.s.change = null;
    this.s.book = null;
    this.s.tokens = null;
    this.s.balances = {};
    this.s.balancesFor = "";
    this.s.sendToken = "";
    this.s.sendTo = null;
    this.s.sites = null;
    this.s.names = null;
    this.s.renaming = null;
    this.s.dappPick = null;
    this.s.collections = null;
    this.s.nft = emptyNft();
    if (this.host?.isOpen) void this.host.close();
    this.s.dapp = emptyDapp();
    this.s.file = null;
    this.s.pendingDecoy = null;
    this.s.sendCheck = null;
    this.endSetup();
    this.s.screen = localVaultStore.load() ? "unlock" : "welcome";
    this.s.notice = notice ?? null;
    if (notice) this.fadeNotice(notice, 6000);
    this.s.error = null;
    window.clearTimeout(this.lockTimer);
    window.clearTimeout(this.hideTimer);
    this.usedAt = 0;
    this.render();
  }
  /** Clears `text` from the notice line after `ms`, unless something else has replaced it by then. */
  /**
   * THE RULE: every message in the banner at the top (s.notice, s.error) goes away by itself after a few
   * seconds. Nothing has to ask for it; setting the message is enough. The time grows with the length of
   * the text, and an error stays a little longer than a notice. The element is taken out without drawing
   * the screen again, so a form being filled in is left alone. What must stay until the user acts (a
   * request to approve, an account waiting to be activated, "Try again") belongs in the screen, not here.
   */
  /**
   * Shows the chosen wallpaper. It is one choice for the whole app, not per wallet: a picture that changed
   * with the wallet would tell a decoy wallet from the real one. The user's own picture is read from
   * IndexedDB; if it is gone (site data cleared) the choice falls back to none.
   */
  private async showWallpaper() {
    const old = this.wallUrl;
    this.wallUrl = null;
    if (this.s.wallpaper === WALL_CUSTOM) {
      this.wallUrl = await customWallpaperUrl();
      this.ownWall = !!this.wallUrl;
      if (!this.wallUrl) {
        this.s.wallpaper = WALL_NONE;
        pref.set(PREF_WALLPAPER, WALL_NONE);
      }
    } else if (!this.ownWall) {
      this.ownWall = await hasCustomWallpaper();
    }
    applyWallpaper(this.s.wallpaper, this.wallUrl);
    if (old) URL.revokeObjectURL(old);
  }
  /** The user's own picture: shrunk and stored on this device (core/wallpaper.ts), then shown. */
  private async useOwnWallpaper(file: File) {
    try {
      if (file.size > 30 * 1024 * 1024) throw new Error(tr("That picture is too large. Choose one under 30 MB."));
      await saveCustomWallpaper(file);
      this.ownWall = true;
      this.s.wallpaper = WALL_CUSTOM;
      pref.set(PREF_WALLPAPER, WALL_CUSTOM);
      await this.showWallpaper();
      this.s.notice = tr("Wallpaper set. The picture stays on this device.");
    } catch (e) {
      this.s.error = tr("Could not use that picture: {why}", { why: (e as Error).message || String(e) });
    }
    this.render();
  }
  private async removeOwnWallpaper() {
    await clearCustomWallpaper();
    this.ownWall = false;
    if (this.s.wallpaper === WALL_CUSTOM) {
      this.s.wallpaper = WALL_NONE;
      pref.set(PREF_WALLPAPER, WALL_NONE);
    }
    await this.showWallpaper();
  }

  private bannerTimers: { notice?: { text: string; id: number }; error?: { text: string; id: number } } = {};
  private autoHideBanners() {
    for (const kind of ["notice", "error"] as const) {
      const text = this.s[kind];
      const running = this.bannerTimers[kind];
      if (running && running.text === text) continue; // already counting down for this message
      if (running) window.clearTimeout(running.id);
      this.bannerTimers[kind] = undefined;
      if (!text) continue;
      const ms = bannerMs(text, kind);
      const id = window.setTimeout(() => {
        this.bannerTimers[kind] = undefined;
        if (this.s[kind] !== text) return;
        this.s[kind] = null;
        this.root.querySelector<HTMLElement>(`[data-banner="${kind}"]`)?.remove();
      }, ms);
      this.bannerTimers[kind] = { text, id };
    }
  }
  private fadeNotice(text: string, ms: number) {
    window.clearTimeout(this.noticeTimer);
    this.noticeTimer = window.setTimeout(() => {
      if (this.s.notice !== text) return;
      this.s.notice = null;
      const el = this.root.querySelector<HTMLElement>('[data-banner="notice"]');
      if (el && !this.s.busy) el.remove();
      else this.render();
    }, ms);
  }
  private go(screen: Screen) {
    this.s.screen = screen;
    this.s.exportWords = null; // the recovery words never outlive the screen they were shown on
    if (screen !== "duress-words") this.s.pendingDecoy = null; // nor the duress wallet's
    this.s.error = null;
    this.s.notice = null;
    this.render();
  }
  private async run(label: string, fn: () => Promise<void>) {
    this.s.busy = label;
    this.s.error = null;
    this.render();
    try {
      await fn();
    } catch (e) {
      // a refusal by the chain arrives as the JSON of the node's answer: show what it said, not the JSON
      const said = nodeSaid(e);
      this.s.error = said.verdict ? tr("The chain refused it: {why}", { why: said.text }) : (e as Error).message || String(e);
    } finally {
      this.s.busy = null;
      this.render();
    }
  }
  private async refresh() {
    const chain = this.chain();
    const net = this.network.name;
    if (this.s.keys && this.s.detected[net] === undefined) {
      try {
        this.s.detected[net] = await detectAccounts(chain, this.s.keys);
      } catch {
        /* node unreachable: look again on the next refresh */
      }
    }
    await this.checkWaiting();
    const a = this.account();
    if (!a) {
      this.s.balance = this.s.mana = null;
      this.s.head = await chain.headHeight().catch(() => null);
      return;
    }
    const [balance, mana, head] = await Promise.allSettled([chain.balance(a.address), chain.mana(a.address), chain.headHeight()]);
    // the account or network changed while the reads were out: these figures belong to the old view
    if (this.network.name !== net || this.account()?.address !== a.address) return;
    this.s.mana = mana.status === "fulfilled" ? mana.value : null;
    this.s.head = head.status === "fulfilled" ? head.value : null;
    if (balance.status === "fulfilled") {
      this.s.balance = balance.value;
    } else {
      // A failed balance read must not take the whole screen down (seen on mainnet 2026-10-18: the public
      // nodes answered "user code cannot access system space" to every KOIN balance_of while mana still read).
      this.s.balance = null;
      this.s.notice = tr("Balance unavailable from this {net} node right now ({why}). Mana and head block are live.", { net: this.network.name, why: (balance.reason as Error).message?.slice(0, 120) ?? "error" });
    }
    if (mana.status === "rejected" && head.status === "rejected") throw new Error(tr("cannot reach the {net} node: {why}", { net: this.network.name, why: (head.reason as Error).message }));
    this.refreshPrice();
    void this.fillTokenBalances(a.address);
    void this.checkShown(a);
  }
  /** accounts whose record is being read right now, as "network:address" */
  private checking = new Set<string>();
  /** when a read last got no answer, so a node that never answers is asked once a minute, not at every tick */
  private checkFailedAt = new Map<string, number>();
  /**
   * Once per account, network and unlocked session: ask the chain for its own record of the account on
   * screen (bytecode hash and the three authority flags) and keep the verdict; the home screen warns when
   * the account is not what this wallet's activation leaves behind. A node that gives no answer is asked
   * again at the next refresh.
   */
  private async checkShown(a: Account) {
    if (a.mode !== "pqwallet" || !canSign(a)) return;
    const net = this.network.name;
    const key = `${net}:${a.address}`;
    if (this.s.checks[net]?.[a.address] || this.checking.has(key)) return;
    if (Date.now() - (this.checkFailedAt.get(key) ?? 0) < 60_000) return;
    this.checking.add(key);
    const keys = this.s.keys;
    try {
      const check = await accountCheck(this.chain(), a.address);
      if (!keys || this.s.keys !== keys || this.network.name !== net) return; // locked or switched meanwhile
      (this.s.checks[net] ??= {})[a.address] = check;
      if (this.checkNotice(a) && this.s.screen === "home" && !this.s.busy && this.account()?.address === a.address) this.render();
    } catch {
      this.checkFailedAt.set(key, Date.now()); // no answer: asked again later
    } finally {
      this.checking.delete(key);
    }
  }
  /**
   * balance_of on every listed token but KOIN, three at a time (the public nodes answer HTML to bursts),
   * patching the token rows in place as answers arrive; one render at the end applies "hide zero balances".
   */
  private async fillTokenBalances(address: string) {
    const key = `${this.network.name}:${address}`;
    if (this.s.balancesFor !== key) {
      this.s.balances = {};
      this.s.balancesFor = key;
    }
    const chain = this.chain();
    // not read yet, or refused last time (null): the public nodes turn bursts away, and a "?" must not stay for good
    const todo = this.tokenList().filter((t) => t.address !== this.network.koin && (this.s.balances[t.address] === undefined || this.s.balances[t.address] === null));
    if (!todo.length) return;
    const failed: Token[] = [];
    const worker = async () => {
      for (;;) {
        const t = todo.shift();
        if (!t) return;
        let v: bigint | null = null;
        try {
          v = await chain.tokenBalance(t.address, address);
        } catch {
          v = null;
        }
        await new Promise((r) => setTimeout(r, 120)); // api.koinos.io answers HTML to bursts
        if (this.s.balancesFor !== key) return;
        if (v === null) failed.push(t);
        this.s.balances[t.address] = v;
        const el = this.root.querySelector<HTMLElement>(`[data-token="${t.address}"] .amt`);
        if (el) el.textContent = this.tokenAmount(t);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    // second and third pass over what was refused: one at a time, with a pause, which the nodes do answer
    for (let pass = 0; pass < 2 && failed.length; pass++) {
      const again = failed.splice(0);
      for (const t of again) {
        await new Promise((r) => setTimeout(r, 400));
        if (this.s.balancesFor !== key) return;
        try {
          this.s.balances[t.address] = await chain.tokenBalance(t.address, address);
        } catch {
          failed.push(t);
          continue;
        }
        const el = this.root.querySelector<HTMLElement>(`[data-token="${t.address}"] .amt`);
        if (el) el.textContent = this.tokenAmount(t);
      }
    }
    if (this.s.balancesFor === key && this.s.screen === "home" && !this.s.busy) this.render();
  }
  /**
   * The live poll: head, balance and mana every LIVE_POLL_MS while the wallet is unlocked and on screen,
   * patched into the page in place (no re-render, so nothing being typed is lost). When the balance moved,
   * the activity list and the token rows are re-read too; those are the heavy calls, so only then.
   */
  /**
   * Funds sent to a further account whose activation never ran (the screen was left, the app was closed)
   * would sit at an address the wallet shows nowhere. Looks at the next account's address so the Account tab can say so.
   * "Nothing there" is looked at again after a minute: a transfer to it may still be on its way.
   */
  private async checkWaiting() {
    const net = this.network.name;
    const keys = this.s.keys;
    const found = this.s.detected[net];
    if (!keys || !found?.some((f) => f.key === 0) || this.s.setup) return;
    const have = this.s.waiting[net];
    if (have || (have === null && Date.now() - (this.s.waitingAt[net] ?? 0) < WAITING_RECHECK_MS)) return;
    const key = nextAccountKey(found);
    if (key >= MAX_DERIVED_ACCOUNTS) return;
    let address: string, mana: bigint;
    try {
      address = bootstrapAddress(accountKeys(keys, key));
      this.s.waitingAt[net] = Date.now();
      mana = await this.chain().mana(address);
    } catch {
      return; // locked meanwhile, or the node did not answer: look again later
    }
    if (!this.s.keys || this.network.name !== net || this.s.detected[net] !== found) return;
    this.s.waiting[net] = mana > 0n ? { key, address, mana } : null;
    if (mana > 0n && this.s.screen === "home" && !this.s.busy) this.render();
  }
  private async liveTick() {
    if (this.lockIfOverdue()) return;
    void this.checkWaiting();
    if (this.s.keys && this.account()) this.refreshPrice(); // does nothing while the price shown is fresh
    if (this.liveBusy || !this.s.keys || this.s.busy || this.s.setup?.running) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    this.liveBusy = true;
    try {
      const chain = this.chain();
      const net = this.network.name;
      // the accounts could not be looked for earlier (the node gave no answer): look again, quietly
      if (this.s.keys && this.s.detected[net] === undefined && !this.s.setup) {
        const keys = this.s.keys;
        const found = await detectAccounts(chain, keys).catch(() => undefined);
        if (found && this.s.keys === keys && this.network.name === net && this.s.detected[net] === undefined) {
          this.s.detected[net] = found;
          if (this.s.screen === "home" && !this.s.busy) this.render();
        }
      }
      const a = this.account();
      if (a) void this.checkShown(a);
      const before = this.s.balance;
      const none = () => Promise.reject(new Error("no account"));
      const [head, balance, mana] = await Promise.allSettled([chain.headHeight(), a ? chain.balance(a.address) : none(), a ? chain.mana(a.address) : none()]);
      // locked, or the network / account changed while the reads were out: the answers belong to the old view
      if (!this.s.keys || this.network.name !== net || this.account()?.address !== a?.address) return;
      if (head.status === "fulfilled") this.s.head = head.value;
      if (mana.status === "fulfilled") this.s.mana = mana.value;
      let moved = false;
      if (balance.status === "fulfilled") {
        moved = balance.value !== before;
        this.s.balance = balance.value;
      }
      this.patchLive();
      // every sixth tick (a minute): one-row read of the activity list, so a collectible or a token that
      // arrived without touching the KOIN balance is noticed too
      this.liveTicks++;
      if (!moved && a && this.s.history && this.liveTicks % 6 === 0) {
        try {
          const top = await chain.history(a.address, 1);
          if (top[0] && top[0].seq !== this.s.history[0]?.seq) moved = true;
        } catch {
          /* next time */
        }
        if (!this.s.keys || this.network.name !== net || this.account()?.address !== a.address) return;
      }
      if (moved && a) {
        this.s.balancesFor = ""; // token rows are stale too
        try {
          this.s.history = await chain.history(a.address);
        } catch {
          /* next tick */
        }
        if (this.s.keys && !this.s.busy && (this.s.screen === "home" || this.s.screen === "history") && !this.typing()) this.render();
        void this.fillTokenBalances(a.address);
        void this.discoverCollections();
      }
    } catch {
      /* quiet: the next tick tries again */
    } finally {
      this.liveBusy = false;
    }
  }
  /** Writes head, balance and mana into the elements already on screen. */
  private patchLive() {
    const s = this.s;
    const headEl = this.root.querySelector<HTMLElement>("#ticker-head");
    if (headEl && s.head !== null && !this.basic) headEl.textContent = `head ${fmtInt(s.head)}`; // Basic shows the network's name only
    const balEl = this.root.querySelector<HTMLElement>("#home-balance .bal .v");
    if (balEl && s.balance !== null) balEl.textContent = fmtAmount(formatKoin(s.balance));
    const manaEl = this.root.querySelector<HTMLElement>("#home-mana");
    if (manaEl && s.mana !== null) manaEl.textContent = this.basic ? this.manaPercent() : fmtAmount(formatKoin(s.mana, 2));
    const barEl = this.root.querySelector<HTMLElement>("#home-mana-bar"); // the Basic skin's bar
    if (barEl) barEl.style.width = `${this.manaPercentNumber()}%`;
    const fullEl = this.root.querySelector<HTMLElement>("#home-mana-full");
    if (fullEl) fullEl.textContent = this.basic ? this.manaNote() : this.manaFullLine();
    const usdEl = this.root.querySelector<HTMLElement>("#home-usd");
    if (usdEl) usdEl.textContent = this.usdLine();
  }
  /** "full in 2 d 4 h" under the mana figure while it is recharging; nothing once it is full or unknown. */
  private manaFullLine(): string {
    const ms = manaFullIn(this.s.balance, this.s.mana);
    if (ms === null || ms <= 0) return "";
    return tr("full in {time}", { time: fmtDuration(ms) });
  }
  /** "≈ $1.79 · $0.0191 per KOIN" under the balance, where the network has a price on chain. */
  private usdLine(): string {
    const price = this.s.koinUsd[this.network.name]?.price ?? null;
    if (price === null || this.s.balance === null) return "";
    return tr("≈ {value} · {price} per {unit}", { value: fmtUsd(usdValue(this.s.balance, price)), price: fmtUsd(price), unit: this.unit() });
  }
  /** Reads the KOIN price from the chain when the one shown is older than PRICE_TTL_MS; never holds anything up. */
  private refreshPrice() {
    const net = this.network.name;
    const have = this.s.koinUsd[net];
    if (have && Date.now() - have.at < PRICE_TTL_MS) return;
    this.s.koinUsd[net] = { price: have?.price ?? null, at: Date.now() };
    void koinUsd(this.chain()).then((price) => {
      // a read the node refused is tried again in twenty seconds, not after the full five minutes
      this.s.koinUsd[net] = { price: price ?? have?.price ?? null, at: price === null ? Date.now() - PRICE_TTL_MS + 20_000 : Date.now() };
      const el = this.root.querySelector<HTMLElement>("#home-usd");
      if (el && this.network.name === net) el.textContent = this.usdLine();
    });
  }
  /** an input has focus: a full re-render would throw away what is being typed */
  private typing(): boolean {
    const el = typeof document !== "undefined" ? document.activeElement : null;
    return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
  }
  /**
   * Collections found from the activity list: any contract that moved something to or from this
   * account and is not a listed token or collection is asked for this account's tokens; one that
   * answers with at least one is added to the Collectibles list (per wallet, per network).
   */
  private async discoverCollections() {
    const a = this.account();
    const h = this.s.history;
    if (!a || !h || !this.s.collections) return;
    const net = this.network.name;
    const chain = this.chain();
    const known = [...this.tokenList().map((t) => t.address), ...this.collectionList().map((c) => c.address)];
    let added = 0;
    for (const c of collectionCandidates(h, known)) {
      const k = `${net}:${c}`;
      if (this.probed.has(k)) continue;
      this.probed.add(k);
      try {
        const held = await tokensOf(chain, c, a.address);
        if (!held.length) continue;
        const info = await collectionInfo(chain, c);
        if (!this.s.keys || this.network.name !== net || !this.s.collections) return;
        this.s.collections.add(net, { address: c, ...info });
        this.s.nft.tokens[c] = held;
        added++;
      } catch {
        /* not a KCS-5 collection (or the node is unreachable): tried once, not again this session */
      }
    }
    if (added && !this.s.busy && this.s.screen === "home" && !this.typing()) this.render();
  }
  /** The activity list in the background after unlock, so the Activity tab opens at once and collections are found. */
  private async primeHistory() {
    const a = this.account();
    if (!a || this.s.history) return;
    const net = this.network.name;
    try {
      const h = await this.chain().history(a.address);
      if (!this.s.keys || this.network.name !== net || this.account()?.address !== a.address) return;
      this.s.history = h;
    } catch {
      return;
    }
    await this.discoverCollections();
  }
  /** Home, or straight to activation when this network has no account for the wallet yet. */
  private async enterHome() {
    this.s.screen = "home";
    await this.refresh();
    void this.primeHistory();
    if (!this.account() && this.network.name !== "devnet" && this.s.detected[this.network.name] !== undefined) this.startSetup();
  }
  /**
   * Saves the new wallet. `duressPass`: the user chose a duress wallet on the passphrase screen; it gets its
   * own fresh 24 words and goes into the other slot of the same file, written in the same step. This is the
   * only moment a duress wallet can be made: nothing an open wallet can do afterwards adds, replaces or
   * reveals one, so a decoy cannot be told from a main wallet by trying (see vault.ts).
   */
  private async finishSetup(passphrase: string, duressPass?: string) {
    const seed = this.s.pendingSeed;
    if (!seed) throw new Error(tr("nothing to save"));
    const createdAt = new Date().toISOString();
    const vault: VaultData = { version: 1, seedHex: bytesToHex(seed), accounts: this.s.pendingAccounts, createdAt };
    let duress: { data: VaultData; passphrase: string } | undefined, duressWords: string | null = null;
    if (duressPass) {
      duressWords = newMnemonic();
      const dseed = mnemonicToSeed(duressWords);
      duress = { data: { version: 1, seedHex: bytesToHex(dseed), accounts: [], createdAt }, passphrase: duressPass };
      wipe(dseed);
    }
    const { file, slot, key } = await newFile(vault, passphrase, undefined, duress);
    if (!localVaultStore.save(file)) throw new Error(tr("this browser blocks local storage; the wallet cannot be saved here"));
    this.s.file = file;
    this.s.slot = slot;
    this.s.vault = vault;
    this.startSession(seed, key);
    this.s.pendingSeed = null;
    this.s.pendingMnemonic = null;
    this.s.pendingAccounts = [];
    this.s.accountIndex = this.s.vault.accounts.length ? 1 : 0;
    this.s.notice = null;
    this.touch();
    if (duressWords) {
      // its 24 words, shown once, before anything else; "duress-done" goes on to the account
      this.s.pendingDecoy = duressWords;
      this.s.screen = "duress-words";
      return;
    }
    await this.enterHome();
  }
  /**
   * Keys and side stores for the wallet just opened (see STORE_KINDS). Older seed-keyed stores are moved
   * to the slot's keys once. The seed buffer is wiped unless the keys alias it (koinos-pq-core before
   * 2026-10-19 shared it; wiping then zeroed keys.seed and every wallet collided on one address).
   */
  private startSession(seed: Uint8Array, slotKey: Uint8Array) {
    this.s.keys = deriveKeys(seed);
    const ns = `slot${this.s.slot}`;
    const legacy: Record<StoreKind, string> = { book: addressBookNamespace(seed), tokens: customTokensNamespace(seed), sites: permissionsNamespace(seed), collections: collectionsNamespace(seed), names: "-" }; // names never had a seed-keyed store
    for (const kind of STORE_KINDS) moveStored(storeKey(kind, legacy[kind]), storeKey(kind, ns));
    for (let i = 0; i < SLOT_COUNT; i++) for (const kind of STORE_KINDS) ensureStored(storeKey(kind, `slot${i}`), emptyStore(kind));
    this.s.storeKey = storeKeyFrom(slotKey);
    wipe(slotKey);
    const sealed = new SealedStore(this.s.storeKey, localBookStore);
    this.s.book = new AddressBook(ns, sealed);
    this.s.tokens = new CustomTokens(ns, sealed);
    this.s.sites = new SitePermissions(ns, sealed);
    this.s.names = new AccountNames(ns, sealed);
    this.s.collections = new Collections(ns, sealed);
    if (this.s.keys.seed !== seed) wipe(seed);
    this.wc.attach(this.dappHost(), {
      projectId: () => this.wcProjectId(),
      network: () => this.network,
      keys: () => this.s.keys,
      accounts: () => this.s.vault?.accounts ?? [],
      signingAddresses: async () => {
        const keys = this.s.keys;
        if (!keys) return [];
        const detected = await detectAccounts(this.chain(), keys).catch(() => [] as FoundAccount[]);
        return walletAccounts(keys, this.s.vault?.accounts ?? [], this.network.name, detected).map((a) => a.address);
      },
      onSessionsChanged: () => {
        void this.wc.sessions().then((list) => {
          this.s.wcSessions = list;
          if (this.s.screen === "dapps") this.render();
        });
      },
      notify: (text) => {
        this.s.notice = text;
        this.render();
      },
      log: (text) => this.wcLog(text),
    });
    void this.wc.resume();
    if (this.pendingWcUri) {
      const uri = this.pendingWcUri;
      this.pendingWcUri = null;
      void this.run("Connecting", () => this.pairWc(uri));
    }
  }
  private wcLog(text: string) {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, "0"), mm = String(d.getMinutes()).padStart(2, "0"), ss = String(d.getSeconds()).padStart(2, "0");
    this.s.wcLog = [...this.s.wcLog.slice(-11), `${hh}:${mm}:${ss} ${text}`];
    if (this.s.screen === "dapps" && !this.s.busy && !this.typing()) this.render();
  }
  private wcProjectId(): string {
    return (pref.get(PREF_WC_PROJECT) ?? "").trim() || WC_PROJECT_DEFAULT;
  }
  /** Pairs with a dapp from a wc: URI; the proposal then arrives on the approval sheet. */
  private async pairWc(uri: string, startedBy?: string) {
    if (!this.wcProjectId()) throw new Error(tr("WalletConnect needs a project id first: Settings › WalletConnect."));
    this.s.notice = null;
    await this.wc.pair(uri, startedBy || undefined);
    this.s.screen = "dapps";
    // The dapp's proposal can arrive before pair() returns: a sheet already up, or a refusal already shown,
    // says more than this line, which is only for the short wait and goes away by itself.
    if (!this.s.dapp.approval && !this.s.notice) {
      const text = tr("Connected to the relay. The dapp's request appears here in a moment.");
      this.s.notice = text;
      this.fadeNotice(text, 5000);
    }
  }
  /** The passphrase must open the slot this session was unlocked from; anything else is "wrong". */
  private async reopenCurrent(passphrase: string): Promise<VaultData> {
    if (!this.s.file) throw new Error(tr("no wallet"));
    return decryptVault(this.s.file.slots[this.s.slot]!, passphrase);
  }
  private async saveChange(passphrase: string) {
    const change = this.s.change;
    if (!change || !this.s.file) throw new Error(tr("nothing to save"));
    const vault = await this.reopenCurrent(passphrase); // also checks the passphrase
    change.apply(vault);
    // The slot keeps its salt, so its key stays the same: the side stores (sealed under a key made from it)
    // and the biometric wrap go on working. A fresh salt here used to empty the contacts, tokens, allowed
    // sites and names at the next unlock.
    const file = withSlot(this.s.file, this.s.slot, await reencryptVault(this.s.file.slots[this.s.slot]!, vault, passphrase));
    if (!localVaultStore.save(file)) throw new Error(tr("could not write to local storage"));
    this.s.file = file;
    this.s.vault = vault;
    this.s.change = null;
    this.s.screen = "settings";
    this.s.notice = tr("Saved.");
  }
  /**
   * A new passphrase for the open wallet. The slot gets a fresh salt, so its key changes, and everything
   * made from that key follows in the same step: the side stores are read under the old key and sealed
   * under the new one, and the biometric wrap (if it is this wallet's) is renewed. The vault and the five
   * stores are written one after another with nothing in between, then the wallet locks, so the next thing
   * the user does is open it with the new passphrase.
   *
   * The new passphrase may not open anything on this device already (the same message whichever wallet is
   * open, as when a duress passphrase is chosen).
   */
  private async changePassphrase(current: string, next: string) {
    const file = this.s.file, oldStoreKey = this.s.storeKey;
    if (!file || !oldStoreKey) throw new Error(tr("no wallet"));
    const vault = await this.reopenCurrent(current); // also checks the current passphrase
    let taken = false;
    try {
      await openVault(file, next);
      taken = true;
    } catch {
      /* good: the new passphrase opens nothing yet */
    }
    if (taken) throw new Error(tr("The new passphrase must be different from any passphrase this wallet already uses."));
    const enc = await encryptVault(vault, next);
    const slotKey = await deriveSlotKeyBytes(enc, next);
    const newStoreKey = storeKeyFrom(slotKey);
    wipe(slotKey);
    const ns = `slot${this.s.slot}`;
    const old = new SealedStore(oldStoreKey, localBookStore);
    const resealed = STORE_KINDS.map((kind) => {
      const key = storeKey(kind, ns);
      const text = old.get(key); // null: never written by this wallet (filler)
      return [key, text === null ? emptyStore(kind) : seal(newStoreKey, text)] as const;
    });
    wipe(newStoreKey);
    const nextFile = withSlot(file, this.s.slot, enc);
    if (!localVaultStore.save(nextFile)) throw new Error(tr("could not write to local storage"));
    for (const [key, value] of resealed) localBookStore.set(key, value);
    await followPassphraseChange(file, nextFile, this.s.slot, current, next, this.bio).catch(() => undefined);
    this.lock("Passphrase changed. Unlock with the new one.");
  }

  // ---------- account activation (the pqwallet contract on the seed's own address) ----------
  /** Starts activating account number `key` on the current network: 0 is the wallet's first account, n a further one from the same words. */
  private startSetup(key = 0) {
    if (!this.s.keys) return;
    this.endSetup();
    const account = bootstrapAddress(accountKeys(this.s.keys, key));
    const st0: SetupState = { key, account, network: this.network.name, costs: null, deployed: false, mana: null, status: null, result: null, running: false, failed: null, timer: undefined };
    this.s.setup = st0;
    // price the two transactions from the live resource market; nothing runs until that is known
    void Promise.all([estimateSetupCosts(this.chain()), pqwalletInfo(this.chain(), account)])
      .then(([costs, info]) => {
        if (this.s.setup !== st0) return;
        st0.costs = costs;
        st0.deployed = info.deployed;
        if (this.s.screen === "setup" && !st0.running) this.render(); // the amount to send is known now
        void poll();
      })
      .catch((e) => {
        if (this.s.setup !== st0) return;
        this.s.error = tr("Could not price the activation from the {net} node: {why}", { net: this.network.name, why: (e as Error).message });
        if (this.s.screen === "setup") this.render();
      });
    const poll = async () => {
      const st = this.s.setup;
      if (!st || st.running || st.result) return;
      try {
        st.mana = await this.chain().mana(st.account);
      } catch {
        st.mana = null;
      }
      if (this.s.setup !== st || st.running || st.result) return;
      const need = this.needed(st);
      const funded = need !== null && st.mana !== null && st.mana >= need;
      if (funded && !st.failed && this.s.keys) {
        void this.run("Activating your account", () => this.runSetup());
        return;
      }
      if (this.s.screen !== "setup") return;
      const manaEl = this.root.querySelector<HTMLElement>("#setup-mana");
      if (manaEl && need !== null) {
        manaEl.className = funded ? "note ok" : "mute";
        manaEl.textContent = this.manaLine(st.mana, need);
      } else {
        this.render();
      }
    };
    void poll();
    st0.timer = window.setInterval(() => void poll(), 6000);
    this.go("setup");
  }
  private needed(st: SetupState): bigint | null {
    if (!st.costs) return null;
    return st.deployed ? st.costs.registerRc : st.costs.requiredMana;
  }
  private manaLine(mana: bigint | null, required: bigint): string {
    const need = formatKoin(required, 2);
    if (this.basic) {
      // an address that was never activated has spent nothing, so its mana is what it holds
      if (mana === null) return tr("Checking what the account holds…");
      return mana >= required ? tr("The account has enough. Activating…") : tr("The account has {mana} of the {need} {unit} it needs.", { mana: formatKoin(mana, 2), need, unit: this.unit() });
    }
    if (mana === null) return tr("Mana now: checking… (needs {need})", { need });
    return tr("Mana now: {mana} {state}", { mana: formatKoin(mana, 2), state: mana >= required ? tr("(enough, activating)") : tr("(needs {need})", { need }) });
  }
  private endSetup() {
    if (this.s.setup?.timer) window.clearInterval(this.s.setup.timer);
    if (this.s.setup) {
      // what the next account holds may have changed while this screen was open: look again
      delete this.s.waiting[this.s.setup.network];
      delete this.s.waitingAt[this.s.setup.network];
    }
    this.s.setup = null;
  }
  /** Leaving the activation screen by a tab stops its polling, unless the activation itself is running. */
  private leaveSetup() {
    if (this.s.setup && !this.s.setup.running) this.endSetup();
  }
  private async runSetup() {
    const st = this.s.setup;
    if (!st || !this.s.keys) throw new Error(tr("locked"));
    if (st.running || st.result) return;
    st.running = true;
    st.failed = null;
    this.s.screen = "setup";
    const net = st.network;
    try {
      const result = await setupPqwalletAccount(this.chain(), accountKeys(this.s.keys, st.key), (status) => {
        st.status = status;
        if (this.s.setup === st) this.render();
      });
      st.result = result;
      const known = this.s.detected[net] ?? [];
      if (!known.some((f) => f.address === result.account)) this.s.detected[net] = [...known, { address: result.account, key: st.key }];
      delete this.s.checks[net]?.[result.account]; // read again now that the activation is mined
      this.s.accountIndex = this.accounts().find((a) => a.address === result.account)?.index ?? 0;
    } catch (e) {
      st.failed = (e as Error).message || String(e);
      throw e;
    } finally {
      st.running = false;
    }
  }

  /** Signs and submits a token transfer (KOIN or any listed KCS-4 token) from the current account, then remembers the recipient. */
  private async doSend(to: string, amount: string, name = "", token: Token = this.koinToken()) {
    const a = this.account();
    if (!a || !this.s.keys || !canSign(a)) throw new Error(tr("locked"));
    const valueBase = parseUnits(amount, token.decimals);
    const chain = this.chain();
    const contract = token.address === this.network.koin ? undefined : token.address;
    let rcLimit: bigint | undefined;
    if (!contract) {
      // Sent KOIN takes its mana with it and the fee is paid from what is left, so the fee ceiling must fit
      // in what is left too (it matters when most of the account is sent, as with "Max").
      const avail = await chain.mana(a.address);
      if (valueBase >= avail) throw new Error(tr("Only {unit} that still has its mana can be sent, and some has to stay to pay for the transaction. Mana now: {mana}.", { unit: this.unit(), mana: formatKoin(avail, 2) }));
      const left = avail - valueBase, cap = 1_000_000_000n, half = avail / 2n;
      rcLimit = [left, cap, half].reduce((x, y) => (y < x ? y : x));
    }
    if (await this.settleEarlier(a, chain)) return;
    const res = await this.held(a, { amount, symbol: token.symbol, burned: false }, () => chain.sendKoin({ from: a.address, to, valueBase, keys: this.keysFor(a), mode: a.mode as "native" | "pqwallet", contract, rcLimit }));
    this.s.book?.recordSend(to, name);
    this.s.sendCheck = null;
    if (contract) delete this.s.balances[contract]; // read again on the next refresh
    this.s.sent = { txId: res.txId, bytes: res.entryBytes, rcUsed: String(res.receipt.rc_used ?? "?"), block: null, waiting: this.network.autoBlocks, amount, symbol: token.symbol };
    this.s.screen = "sent";
    this.render();
    if (this.network.autoBlocks) {
      try {
        const block = await chain.waitMined(res.txId);
        this.s.sent = { ...this.s.sent, block, waiting: false };
      } catch (err) {
        this.s.sent = { ...this.s.sent, waiting: false };
        this.s.error = tr("Sent, but still waiting for a block: {why}", { why: (err as Error).message });
      }
      await this.refresh();
    }
  }
  /**
   * THE HOLD. A send, a collectible send or a burn that the node gave no clear answer to may still go
   * through, so nothing else that moves value is signed from that account until it is known what became of
   * it: signing "the same thing again" is how a payment goes out twice. The earlier transaction is looked
   * up by id. In a block: it is shown, and nothing new is signed (returns true). Not in a block: the hold
   * stays for UNCONFIRMED_HOLD_MS, by which time a node has dropped a waiting transaction. If the node
   * cannot be asked, the hold stays however long it has been ("the node could not say" is not "it is not
   * there").
   */
  private async settleEarlier(a: Account, chain: Chain): Promise<boolean> {
    const key = `${this.network.name}:${a.address}`;
    const earlier = this.s.unconfirmed[key];
    if (!earlier) return false;
    const status = await chain.txStatus(earlier.txId);
    const what = { amount: earlier.amount, unit: earlier.symbol };
    if (status === "landed") {
      // it went through after all: show that one, and sign nothing new
      delete this.s.unconfirmed[key];
      this.s.balances = {};
      this.s.sendCheck = null;
      this.s.sent = { txId: earlier.txId, bytes: 0, rcUsed: "?", block: null, waiting: false, amount: earlier.amount, symbol: earlier.symbol, burned: earlier.burned };
      this.s.screen = "sent";
      this.s.notice = earlier.burned ? tr("Your earlier burn of {amount} {unit} went through. Nothing new was sent.", what) : tr("Your earlier payment of {amount} {unit} went through. Nothing new was sent.", what);
      await this.refresh();
      return true;
    }
    if (status === "unknown" || Date.now() - earlier.at < UNCONFIRMED_HOLD_MS) {
      throw new Error(
        earlier.burned
          ? tr("An earlier burn of {amount} {unit} got no clear answer from the node and may still go through. Wait a few minutes and look at Activity before burning again.", what)
          : tr("An earlier payment of {amount} {unit} got no clear answer from the node and may still go through. Wait a few minutes and look at Activity before sending anything else from this account.", what),
      );
    }
    delete this.s.unconfirmed[key]; // the node says it is in no block, long past the time one keeps a waiting transaction
    return false;
  }
  /** Runs a send; when the node gives no clear answer, the hold above is set and the user is told not to repeat it. */
  private async held<T>(a: Account, what: { amount: string; symbol: string; burned: boolean }, send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (e) {
      if (e instanceof UnconfirmedSendError) {
        this.s.unconfirmed[`${this.network.name}:${a.address}`] = { txId: e.txId, ...what, at: Date.now() };
        throw new Error(
          what.burned
            ? tr("The node gave no clear answer, so this burn may or may not go through. Do not burn again yet: look at Activity in a few minutes.")
            : tr("The node gave no clear answer, so this payment may or may not go through. Do not send it again yet: look at Activity in a few minutes."),
        );
      }
      throw e;
    }
  }
  /** The most the account can burn now: KOIN that still has its mana, less what always stays behind (BURN_KEEP). */
  private burnable(balance: bigint | null, mana: bigint | null): bigint | null {
    if (balance === null || mana === null) return null;
    const free = (balance < mana ? balance : mana) - BURN_KEEP;
    return free > 0n ? free : 0n;
  }
  /**
   * Burns KOIN from the current account for the same amount of VHP in the same account (the chain's
   * proof-of-burn contract; Chain.burnKoin explains how a pqwallet account lets PoB act for it for that one
   * transaction only). The limit is checked against a fresh balance and mana, not what the screen last showed.
   */
  private async doBurn(amount: string) {
    const a = this.account();
    if (!a || !this.s.keys || !canSign(a)) throw new Error(tr("locked"));
    const valueBase = parseUnits(amount, this.koinToken().decimals);
    const chain = this.chain();
    // A burn cannot be undone, so one that may already be on its way is never followed by another.
    if (await this.settleEarlier(a, chain)) return;
    const [balance, mana] = await Promise.all([chain.balance(a.address), chain.mana(a.address)]);
    const most = this.burnable(balance, mana) ?? 0n;
    if (valueBase > most) throw new Error(tr("The most this account can burn right now is {most} {unit}.", { most: formatKoin(most), unit: this.unit() }));
    const res = await this.held(a, { amount, symbol: this.unit(), burned: true }, () => chain.burnKoin({ from: a.address, valueBase, keys: this.keysFor(a), mode: a.mode as "native" | "pqwallet" }));
    if (this.network.vhp) delete this.s.balances[this.network.vhp]; // read again on the next refresh
    this.s.sent = { txId: res.txId, bytes: res.entryBytes, rcUsed: String(res.receipt.rc_used ?? "?"), block: null, waiting: this.network.autoBlocks, amount, symbol: this.unit(), burned: true };
    this.s.screen = "sent";
    this.render();
    if (this.network.autoBlocks) {
      try {
        const block = await chain.waitMined(res.txId);
        this.s.sent = { ...this.s.sent, block, waiting: false };
      } catch (err) {
        this.s.sent = { ...this.s.sent, waiting: false };
        this.s.error = tr("Sent, but still waiting for a block: {why}", { why: (err as Error).message });
      }
      await this.refresh();
    }
  }
  /** Opens whatever slot the device key unwraps, after the OS prompt; any failure falls back to the passphrase field. */
  private async unlockWithBiometrics() {
    const stored = localVaultStore.load();
    if (!stored) throw new Error(tr("no wallet on this device"));
    const file = await toFile(stored);
    const opened = await biometricUnlock(file, this.bio);
    if (!opened) throw new Error(tr("Biometrics are not set up for this wallet."));
    this.s.file = file;
    this.s.slot = opened.slot;
    this.s.vault = opened.data;
    const seed = hexToBytes(opened.data.seedHex);
          this.startSession(seed, opened.key);
    this.s.accountIndex = opened.data.accounts.length ? 1 : 0;
    this.touch();
    await this.enterHome();
  }
  /** The in-app browser's host, made on first use; its callbacks drive the Dapps screen and the approval sheet. */
  private dappHost(): DappHost {
    if (this.host) return this.host;
    this.host = new DappHost(
      this.browser,
      {
        onNavigation: (e) => {
          this.s.dapp.url = e.url;
          this.s.dapp.title = e.title;
          this.s.dapp.canGoBack = e.canGoBack;
          const bar = this.root.querySelector<HTMLInputElement>('form[data-form="dapp-go"] input[name="url"]');
          if (bar && document.activeElement !== bar) bar.value = e.url;
        },
        onClosed: () => {
          // the site's own data was cleared on the way out, so a WalletConnect session it started is dead on its side: end ours too
          try {
            if (this.s.dapp.url) void this.wc.endStartedBy(new URL(this.s.dapp.url).origin).catch(() => undefined);
          } catch {
            /* no address to go by */
          }
          this.s.dapp = emptyDapp();
          if (this.s.screen === "dapps") this.render();
        },
        onApproval: (p) => {
          if (p && !this.s.keys) {
            void this.host?.decide(p.key, false); // locked meanwhile: nothing is shown or signed
            return;
          }
          if (p && p.key !== this.sheetKey) {
            this.sheetKey = p.key;
            this.sheetShownAt = Date.now();
            window.setTimeout(() => {
              if (this.s.dapp.approval?.key === p.key) this.render(); // Approve becomes live
            }, this.approveDelayMs + 30);
          }
          this.s.dapp.approval = p;
          if (p && this.s.screen !== "dapps") this.s.screen = "dapps";
          this.render();
        },
        onWcLink: (uri, from) => {
          // the page offered WalletConnect and its button led to the pairing link: same path as a scanned code
          if (!this.s.keys || this.s.busy) return;
          // only for the page the user is looking at: a page put aside must not pull the wallet to another screen
          if (this.s.screen !== "dapps" || !this.s.dapp.open || this.s.dapp.minimised || this.s.dapp.approval) return;
          if (!from.gesture) {
            // no tap started this (a script, a timer): nothing is paired until the user says so here
            this.s.dapp.wcOffer = { uri, origin: from.origin };
            this.render();
            return;
          }
          void this.run("Connecting", () => this.pairWc(uri, from.origin));
        },
      },
      {
        network: () => this.network,
        keys: () => this.s.keys,
        accounts: () => this.s.vault?.accounts ?? [],
        permissions: () => this.s.sites,
        rpcOverride: () => {
          const rpc = pref.get(PREF_DEVNET_RPC);
          return rpc ? { devnet: [rpc] } : undefined;
        },
        bridgeScript: this.bridgeScript,
      },
    );
    return this.host;
  }
  /** Where the native page view goes: the empty area between the url bar and the tab bar, in CSS px from the viewport edges. */
  private dappFrame(): { top: number; bottom: number } {
    // measured from what is actually on screen: the url bar's bottom edge and the tab bar's top edge
    // (header, ticker and url bar grow with the device's text size; the tab bar sits over the safe area)
    const bar = this.root.querySelector<HTMLElement>(".urlbar");
    const tabs = this.root.querySelector<HTMLElement>(".tabs");
    if (!bar) return { top: 0, bottom: 0 };
    const top = bar.getBoundingClientRect().bottom;
    const bottom = tabs ? window.innerHeight - tabs.getBoundingClientRect().top : 0;
    return { top: Math.max(0, Math.ceil(top)), bottom: Math.max(0, Math.ceil(bottom)) };
  }
  private async openDapp(url: string) {
    if (!/^https?:\/\//.test(url)) url = `https://${url}`;
    try {
      new URL(url);
    } catch {
      throw new Error(tr("That is not a web address."));
    }
    if (!this.native) {
      // no page view outside the phone app: the dapp opens in a browser tab. Under the extension it finds
      // this wallet through window.kondor; on the web it can only reach the wallet through WalletConnect.
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    // A page still open (kept behind the list) is closed first. Opening over it made the native view report
    // "closed" for the old page after this screen had been set up for the new one, and the wallet then
    // showed the list while a page was on screen.
    if (this.host?.isOpen) await this.host.close();
    this.s.dapp = { ...emptyDapp(), open: true, url };
    this.s.screen = "dapps";
    this.render();
    await this.dappHost().open(url, this.dappFrame());
  }
  /** After every render: the native page view follows the Dapps screen (shown there, hidden elsewhere). */
  private placeDapp() {
    const host = this.host;
    if (!host?.isOpen) return;
    if (this.s.screen === "dapps" && !this.s.dapp.approval && !this.s.dapp.wcOffer && !this.s.dapp.minimised && !host.busy) {
      void host.setFrame(this.dappFrame()).then(() => host.show());
    } else {
      void host.hide();
    }
  }
  private collectionList(): Collection[] {
    return this.s.collections?.list(this.network.name) ?? [];
  }
  /** The tokens the current account holds in a collection, then their metadata in the background. */
  private async loadCollection(address: string) {
    const a = this.account();
    if (!a) throw new Error(tr("no account"));
    this.s.nft.collection = address;
    this.s.nft.tokens[address] = await tokensOf(this.chain(), address, a.address);
    this.s.screen = "nfts";
    void this.fillNftMetadata(address);
  }
  private async fillNftMetadata(address: string) {
    const chain = this.chain();
    for (const t of this.s.nft.tokens[address] ?? []) {
      const key = `${address}:${t.idHex}`;
      if (this.s.nft.meta[key] !== undefined) continue;
      let meta: NftMetadata | null = null;
      try {
        const uri = await tokenUri(chain, address, t.idHex);
        meta = uri ? await loadMetadata(uri) : null;
        if (!meta) {
          const inline = await metadataOf(chain, address, t.idHex);
          if (inline) meta = (await loadMetadata(`data:application/json,${encodeURIComponent(inline)}`)) ?? null;
        }
      } catch {
        meta = null;
      }
      this.s.nft.meta[key] = meta;
      const tile = this.root.querySelector<HTMLElement>(`[data-nft="${t.idHex}"]`);
      if (tile && this.s.nft.collection === address) tile.outerHTML = this.nftTile(t, meta);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  /** One collectible, through the one signing path, then the recipient is remembered like any other. */
  private async doSendNft(to: string, name: string, token: NftToken) {
    const a = this.account();
    if (!a || !this.s.keys || !canSign(a)) throw new Error(tr("locked"));
    const chain = this.chain();
    if (await this.settleEarlier(a, chain)) return;
    const symbol = `${this.collectionList().find((c) => c.address === token.collection)?.symbol ?? "NFT"} #${token.label}`;
    const res = await this.held(a, { amount: "1", symbol, burned: false }, () => chain.sendCall({ from: a.address, contract: token.collection, entryPoint: NFT_ENTRY.transfer, args: encodeNftTransferArgs(a.address, to, token.idHex), keys: this.keysFor(a), mode: a.mode as "native" | "pqwallet" }));
    this.s.book?.recordSend(to, name);
    this.s.sendCheck = null;
    this.s.nft.tokens[token.collection] = null; // read again next time
    this.s.sent = { txId: res.txId, bytes: res.entryBytes, rcUsed: String(res.receipt.rc_used ?? "?"), block: null, waiting: this.network.autoBlocks, amount: "1", symbol };
    this.s.screen = "sent";
    this.render();
    if (this.network.autoBlocks) {
      try {
        const block = await chain.waitMined(res.txId);
        this.s.sent = { ...this.s.sent, block, waiting: false };
      } catch (err) {
        this.s.sent = { ...this.s.sent, waiting: false };
        this.s.error = tr("Sent, but still waiting for a block: {why}", { why: (err as Error).message });
      }
      await this.refresh();
    }
  }
  private loadActivity() {
    void this.run("Loading activity", async () => {
      const a = this.account();
      this.s.screen = "history";
      if (!a) return;
      this.s.history = await this.chain().history(a.address);
      void this.discoverCollections();
    });
  }

  // ---------- events ----------
  /** The strength line under a passphrase being chosen follows the typing. Nothing else listens to input. */
  private onInput(e: Event) {
    const t = e.target;
    if (!(t instanceof HTMLInputElement) || (t.name !== "p1" && t.name !== "d1")) return;
    const el = this.root.querySelector<HTMLElement>("#pw-strength");
    if (el) el.textContent = strengthLine(t.value);
    // the dictionaries the check reads load at the first keystroke; the line is redrawn when they are in
    if (!dictionariesSettled()) {
      void loadDictionaries().then(() => {
        const now = this.root.querySelector<HTMLElement>("#pw-strength");
        if (now && t.isConnected) now.textContent = strengthLine(t.value);
      });
    }
  }

  private onChange(e: Event) {
    const t = e.target as HTMLElement;
    if (t instanceof HTMLSelectElement && t.name === "network") {
      if (this.s.setup?.running) {
        t.value = this.s.networkName;
        this.s.error = tr("Wait until the activation has finished before switching network.");
        this.render();
        return;
      }
      this.s.networkName = t.value;
      pref.set(PREF_NETWORK, t.value);
      this.endSetup();
      this.s.balance = this.s.mana = this.s.head = null;
      this.s.history = null;
      this.s.balances = {};
      this.s.balancesFor = "";
      this.s.sendToken = "";
      this.s.nft = emptyNft();
      void this.run("Loading", () => this.enterHome());
    }
    if (t instanceof HTMLSelectElement && t.name === "lang") {
      if (isLang(t.value)) setLanguage(t.value);
      this.render();
    }
    if (t instanceof HTMLSelectElement && t.name === "theme") {
      const theme = asTheme(t.value);
      this.s.theme = theme;
      pref.set(PREF_THEME, theme);
      applyTheme(theme);
      // Graffiti comes with its paint: if no wallpaper is chosen yet, it brings one (the picker below shows it)
      if (theme === "graffiti" && this.s.wallpaper === WALL_NONE) {
        this.s.wallpaper = GRAFFITI_WALLPAPER;
        pref.set(PREF_WALLPAPER, this.s.wallpaper);
        void this.showWallpaper();
      }
      this.render(); // Basic changes what the screens say, not only their colours
    }
    if (t instanceof HTMLSelectElement && t.name === "wallpaper") {
      this.s.wallpaper = (t.value === WALL_CUSTOM && this.ownWall) || wallpaperById(t.value) ? t.value : WALL_NONE;
      pref.set(PREF_WALLPAPER, this.s.wallpaper);
      void this.showWallpaper();
    }
    if (t instanceof HTMLInputElement && t.name === "wallpaper-file") {
      const file = t.files?.[0];
      t.value = ""; // the same picture can be chosen again
      if (file) void this.useOwnWallpaper(file);
      return;
    }
    if (t instanceof HTMLInputElement && t.name === "dapp-acct") {
      // ticking accounts on the "see your accounts" sheet: remembered, not re-rendered (the sheet re-renders by itself)
      const key = this.s.dapp.approval?.key ?? "";
      const addresses = [...this.root.querySelectorAll<HTMLInputElement>('input[name="dapp-acct"]')].filter((c) => c.checked).map((c) => c.value);
      this.s.dappPick = { key, addresses };
      return;
    }
    if ((t instanceof HTMLInputElement || t instanceof HTMLSelectElement) && t.name === "account") {
      this.s.accountIndex = Number(t.value);
      this.s.balance = this.s.mana = null;
      this.s.history = null;
      void this.run("Loading", () => this.refresh());
    }
    if (t instanceof HTMLInputElement && t.name === "hideZero") {
      this.s.hideZero = t.checked;
      pref.set(PREF_HIDE_ZERO, t.checked ? "1" : "0");
      this.render();
    }
    if (t instanceof HTMLSelectElement && t.name === "token") {
      // no re-render: the user may have typed the recipient already; only the labels change
      this.s.sendToken = t.value;
      const tok = this.currentSendToken();
      const sym = this.root.querySelector<HTMLElement>("#send-sym");
      if (sym) sym.textContent = tok.symbol;
      const lbl = this.root.querySelector<HTMLElement>("#amount-label");
      if (lbl) lbl.textContent = tr("Amount ({symbol})", { symbol: tok.symbol });
    }
  }

  private onClick(e: Event) {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (!el) return;
    this.act(el.dataset.action!, el);
  }

  /**
   * The Android back button: a sheet is a rejection, a page in the browser goes back or closes, a
   * screen under a tab goes to the tab's root, an onboarding step cancels, and a root minimises the app.
   */
  async handleBack(): Promise<"sheet" | "page" | "screen" | "minimize"> {
    const s = this.s;
    if (s.dapp.approval) {
      await this.dappHost().decide(s.dapp.approval.key, false);
      return "sheet";
    }
    if (s.screen === "dapps" && this.host?.isOpen) {
      const went = await this.host.back();
      if (!went) await this.host.close();
      return "page";
    }
    const none = document.createElement("span");
    const toSettings: Screen[] = ["export", "save", "contacts", "change-pass", "bio-enable"];
    const toHome: Screen[] = ["send", "send-confirm", "sent", "receive", "nfts", "nft", "nft-send", "burn"];
    const toWelcome: Screen[] = ["create", "confirm", "passphrase", "import"];
    if (toSettings.includes(s.screen)) this.act("settings", none);
    else if (toHome.includes(s.screen)) this.act("back-home", none);
    else if (toWelcome.includes(s.screen)) this.act("welcome", none);
    else if (s.screen === "duress-words") this.act("duress-done", none);
    else return "minimize";
    return "screen";
  }

  private act(action: string, el: HTMLElement) {
    switch (action) {
      case "create": {
        this.s.pendingMnemonic = newMnemonic();
        this.touch();
        this.go("create");
        break;
      }
      case "show-words":
        this.go("create"); // the same words; only "create" makes new ones
        break;
      case "wrote-down": {
        const idx = new Set<number>();
        const r = new Uint32Array(1);
        while (idx.size < 3) {
          crypto.getRandomValues(r);
          idx.add(r[0]! % 24);
        }
        this.s.confirmIdx = [...idx].sort((a, b) => a - b);
        this.go("confirm");
        break;
      }
      case "import":
        this.go("import");
        break;
      case "back-home":
        this.s.sent = null;
        this.s.exportWords = null;
        // an activation in progress, or one still waiting for the payment just sent to it: back to its screen,
        // which goes on watching for the funds (leaving it for Home used to stop that and strand the payment)
        if (this.s.setup?.running || (this.s.setup && this.s.screen !== "setup")) this.go("setup");
        else {
          this.leaveSetup();
          this.go("home");
        }
        break;
      case "welcome":
        if (this.s.pendingSeed) wipe(this.s.pendingSeed);
        this.s.pendingMnemonic = null;
        this.s.pendingSeed = null;
        this.go("welcome");
        break;
      case "lock":
        if (this.s.setup?.running) {
          // locking wipes the keys the activation is about to sign with: it would fail and spend its mana
          this.s.error = tr("Wait until the activation has finished before locking.");
          this.render();
          break;
        }
        this.lock();
        break;
      case "refresh":
        void this.run("Refreshing", () => this.refresh());
        break;
      case "send":
        this.s.sent = null;
        this.s.sendTo = null;
        this.go("send");
        break;
      case "burn":
        this.s.sent = null;
        this.go("burn");
        break;
      case "send-max": {
        // the most the account can send of the token picked: for KOIN, what has mana less what the fee needs
        const form = this.root.querySelector<HTMLFormElement>('form[data-form="send"]');
        const amountEl = form?.querySelector<HTMLInputElement>('input[name="amount"]');
        const picked = form?.querySelector<HTMLSelectElement>('select[name="token"]')?.value ?? "";
        const token = (picked && findToken(this.tokenList(), picked)) || this.koinToken();
        let max: bigint | null = null;
        if (token.address === this.network.koin) {
          const b = this.s.balance, m = this.s.mana;
          if (b !== null && m !== null) max = (b < m ? b : m) - SEND_KEEP;
        } else {
          const b = this.tokenBalance(token);
          if (typeof b === "bigint") max = b;
        }
        if (!amountEl) break;
        if (max === null) {
          this.s.error = tr("The balance is still loading. Try again in a moment.");
          this.render();
          break;
        }
        amountEl.value = formatUnits(max > 0n ? max : 0n, token.decimals);
        break;
      }
      case "account-rename":
        this.s.renaming = el.dataset.address ?? null;
        this.render();
        break;
      case "account-rename-cancel":
        this.s.renaming = null;
        this.render();
        break;
      case "wallpaper-remove":
        void this.removeOwnWallpaper().then(() => this.render());
        break;
      case "send-to": {
        // "send back" from the activity list: the counterparty becomes the recipient, nothing else changes
        this.s.sent = null;
        this.s.sendTo = el.dataset.address ?? null;
        this.go("send");
        break;
      }
      case "receive":
        this.go("receive");
        break;
      case "history":
        this.leaveSetup();
        this.loadActivity();
        break;
      case "tab-dapps":
        this.leaveSetup();
        this.go("dapps");
        break;
      case "settings":
        this.leaveSetup();
        this.s.exportWords = null;
        this.go("settings");
        break;
      case "copy": {
        const text = el.dataset.copy ?? "";
        const secs = this.s.clipboardWipe ? CLIPBOARD_WIPE_SECONDS : 0;
        void copyWithWipe(text, secs).then(
          () => {
            this.s.notice = secs ? tr("Copied. The clipboard clears itself in {s} s.", { s: secs }) : tr("Copied.");
            this.render();
            window.setTimeout(() => {
              this.s.notice = null;
              this.render();
            }, 2500);
          },
          () => {
            this.s.error = tr("Could not copy; select the text instead.");
            this.render();
          },
        );
        break;
      }
      case "contacts":
        this.go("contacts");
        break;
      case "contact-remove":
        this.s.book?.remove(el.dataset.address ?? "");
        this.render();
        break;
      case "scan": {
        // fills the "To" field in place; the user may have typed the amount already
        void scanAddress(this.scanner).then(
          (address) => {
            if (!address) return;
            const to = this.root.querySelector<HTMLInputElement>('form[data-form="send"] input[name="to"], form[data-form="nft-send"] input[name="to"]');
            if (to) {
              to.value = address;
              to.focus();
            }
          },
          (e: Error) => {
            this.s.error = e.message || String(e);
            this.render();
          },
        );
        break;
      }
      case "dapp-open":
        void this.run("Opening", () => this.openDapp(el.dataset.url ?? ""));
        break;
      case "dapp-close":
        void this.dappHost().close();
        break;
      case "wc-offer-accept": {
        const offer = this.s.dapp.wcOffer;
        this.s.dapp.wcOffer = null;
        if (offer && this.s.keys) void this.run("Connecting", () => this.pairWc(offer.uri, offer.origin));
        else this.render();
        break;
      }
      case "wc-offer-ignore":
        this.s.dapp.wcOffer = null;
        this.render();
        break;
      case "dapp-list":
        this.s.dapp.wcOffer = null;
        this.s.dapp.minimised = true;
        this.render();
        break;
      case "dapp-reset":
        void this.run("Resetting", async () => {
          const host = this.dappHost();
          if (!host.isOpen) return;
          let origin = "";
          try {
            origin = new URL(this.s.dapp.url).origin;
          } catch {
            /* nothing to match sessions against */
          }
          // the site forgets its side of any WalletConnect session, so the wallet ends its side too
          for (const w of this.s.wcSessions) if (origin && w.origin === origin) await this.wc.disconnect(w.topic);
          await host.resetSite();
          this.s.dapp.minimised = false;
          const text = tr("The site was reset and is loading again. Connect from the page as if for the first time.");
          this.s.notice = text;
          this.fadeNotice(text, 6000);
        });
        break;
      case "dapp-restore":
        this.s.dapp.minimised = false;
        this.render();
        break;
      case "dapp-back":
        void this.dappHost().back();
        break;
      case "wc-scan":
        void this.run("Scanning", async () => {
          const text = await this.scanner?.();
          if (!text) return;
          await this.pairWc(text.trim());
        });
        break;
      case "wc-disconnect":
        void this.run("Disconnecting", async () => {
          await this.wc.disconnect(el.dataset.topic ?? "");
          this.s.notice = tr("Disconnected.");
        });
        break;
      case "dapp-desktop":
        this.s.dapp.desktop = !this.s.dapp.desktop;
        void this.dappHost().setDesktop(this.s.dapp.desktop).catch(() => undefined);
        this.render();
        break;
      case "dapp-approve":
      case "dapp-reject":
        if (action === "dapp-approve" && Date.now() - this.sheetShownAt < this.approveDelayMs) break; // a tap meant for the page
        {
          // A request to see the accounts is answered with exactly the addresses the sheet showed: the ticked
          // ones in a wallet with several, the one named on the sheet otherwise. Never "all the wallet has":
          // an account found on the chain a moment after the sheet was drawn would go out unseen.
          const pending = this.s.dapp.approval;
          let only: string[] | undefined;
          if (action === "dapp-approve" && pending?.req.command === "getAccounts") {
            const options = this.shareable();
            only = options.length > 1 ? this.picked(pending.key) : options.map((a) => a.address);
            if (!only.length) {
              this.s.error = options.length ? tr("Choose at least one account.") : tr("This wallet has no account on {net} to show yet. Reject the request, or wait a moment and try again.", { net: this.network.name });
              this.render();
              break;
            }
          }
          void this.dappHost()
            .decide(el.dataset.key ?? "", action === "dapp-approve", only)
            .catch((e: Error) => {
              this.s.error = e.message || String(e);
              this.render();
            });
          break;
        }
      case "site-revoke":
        this.s.sites?.revoke(el.dataset.origin ?? "");
        this.render();
        break;
      case "nft-collection":
        void this.run("Loading the collection", () => this.loadCollection(el.dataset.address ?? ""));
        break;
      case "nft-open": {
        const list = this.s.nft.tokens[this.s.nft.collection ?? ""] ?? [];
        this.s.nft.token = list.find((t) => t.idHex === el.dataset.id) ?? null;
        if (this.s.nft.token) this.go("nft");
        break;
      }
      case "nft-send":
        this.go("nft-send");
        break;
      case "nft-back":
        this.go(this.s.nft.collection ? "nfts" : "home");
        break;
      case "nft-token-back":
        this.go("nft");
        break;
      case "collection-remove": {
        const addr = el.dataset.address ?? "";
        this.s.collections?.remove(this.network.name, addr);
        delete this.s.nft.tokens[addr];
        this.render();
        break;
      }
      case "token-remove": {
        const addr = el.dataset.address ?? "";
        this.s.tokens?.remove(this.network.name, addr);
        delete this.s.balances[addr];
        if (this.s.sendToken === addr) this.s.sendToken = "";
        this.render();
        break;
      }
      case "duress-done":
        // the duress wallet's words were on screen once; on to the wallet that was just made
        this.s.pendingDecoy = null;
        void this.run("Loading", () => this.enterHome());
        break;
      case "change-pass":
        this.go("change-pass");
        break;
      case "send-cancel":
        this.s.sendCheck = null;
        this.go("send");
        break;
      case "remove-account": {
        const acct = this.accounts().find((a) => a.index === Number(el.dataset.index));
        if (!acct || acct.derived || acct.mode === "native") break;
        this.s.change = {
          title: acct.mode === "watch" ? tr("Stop watching") : tr("Remove account"),
          detail: tr("Remove {address} from this wallet's list. Nothing changes on chain, and you can add it back any time.", { address: acct.address }),
          apply: (v) => {
            v.accounts = v.accounts.filter((x) => x.address !== acct.address);
          },
        };
        this.go("save");
        break;
      }
      case "change-cancel":
        this.s.change = null;
        this.go("settings");
        break;
      case "native-balance":
        void this.run("Checking", async () => {
          if (!this.s.keys) return;
          const b = await this.chain().balance(this.s.keys.address);
          this.s.notice = tr("Native address on {net}: {amount} {unit}.", { net: this.network.name, amount: formatKoin(b), unit: this.unit() });
        });
        break;
      case "delete-wallet": {
        const typed = window.prompt(tr("This deletes the wallet from this device. Your 24 words are the only way back in.\nType DELETE to confirm."));
        if (typed === "DELETE") {
          localVaultStore.clear();
          clearWalletStores();
          // a picture of the user's own is personal: it goes with the wallet (the theme and a built-in wallpaper stay)
          void this.removeOwnWallpaper();
          void disableBiometrics(this.bio).catch(() => undefined);
          this.lock("Wallet deleted from this device.");
        }
        break;
      }
      case "bio-unlock":
        void this.run("Waiting for the device", () => this.unlockWithBiometrics());
        break;
      case "bio-enable":
        this.go("bio-enable");
        break;
      case "bio-disable":
        void this.run("Turning biometrics off", async () => {
          await disableBiometrics(this.bio);
          this.s.screen = "settings";
          this.s.notice = tr("Biometric unlock is off. The passphrase is the only way in.");
        });
        break;
      case "bio-cancel":
        this.go("settings");
        break;
      case "export":
        this.go("export");
        break;
      case "setup":
        this.startSetup();
        break;
      case "new-account": {
        // a further account from the same 24 words: the next number not active on this network yet
        const found = this.s.detected[this.network.name];
        if (!this.s.keys) break;
        if (!found) {
          this.s.error = tr("Still looking for your accounts on {net}. Try again in a moment.", { net: this.network.name });
          this.render();
          break;
        }
        const key = nextAccountKey(found);
        if (key >= MAX_DERIVED_ACCOUNTS) {
          this.s.error = tr("This wallet already keeps {n} accounts, the most it holds.", { n: MAX_DERIVED_ACCOUNTS });
          this.render();
          break;
        }
        this.startSetup(key);
        break;
      }
      case "setup-retry":
        if (this.s.setup) {
          this.s.setup.failed = null;
          void this.run("Activating your account", () => this.runSetup());
        }
        break;
      case "setup-cancel":
        this.endSetup();
        this.go("settings");
        break;
      case "setup-done":
        this.endSetup();
        void this.run("Loading", () => this.enterHome());
        break;
      default:
        break;
    }
  }

  private onSubmit(e: Event) {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const data = new FormData(form);
    const field = (n: string) => String(data.get(n) ?? "");
    // A passphrase is judged with the dictionaries loaded. If they are not in yet, wait for them and
    // come back: the form in the event still holds what was typed.
    if ((form.dataset.form === "passphrase" || form.dataset.form === "change-pass") && !dictionariesSettled()) {
      void this.run("Checking", async () => {
        await loadDictionaries();
      }).then(() => this.onSubmit(e));
      return;
    }
    switch (form.dataset.form) {
      case "confirm": {
        const words = this.s.pendingMnemonic!.split(" ");
        const ok = this.s.confirmIdx.every((i, k) => field(`w${k}`).trim().toLowerCase() === words[i]);
        if (!ok) {
          this.s.error = tr("One of the words does not match. Check your note and try again.");
          this.render();
          return;
        }
        this.s.pendingSeed = mnemonicToSeed(this.s.pendingMnemonic!);
        this.s.pendingAccounts = [];
        this.go("passphrase");
        break;
      }
      case "import": {
        void this.run("Checking", async () => {
          const seed = parseSeedInput(field("seed"));
          const pq = field("pqwallet").trim();
          const accounts: AccountRecord[] = [];
          if (pq) {
            if (!isAddress(pq)) throw new Error(tr("the account address is not a valid Koinos address"));
            accounts.push({ label: "Post-quantum account", mode: "pqwallet", address: pq });
          }
          this.s.pendingSeed = seed;
          this.s.pendingAccounts = accounts;
          this.s.screen = "passphrase";
          this.touch();
        });
        break;
      }
      case "passphrase": {
        const p1 = field("p1"), p2 = field("p2");
        if (p1.length < MIN_PASSPHRASE_LENGTH) {
          this.s.error = tr("Use at least {n} characters.", { n: MIN_PASSPHRASE_LENGTH });
          this.render();
          return;
        }
        const weak = weakPassphraseError(p1);
        if (weak) {
          this.s.error = weak;
          this.render();
          return;
        }
        if (p1 !== p2) {
          this.s.error = tr("The two passphrases differ.");
          this.render();
          return;
        }
        // the optional duress wallet: same gate as the main passphrase, and it must not be the main one
        const d1 = field("d1"), d2 = field("d2");
        if (d1 || d2) {
          const bad =
            d1.length < MIN_PASSPHRASE_LENGTH ? tr("Use at least {n} characters for the duress passphrase.", { n: MIN_PASSPHRASE_LENGTH })
            : weakPassphraseError(d1) ?? (d1 !== d2 ? tr("The two duress passphrases differ.") : d1.normalize("NFKD") === p1.normalize("NFKD") ? tr("The duress passphrase must be different from the main one.") : null);
          if (bad) {
            this.s.error = bad;
            this.render();
            return;
          }
        }
        void this.run("Encrypting", () => this.finishSetup(p1, d1 || undefined));
        break;
      }
      case "change-pass": {
        const p1 = field("p1"), p2 = field("p2");
        const bad =
          p1.length < MIN_PASSPHRASE_LENGTH ? tr("Use at least {n} characters.", { n: MIN_PASSPHRASE_LENGTH })
          : weakPassphraseError(p1) ?? (p1 !== p2 ? tr("The two passphrases differ.") : null);
        if (bad) {
          this.s.error = bad;
          this.render();
          return;
        }
        void this.run("Changing the passphrase", () => this.changePassphrase(field("current"), p1));
        break;
      }
      case "unlock": {
        void this.run("Unlocking", async () => {
          const stored = localVaultStore.load();
          if (!stored) throw new Error(tr("no wallet in this browser"));
          let file = await toFile(stored);
          const opened = await openVault(file, field("passphrase"));
          let rewrite = !("slots" in stored); // a pre-duress wallet: store it in the slot format from now on
          if (needsRewrite(file.slots[opened.slot]!, opened.data)) {
            // written by an older version (a stored "main"/"decoy" mark, or the 4 KiB slot size): the same
            // wallet is written again as every wallet is written now, under the same key. Whichever wallet
            // opened, so afterwards nothing in a slot is left to tell one from the other.
            file = withSlot(file, opened.slot, await reencryptVault(file.slots[opened.slot]!, opened.data, field("passphrase")));
            delete opened.data.role;
            delete opened.data.hasDecoy;
            rewrite = true;
          }
          if (rewrite) localVaultStore.save(file);
          this.s.file = file;
          this.s.slot = opened.slot;
          this.s.vault = opened.data;
          const seed = hexToBytes(opened.data.seedHex);
          this.startSession(seed, opened.key);
          this.s.accountIndex = opened.data.accounts.length ? 1 : 0;
          this.touch();
          await this.enterHome();
        });
        break;
      }
      case "send": {
        // Step one: look at the recipient before anything is signed.
        const to = field("to").trim();
        const amount = field("amount").trim();
        const picked = field("token");
        const token = picked ? findToken(this.tokenList(), picked) : this.koinToken();
        if (!token) {
          this.s.error = tr("Choose a token from the list.");
          this.render();
          return;
        }
        this.s.sendToken = token.address === this.network.koin ? "" : token.address;
        const a = this.account();
        if (!a || !canSign(a)) {
          this.s.error = tr("This account is watch-only; it has no key here.");
          this.render();
          return;
        }
        try {
          parseUnits(amount, token.decimals);
        } catch (err) {
          this.s.error = (err as Error).message;
          this.render();
          return;
        }
        const assessment = this.s.book?.assess(to, this.ownAddresses()) ?? { kind: "new" as const };
        if (assessment.kind === "invalid") {
          this.s.error = tr("That is not a valid Koinos address (check every character; the checksum does not match).");
          this.render();
          return;
        }
        if (to === a.address) {
          // token contracts refuse it ("cannot transfer to yourself"): say so before anything is signed
          this.s.error = tr("That is the address of the account you are sending from. Tokens cannot be sent from an account to itself; choose another address.");
          this.render();
          return;
        }
        if (findToken(this.tokenList(), to) || this.collectionList().some((c) => c.address === to)) {
          this.s.error = tr("That address is a token or collection contract, not someone's account. Anything sent to it is lost.");
          this.render();
          return;
        }
        if (assessment.kind === "known" || assessment.kind === "own") {
          void this.run("Signing and sending", () => this.doSend(to, amount, "", token));
          return;
        }
        this.s.sendCheck = { to, amount, token, assessment };
        this.go("send-confirm");
        break;
      }
      case "burn": {
        const amount = field("amount").trim();
        const a = this.account();
        if (!a || !canSign(a)) {
          this.s.error = tr("This account is watch-only; it has no key here.");
          this.render();
          return;
        }
        try {
          parseUnits(amount, this.koinToken().decimals);
        } catch (err) {
          this.s.error = (err as Error).message;
          this.render();
          return;
        }
        if (!data.get("understood")) {
          this.s.error = tr("Tick the box once you understand this cannot be undone.");
          this.render();
          return;
        }
        void this.run("Signing and sending", () => this.doBurn(amount));
        break;
      }
      case "account-rename": {
        const address = this.s.renaming;
        if (!address || !this.s.names) break;
        this.s.names.set(address, field("name"));
        this.s.renaming = null;
        this.s.notice = tr("Saved.");
        this.render();
        break;
      }
      case "send-confirm": {
        const sc = this.s.sendCheck;
        if (!sc) return;
        if (sc.assessment.kind === "lookalike") {
          const typed = field("tail").trim();
          if (typed !== sc.to.slice(-6)) {
            this.s.error = tr("The last six characters you typed do not match the address.");
            this.render();
            return;
          }
        } else if (!data.get("checked")) {
          this.s.error = tr("Tick the box once you have compared the whole address.");
          this.render();
          return;
        }
        const name = field("name").trim();
        if (sc.nft) void this.run("Signing and sending", () => this.doSendNft(sc.to, name, sc.nft!));
        else void this.run("Signing and sending", () => this.doSend(sc.to, sc.amount, name, sc.token));
        break;
      }
      case "add-collection": {
        const addr = field("address").trim();
        if (!isAddress(addr)) {
          this.s.error = tr("That is not a valid Koinos contract address.");
          this.render();
          return;
        }
        void this.run("Reading the collection", async () => {
          if (this.collectionList().some((c) => c.address === addr)) {
            this.s.notice = tr("That collection is already in the list.");
            return;
          }
          const info = await collectionInfo(this.chain(), addr);
          this.s.collections?.add(this.network.name, { address: addr, ...info });
          this.s.notice = tr("Added {name}.", { name: info.name || info.symbol });
        });
        break;
      }
      case "nft-send": {
        const to = field("to").trim();
        const token = this.s.nft.token;
        const a = this.account();
        if (!token || !a || !canSign(a)) {
          this.s.error = tr("This account is watch-only; it has no key here.");
          this.render();
          return;
        }
        const assessment = this.s.book?.assess(to, this.ownAddresses()) ?? { kind: "new" as const };
        if (assessment.kind === "invalid") {
          this.s.error = tr("That is not a valid Koinos address (check every character; the checksum does not match).");
          this.render();
          return;
        }
        if (to === a.address) {
          this.s.error = tr("That is the address of the account you are sending from. Choose another address.");
          this.render();
          return;
        }
        if (assessment.kind === "known" || assessment.kind === "own") {
          void this.run("Signing and sending", () => this.doSendNft(to, "", token));
          return;
        }
        const col = this.collectionList().find((c) => c.address === token.collection);
        this.s.sendCheck = { to, amount: "1", token: { address: token.collection, symbol: col?.symbol ?? "NFT", name: col?.name ?? "", decimals: 0 }, nft: token, assessment };
        this.go("send-confirm");
        break;
      }
      case "add-token": {
        const addr = field("address").trim();
        if (!isAddress(addr)) {
          this.s.error = tr("That is not a valid Koinos contract address.");
          this.render();
          return;
        }
        void this.run("Reading the token", async () => {
          if (findToken(this.tokenList(), addr)) {
            this.s.notice = tr("That token is already in the list.");
            return;
          }
          const info = await this.chain().tokenInfo(addr);
          const clash = this.tokenList().find((t) => t.symbol.toLowerCase() === info.symbol.toLowerCase());
          if (clash) throw new Error(tr("A token called {symbol} is already in the list ({address}). This is a different contract using the same name, so it is not added.", { symbol: clash.symbol, address: short(clash.address) }));
          this.s.tokens?.add(this.network.name, { address: addr, ...info });
          this.s.notice = tr("Added {symbol} ({name}).", { symbol: info.symbol, name: info.name });
          const a = this.account();
          if (a) void this.fillTokenBalances(a.address);
        });
        break;
      }
      case "contact-rename": {
        const addr = field("address"), name = field("name");
        if (this.s.book && addr) this.s.book.upsert(addr, name);
        this.s.notice = tr("Saved.");
        this.render();
        break;
      }
      case "watch": {
        const addr = field("address").trim();
        if (!isAddress(addr)) {
          this.s.error = tr("That is not a valid Koinos address.");
          this.render();
          return;
        }
        const label = field("label").trim().slice(0, 60) || tr("Watched address");
        this.s.change = {
          title: tr("Watch an address"),
          detail: tr("Show {address} ({label}) in this wallet: balance, mana and history only. This wallet holds no key for it and cannot spend from it.", { address: addr, label }),
          apply: (v) => {
            if (v.accounts.some((x) => x.address === addr)) return;
            if (v.accounts.length >= MAX_ACCOUNTS) throw new Error(tr("This wallet already keeps {n} accounts, the most it holds.", { n: MAX_ACCOUNTS }));
            v.accounts.push({ label, mode: "watch", address: addr });
          },
        };
        this.go("save");
        break;
      }
      case "add-account": {
        const addr = field("address").trim();
        if (!isAddress(addr)) {
          this.s.error = tr("That is not a valid Koinos address.");
          this.render();
          return;
        }
        const label = field("label").trim().slice(0, 60) || tr("Post-quantum account");
        this.s.change = {
          title: tr("Add account"),
          detail: tr("Add {address} ({label}) to this wallet. It only works if that account's contract has this wallet's key registered.", { address: addr, label }),
          apply: (v) => {
            if (v.accounts.some((x) => x.address === addr)) return;
            if (v.accounts.length >= MAX_ACCOUNTS) throw new Error(tr("This wallet already keeps {n} accounts, the most it holds.", { n: MAX_ACCOUNTS }));
            v.accounts.push({ label, mode: "pqwallet", address: addr });
          },
        };
        this.go("save");
        break;
      }
      case "save":
        void this.run("Saving", () => this.saveChange(field("passphrase")));
        break;
      case "dapp-open":
        void this.run("Opening", () => this.openDapp(field("url").trim()));
        break;
      case "wc-pair":
        void this.run("Connecting", () => this.pairWc(field("uri")));
        break;
      case "wc-project": {
        const id = field("projectId").trim();
        if (id && !/^[0-9a-f]{32}$/i.test(id)) {
          this.s.error = tr("A project id is 32 hexadecimal characters.");
          this.render();
          return;
        }
        pref.set(PREF_WC_PROJECT, id);
        this.s.notice = id ? tr("Saved. WalletConnect is on.") : tr("Saved. WalletConnect is off.");
        this.render();
        break;
      }
      case "dapp-go":
        void this.run("Loading", async () => {
          let url = field("url").trim();
          if (!/^https?:\/\//.test(url)) url = `https://${url}`;
          if (this.host?.isOpen) await this.host.navigate(url);
          else await this.openDapp(url);
        });
        break;
      case "bio-enable":
        void this.run("Setting up", async () => {
          if (!this.s.file) throw new Error(tr("no wallet"));
          try {
            await enableBiometrics(this.s.file, this.s.slot, field("passphrase"), this.bio);
          } catch (e) {
            if (/\benrol\b/.test((e as Error).message ?? "")) {
              this.bioAvailable = false;
              this.bio.biometry.lastReason = "enrol";
              this.s.screen = "settings";
              throw new Error(this.bioUnavailableText());
            }
            throw e;
          }
          this.s.screen = "settings";
          this.s.notice = tr("Biometric unlock is on for this wallet.");
        });
        break;
      case "export": {
        void this.run("Checking passphrase", async () => {
          const vault = await this.reopenCurrent(field("passphrase"));
          this.s.exportWords = seedToMnemonic(hexToBytes(vault.seedHex));
        });
        break;
      }
      case "autolock": {
        const m = Math.max(1, Math.min(120, Number(field("minutes")) || 10));
        this.s.autolockMinutes = m;
        pref.set(PREF_AUTOLOCK, String(m));
        this.s.lockOnHide = !!data.get("lockOnHide");
        pref.set(PREF_LOCK_ON_HIDE, this.s.lockOnHide ? "1" : "0");
        this.s.clipboardWipe = !!data.get("clipboardWipe");
        pref.set(PREF_CLIPBOARD_WIPE, this.s.clipboardWipe ? "1" : "0");
        if (this.native) {
          this.s.blockCapture = !!data.get("blockCapture");
          pref.set(PREF_BLOCK_CAPTURE, this.s.blockCapture ? "1" : "0");
        }
        this.touch();
        this.s.notice = tr("Auto-lock after {m} minutes{hide}. Clipboard wipe {wipe}.", { m, hide: this.s.lockOnHide ? tr(", and {s} s after the tab is hidden", { s: HIDDEN_LOCK_SECONDS }) : "", wipe: this.s.clipboardWipe ? tr("on") : tr("off") });
        this.render();
        break;
      }
      case "devnet-rpc": {
        pref.set(PREF_DEVNET_RPC, field("rpc").trim() || "http://127.0.0.1:8080/");
        this.s.notice = tr("Devnet RPC saved.");
        this.render();
        break;
      }
      default:
        break;
    }
  }

  // ---------- views ----------
  private tabs(): Tab[] {
    const t: Tab[] = [
      { id: "account", label: tr("Account"), action: "back-home" },
      { id: "activity", label: tr("Activity"), action: "history" },
    ];
    t.push({ id: "dapps", label: tr("Dapps"), action: "tab-dapps" });
    t.push({ id: "settings", label: tr("Settings"), action: "settings" });
    return t;
  }

  /** Android FLAG_SECURE: on while the 24 words are on screen, or all the time when the setting says so. */
  private applyCapture() {
    if (!this.native) return;
    const s = this.s;
    // shown (create, duress words, export) or typed (the check after creating, and import: all 24 of them)
    const words = s.screen === "create" || s.screen === "confirm" || s.screen === "import" || s.screen === "duress-words" || (s.screen === "export" && !!s.exportWords);
    const on = s.blockCapture || words;
    if (on === this.secureOn) return;
    this.secureOn = on;
    void this.browser.setSecure?.({ on }).catch(() => undefined);
  }

  private render() {
    this.applyCapture();
    const s = this.s;
    const body = {
      welcome: () => this.vWelcome(),
      create: () => this.vCreate(),
      confirm: () => this.vConfirm(),
      passphrase: () => this.vPassphrase(),
      import: () => this.vImport(),
      unlock: () => this.vUnlock(),
      home: () => this.vHome(),
      send: () => this.vSend(),
      "send-confirm": () => this.vSendConfirm(),
      sent: () => this.vSent(),
      burn: () => this.vBurn(),
      receive: () => this.vReceive(),
      history: () => this.vActivity(),
      dapps: () => this.vDapps(),
      settings: () => this.vSettings(),
      export: () => this.vExport(),
      setup: () => this.vSetup(),
      save: () => this.vSave(),
      contacts: () => this.vContacts(),
      "duress-words": () => this.vDuressWords(),
      "change-pass": () => this.vChangePass(),
      "bio-enable": () => this.vBioEnable(),
      nfts: () => this.vNfts(),
      nft: () => this.vNft(),
      "nft-send": () => this.vNftSend(),
    }[s.screen]();
    const tab = TAB_OF[s.screen];
    const inApp = !!tab && !!s.keys;
    const notes = [
      s.busy ? notice("busy", `${esc(s.busy)}…`) : "",
      s.error ? `<div data-banner="error">${notice("danger", esc(s.error))}</div>` : "",
      s.notice ? `<div data-banner="notice">${notice("ok", esc(s.notice))}</div>` : "",
    ].join("");
    this.root.innerHTML = `
      <div class="shell">
        ${header(inApp ? button(tr("Lock"), { action: "lock", variant: "ghost", mini: true }) : s.keys || this.basic ? "" : `<span class="hexstrip">ML-DSA-44</span>`)}
        ${inApp ? ticker(this.network.name, s.head, this.network.autoBlocks, this.basic ? "" : undefined) : ""}
        <div class="content ${inApp ? "" : "plain"}">
          ${notes}
          ${body}
          ${inApp ? "" : `<p class="foot">${tr("Sparán · open source, MIT · a test build, not audited")}</p>`}
        </div>
        ${inApp ? tabBar(this.tabs(), tab) : ""}
      </div>`;
    this.autoHideBanners();
    const canvas = this.root.querySelector<HTMLCanvasElement>("canvas#qr");
    if (canvas) {
      const a = this.account();
      if (a) void QRCode.toCanvas(canvas, a.address, { width: 220, margin: 1 });
    }
    const setupCanvas = this.root.querySelector<HTMLCanvasElement>("canvas#qr-setup");
    if (setupCanvas && this.s.setup) void QRCode.toCanvas(setupCanvas, this.s.setup.account, { width: 180, margin: 1 });
    this.root.querySelector<HTMLElement>("[autofocus]")?.focus();
    this.placeDapp();
  }

  private vWelcome() {
    return `
      <h1 class="wide" style="margin-top:24px">${tr("A wallet that a quantum computer cannot pick")}</h1>
      <p>${
        this.basic
          ? tr("Your account is protected by a new kind of key that quantum computers cannot break. The key stays on this device, locked with a passphrase you choose, and is backed up by 24 words.")
          : tr("Your account is controlled by an <strong>ML-DSA-44</strong> key (the NIST post-quantum standard, FIPS 204) instead of secp256k1. The key lives only on this device, encrypted with a passphrase you choose, and is backed up by 24 words.")
      }</p>
      <div class="row">${button(tr("Create a new wallet"), { action: "create", variant: "primary" })}${button(tr("Import 24 words"), { action: "import" })}</div>
      <p class="fine" style="margin-top:16px">${tr("After you create it, send some KOIN to your new account and the wallet activates it by itself. This is a test build: use small amounts.")}</p>`;
  }

  private vCreate() {
    const w = this.s.pendingMnemonic!.split(" ");
    return `
      <h1>${tr("Write these 24 words down")}</h1>
      <p>${tr("On paper, in order. They are the only way to recover the wallet. Anyone who has them has your funds. Do not screenshot them.")}</p>
      ${card(words(w))}
      <div class="row">${button(tr("I have written them down"), { action: "wrote-down", variant: "primary" })}${button(tr("Cancel"), { action: "welcome", variant: "ghost" })}</div>`;
  }

  private vConfirm() {
    return `
      <h1>${tr("Check your note")}</h1>
      <form data-form="confirm">
        ${this.s.confirmIdx.map((i, k) => field(tr("Word number {n}", { n: i + 1 }), input({ name: `w${k}`, class: "mono", autocomplete: "off", autocapitalize: "none", spellcheck: "false", required: true, autofocus: k === 0 }))).join("")}
        <div class="row">${button(tr("Continue"), { variant: "primary" })}${button(tr("Show the words again"), { action: "show-words", variant: "ghost" })}</div>
      </form>`;
  }

  private vPassphrase() {
    return `
      <h1>${tr("Choose a passphrase")}</h1>
      <p>${tr("It encrypts the wallet on this device. It does not replace the 24 words: if you forget it, import the words again.")}</p>
      <form data-form="passphrase">
        ${field(tr("Passphrase ({n}+ characters)", { n: MIN_PASSPHRASE_LENGTH }), input({ name: "p1", type: "password", minlength: MIN_PASSPHRASE_LENGTH, required: true, autofocus: true, autocomplete: "new-password" }))}
        <p class="fine" id="pw-strength" aria-live="polite" style="margin-top:-4px"></p>
        <p class="fine">${tr("Four or more unrelated words work well. Length counts for more than symbols.")}</p>
        ${field(tr("Repeat it"), input({ name: "p2", type: "password", minlength: MIN_PASSPHRASE_LENGTH, required: true, autocomplete: "new-password" }))}
        <details class="adv"><summary>${tr("Duress wallet (optional)")}</summary>
          <p class="fine">${tr("A second passphrase that opens a separate, small wallet with its own 24 words, to show if someone forces you to unlock. Nothing on this device shows that another wallet exists, and unlocking takes the same time either way.")}</p>
          <p class="fine">${tr("<strong>Now or never.</strong> It can only be chosen here, while the wallet is being saved. Afterwards no screen can add, replace or reveal one: an open wallet that could do that would also give a duress wallet away to anyone who tried it. To add or change one later, delete the wallet from this device and import your 24 words again.")}</p>
          <p class="fine">${tr("<strong>What it cannot do.</strong> Balances are public on the chain. Anyone who already knows your main address can look it up. The decoy protects you from someone who does not, and only if it looks lived-in: give it a little KOIN and use it now and then.")}</p>
          ${field(tr("Duress passphrase ({n}+ characters, different from your main one)", { n: MIN_PASSPHRASE_LENGTH }), input({ name: "d1", type: "password", autocomplete: "new-password" }))}
          ${field(tr("Repeat it"), input({ name: "d2", type: "password", autocomplete: "new-password" }))}
        </details>
        <div class="row">${button(tr("Create wallet"), { variant: "primary" })}${button(tr("Cancel"), { action: "welcome", variant: "ghost" })}</div>
      </form>`;
  }

  private vImport() {
    return `
      <h1>${tr("Import")}</h1>
      <form data-form="import">
        ${field(tr("Your 24 words"), `<textarea name="seed" rows="4" autocomplete="off" autocapitalize="none" spellcheck="false" required autofocus></textarea>`)}
        <p class="fine">${tr("An account this wallet activated is found again automatically.")}</p>
        <details class="adv"><summary>Advanced</summary>
          ${field(tr("The 64-character seed from the koinos-pq command-line tool also works in the box above. For an account set up with that tool, give its address:"), input({ name: "pqwallet", class: "mono", autocomplete: "off", placeholder: "1…" }))}
        </details>
        <div class="row">${button(tr("Continue"), { variant: "primary" })}${button(tr("Cancel"), { action: "welcome", variant: "ghost" })}</div>
      </form>`;
  }

  /** Asks the device once per session whether biometrics can be used; re-renders the screen that asked. */
  private checkBio(screen: Screen) {
    if (this.bioAvailable !== null || this.bioChecking) return;
    this.bioChecking = true;
    void this.bio.biometry.available().then(
      (ok) => {
        this.bioAvailable = ok;
        this.bioChecking = false;
        if (this.s.screen === screen) this.render();
      },
      () => {
        this.bioAvailable = false;
        this.bioChecking = false;
      },
    );
  }
  /** Why biometrics cannot be turned on here, for the Settings page. */
  private bioUnavailableText(): string {
    return this.bio.biometry.lastReason === "enrol"
      ? tr("This phone has no fingerprint or face that Android's secure keystore accepts. Add a fingerprint in the phone's settings and come back; face unlock on many phones is not strong enough for a key.")
      : tr("Biometric unlock is not available on this device.");
  }

  private vUnlock() {
    const bio = this.native && biometricsEnabled(this.bio.blobs);
    if (bio) this.checkBio("unlock");
    return `
      <h1 class="wide" style="margin-top:40px">${tr("Unlock")}</h1>
      ${bio && this.bioAvailable === true ? `<div class="row" style="margin-top:0">${button(tr("Unlock with fingerprint or face"), { action: "bio-unlock", variant: "primary", block: true })}</div><p class="fine" style="margin:12px 0 0">${tr("Or type the passphrase.")}</p>` : ""}
      <form data-form="unlock">
        ${field(tr("Passphrase"), input({ name: "passphrase", type: "password", required: true, autofocus: !(bio && this.bioAvailable), autocomplete: "current-password" }))}
        <div class="row">${button(tr("Unlock"), { variant: bio && this.bioAvailable ? undefined : "primary", block: true })}</div>
      </form>
      <p class="fine" style="margin-top:24px">Lost the passphrase? ${linkButton(tr("Delete this wallet"), "delete-wallet")} and import your 24 words again.</p>`;
  }

  /** One line at the top of the Account tab: the account in use, and a dropdown to change it once there are several. */
  private accountPicker() {
    const items = this.visibleAccounts();
    const cur = this.account();
    if (items.length <= 1) return "";
    const kind = (a: Account) => (a.mode === "native" ? ` · ${tr("native")}` : a.mode === "watch" ? ` · ${tr("watch-only")}` : "");
    return `<label class="field acct-pick"><span>${tr("Account")}</span><select name="account">${items
      .map((a) => `<option value="${a.index}" ${cur && a.index === cur.index ? "selected" : ""}>${esc(a.label)} · ${esc(shortAddr(a.address))}${esc(kind(a))}</option>`)
      .join("")}</select></label>`;
  }

  /** On the Account tab: the next account holds funds but was never activated, with the way to finish it. */
  private waitingNotice(): string {
    const w = this.s.waiting[this.network.name];
    if (!w || !this.s.keys) return "";
    return `${notice("warn", tr("Account {n} holds {amount} {unit} but is not activated yet, so it is not in your account list. Nothing is lost: the funds are at its address.", { n: w.key + 1, amount: esc(fmtAmount(formatKoin(w.mana, 2))), unit: esc(this.unit()) }))}
      <div class="row tight" style="margin-bottom:12px">${button(tr("Finish activating account {n}", { n: w.key + 1 }), { action: "new-account", variant: "primary" })}</div>`;
  }

  /** The warning for an account that has a contract but is not what this wallet's activation leaves behind. */
  private checkNotice(a: Account): string {
    const c = this.s.checks[this.network.name]?.[a.address];
    if (!c || !c.meta) return ""; // not asked yet, or nothing installed here (another network's account)
    let out = "";
    if (!c.knownContract) out += notice("warn", tr("This account runs a contract this wallet does not know: another version of the account contract, or a different contract that answers the same way. The wallet cannot tell you what protects it."));
    if (!c.locked) out += notice("warn", tr("Not fully locked. Part of this account still answers to its first, ordinary key, not only to your post-quantum key, so it is not protected the way this wallet's accounts are. The lock step of the koinos-pq command-line tool finishes it."));
    return out;
  }

  private vHome() {
    const a = this.account();
    const s = this.s;
    if (!a) {
      return `
        ${section("01", tr("Account"))}
        <h1>${tr("Activate your account")}</h1>
        <p>${
          this.basic
            ? tr("Your wallet is ready. To start using it on <strong>{net}</strong>, send some {unit} to your account's address and the wallet does the rest.", { net: esc(this.network.name), unit: esc(this.unit()) })
            : tr("Your wallet has its post-quantum key. To use it on <strong>{net}</strong>, send some {unit} to your account's address and the wallet activates it.", { net: esc(this.network.name), unit: esc(this.unit()) })
        }</p>
        <div class="row">${button(tr("Show my account's address"), { action: "setup", variant: "primary" })}${button(tr("Settings"), { action: "settings" })}</div>`;
    }
    const unit = this.unit();
    if (this.basic) return this.vHomeBasic(a);
    const sig = a.mode === "native" ? "ML-DSA-44 · 3,733\u00a0B" : "ML-DSA-44 · 2,420\u00a0B"; // the size never splits from its unit
    return `
      ${section("01", tr("Account"), hexStrip(a.address))}
      ${this.accountPicker()}
      ${this.waitingNotice()}
      ${this.checkNotice(a)}
      ${card(`
        <span class="lbl">${esc(a.label)} · ${esc(this.network.name)}</span>
        ${addressStrip(a.address)}
        <div class="row tight">${button(tr("Copy"), { action: "copy", mini: true, data: { copy: a.address } })}${button(tr("Refresh"), { action: "refresh", variant: "ghost", mini: true })}${this.network.explorerAddress ? `<a class="btn ghost mini" href="${esc(this.network.explorerAddress(a.address))}" target="_blank" rel="noopener noreferrer">${tr("Explorer")}</a>` : ""}</div>
        <div style="margin-top:20px" id="home-balance">${balance(s.balance === null ? null : fmtAmount(formatKoin(s.balance)), unit)}</div>
        <div class="s" id="home-usd" style="margin-top:4px">${esc(this.usdLine())}</div>
        <div style="margin-top:12px">
          ${stat(tr("Mana"), `<span id="home-mana">${s.mana === null ? "…" : esc(fmtAmount(formatKoin(s.mana, 2)))}</span><span class="s sub" id="home-mana-full">${esc(this.manaFullLine())}</span>`)}
          ${stat(tr("Signature"), canSign(a) ? esc(sig) : "none here (watch-only)")}
        </div>
        <div class="actions">
          ${canSign(a) ? button(tr("Send"), { action: "send", variant: "primary" }) : button(tr("Watch-only"), { type: "button", disabled: true, title: tr("Watch-only: this wallet has no key for this address") })}
          ${button(tr("Receive"), { action: "receive" })}
          ${canSign(a) && this.network.pob ? button(tr("Burn for VHP"), { action: "burn" }) : ""}
        </div>`)}
      ${this.vTokens()}
      ${this.vCollectibles()}`;
  }

  /**
   * The Basic skin's home: what an everyday wallet shows and nothing else. The account's name with its short
   * address (a tap copies the whole one), the balance and its value, mana as a bar, and the actions. No block
   * number, no address bytes, no signature size; the full address is on the Receive screen.
   */
  private vHomeBasic(a: Account) {
    const s = this.s;
    return `
      ${this.accountPicker()}
      ${this.waitingNotice()}
      ${this.checkNotice(a)}
      ${card(`
        <div class="acct-head">
          <span class="name">${esc(a.label)}</span>
          <button class="chip" type="button" data-action="copy" data-copy="${esc(a.address)}" title="${tr("Copy address")}"><span>${esc(shortAddr(a.address))}</span><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg><span class="sr-only">${tr("Copy address")}</span></button>
        </div>
        <div style="margin-top:18px" id="home-balance">${balance(s.balance === null ? null : fmtAmount(formatKoin(s.balance)), this.unit())}</div>
        <div class="s" id="home-usd" style="margin-top:4px">${esc(this.usdLine())}</div>
        <div class="mana">
          <div class="top"><span>${tr("Mana")}</span><span id="home-mana">${esc(this.manaPercent())}</span></div>
          <div class="bar"><i id="home-mana-bar" style="width:${this.manaPercentNumber()}%"></i></div>
          <div class="hint" id="home-mana-full">${esc(this.manaNote())}</div>
        </div>
        <div class="actions">
          ${canSign(a) ? button(tr("Send"), { action: "send", variant: "primary" }) : button(tr("Watch-only"), { type: "button", disabled: true, title: tr("Watch-only: this wallet has no key for this address") })}
          ${button(tr("Receive"), { action: "receive" })}
        </div>
        <p class="fine acts" style="margin-top:12px">${linkButton(tr("Refresh"), "refresh")}${this.network.explorerAddress ? ` · <a class="link" href="${esc(this.network.explorerAddress(a.address))}" target="_blank" rel="noopener noreferrer">${tr("Explorer")}</a>` : ""}</p>`)}
      ${this.vTokens()}
      ${this.vCollectibles()}`;
  }
  /** Mana as a share of the most the account can hold, which is its balance: 0 to 100, or null while unknown. */
  private manaPercentNumber(): number {
    const { balance: b, mana: m } = this.s;
    if (b === null || m === null || b <= 0n) return 0;
    return Math.max(0, Math.min(100, Number((m * 100n) / b)));
  }
  private manaPercent(): string {
    return this.s.balance === null || this.s.mana === null ? "…" : `${this.manaPercentNumber()}%`;
  }
  /** Under the bar: how long until it is full, or in a few words what mana is for. */
  private manaNote(): string {
    return this.manaFullLine() || tr("Mana pays for your transactions and refills by itself.");
  }

  private vCollectibles(): string {
    const cols = this.collectionList();
    const rows = cols
      .map((c) => {
        const held = this.s.nft.tokens[c.address];
        const count = held === undefined || held === null ? "" : `<span class="s">${tr("{n} held", { n: held.length })}</span>`;
        return `<li>${tile(c.symbol || c.name)}<span class="grow"><span class="t">${esc(c.name || c.symbol)}</span> ${count}<br><span class="s">${esc(c.symbol)} · ${linkButton(tr("remove"), "collection-remove", { address: c.address })}</span></span>${button(tr("Open"), { action: "nft-collection", mini: true, data: { address: c.address } })}</li>`;
      })
      .join("");
    if (this.basic)
      return `
      ${section("03", tr("Collectibles"))}
      ${cols.length ? list(rows) : `<p class="mute">${tr("No collectibles yet.")}</p>`}
      <details class="more"><summary>${tr("Add a collection")}</summary>
        <form data-form="add-collection" class="field inline">
          <label><span>${tr("Contract address")}</span>${input({ name: "address", class: "mono", placeholder: "1…", autocomplete: "off", required: true })}</label>
          ${button(tr("Add"), { mini: true })}
        </form>
      </details>`;
    return `
      ${section("03", tr("Collectibles"), cols.length === 1 ? tr("1 collection") : tr("{n} collections", { n: cols.length }))}
      ${cols.length ? list(rows) : `<p class="mute">${tr("No collections yet. Add one by its contract address (KCS-5).")}</p>`}
      <form data-form="add-collection" class="field inline">
        <label><span>Add a collection by its contract address</span>${input({ name: "address", class: "mono", placeholder: "1…", autocomplete: "off", required: true })}</label>
        ${button(tr("Add"), { mini: true })}
      </form>`;
  }

  private nftTile(t: NftToken, meta: NftMetadata | null | undefined): string {
    const pic = meta?.image ? `<img src="${esc(meta.image)}" alt="" loading="lazy">` : `#${esc(t.label)}`;
    return `<button class="nft" type="button" data-action="nft-open" data-id="${esc(t.idHex)}" data-nft="${esc(t.idHex)}"><span class="pic">${pic}</span><span class="cap">${esc(meta?.name || `#${t.label}`)}<span class="s">#${esc(t.label)}</span></span></button>`;
  }

  private vNfts() {
    const addr = this.s.nft.collection ?? "";
    const col = this.collectionList().find((c) => c.address === addr);
    const held = this.s.nft.tokens[addr] ?? [];
    return `
      ${section("03", tr("Collectibles"), esc(col?.symbol ?? ""))}
      <h1>${esc(col?.name || col?.symbol || tr("Collection"))}</h1>
      ${held.length ? `<div class="nfts">${held.map((t) => this.nftTile(t, this.s.nft.meta[`${addr}:${t.idHex}`])).join("")}</div>` : `<p class="mute">${tr("This account holds nothing in this collection.")}</p>`}
      <div class="row">${button(tr("Back"), { action: "back-home", variant: "ghost" })}</div>`;
  }

  private vNft() {
    const t = this.s.nft.token;
    if (!t) return `<p>${tr("Nothing to show.")}</p>`;
    const col = this.collectionList().find((c) => c.address === t.collection);
    const meta = this.s.nft.meta[`${t.collection}:${t.idHex}`];
    const a = this.account();
    return `
      ${section("03", tr("Collectibles"), esc(col?.symbol ?? ""))}
      <div class="nft-hero">${meta?.image ? `<img src="${esc(meta.image)}" alt="">` : `#${esc(t.label)}`}</div>
      <h1>${esc(meta?.name || `#${t.label}`)}</h1>
      ${meta?.description ? `<p class="mute">${esc(meta.description)}</p>` : ""}
      <div style="margin-top:12px">${stat(tr("Collection"), esc(col?.name || shortAddr(t.collection)))}${stat(tr("Token id"), `#${esc(t.label)}`)}${this.basic ? "" : stat(tr("Contract"), esc(shortAddr(t.collection)))}</div>
      <div class="row">${a && canSign(a) ? button(tr("Send"), { action: "nft-send", variant: "primary" }) : ""}${button(tr("Back"), { action: "nft-back", variant: "ghost" })}</div>`;
  }

  private vNftSend() {
    const t = this.s.nft.token;
    if (!t) return `<p>${tr("Nothing to send.")}</p>`;
    const col = this.collectionList().find((c) => c.address === t.collection);
    const meta = this.s.nft.meta[`${t.collection}:${t.idHex}`];
    return `
      ${section("03", tr("Send"), esc(col?.symbol ?? ""))}
      <h1>${tr("Send {what}", { what: esc(meta?.name || `#${t.label}`) })}</h1>
      <form data-form="nft-send">
        <label class="field"><span>To</span><div class="withbtn">${input({ name: "to", class: "mono", autocomplete: "off", required: true, placeholder: "1…", autofocus: true, list: "contacts" })}${
          this.native ? button(`<span class="sr-only">Scan a QR code</span><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" style="stroke:currentColor;fill:none;stroke-width:1.75"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/><rect x="8" y="8" width="8" height="8"/></svg>`, { action: "scan", mini: true, title: tr("Scan a QR code") }) : ""
        }</div></label>
        <datalist id="contacts">${(this.s.book?.list() ?? []).map((c) => `<option value="${esc(c.address)}">${esc(c.name || short(c.address))}</option>`).join("")}</datalist>
        <p class="fine">${tr("The collectible leaves this account for good once the transaction is in a block. A first-time or look-alike recipient asks you to confirm it before anything is signed.")}</p>
        <div class="row">${button(this.basic ? tr("Send") : tr("Sign and send"), { variant: "primary" })}${button(tr("Back"), { action: "nft-token-back", variant: "ghost" })}</div>
      </form>`;
  }

  private vTokens(): string {
    const s = this.s;
    const tokens = this.tokenList();
    const shown = tokens.filter((t) => {
      if (t.address === this.network.koin || !s.hideZero) return true;
      const v = this.tokenBalance(t);
      return v === undefined || v === null || v > 0n;
    });
    const rows = shown
      .map(
        (t) =>
          `<li data-token="${esc(t.address)}">${tile(t.symbol)}<span class="grow"><span class="t">${esc(t.name)}</span><br><span class="s">${esc(t.symbol)}${t.custom ? ` · ${tr("added")} ${linkButton(tr("remove"), "token-remove", { address: t.address })}` : ""}</span></span><span class="amt">${esc(this.tokenAmount(t))}</span></li>`,
      )
      .join("");
    if (this.basic)
      return `
      ${section("02", tr("Tokens"))}
      ${list(rows)}
      <details class="more"><summary>${tr("Add a token")}</summary>
        <label class="check"><input type="checkbox" name="hideZero" ${s.hideZero ? "checked" : ""}> ${tr("Hide zero balances")}</label>
        <form data-form="add-token" class="field inline">
          <label><span>${tr("Contract address")}</span>${input({ name: "address", class: "mono", placeholder: "1…", autocomplete: "off", required: true })}</label>
          ${button(tr("Add"), { mini: true })}
        </form>
        <p class="fine">${tr("Name, symbol and decimals are read from the contract itself. The list is this wallet's own; nothing is fetched from anyone's server.")}</p>
      </details>`;
    return `
      ${section("02", tr("Tokens"), tr("{a} of {b}", { a: shown.length, b: tokens.length }))}
      <label class="check" style="margin-bottom:8px"><input type="checkbox" name="hideZero" ${s.hideZero ? "checked" : ""}> ${tr("Hide zero balances")}</label>
      ${list(rows)}
      <form data-form="add-token" class="field inline">
        <label><span>Add a token by its contract address</span>${input({ name: "address", class: "mono", placeholder: "1…", autocomplete: "off", required: true })}</label>
        ${button(tr("Add"), { mini: true })}
      </form>
      <p class="fine">${tr("Name, symbol and decimals are read from the contract itself. The list is this wallet's own; nothing is fetched from anyone's server.")}</p>`;
  }

  private vSend() {
    const a = this.account();
    const tokens = this.tokenList();
    const tok = this.currentSendToken();
    return `
      ${section("01", tr("Send"), `from <span class="mono">${esc(shortAddr(a?.address))}</span>`)}
      <h1>Send <span id="send-sym">${esc(tok.symbol)}</span></h1>
      <form data-form="send">
        ${field(tr("Token"), `<select name="token">${tokens.map((t) => `<option value="${esc(t.address)}" ${t.address === tok.address ? "selected" : ""}>${esc(t.symbol)} · ${esc(this.tokenAmount(t))}</option>`).join("")}</select>`)}
        <label class="field"><span>To</span><div class="withbtn">${input({ name: "to", class: "mono", autocomplete: "off", required: true, placeholder: "1…", autofocus: !this.s.sendTo, list: "contacts", value: this.s.sendTo ?? "" })}${
          this.native
            ? button(`<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" style="stroke:currentColor;fill:none;stroke-width:1.75"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/><rect x="8" y="8" width="8" height="8"/></svg><span class="sr-only">Scan a QR code</span>`, { action: "scan", mini: true, title: tr("Scan a QR code") })
            : ""
        }</div></label>
        <datalist id="contacts">${(this.s.book?.list() ?? []).map((c) => `<option value="${esc(c.address)}">${esc(c.name || short(c.address))}</option>`).join("")}</datalist>
        <label class="field"><span id="amount-label">${tr("Amount ({symbol})", { symbol: esc(tok.symbol) })}</span><div class="withbtn">${input({ name: "amount", class: "mono", inputmode: "decimal", autocomplete: "off", required: true, placeholder: "0.5" })}${button(tr("Max"), { action: "send-max", mini: true, title: tr("The most this account can send now") })}</div></label>
        <p class="fine">${
          this.basic
            ? tr("From {label} on {net}. A first-time or look-alike recipient asks you to confirm it before anything is signed.", { label: esc(a?.label ?? ""), net: esc(this.network.name) })
            : tr("From {label} on {net}, signed here with ML-DSA-44 ({sig}). A first-time or look-alike recipient asks you to confirm it before anything is signed.", { label: esc(a?.label ?? ""), net: esc(this.network.name), sig: a?.mode === "native" ? tr("3,733-byte native entry") : tr("2,420-byte signature") })
        }</p>
        <div class="row">${button(this.basic ? tr("Send") : tr("Sign and send"), { variant: "primary" })}${button(tr("Back"), { action: "back-home", variant: "ghost" })}</div>
      </form>`;
  }

  private vBurn() {
    const a = this.account();
    const s = this.s;
    const unit = esc(this.unit());
    const most = this.burnable(s.balance, s.mana);
    const amt = (v: bigint | null) => (v === null ? "…" : `${esc(fmtAmount(formatKoin(v)))} ${unit}`);
    return `
      ${section("01", tr("Burn"), `from <span class="mono">${esc(shortAddr(a?.address))}</span>`)}
      <h1>${tr("Burn {unit} for VHP", { unit })}</h1>
      <p>${tr("Burning turns {unit} into the same amount of VHP, one for one, in this account. VHP is what block producers put up to make blocks. It gives no mana.", { unit })}</p>
      ${notice("danger", tr("<strong>This cannot be undone.</strong> VHP only becomes {unit} again by producing blocks.", { unit }))}
      ${card(`${stat(tr("Balance"), amt(s.balance))}${stat(tr("Mana"), amt(s.mana))}${stat(tr("Most you can burn now"), `<span id="burn-most">${amt(most)}</span>`)}`)}
      <form data-form="burn">
        <label class="field"><span>${tr("Amount ({symbol})", { symbol: unit })}</span>${input({ name: "amount", class: "mono", inputmode: "decimal", autocomplete: "off", required: true, placeholder: "0.5", autofocus: true })}</label>
        ${check("understood", tr("I understand this cannot be undone"), false, "required")}
        <p class="fine">${tr("Only {unit} backed by mana can be burned, so mana spent on recent transactions has to recharge first. The wallet keeps {keep} {unit} back, because mana comes only from {unit} and every transaction needs some.", { unit, keep: formatKoin(BURN_KEEP) })}</p>
        <div class="row">${button(tr("Burn"), { variant: "danger" })}${button(tr("Back"), { action: "back-home", variant: "ghost" })}</div>
      </form>`;
  }

  private vSent() {
    const t = this.s.sent!;
    const link = this.network.explorerTx?.(t.txId);
    // Basic: the amount, how it went and a link to look it up. The transaction's id is only shown where no explorer can show it.
    if (this.basic)
      return `
      ${section("01", t.burned ? tr("Burn") : tr("Send"))}
      <h1>${t.waiting ? (t.burned ? tr("Burned, waiting for a block") : tr("Sent, waiting for a block")) : t.block ? (t.burned ? tr("Burned") : tr("Sent")) : tr("Submitted")}</h1>
      ${card(`<span class="lbl">${t.burned ? tr("Burned for the same amount of VHP") : tr("Sent")}</span><div class="bal"><span class="v" style="font-size:28px">${esc(fmtAmount(t.amount))}</span><span class="u">${esc(t.symbol)}</span></div>${link ? "" : `<span class="lbl" style="margin-top:12px">${tr("Transaction")}</span><code class="address addr sm box" style="color:var(--ink)">${esc(t.txId)}</code>`}`)}
      ${link ? `<p style="margin-top:12px"><a href="${esc(link)}" target="_blank" rel="noopener noreferrer">${tr("Open in explorer")}</a></p>` : ""}
      <div class="row">${button(tr("Done"), { action: "back-home", variant: "primary" })}</div>`;
    return `
      ${section("01", t.burned ? tr("Burn") : tr("Send"), t.waiting ? tr("waiting") : t.block ? tr("mined") : tr("submitted"))}
      <h1>${t.waiting ? (t.burned ? tr("Burned, waiting for a block") : tr("Sent, waiting for a block")) : t.block ? tr("Mined") : tr("Submitted")}</h1>
      ${card(`<span class="lbl">${t.burned ? tr("Burned for the same amount of VHP") : "Sent"}</span><div class="bal" style="margin-bottom:12px"><span class="v" style="font-size:28px">${esc(fmtAmount(t.amount))}</span><span class="u">${esc(t.symbol)}</span></div><span class="lbl">Transaction</span><code class="address addr sm box" style="color:var(--ink)">${esc(t.txId)}</code>
        <div style="margin-top:12px">${stat(tr("Signature entry"), `${esc(t.bytes)} B`)}${stat(tr("Mana used"), esc(t.rcUsed))}${t.block ? stat(tr("Block"), esc(fmtAmount(t.block))) : ""}</div>`)}
      ${this.network.autoBlocks ? "" : `<p class="fine" style="margin-top:12px">${tr("This network only makes blocks when the devnet script produces one.")}</p>`}
      ${link ? `<p style="margin-top:12px"><a href="${esc(link)}" target="_blank" rel="noopener noreferrer">${tr("Open in explorer")}</a></p>` : ""}
      <div class="row">${button(tr("Done"), { action: "back-home", variant: "primary" })}</div>`;
  }

  private vReceive() {
    const a = this.account();
    return `
      ${section("01", tr("Receive"), esc(a?.label ?? ""))}
      ${card(`
        <canvas id="qr" class="qr" width="220" height="220" aria-label="QR code of the address"></canvas>
        ${addressStrip(a?.address ?? "", { box: true })}
        <div class="row">${button(tr("Copy address"), { action: "copy", variant: "primary", data: { copy: a?.address ?? "" } })}${button(tr("Back"), { action: "back-home", variant: "ghost" })}</div>
        ${this.s.clipboardWipe ? `<p class="fine" style="margin-top:12px">The clipboard clears itself ${CLIPBOARD_WIPE_SECONDS} s after copying.</p>` : ""}`, `style="text-align:center"`)}`;
  }

  private vActivity() {
    const a = this.account();
    const h = this.s.history ?? [];
    const tokens = this.tokenList();
    const rows = h
      .map((i) => {
        // a transaction that moved none of this account's tokens (an approval, a call to a contract): Basic names it in words
        const plain = i.summary === "transaction" ? tr("Other transaction") : i.summary === "block produced" ? tr("Block produced") : i.summary;
        let main = `<span class="t">${esc(this.basic ? plain : i.summary)}</span>`;
        let amt = "";
        if (i.direction && i.contract && !i.valueBase) {
          const col = this.collectionList().find((c) => c.address === i.contract);
          const who = i.counterparty ? this.s.book?.get(i.counterparty)?.name || shortAddr(i.counterparty) : "?";
          const what = col ? esc(col.name || col.symbol) : `${tr("contract")} ${esc(shortAddr(i.contract))}`;
          main = `<span class="t">${i.direction === "out" ? tr("Sent a collectible") : tr("Received a collectible")}</span> <span class="s">${i.direction === "out" ? tr("to") : tr("from")} ${esc(who)} · ${what}${i.reverted ? " " + tr("(reverted)") : ""}</span>`;
        } else if (i.direction && i.valueBase) {
          const t = i.contract ? findToken(tokens, i.contract) : undefined;
          let value: string;
          try {
            value = t ? fmtAmount(formatUnits(BigInt(i.valueBase), t.decimals)) : fmtAmount(i.valueBase);
          } catch {
            value = "?";
          }
          const sym = t ? t.symbol : i.contract ? `${tr("units of")} ${shortAddr(i.contract)}` : "?";
          const who = i.counterparty ? this.s.book?.get(i.counterparty)?.name || shortAddr(i.counterparty) : "?";
          main = `<span class="t">${i.direction === "out" ? tr("Sent") : tr("Received")} ${esc(value)} ${esc(sym)}</span> <span class="s">${i.direction === "out" ? tr("to") : tr("from")} ${esc(who)}${i.reverted ? " " + tr("(reverted)") : ""}</span>`;
          amt = `<span class="amt">${i.direction === "out" ? "−" : "+"}${esc(value)}</span>`;
        } else if (i.burnedForVhp) {
          // a proof-of-burn conversion (this wallet's Burn screen, or any other way the account burned KOIN for VHP)
          let value: string;
          try {
            value = fmtAmount(formatKoin(BigInt(i.burnedForVhp)));
          } catch {
            value = "?";
          }
          main = `<span class="t">${tr("Burned")} ${esc(value)} ${esc(this.unit())}</span> <span class="s">${tr("for VHP")}${i.reverted ? " " + tr("(reverted)") : ""}</span>`;
          amt = `<span class="amt">−${esc(value)}</span>`;
        }
        // Basic leaves out the transaction's id and block number (the explorer link shows both)
        const meta = [!this.basic && i.txId ? esc(short(i.txId)) : "", !this.basic && i.blockHeight ? `block ${esc(fmtAmount(i.blockHeight))}` : "", i.transfers > 1 ? tr("{n} transfers in this transaction; one is shown", { n: i.transfers }) : ""].filter(Boolean).join(" · ");
        const explorer = i.txId && this.network.explorerTx ? this.network.explorerTx(i.txId) : null;
        const acts = [
          i.counterparty ? linkButton(tr("copy address"), "copy", { copy: i.counterparty }) : "",
          i.counterparty && i.direction === "in" && a?.mode === "pqwallet" ? linkButton(tr("send back"), "send-to", { address: i.counterparty }) : "",
          explorer ? `<a class="link" href="${esc(explorer)}" target="_blank" rel="noopener noreferrer">${tr("explorer")}</a>` : "",
        ].filter(Boolean);
        return listRow(`${main}${meta ? `<br><span class="s mono">${meta}</span>` : ""}${acts.length ? `<br><span class="s acts">${acts.join(" · ")}</span>` : ""}`, amt);
      })
      .join("");
    return `
      ${section("02", tr("Activity"), `<span class="mono">${esc(shortAddr(a?.address))}</span>`)}
      ${!a ? `<p class="mute">${tr("No account on {net} yet.", { net: esc(this.network.name) })}</p>` : h.length ? list(rows) : `<p class="mute">${tr("Nothing yet.")}</p>`}
      <div class="row tight">${button(tr("Refresh"), { action: "history", variant: "ghost", mini: true })}</div>`;
  }

  private vWalletConnect(): string {
    const on = !!this.wcProjectId();
    const sessions = this.s.wcSessions;
    const scanBtn = this.native && this.scanner ? button(`<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" style="stroke:currentColor;fill:none;stroke-width:1.75"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/><rect x="8" y="8" width="8" height="8"/></svg><span class="sr-only">${tr("Scan a WalletConnect code")}</span>`, { action: "wc-scan", mini: true, title: tr("Scan a WalletConnect code") }) : "";
    return `
      ${section(null, tr("WalletConnect"), on ? tr("on") : tr("off"))}
      <p class="fine">${tr("For dapps on another device or in another browser (KoinDX, Vortex Bridge): choose WalletConnect on the dapp, then scan its code here or paste the wc: link. Every request still comes to this wallet's approval sheet.")}</p>
      ${
        on
          ? `<form data-form="wc-pair" class="field inline">
              <label><span>${tr("Pairing link")}</span>${input({ name: "uri", class: "mono", autocomplete: "off", placeholder: "wc:…", required: true })}</label>
              ${scanBtn}${button(tr("Connect"), { mini: true })}
            </form>
            ${this.s.wcLog.length && !this.basic ? `<details class="wclog"><summary>${tr("WalletConnect log")}</summary><ul>${this.s.wcLog.map((l) => `<li>${esc(l)}</li>`).join("")}</ul></details>` : ""}
            ${sessions.length ? `${section(null, tr("Connected dapps"))}${list(sessions.map((w) => listRow(`<span class="t">${esc(w.name)}</span><br><span class="s mono">${esc(w.origin)}</span>`, linkButton(tr("disconnect"), "wc-disconnect", { topic: w.topic }))).join(""))}` : `<p class="mute">${tr("No dapp connected through WalletConnect.")}</p>`}`
          : `<p class="mute">${tr("Needs a free project id from cloud.reown.com, entered once under Settings › WalletConnect.")}</p>`
      }`;
  }
  /** The approval sheet, on top of whatever the Dapps tab shows (a page, or the list when a WalletConnect request comes in). */
  private approvalSheet(): string {
    const a = this.s.dapp.approval;
    if (!a) return "";
    const wc = (a.req.args?.wc ?? null) as { name?: string; chains?: string[] } | null;
    return `<div class="scrim" data-action="dapp-reject" data-key="${esc(a.key)}"></div><section class="sheet" role="dialog" aria-labelledby="req">
              <div class="grab" aria-hidden="true"></div>
              <div class="sheet-body">
                ${section(">", tr("Request"), esc(this.network.name))}
                ${this.originHeading(a.req.origin)}
                ${a.source === "wc" ? `<p class="fine">${tr("Through WalletConnect, as <strong>{name}</strong>.", { name: esc(a.via ?? "") })}${a.unverified ? ` <span class="warn-inline">${tr("The relay could not verify that this request really comes from that site. Check the address above against the dapp you are using.")}</span>` : ""}</p>` : ""}
                ${a.source === "wc" && a.startedBy && !sameSite(a.startedBy, a.req.origin) ? notice("danger", tr("This request says it comes from the address above, but it was started by the page {page}. Reject it unless you expected that.", { page: `<strong class="mono">${esc(a.startedBy)}</strong>` })) : ""}
                ${wc?.chains?.length ? `<p class="fine">${tr("The dapp asks for: {chains}.", { chains: esc(wc.chains.join(", ")) })}</p>` : ""}
                ${a.source === "wc" && a.mismatch ? notice("danger", tr("WalletConnect's own check says this request does NOT come from the address above: the site that sent it is a different one. Reject it unless you are certain what it is.")) : ""}
                ${a.plan && a.plan.signerAddress && a.req.command !== "getAccounts" ? this.signerLine(a.plan.signerAddress) : ""}
                ${a.plan ? describePlan(a.plan, this.s.tokens) : notice("danger", tr("This site sent a request the wallet will not sign. {why}", { why: esc(a.refused ?? "") }))}
                ${a.plan && !a.status ? this.accountChoice(a) : ""}
              </div>
              <div class="sheet-actions">
                ${
                  a.plan
                    ? a.status
                      ? notice("busy", esc(a.status))
                      : `<div class="row">${button(tr("Approve"), { action: "dapp-approve", variant: "primary", data: { key: a.key }, disabled: Date.now() - this.sheetShownAt < this.approveDelayMs })}${button(tr("Reject"), { action: "dapp-reject", variant: "ghost", data: { key: a.key } })}</div>`
                    : `<div class="row">${button(tr("Close"), { action: "dapp-reject", variant: "ghost", data: { key: a.key } })}</div>`
                }
              </div>
            </section>`;
  }

  /** Which of the user's accounts a signature is asked of, by the name the user knows it by (the sheet otherwise shows only an address). */
  private signerLine(address: string): string {
    const acct = this.accounts().find((x) => x.address === address);
    return acct ? `<p class="fine">${tr("Asked of your account:")} <strong>${esc(acct.label)}</strong></p>` : "";
  }
  /** The accounts that can be shown to a site: the ones this wallet signs for on the current network. */
  private shareable(): Account[] {
    return this.visibleAccounts().filter((a) => canSign(a));
  }
  /** The addresses ticked for the request on the sheet; before any tick, the account in use. */
  private picked(key: string): string[] {
    if (this.s.dappPick?.key === key) return this.s.dappPick.addresses;
    const options = this.shareable();
    const cur = this.account();
    return cur && options.some((a) => a.address === cur.address) ? [cur.address] : options.slice(0, 1).map((a) => a.address);
  }
  /** On a "see your accounts" request: which accounts this site gets. Tick boxes with several; with one, that one named. */
  private accountChoice(a: PendingApproval): string {
    if (a.req.command !== "getAccounts") return "";
    const options = this.shareable();
    if (options.length === 0) return `<p class="fine">${tr("This wallet has no account on {net} to show yet.", { net: esc(this.network.name) })}</p>`;
    if (options.length === 1) return `<p class="fine">${tr("It will see this account:")} <strong>${esc(options[0]!.label)}</strong> <span class="s mono">${esc(shortAddr(options[0]!.address))}</span></p>`;
    const on = this.picked(a.key);
    return `<fieldset class="pick"><legend class="fine">${tr("Choose the accounts this site may see:")}</legend>${options
      .map((o) => `<label class="check"><input type="checkbox" name="dapp-acct" value="${esc(o.address)}" ${on.includes(o.address) ? "checked" : ""}> ${esc(o.label)} <span class="s mono">${esc(shortAddr(o.address))}</span></label>`)
      .join("")}</fieldset>`;
  }

  private vDapps() {
    const d = this.s.dapp;
    if (!d.open || d.minimised) {
      const sites = this.s.sites?.list() ?? [];
      return `
        ${section("03", tr("Dapps"), tr("curated"))}
        ${d.open ? `<div class="row tight" style="margin-bottom:12px">${button(tr("Back to {page}", { page: esc(d.title || hostOf(d.url)) }), { action: "dapp-restore", variant: "primary" })}${button(tr("Close the page"), { action: "dapp-close", variant: "ghost" })}</div>
        <p class="fine" style="margin-bottom:12px">${tr("If this site will not connect again, reset it: what it stored on this phone is cleared and the page loads fresh. Nothing in the wallet changes.")} ${linkButton(tr("Reset this site"), "dapp-reset")}</p>` : ""}
        ${list((dappList as { dapps: Array<{ id: string; name: string; summary: string; url: string; tags?: string[] }> }).dapps
          // the wallet's own test page is a tester's tool: Basic leaves it out of the list (its address still works under "Or any address")
          .filter((x) => !(this.basic && x.tags?.includes("test")))
          .map((x) => `<li>${tile(x.name)}<span class="grow"><span class="t">${esc(x.name)}</span><br><span class="s">${esc(x.summary)}</span></span>${button(tr("Open"), { action: "dapp-open", mini: true, data: { url: x.url } })}</li>`).join(""))}
        <form data-form="dapp-open" class="field inline">
          <label><span>Or any address</span>${input({ name: "url", class: "mono", inputmode: "url", autocomplete: "off", placeholder: "https://…", required: true })}</label>
          ${button(tr("Go"), { mini: true })}
        </form>
        <p class="fine">${
          this.native
            ? tr("Sites see your account address only after you allow it, and every signature is approved here in the wallet, never on the page. The list is this wallet's own.")
            : isExtension()
              ? this.basic
                ? tr("Each opens in a new tab. Every request from the page comes back here for you to approve. The list is this wallet's own.")
                : tr("Each opens in a new tab. The page finds this wallet through window.kondor and every request comes back here for approval. The list is this wallet's own.")
              : tr("Each opens in a new tab. A web page cannot reach this wallet directly: connect it through WalletConnect below, or use the extension or the phone app. The list is this wallet's own.")
        }</p>
        ${this.vWalletConnect()}
        ${sites.length ? `${section(null, tr("Sites allowed to see your accounts"))}${list(sites.map((g) => listRow(`<span class="t mono">${esc(g.origin)}</span><br><span class="s">${tr("since {date}", { date: esc(g.allowedAt.slice(0, 10)) })}</span>`, linkButton(tr("forget"), "site-revoke", { origin: g.origin }))).join(""))}` : ""}
        ${this.approvalSheet()}`;
    }
    return `
      <div class="urlbar">
        ${button(tr("&larr;"), { action: "dapp-back", mini: true, title: tr("Back"), disabled: !d.canGoBack })}
        <form data-form="dapp-go" class="grow" style="flex:1 1 auto">${input({ name: "url", class: "in", inputmode: "url", autocomplete: "off", value: d.url, "aria-label": "Address" })}</form>
        ${button(tr("PC"), { action: "dapp-desktop", mini: true, title: tr("Desktop version of the page"), attrs: `aria-pressed="${d.desktop ? "true" : "false"}"` })}
        ${button(tr("&#9776;"), { action: "dapp-list", mini: true, title: tr("Dapps list and WalletConnect (the page stays open)") })}
        ${button(tr("&times;"), { action: "dapp-close", mini: true, title: tr("Close the page") })}
      </div>
      ${d.wcOffer ? card(`
        <p><strong class="mono">${esc(hostOf(d.wcOffer.origin || d.url))}</strong> ${tr("wants to connect through WalletConnect.")}</p>
        <p class="fine">${tr("The page asked without a tap on its connect button, so nothing has been started. Connect only if you were connecting your wallet to this site just now.")}</p>
        <div class="row tight">${button(tr("Connect"), { action: "wc-offer-accept", variant: "primary" })}${button(tr("Ignore"), { action: "wc-offer-ignore", variant: "ghost" })}</div>`) : ""}
      <div id="dapp-area" aria-hidden="true"></div>
      ${this.approvalSheet()}`;
  }

  /** The requesting site: its host in bold, the scheme muted, and a badge when it is not encrypted. */
  private originHeading(origin: string): string {
    let host = origin, scheme = "";
    try {
      const u = new URL(origin);
      host = u.host;
      scheme = u.protocol;
    } catch {
      /* shown as it came */
    }
    return `<h1 id="req" style="font-size:22px"><span class="rest">${esc(scheme ? `${scheme}//` : "")}</span><span class="host">${esc(host)}</span>${scheme === "http:" ? `<span class="badge-http">${tr("not encrypted")}</span>` : ""}</h1>`;
  }

  private vSettings() {
    const net = this.network.name;
    const items = this.accounts().filter((a) => a.mode === "pqwallet" || a.mode === "watch");
    const hasHere = this.visibleAccounts().some((a) => a.mode === "pqwallet");
    const sel = (name: string, options: Array<[string, string]>, current: string) =>
      `<select name="${name}">${options.map(([v, l]) => `<option value="${esc(v)}" ${v === current ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
    const basic = this.basic;
    const cur = this.account();
    // the WalletConnect project id: its own section in the detailed look, under Advanced in Basic (a built-in id works without it)
    const wcSettings = `
      ${section(null, tr("WalletConnect"), this.wcProjectId() ? tr("on") : tr("off"))}
      <p class="${basic ? "fine" : "mute"}">${tr("Connects dapps on other devices (KoinDX, Vortex Bridge) through the WalletConnect relay. It needs a project id: create a free one at cloud.reown.com and paste it here. The id is a public identifier, not a secret.")}</p>
      <form data-form="wc-project" class="field inline">
        <label><span>${tr("Project id")}</span>${input({ name: "projectId", class: "mono", autocomplete: "off", spellcheck: "false", value: pref.get(PREF_WC_PROJECT) ?? "", placeholder: WC_PROJECT_DEFAULT ? tr("built-in id in use") : "" })}</label>
        ${button(tr("Save"), { mini: true })}
      </form>`;
    const networks = networkChoices(basic, this.s.networkName);
    return `
      ${section("04", tr("Settings"), esc(__APP_VERSION__))}
      <h1>${tr("Settings")}</h1>
      ${section(null, tr("Accounts"))}
      ${
        items.length
          ? list(items.map((a) => listRow(`<span class="t">${esc(a.label)}</span>${a.mode === "watch" ? ` <span class="s">${tr("watch-only")}</span>` : ""}<br><span class="s mono">${esc(basic ? shortAddr(a.address) : a.address)}</span><br><span class="s acts">${linkButton(tr("rename"), "account-rename", { address: a.address })} · ${a.derived ? tr("found from your 24 words") : linkButton(tr("remove"), "remove-account", { index: a.index })}</span>`, "")).join(""))
          : `<p class="mute">${tr("No account on {net} yet.", { net: esc(net) })}</p>`
      }
      ${this.s.renaming && items.some((a) => a.address === this.s.renaming) ? `<form data-form="account-rename" class="field inline">
        <label><span>${tr("Name for {address}", { address: esc(shortAddr(this.s.renaming)) })}</span>${input({ name: "name", autocomplete: "off", maxlength: 32, autofocus: true, value: this.s.names?.get(this.s.renaming) ?? "" })}</label>
        ${button(tr("Save"), { mini: true })}${button(tr("Cancel"), { action: "account-rename-cancel", mini: true, variant: "ghost" })}
      </form>
      <p class="fine">${tr("Leave it empty to go back to the default name. Names stay on this device and are never shown to a site.")}</p>` : ""}
      ${hasHere ? "" : `<div class="row tight">${button(tr("Activate your account on {net}", { net: esc(net) }), { action: "setup", variant: "primary" })}</div>`}
      ${(this.s.detected[net] ?? []).some((f) => f.key === 0) ? `<div class="row tight">${button(tr("Create another account"), { action: "new-account" })}</div>
      <p class="fine">${tr("Another account under the same 24 words, with its own address and its own key. Like the first it has to be activated: you send it some {unit} and the wallet does the rest. Your 24 words bring every account back.", { unit: esc(this.unit()) })}</p>` : ""}
      <form data-form="watch" class="field inline">
        <label><span>Watch an address</span>${input({ name: "address", class: "mono", placeholder: "1…", autocomplete: "off", required: true })}</label>
        <label><span>Label</span>${input({ name: "label", placeholder: "optional", autocomplete: "off" })}</label>
        ${button(tr("Watch"))}
      </form>
      <p class="fine">${tr("See the balance, mana and activity of any address (your cold account, a friend's). No key, no sending.")}</p>

      ${section(null, tr("Security"))}
      ${
        this.native
          ? biometricsEnabled(this.bio.blobs)
            ? `<p class="mute">${tr("Biometric unlock is on. It opens the wallet that turned it on last; the passphrase always works too.")}</p><div class="row tight">${button(tr("Turn biometric unlock off"), { action: "bio-disable" })}</div>`
            : (this.checkBio("settings"), this.bioAvailable !== false)
              ? `<p class="mute">${tr("Unlock with fingerprint or face instead of typing the passphrase. The device keeps a wrapped copy of this wallet's key, never the passphrase or the words.")}</p><div class="row tight">${button(tr("Turn biometric unlock on"), { action: "bio-enable" })}</div>`
              : `<p class="mute">${this.bioUnavailableText()}</p>`
          : ""
      }
      <form data-form="autolock">
        ${check("lockOnHide", tr("Lock {s} s after this tab is hidden or the screen goes off", { s: HIDDEN_LOCK_SECONDS }), this.s.lockOnHide)}
        ${check("clipboardWipe", tr("Clear the clipboard {s} s after copying an address", { s: CLIPBOARD_WIPE_SECONDS }), this.s.clipboardWipe)}
        ${this.native ? check("blockCapture", tr("Block screenshots and screen recording of the whole app (the 24 words are always blocked)"), this.s.blockCapture) : ""}
        ${field(tr("Auto-lock after minutes without activity"), input({ name: "minutes", class: "mono", type: "number", min: 1, max: 120, value: this.s.autolockMinutes, style: "max-width:7em" }))}
        <div class="row tight">${button(tr("Save"))}</div>
      </form>

      <p class="mute" style="margin-top:12px">${tr("The passphrase that opens this wallet on this device can be changed. A passphrase chosen before the wallet checked their strength stays as weak as it was until it is.")}</p>
      <div class="row tight">${button(tr("Change the passphrase"), { action: "change-pass" })}</div>

      ${section(null, tr("Backup"))}
      <p class="mute">${tr("Show the 24 words again (asks for the passphrase).")}</p>
      <div class="row tight">${button(tr("Show recovery words"), { action: "export" })}</div>

      ${section(null, tr("Contacts"), tr("{n} saved", { n: this.s.book?.list().length ?? 0 }))}
      <p class="mute">${tr("Sending to an address you have never used, or one that merely resembles one you have, asks you to check it first.")}</p>
      <div class="row tight">${button(tr("Open contacts"), { action: "contacts" })}</div>

      ${section(null, tr("Duress wallet"))}
      <p class="mute">${tr("A second passphrase can open a separate, small wallet to show under pressure. It is chosen when a wallet is created or imported on this device and at no other time; this screen never says whether one exists, and nothing here can add or replace one.")}</p>
      <p class="fine">${tr("To add or change one: make sure you have your 24 words, delete the wallet from this device (Danger, below), import the words again and open \"Duress wallet\" on the passphrase screen. Contacts and the other things kept only on this device start empty after that.")}</p>

      ${basic ? "" : wcSettings}

      ${
        // Basic keeps the home card to Send and Receive; burning for VHP is for those who produce blocks, and lives here
        basic && cur && canSign(cur) && this.network.pob
          ? `${section(null, tr("Mining"))}
      <p class="mute">${tr("Burn {unit} from {label} for VHP, to take part in producing blocks (mining). Burning cannot be undone.", { unit: esc(this.unit()), label: esc(cur.label) })}</p>
      <div class="row tight">${button(tr("Burn for VHP"), { action: "burn" })}</div>`
          : ""
      }

      ${section(null, tr("Network"))}
      ${field(basic ? tr("Network") : tr("Node"), sel("network", networks, this.s.networkName))}
      ${net === "devnet" ? `<form data-form="devnet-rpc" class="field inline"><label><span>Devnet RPC</span>${input({ name: "rpc", class: "mono", value: pref.get(PREF_DEVNET_RPC) ?? "http://127.0.0.1:8080/" })}</label>${button(tr("Save"))}</form>` : ""}

      ${section(null, tr("Appearance"))}
      ${field(tr("Theme"), sel("theme", [["system", tr("Follow the system")], ["light", tr("Light")], ["dark", tr("Dark")], ["basic", tr("Basic")], ["graffiti", tr("Graffiti")]], this.s.theme))}
      ${field(tr("Wallpaper"), sel("wallpaper", [[WALL_NONE, tr("None")], ...WALLPAPERS.map((w): [string, string] => [w.id, tr(w.label)]), ...(this.ownWall ? [[WALL_CUSTOM, tr("Your own picture")] as [string, string]] : [])], this.s.wallpaper))}
      <div class="row tight">
        <label class="btn mini filepick">${tr("Use your own picture…")}<input type="file" name="wallpaper-file" accept="image/*" class="sr-only"></label>
        ${this.ownWall ? button(tr("Remove your picture"), { action: "wallpaper-remove", mini: true, variant: "ghost" }) : ""}
      </div>
      <p class="fine">${tr("A wallpaper sits faintly behind the wallet. Your own picture is shrunk and kept on this device only. It is never uploaded.")}</p>
      ${field(tr("Language"), sel("lang", LANGUAGES.map((l) => [l.code, l.name]), currentLanguage()))}

      ${section(null, tr("About"))}
      <p class="mute">${
        basic
          ? tr("Sparán {version}, a post-quantum wallet for Koinos. Open source. Your keys never leave this device. A test build, not audited.", { version: esc(__APP_VERSION__) })
          : tr("Sparán {version}, a post-quantum wallet for Koinos. Open source, MIT. Accounts are controlled by an ML-DSA-44 key (FIPS 204). Keys never leave this device. A test build, not audited.", { version: esc(__APP_VERSION__) })
      }</p>
      <p class="fine"><a href="https://wallet.koinosproof.com/privacy.html" target="_blank" rel="noopener noreferrer">${tr("Privacy")}</a> · <a href="https://github.com/Justyoureverydaynormalguybob/koinos-pq-wallet" target="_blank" rel="noopener noreferrer">${tr("Source code")}</a></p>

      <details class="adv"><summary>Advanced</summary>
        ${basic ? wcSettings : ""}
        ${section(null, tr("Add an account by address"))}
        <p class="fine">${tr("Only for an account set up with the koinos-pq command-line tool. Accounts this wallet activates are found automatically.")}</p>
        <form data-form="add-account" class="field inline">
          <label><span>Address</span>${input({ name: "address", class: "mono", placeholder: "1…", autocomplete: "off", required: true })}</label>
          <label><span>Label</span>${input({ name: "label", placeholder: "optional", autocomplete: "off" })}</label>
          ${button(tr("Add"))}
        </form>
        ${section(null, tr("Native post-quantum address"))}
        <p class="fine">${tr("The address of the key itself. It needs nodes that verify ML-DSA-44 directly, a proposed node change that runs on the devnet only. On mainnet and Harbinger it can receive but cannot spend, so do not send to it.")}</p>
        ${addressStrip(this.s.keys?.address ?? "", { size: "sm", box: true })}
        <div class="row tight">${button(tr("Check its balance on {net}", { net: esc(net) }), { action: "native-balance", mini: true })}</div>
      </details>

      ${(this.s.sites?.list().length ?? 0) > 0 ? `${section(null, tr("Sites allowed to see your accounts"))}${list(this.s.sites!.list().map((g) => listRow(`<span class="t mono">${esc(g.origin)}</span><br><span class="s">${tr("since {date}", { date: esc(g.allowedAt.slice(0, 10)) })}</span>`, linkButton(tr("forget"), "site-revoke", { origin: g.origin }))).join(""))}` : ""}

      ${section(null, tr("Danger"))}
      <div class="row tight">${button(tr("Delete wallet from this device"), { action: "delete-wallet", variant: "danger" })}</div>`;
  }

  private vSetup() {
    const st = this.s.setup;
    if (!st) return `<p>${tr("Nothing to activate.")}</p>`;
    const unit = this.unit();
    if (st.result) {
      const r = st.result;
      const link = (id: string | null) => (id && this.network.explorerTx ? `<a href="${esc(this.network.explorerTx(id))}" target="_blank" rel="noopener noreferrer">${esc(short(id))}</a>` : id ? `<code>${esc(short(id))}</code>` : "already done");
      return `
        ${section("01", tr("Account"), "ready")}
        <h1>${tr("Account ready")}</h1>
        ${addressStrip(r.account, { box: true })}
        <p style="margin-top:12px">${
          this.basic
            ? tr("Your account is active. From now on only this wallet, or your 24 words, can move what is in it.")
            : `${r.uploadTx && r.uploadTx === r.registerTx ? tr("Contract installed and key registered in one transaction, {tx}.", { tx: link(r.uploadTx) }) : tr("Contract installed {tx1}, key registered {tx2}.", { tx1: link(r.uploadTx), tx2: link(r.registerTx) })} ${tr("From now on only this wallet's post-quantum key can move this account.")}`
        }</p>
        <div class="row">${button(tr("Go to the account"), { action: "setup-done", variant: "primary" })}</div>`;
    }
    if (st.running) {
      return `
        ${section("01", tr("Account"), "activating")}
        <h1>${tr("Activating your account")}</h1>
        ${addressStrip(st.account, { box: true })}
        ${
          this.basic
            ? // the step in everyday words, without the transaction's id
              notice("busy", st.status?.step === "checking" ? tr("Checking your account") : st.status?.step === "verifying" || st.status?.step === "done" ? tr("Almost done") : tr("Activating your account"))
            : notice("busy", `${esc(st.status?.message ?? tr("Starting"))}${st.status?.txId ? ` <code>${esc(short(st.status.txId))}</code>` : ""}`)
        }
        <p class="fine">${this.basic ? tr("This usually takes under a minute. Keep this page open.") : tr("One transaction, waiting for its block; usually under a minute. Keep this page open.")}${this.network.autoBlocks ? "" : " " + tr("On the devnet, produce blocks with devnet/produce-block.mjs.")}</p>`;
    }
    const need = this.needed(st);
    const funded = need !== null && st.mana !== null && st.mana >= need;
    return `
      ${section("01", tr("Account"), "activate")}
      <h1>${st.key > 0 ? tr("Activate account {n}", { n: st.key + 1 }) : tr("Activate your account")}</h1>
      <p>${tr("This is your account's address on <strong>{net}</strong>. Send at least <strong class=\"mono\">{need} {unit}</strong> to it.", { net: esc(this.network.name), need: need === null ? "…" : esc(formatKoin(need, 2)), unit: esc(unit) })}</p>
      ${card(`
        <canvas id="qr-setup" class="qr" width="180" height="180" aria-label="QR code of your account's address"></canvas>
        ${addressStrip(st.account, { box: true })}
        <div class="row tight">${button(tr("Copy address"), { action: "copy", data: { copy: st.account } })}</div>`, `style="text-align:center"`)}
      <p id="setup-mana" class="${funded ? "note ok" : "mute"}" style="margin-top:12px">${need !== null ? esc(this.manaLine(st.mana, need)) : this.basic ? tr("Working out how much is needed…") : tr("Pricing the activation from the node…")}</p>
      ${st.key > 0 ? `<p style="margin-top:12px">${tr("Send it from your first account or from anywhere else. The {unit} stays yours in the new account. Until it is activated it is not in the account list; you can leave this screen and come back with Create another account, the address stays the same.", { unit: esc(unit) })}</p>${
        this.account() && canSign(this.account()!) ? `<div class="row tight">${button(tr("Send to it from {name}", { name: esc(this.account()!.label) }), { action: "send-to", data: { address: st.account } })}</div>` : ""
      }` : ""}
      ${st.failed ? `${notice("danger", tr("Activation stopped: {why}", { why: esc(st.failed) }))}<div class="row tight">${button(tr("Try again"), { action: "setup-retry", variant: "primary" })}</div>` : ""}
      ${
        this.basic
          ? `<p class="fine" style="margin-top:12px">${tr("As soon as it holds enough, the wallet activates the account by itself. The {unit} stays yours: activating costs a little mana, which refills by itself over five days. Keep this page open until it says the account is ready.", { unit: esc(unit) })}</p>
      <p class="fine">${tr("Good to know: this address is the same on every Koinos network, but it only has this wallet's protection on a network once you have activated it there. Do not keep funds at this address on a network where you have not activated it.")}</p>`
          : `<p class="fine" style="margin-top:12px">${tr("As soon as it holds enough, the wallet activates it by itself: it installs the post-quantum check on the account and registers your key, together in one transaction signed here. From then on only your 24 words can move the account. The {unit} stays yours; activation is paid with the account's mana, which refills over five days. Keep this page open until it says the account is ready.", { unit: esc(unit) })}</p>
      <p class="fine">${tr("Good to know: the activation is signed once with an ordinary (not post-quantum) key made from your words, and that publishes its public key. The same words give this same address on every Koinos network, so until the account is activated on another network too, that old kind of key is what controls the address there. Do not keep funds at this address on a network where you have not activated it.")}</p>`
      }
      <div class="row">${button(tr("Settings"), { action: "setup-cancel", variant: "ghost" })}</div>`;
  }

  private vSendConfirm() {
    const sc = this.s.sendCheck;
    if (!sc) return `<p>${tr("Nothing to confirm.")}</p>`;
    const look = sc.assessment.kind === "lookalike";
    const m = sc.assessment.match;
    const unit = sc.token.symbol;
    return `
      ${section("01", tr("Send"), look ? tr("stop") : tr("first time"))}
      <h1>${look ? tr("Stop: this address looks like one you use") : tr("First time sending here")}</h1>
      ${
        look && m
          ? notice("danger", `<p>${tr("<strong>Typed</strong>")}</p>${addressStrip(sc.to, { diffFrom: m.address })}
               <p style="margin-top:8px"><strong>${tr("Known: {name}", { name: esc(m.name || short(m.address)) })}</strong></p>${addressStrip(m.address)}
               <p style="margin-top:8px">${tr("It shares its first and last characters, which is how address-poisoning attacks work: the attacker hopes you copied theirs from your history by mistake.")}</p>`)
          : `${card(addressStrip(sc.to))}<p style="margin-top:12px">${tr("You have not sent to this address from this wallet before. Compare <em>every</em> character with the address the recipient gave you, not only the first and last few. Transfers cannot be undone.")}</p>`
      }
      <p class="mute" style="margin-top:8px">${sc.nft ? tr("Collectible <strong class=\"mono\">{unit} #{id}</strong>", { unit: esc(unit), id: esc(sc.nft.label) }) : tr("Amount <strong class=\"mono\">{amount} {unit}</strong>", { amount: esc(sc.amount), unit: esc(unit) })} ${tr("on {net}.", { net: esc(this.network.name) })}</p>
      <form data-form="send-confirm">
        ${
          look
            ? field(tr("If you are certain, type the last six characters of the address you want to pay"), input({ name: "tail", class: "mono", autocomplete: "off", required: true, autofocus: true, maxlength: 6, style: "max-width:9em" }))
            : `${check("checked", tr("I have compared the whole address"), false, "required")}
               ${field(tr("Save as a contact (optional)"), input({ name: "name", autocomplete: "off", placeholder: "name", maxlength: 40 }))}`
        }
        <div class="row">${button(look ? tr("Send anyway") : this.basic ? tr("Send") : tr("Sign and send"), { variant: look ? "danger" : "primary" })}${button(tr("Back"), { action: "send-cancel", variant: "ghost" })}</div>
      </form>`;
  }

  private vContacts() {
    const items = this.s.book?.list() ?? [];
    return `
      ${section("04", tr("Settings"), "contacts")}
      <h1>${tr("Contacts")}</h1>
      <p class="mute">${tr("Addresses this wallet has sent to, with the names you gave them. Kept on this device only, separately for each wallet.")}</p>
      ${
        items.length
          ? list(
              items
                .map(
                  (c) =>
                    `<li><form data-form="contact-rename" class="grow"><input type="hidden" name="address" value="${esc(c.address)}">
                       ${addressStrip(c.address, { size: "sm" })}
                       <div class="withbtn" style="margin-top:6px">${input({ name: "name", class: "in", value: c.name, placeholder: "name", maxlength: 40 })}${button(tr("Save"), { mini: true })}${button(tr("Remove"), { action: "contact-remove", variant: "ghost", mini: true, data: { address: c.address } })}</div>
                       <span class="s">${c.sends === 1 ? tr("1 send") : tr("{n} sends", { n: c.sends })}${c.lastSentAt ? tr(", last {date}", { date: esc(c.lastSentAt.slice(0, 10)) }) : ""}</span></form></li>`,
                )
                .join(""),
            )
          : `<p class="mute">${tr("No contacts yet. The first successful send to an address adds it.")}</p>`
      }
      <div class="row">${button(tr("Back"), { action: "settings", variant: "ghost" })}</div>`;
  }

  private vDuressWords() {
    const w = (this.s.pendingDecoy ?? "").split(" ");
    return `
      <h1>${tr("The duress wallet's 24 words")}</h1>
      ${card(words(w))}
      <p>${tr("Your wallet is saved, and so is the duress wallet: the duress passphrase opens it, your main passphrase opens yours. These are the duress wallet's own 24 words, shown this once. Write them down if you want to be able to recover it; losing them loses only the duress wallet.")}</p>
      <p class="fine">${tr("To look lived-in it needs a little KOIN and some use: unlock with the duress passphrase, activate its account and fund it like any new wallet.")}</p>
      <div class="row">${button(tr("Done"), { action: "duress-done", variant: "primary" })}</div>`;
  }

  private vChangePass() {
    return `
      ${section("04", tr("Settings"), "passphrase")}
      <h1>${tr("Change the passphrase")}</h1>
      <p>${tr("The passphrase that opens this wallet on this device. Your 24 words and your accounts stay the same. The wallet locks afterwards; unlock with the new passphrase.")}</p>
      <form data-form="change-pass">
        ${field(tr("Current passphrase"), input({ name: "current", type: "password", required: true, autofocus: true, autocomplete: "current-password" }))}
        ${field(tr("New passphrase ({n}+ characters)", { n: MIN_PASSPHRASE_LENGTH }), input({ name: "p1", type: "password", minlength: MIN_PASSPHRASE_LENGTH, required: true, autocomplete: "new-password" }))}
        <p class="fine" id="pw-strength" aria-live="polite" style="margin-top:-4px"></p>
        <p class="fine">${tr("Four or more unrelated words work well. Length counts for more than symbols.")}</p>
        ${field(tr("Repeat it"), input({ name: "p2", type: "password", minlength: MIN_PASSPHRASE_LENGTH, required: true, autocomplete: "new-password" }))}
        <div class="row">${button(tr("Change passphrase"), { variant: "primary" })}${button(tr("Cancel"), { action: "settings", variant: "ghost" })}</div>
      </form>`;
  }

  private vBioEnable() {
    return `
      ${section("04", tr("Settings"), "biometrics")}
      <h1>${tr("Biometric unlock")}</h1>
      <p>${this.basic ? tr("Type your passphrase once to turn it on. After that, your fingerprint or face opens the wallet.") : tr("Your passphrase, once, so this wallet's key can be wrapped under a key kept by the device and released by its fingerprint or face check.")}</p>
      <p class="fine">${tr("What is stored: the wrapped key, on this device only, never the passphrase or the 24 words. Biometrics open the wallet that turned them on last, whichever passphrase it has. Under pressure, turn them off or let the other wallet turn them on.")}</p>
      <form data-form="bio-enable">
        ${field(tr("Passphrase"), input({ name: "passphrase", type: "password", required: true, autofocus: true, autocomplete: "current-password" }))}
        <div class="row">${button(tr("Turn on"), { variant: "primary" })}${button(tr("Cancel"), { action: "bio-cancel", variant: "ghost" })}</div>
      </form>`;
  }

  private vSave() {
    const c = this.s.change;
    if (!c) return `<p>${tr("Nothing to save.")}</p>`;
    return `
      ${section("04", tr("Settings"), "confirm")}
      <h1>${esc(c.title)}</h1>
      <p>${esc(c.detail)}</p>
      <form data-form="save">
        ${field(tr("Passphrase (to save the change)"), input({ name: "passphrase", type: "password", required: true, autofocus: true, autocomplete: "off" }))}
        <div class="row">${button(tr("Save"), { variant: "primary" })}${button(tr("Cancel"), { action: "change-cancel", variant: "ghost" })}</div>
      </form>`;
  }

  private vExport() {
    if (this.s.exportWords) {
      return `
        ${section("04", tr("Settings"), "backup")}
        <h1>${tr("Your 24 words")}</h1>
        ${card(words(this.s.exportWords.split(" ")))}
        ${
          this.basic
            ? "" // the 24 words are the backup; the same secret in hex is for the command-line tool and only adds a second thing to leak
            : `<p class="fine" style="margin-top:12px">${tr("Seed (hex, for the command-line tool's key file):")}</p>
        <code class="address addr sm box">${esc(this.s.vault?.seedHex ?? "")}</code>`
        }
        <div class="row">${button(tr("Done"), { action: "settings", variant: "primary" })}</div>`;
    }
    return `
      ${section("04", tr("Settings"), "backup")}
      <h1>${tr("Show recovery words")}</h1>
      <form data-form="export">
        ${field(tr("Passphrase"), input({ name: "passphrase", type: "password", required: true, autofocus: true, autocomplete: "off" }))}
        <div class="row">${button(tr("Show"), { variant: "primary" })}${button(tr("Back"), { action: "settings", variant: "ghost" })}</div>
      </form>`;
  }
}
