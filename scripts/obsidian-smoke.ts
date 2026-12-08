/* Headless smoke test of the plugin's Obsidian load path: instantiate the
 * plugin against a mock Obsidian API, run onload(), build the settings tab,
 * and exercise credential seal/unlock — catching runtime crashes that the type
 * checker can't. Run:
 *   npx esbuild scripts/obsidian-smoke.ts --bundle --platform=node --format=cjs \
 *     --alias:obsidian=./scripts/_mock-obsidian.ts --outfile=/tmp/smoke.cjs && node /tmp/smoke.cjs
 */
import GoogleSyncPlugin from "../src/main";
import { SyncController } from "../src/SyncController";
import { HashCache } from "../src/obsidian/HashCache";
import { Platform, Setting, SettingGroup, notices, renderedText } from "obsidian";

/** The shape of a declarative setting definition, as far as this test inspects it. */
interface SettingDef {
  name?: string;
  desc?: unknown;
  heading?: string;
  visible?: boolean | (() => boolean);
  control?: { type: string; key: string };
  render?: (setting: Setting, group: SettingGroup) => void | (() => void);
  items?: SettingDef[];
}

/** What a walk of the definition tree observed. */
interface Walked {
  headings: string[];
  controls: string[];
  rendered: number;
  hidden: number;
}
const fresh = (): Walked => ({ headings: [], controls: [], rendered: 0, hidden: 0 });

// Obsidian runs in a browser/Electron renderer; provide the globals the plugin uses.
(globalThis as unknown as { window: unknown }).window = {
  setInterval: () => 1,
  clearInterval: () => {},
  open: () => {},
};
(globalThis as unknown as { document: unknown }).document = { visibilityState: "visible" };

/** Callbacks handed to workspace.onLayoutReady, so a test can fire "Obsidian finished opening". */
const layoutReady: (() => unknown)[] = [];

function makeEl(): Record<string, unknown> {
  return { empty() {}, createEl() { return makeEl(); }, createDiv() { return makeEl(); }, setText() {} };
}
function makeApp(): unknown {
  return {
    vault: {
      configDir: ".obsidian",
      getName: () => "Test Vault",
      getFiles: () => [],
      getFileByPath: () => null,
      getFolderByPath: () => null,
      adapter: {
        readBinary: async () => new ArrayBuffer(0),
        writeBinary: async () => {},
        exists: async () => true,
        mkdir: async () => {},
        remove: async () => {},
        trashSystem: async () => true,
        trashLocal: async () => {},
      },
      on: () => ({}),
    },
    workspace: {
      onLayoutReady: (cb: () => unknown) => void layoutReady.push(cb),
    },
    // Obsidian's per-device storage (never synced) — one Map per app, i.e. per device.
    ...(() => {
      const local = new Map<string, unknown>();
      return {
        loadLocalStorage: (k: string) => (local.has(k) ? local.get(k) : null),
        saveLocalStorage: (k: string, v: unknown) => void local.set(k, v),
      };
    })(),
  };
}

let pass = 0;
let fail = 0;
const check = (label: string, ok: boolean): void => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
};
const throwsAsync = async (fn: () => Promise<unknown>): Promise<boolean> => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};

