// Steam games, straight from the Steam client on this PC (no API key, works with a private profile):
//   - the registry value Steam sets while you play (RunningAppID) → any game launched through Steam
//   - your Steam libraries (libraryfolders.vdf + appmanifest_*.acf) → a program running from a game's
//     install folder counts too, even if you started it without Steam
// The Steam store says whether an app is a game; a few always-running Steam apps are skipped.
import { execFile } from "node:child_process";
import { readFile, writeFile, readdir } from "node:fs/promises";
import path from "node:path";

const INDEX_EVERY = 10 * 60_000;
// Steam apps that run all day but aren't games (Steam itself calls Wallpaper Engine a "game")
const NOT_GAMES = new Set([431960, 250820, 993090, 629520, 228980, 1070560, 1391110, 1628350, 1493710, 1826330, 2180100]);
const GAME_TYPES = new Set(["game", "demo", "mod", "beta"]);
// helper programs that sit in game folders: crash reporters, installers, redistributables
const HELPER = /crash|report|unins|setup|install|redist|dxsetup|directx|dotnetfx|prereq|cefsharp|webhelper|helper\.exe$|vc_?redist/i;

const header = (appid) => `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/header.jpg`;
const run = (cmd, args) =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout: 5000 }, (err, out) => resolve(err ? "" : out)));

/** @param typesFile where app types from the Steam store are cached */
export function createSteamLocal({ typesFile }) {
  const apps = new Map(); // appid -> { appid, name, dir (lowercase install folder) }
  const byDir = new Map(); // lowercase install folder -> app
  const exeIndex = new Map(); // lowercase exe name -> [app] (exes found inside game folders)
  let indexedAt = 0;
  let indexing = null;
  let steamPath = null;
  let types = null; // appid -> { type, name, at }

  async function findSteam() {
    if (steamPath || process.platform !== "win32") return steamPath;
    const out = await run("reg", ["query", "HKCU\\Software\\Valve\\Steam", "/v", "SteamPath"]);
    steamPath = out.match(/SteamPath\s+REG_SZ\s+(.+)/)?.[1]?.trim() || "C:/Program Files (x86)/Steam";
    return steamPath;
  }

  // exe names inside a game folder, a few levels deep (where games keep their binaries)
  async function exesIn(dir, depth = 0, found = []) {
    if (depth > 4 || found.length > 300) return found;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return found;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!/^(_commonredist|redist|redistributables|directx|support|__installer)$/i.test(e.name)) await exesIn(path.join(dir, e.name), depth + 1, found);
      } else if (e.name.toLowerCase().endsWith(".exe") && !HELPER.test(e.name)) found.push(e.name.toLowerCase());
    }
    return found;
  }

  async function reindex() {
    const root = await findSteam();
    if (!root) return;
    let libs = [root];
    try {
      const vdf = await readFile(path.join(root, "steamapps", "libraryfolders.vdf"), "utf8");
      libs = [...new Set([root, ...[...vdf.matchAll(/"path"\s+"([^"]+)"/g)].map((m) => m[1].replace(/\\\\/g, "\\"))])];
    } catch {}
    apps.clear();
    byDir.clear();
    exeIndex.clear();
    for (const lib of libs) {
      let files = [];
      try {
        files = (await readdir(path.join(lib, "steamapps"))).filter((f) => /^appmanifest_\d+\.acf$/.test(f));
      } catch {
        continue;
      }
      for (const f of files) {
        try {
          const acf = await readFile(path.join(lib, "steamapps", f), "utf8");
          const appid = Number(acf.match(/"appid"\s+"(\d+)"/)?.[1]);
          const name = acf.match(/"name"\s+"([^"]+)"/)?.[1];
          const dir = acf.match(/"installdir"\s+"([^"]+)"/)?.[1];
          if (!appid || !name || !dir || NOT_GAMES.has(appid)) continue;
          const app = { appid, name, dir: dir.toLowerCase() };
          apps.set(appid, app);
          byDir.set(app.dir, app);
          for (const exe of await exesIn(path.join(lib, "steamapps", "common", dir))) {
            const list = exeIndex.get(exe) ?? [];
            if (!list.includes(app)) exeIndex.set(exe, [...list, app]);
          }
        } catch {}
      }
    }
    indexedAt = Date.now();
  }

  const ensureIndex = () => {
    if (Date.now() - indexedAt > INDEX_EVERY) indexing ??= reindex().finally(() => (indexing = null));
    return indexedAt ? Promise.resolve() : indexing;
  };

  // Is this Steam app a game? Asked once per app (cached); unknown (offline) counts as a game.
  async function isGame(appid) {
    if (NOT_GAMES.has(appid)) return false;
    if (!types) types = JSON.parse(await readFile(typesFile, "utf8").catch(() => "{}"));
    const known = types[appid];
    if (known && (known.type || Date.now() - known.at < 3600e3)) return !known.type || GAME_TYPES.has(known.type);
    try {
      const res = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appid}&filters=basic`, { signal: AbortSignal.timeout(8000) });
      const d = (await res.json())?.[appid]?.data;
      types[appid] = { type: d?.type ?? null, name: d?.name ?? null, at: Date.now() };
      writeFile(typesFile, JSON.stringify(types)).catch(() => {});
      return !d?.type || GAME_TYPES.has(d.type);
    } catch {
      types[appid] = { type: null, name: null, at: Date.now() }; // try again in an hour
      return true;
    }
  }

  const hit = (app, exe) => ({ name: app.name, icon: header(app.appid), exe, appid: app.appid, source: "steam-local" });

  /**
   * The Steam game running now, or null.
   * @param procs   [{ exe, pid }] running processes
   * @param pathsOf async (procs) => Map pid → full path (lowercase, "/" separators; "" if hidden)
   * @param ignore  Set of exe names / "steam:<appid>" the user marked "Not a game"
   */
  async function detect(procs, pathsOf, ignore) {
    if (process.platform !== "win32") return null;
    await ensureIndex();
    const blocked = (app, exe) => ignore.has(`steam:${app.appid}`) || (exe && ignore.has(exe));

    // 1. what Steam itself says is running (only while Steam runs, so a stale value after a crash is ignored)
    if (procs.some((p) => p.exe === "steam.exe")) {
      const id = Number.parseInt((await run("reg", ["query", "HKCU\\Software\\Valve\\Steam", "/v", "RunningAppID"])).match(/RunningAppID\s+REG_DWORD\s+(0x[0-9a-f]+)/i)?.[1] ?? "0", 16);
      if (id && (await isGame(id))) {
        const app = apps.get(id) ?? { appid: id, name: types?.[id]?.name ?? `Steam app ${id}` };
        const proc = procs.find((p) => exeIndex.get(p.exe)?.some((a) => a.appid === id));
        if (!blocked(app, proc?.exe)) return hit(app, proc?.exe ?? `steam:${id}`);
      }
    }

    // 2. a program running from inside a Steam game's install folder
    const cands = procs.filter((p) => exeIndex.has(p.exe) && !ignore.has(p.exe));
    if (!cands.length) return null;
    const paths = await pathsOf(cands);
    for (const p of cands) {
      const dir = paths.get(p.pid)?.match(/\/steamapps\/common\/([^/]+)\//)?.[1];
      const app = dir && byDir.get(dir);
      if (app && !blocked(app, p.exe) && (await isGame(app.appid))) return hit(app, p.exe);
    }
    return null;
  }

  return {
    detect,
    ready: () => (process.platform === "win32" ? ensureIndex() : Promise.resolve()),
    wants: (exe) => exeIndex.has(exe), // could this program be a Steam game? (then its path is needed)
    info: () => ({ steamGames: apps.size }),
  };
}