async function main(): Promise<void> {
  const plugin = new (GoogleSyncPlugin as unknown as new (a: unknown, m: unknown) => Record<string, unknown>)(
    makeApp(),
    { id: "google-sync", name: "Google Sync", version: "0.1.0" }
  ) as Record<string, unknown> & Record<string, any>;

  let onloadOk = true;
  try {
    await plugin.onload();
  } catch (e) {
    onloadOk = false;
    console.log("    onload threw:", (e as Error).message);
  }
  check("onload() runs without throwing", onloadOk);
  const cmdIds = (plugin._commands as { id: string }[]).map((c) => c.id);
  check("registers sync-now + lock commands", cmdIds.includes("sync-now") && cmdIds.includes("lock"));
  check("registers a ribbon + a settings tab", plugin._ribbons.length === 1 && plugin._settingTabs.length === 1);
  check("registers vault events for on-change auto-sync", plugin._events.length >= 3);
  const handlers = plugin._protocolHandlers as { action: string }[];
  check("registers exactly one obsidian:// handler, for google-cloud-sync-auth", handlers.length === 1 && handlers[0].action === "google-cloud-sync-auth");
  let callbackOk = true;
  try {
    await plugin.onAuthCallback({ action: "google-cloud-sync-auth", code: "4/x", state: "s" });
  } catch {
    callbackOk = false;
  }
  check(
    "a callback with no sign-in in progress becomes a notice, not a throw",
    callbackOk && plugin.settings.driveToken === null && notices.some((n) => n.includes("No sign-in in progress"))
  );

  // ---- declarative settings (Obsidian 1.13+) ----
  // The tab no longer implements display(); it returns definitions and the
  // framework renders them. So walk the returned tree the way Obsidian would:
  // evaluate every `visible` predicate, read every bound control value, and run
  // every `render` callback. Calling display() here would prove nothing — the
  // base-class method is a no-op.
  const tab = plugin._settingTabs[0] as {
    getSettingDefinitions: () => SettingDef[];
    getControlValue: (k: string) => unknown;
    setControlValue: (k: string, v: unknown) => void | Promise<void>;
  };

  const walk = (items: SettingDef[], seen: Walked): Walked => {
    for (const item of items) {
      if (typeof item.visible === "function" && !item.visible()) {
        seen.hidden++;
        continue;
      }
      if (item.heading) seen.headings.push(item.heading);
      if (item.control) {
        seen.controls.push(item.control.key);
        tab.getControlValue(item.control.key); // must not throw
      }
      if (item.render) {
        item.render(new Setting(), new SettingGroup());
        seen.rendered++;
      }
      if (item.items) walk(item.items, seen);
    }
    return seen;
  };

  let defsOk = true;
  let collapsed: Walked = fresh();
  try {
    collapsed = walk(tab.getSettingDefinitions(), fresh());
  } catch (e) {
    defsOk = false;
    console.log("    getSettingDefinitions walk threw:", (e as Error).message);
  }
  check("settings definitions build + render with no backend enabled", defsOk);
  console.log(
    `    collapsed: ${collapsed.controls.length} controls, ${collapsed.rendered} render rows, ` +
      `${collapsed.hidden} hidden, headings=[${collapsed.headings.join(", ")}]`
  );
  // Guards the walk itself: an empty definition tree would satisfy every
  // assertion below by vacuous truth, so require it to be substantial.
  check(
    "the walk actually visited a substantial tree",
    collapsed.controls.length >= 5 && collapsed.rendered >= 2 && collapsed.headings.length >= 3
  );
  check(
    "plugin name is not used as a settings heading",
    collapsed.headings.length > 0 && !collapsed.headings.some((h) => h.toLowerCase() === "google sync")
  );

  let expandedOk = true;
  let expanded: Walked = fresh();
  try {
    plugin.settings.driveEnabled = true;
    plugin.settings.gcsEnabled = true;
    plugin.settings.driveToken = { enc: false, data: "d" };
    plugin.settings.gcsToken = { enc: false, data: "g" };
    plugin.settings.autoSync = true;
    expanded = walk(tab.getSettingDefinitions(), fresh()); // both backends + advanced pages + disconnect
    plugin.settings.driveEnabled = false;
    plugin.settings.gcsEnabled = false;
    plugin.settings.driveToken = null;
    plugin.settings.gcsToken = null;
    plugin.settings.autoSync = false;
  } catch (e) {
    expandedOk = false;
    console.log("    expanded walk threw:", (e as Error).message);
  }
  check("settings definitions build + render with both backends connected", expandedOk);
  console.log(
    `    expanded:  ${expanded.controls.length} controls, ${expanded.rendered} render rows, ` +
      `${expanded.hidden} hidden, headings=[${expanded.headings.join(", ")}]`
  );
  // Obsidian identifies a page by `id ?? name` among the pages of its tab or
  // parent page, across groups, and warns in the console on a collision.
  // Groups are transparent for this scope; a page opens a new one.
  const pageIdClashes = (items: any[]): string[] => {
    const clashes: string[] = [];
    const scan = (list: any[], ids: Set<string>) => {
      for (const it of list ?? []) {
        if (it?.type === "page") {
          const id = it.id ?? it.name;
          if (ids.has(id)) clashes.push(id);
          ids.add(id);
          scan(it.items, new Set());
        } else if (it?.items) {
          scan(it.items, ids);
        }
      }
    };
    scan(items, new Set());
    return clashes;
  };
  let clashes: string[] = ["<walk failed>"];
  try {
    plugin.settings.driveEnabled = true;
    plugin.settings.gcsEnabled = true;
    clashes = pageIdClashes(tab.getSettingDefinitions() as any[]);
  } finally {
    plugin.settings.driveEnabled = false;
    plugin.settings.gcsEnabled = false;
  }
  if (clashes.length) console.log("    duplicate page ids:", clashes.join(", "));
  check("settings page ids are unique among siblings (no console warning)", clashes.length === 0);
  check(
    "enabling a backend reveals more rows than it hides",
    expanded.controls.length > collapsed.controls.length && expanded.rendered > collapsed.rendered
  );
  check(
    "every bound control key exists in settings",
    expanded.controls.length > 0 && expanded.controls.every((k) => k in plugin.settings)
  );

  // Writing through the declarative binding must persist and stay typed.
  let bindOk = true;
  try {
    await tab.setControlValue("syncFolder", "  Notes/Sub  ");
    await tab.setControlValue("autoSyncIntervalMinutes", 42);
    await tab.setControlValue("driveScopeLevel", "full");
  } catch (e) {
    bindOk = false;
    console.log("    setControlValue threw:", (e as Error).message);
  }
  check(
    "setControlValue writes, trims and coerces",
    bindOk &&
      plugin.settings.syncFolder === "Notes/Sub" &&
      plugin.settings.autoSyncIntervalMinutes === 42 &&
      plugin.settings.driveScopeLevel === "full"
  );
  // A blank folder name must fall back to the default, not persist as "".
  await tab.setControlValue("appFolderName", "   ");
  check("blank folder name falls back to the default", plugin.settings.appFolderName === "Obsidian Sync");
  plugin.settings.syncFolder = "";
  plugin.settings.driveScopeLevel = "file";

  // No credential may be baked into the build any more.
  check(
    "no OAuth client is bundled — the user supplies their own",
    plugin.controller.hasOAuthClient === false && plugin.settings.oauthClientId === ""
  );
  plugin.settings.driveToken = { enc: false, data: "legacy" };
  check(
    "a legacy token with no client id asks the user to reconnect",
    plugin.controller.needsReconnectForOwnClient === true
  );
  plugin.settings.driveToken = null;

  // ---- credentials: passphrase is OPTIONAL ----
  plugin.settings.gcsEnabled = true;
  plugin.settings.bucket = "test-bucket";

  // (1) no passphrase → plaintext, ready immediately, no salt
  await plugin.controller.saveGcsCredentials("GOOGACCESSID", "secret-A");
  check(
    "no-passphrase save → plaintext (not encrypted), ready, no salt written",
    plugin.settings.gcsSecret?.enc === false &&
      plugin.settings.gcsSecret?.data === "secret-A" &&
      plugin.controller.ready === true &&
      plugin.settings.salt === null
  );
  // simulate a restart: a fresh controller over the same settings, prepare() with NO passphrase
  {
    const fresh = new SyncController(makeApp() as never, plugin.settings, async () => {});
    await fresh.prepare();
    check("after 'restart', plaintext creds auto-load (ready, no passphrase prompt)", fresh.ready === true);
  }

  // (2) with passphrase → encrypted at rest
  await plugin.controller.saveGcsCredentials("GOOGACCESSID", "secret-B", "pw-123");
  check(
    "passphrase save → sealed (not plaintext), salt set",
    plugin.settings.gcsSecret?.enc === true &&
      !plugin.settings.gcsSecret?.data.includes("secret-B") &&
      typeof plugin.settings.salt === "string"
  );
  plugin.controller.lock();
  check("after lock, encrypted creds are locked (not ready)", plugin.controller.ready === false);
  await plugin.controller.prepare("pw-123");
  check("prepare(correct passphrase) unlocks → ready", plugin.controller.ready === true);
  plugin.controller.lock();
  check("prepare(wrong passphrase) fails", await throwsAsync(() => plugin.controller.prepare("wrong-pass")));

  // (3) auto-sync while locked is a quiet no-op
  plugin.controller.lock();
  let autoOk = true;
  try {
    await plugin.runSync(true);
  } catch {
    autoOk = false;
  }
  check("auto-sync while locked is a quiet no-op", autoOk);

  // (4) the OAuth-client rows follow the platform: Web application + redirect URI on the phone, unchanged on desktop
  const flat = (items: SettingDef[]): SettingDef[] => items.flatMap((i) => [i, ...flat(i.items ?? [])]);
  plugin.settings.oauthClientId = "";
  Object.assign(Platform, { isMobileApp: true, isDesktopApp: false, isMobile: true });
  renderedText.length = 0;
  let mobileOk = true;
  let mobileDefs: SettingDef[] = [];
  let mobile: Walked = fresh();
  try {
    mobileDefs = tab.getSettingDefinitions();
    mobile = walk(mobileDefs, fresh());
  } catch (e) {
    mobileOk = false;
    console.log("    mobile walk threw:", (e as Error).message);
  }
  check("mobile: settings build + render", mobileOk);
  check('mobile: set-up steps name the "Web application" client type', renderedText.some((t) => t.includes('"Web application"')));
  check("mobile: shows the redirect URI to register", flat(mobileDefs).find((i) => i.name === "Redirect URI")?.desc === plugin.controller.redirectUri);
  check("mobile: a self-hosted redirect page is a bound setting", mobile.controls.includes("oauthRedirectPage"));
  Object.assign(Platform, { isMobileApp: false, isDesktopApp: true, isMobile: false });
  renderedText.length = 0;
  const desktopDefs = tab.getSettingDefinitions();
  const desktop = walk(desktopDefs, fresh());
  check(
    'desktop: unchanged — "Desktop app" steps, no redirect rows',
    renderedText.some((t) => t.includes('"Desktop app"')) && !desktop.controls.includes("oauthRedirectPage") && !flat(desktopDefs).some((i) => i.name === "Redirect URI")
  );

  // (5) mobile onload: a hash cache is loaded (an unreadable file just means an empty one) and vault events keep it honest
  check("desktop: no hash cache", plugin.controller.hashCache === undefined);
  Object.assign(Platform, { isMobileApp: true, isDesktopApp: false, isMobile: true });
  const phone = new (GoogleSyncPlugin as unknown as new (a: unknown, m: unknown) => Record<string, any>)(makeApp(), {
    id: "google-cloud-sync",
    name: "Google Sync",
    version: "0.8.0",
    dir: ".obsidian/plugins/google-cloud-sync",
  });
  let phoneOk = true;
  try {
    await phone.onload();
  } catch (e) {
    phoneOk = false;
    console.log("    mobile onload threw:", (e as Error).message);
  }
  check("mobile: onload runs (cache file unreadable → empty cache, no throw)", phoneOk);
  check("mobile: the controller gets a hash cache", phone.controller?.hashCache instanceof HashCache);
  check("mobile: local reads are capped; desktop: not", phone.controller?.maxConcurrentReads === 4 && plugin.controller.maxConcurrentReads === undefined);
  check("mobile: vault modify/delete/rename are wired to evict cache entries", (phone._events as unknown[]).length >= (plugin._events as unknown[]).length + 3);
  const resume = (phone._domEvents as { type: string; cb: () => unknown }[]).filter((e) => e.type === "visibilitychange");
  check("mobile: syncs on open (onLayoutReady) and on return to the foreground (visibilitychange)", layoutReady.length === 1 && resume.length === 1);
  let resumeOk = true;
  try {
    phone.settings.autoSync = true;
    await layoutReady[0]();
    await resume[0].cb();
  } catch (e) {
    resumeOk = false;
    console.log("    resume trigger threw:", (e as Error).message);
  }
  check("mobile: firing the resume triggers while unconfigured is a quiet no-op", resumeOk);

  // (6) settings that arrived from another device (a synced .obsidian folder) must not start syncing on their own
  const emptyReport = { uploaded: [], downloaded: [], deletedLocal: [], deletedRemote: [], conflicts: [], errors: [] };
  let phoneSyncs = 0;
  phone.controller.sync = async () => {
    phoneSyncs++;
    return emptyReport;
  };
  phone.settings.driveEnabled = true;
  phone.settings.driveToken = { enc: false, data: "desktop-refresh-token" }; // as if data.json came from the desktop
  await phone.controller.prepare();
  const sharedNotice = () => flat(phone._settingTabs[0].getSettingDefinitions()).find((i: SettingDef) => i.heading === "Settings from another device");
  const noticeShown = () => {
    const n = sharedNotice();
    return !!n && (typeof n.visible !== "function" || n.visible());
  };
  await phone.runSync(true);
  check("mobile, settings from another device: automatic sync does not run", phone.controller.ready === true && phoneSyncs === 0);
  check("mobile, settings from another device: settings say so", noticeShown());
  {
    // The config folder is user-configurable: the notice must name the real one, never a hard-coded `.obsidian`.
    const vault = phone.app.vault as { configDir: string };
    const savedDir = vault.configDir;
    const savedManifestDir = phone.manifest.dir;
    vault.configDir = ".mycfg";
    phone.manifest.dir = ".mycfg/plugins/google-cloud-sync";
    const row = flat(sharedNotice()?.items ?? []).find((i: SettingDef) => typeof i.desc === "string");
    const desc = String(row?.desc ?? "");
    check("notice names the vault's configured config folder and plugin folder", desc.includes(".mycfg") && desc.includes(".mycfg/plugins/google-cloud-sync") && !desc.includes(".obsidian"));
    vault.configDir = savedDir;
    phone.manifest.dir = savedManifestDir;
  }
  await phone.runSync(false); // the user presses Sync now on this phone
  check("mobile: Sync now runs and sets this phone up", phoneSyncs === 1 && phone.settings.syncDevices.length === 1);
  await phone.runSync(true);
  check("mobile, set up here: automatic sync runs, notice gone", phoneSyncs === 2 && !noticeShown());
  const otherPhone = new (GoogleSyncPlugin as unknown as new (a: unknown, m: unknown) => Record<string, any>)(makeApp(), { id: "google-cloud-sync", name: "Google Sync", version: "0.8.0" });
  await otherPhone.onload();
  Object.assign(otherPhone.settings, JSON.parse(JSON.stringify(phone.settings))); // the same data.json, synced to a second phone
  await otherPhone.controller.prepare();
  let otherSyncs = 0;
  otherPhone.controller.sync = async () => {
    otherSyncs++;
    return emptyReport;
  };
  await otherPhone.runSync(true);
  check("mobile: a second phone with the same data.json is not set up by the first", otherSyncs === 0);
  otherPhone.onunload();
  phone.onunload();
  Object.assign(Platform, { isMobileApp: false, isDesktopApp: true, isMobile: false });

  // desktop is never gated: 0.7.3 behaviour
  let desktopSyncs = 0;
  const realSync = plugin.controller.sync;
  plugin.controller.sync = async () => {
    desktopSyncs++;
    return emptyReport;
  };
  plugin.settings.driveEnabled = true;
  plugin.settings.driveToken = { enc: false, data: "d" };
  await plugin.controller.prepare();
  await plugin.runSync(true);
  check("desktop: automatic sync is not gated, no device bookkeeping", desktopSyncs === 1 && plugin.settings.syncDevices.length === 0 && !flat(tab.getSettingDefinitions()).some((i) => i.heading === "Settings from another device"));
  plugin.controller.sync = realSync;

  plugin.onunload();
  console.log(`\n=== obsidian smoke: ${fail === 0 ? "ALL PASS" : fail + " FAILED"} (${pass} passed) ===`);
  if (fail) process.exitCode = 1;
}

main().catch((e) => {
  console.error("smoke crashed:", (e as Error).message);
  process.exitCode = 1;
});
