import bridgeSource from "../ext/bridge.js" with { type: "text" };
import { writeConfig } from "./config.ts";
import { APWError, BROWSER_PROFILE_PATH, EXTENSION_PATH, Status } from "./const.ts";

const HOME = Deno.env.get("HOME")!;
const APPLE_MANIFEST = "/Library/Google/Chrome/NativeMessagingHosts/com.apple.passwordmanager.json";
const EXTENSION_ID = "pejdijmoenmkgeppbflobdenhhabjlaj";
const BACKGROUND = "background.js";

export interface Browser {
  id: string;
  name: string;
  app: string;
  bin: string;
  profile: string;
  dataPath: string;
  brewCask: string;
}

function browser(id: string, name: string, app: string, dataDir: string, brewCask: string): Browser {
  return {
    id,
    name,
    app: `/Applications/${app}.app`,
    bin: `/Applications/${app}.app/Contents/MacOS/${app}`,
    profile: `${BROWSER_PROFILE_PATH}/${id}`,
    dataPath: `${HOME}/Library/Application Support/${dataDir}`,
    brewCask,
  };
}

export const BROWSERS = [
  browser("chromium", "Ungoogled Chromium", "Chromium", "Chromium", "ungoogled-chromium"),
  browser("edge", "Microsoft Edge", "Microsoft Edge", "Microsoft Edge", "microsoft-edge"),
  browser("brave", "Brave", "Brave Browser", "BraveSoftware/Brave-Browser", "brave-browser"),
  browser("chrome", "Google Chrome", "Google Chrome", "Google/Chrome", "google-chrome"),
];

function exists(path: string): boolean {
  try {
    Deno.statSync(path);
    return true;
  } catch {
    return false;
  }
}

function directories(path: string): string[] {
  try {
    return [...Deno.readDirSync(path)].filter((entry) => entry.isDirectory).map((entry) => entry.name);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
}

function remove(path: string): void {
  try {
    Deno.removeSync(path, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

function copyDirectory(source: string, target: string): void {
  Deno.mkdirSync(target, { recursive: true });
  for (const entry of Deno.readDirSync(source)) {
    const from = `${source}/${entry.name}`;
    const to = `${target}/${entry.name}`;
    if (entry.isDirectory) {
      copyDirectory(from, to);
    } else if (entry.isFile) {
      Deno.copyFileSync(from, to);
    }
  }
}

function extensionSource(): string | undefined {
  for (const { dataPath } of BROWSERS) {
    for (const profile of directories(dataPath)) {
      const base = `${dataPath}/${profile}/Extensions/${EXTENSION_ID}`;
      const version = directories(base).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1);
      if (!version) continue;
      const path = `${base}/${version}`;
      if (exists(`${path}/${BACKGROUND}`)) return path;
    }
  }
}

function buildExtension(config: { port: number; token: string }): void {
  const background = `${EXTENSION_PATH}/${BACKGROUND}`;
  const orig = `${background}.orig`;

  if (!exists(orig)) {
    const source = extensionSource();
    if (!source) {
      throw new APWError(
        Status.GENERIC_ERROR,
        "Apple Passwords extension not found. Install it from the Chrome Web Store.",
      );
    }
    remove(EXTENSION_PATH);
    Deno.mkdirSync(EXTENSION_PATH, { recursive: true });
    copyDirectory(source, EXTENSION_PATH);
    remove(`${EXTENSION_PATH}/_metadata`);
    Deno.copyFileSync(background, orig);
    writeConfig({ extensionVersion: source.split("/").at(-1)!, extensionPath: source });
  }

  Deno.writeTextFileSync(
    background,
    `${Deno.readTextFileSync(orig)}\nself.APW_CONFIG = ${JSON.stringify(config)};\n${bridgeSource}\n`,
  );
}

function readFile(path: string): string | undefined {
  try {
    return Deno.readTextFileSync(path);
  } catch {
    return undefined;
  }
}

// macOS LaunchServices treats every process started from an app bundle as an instance of that app. A Dock click or
// `open -a` on the browser is sent to an instance that is already running, so the headless instance at the same path
// receives it and opens an invisible window, and the user's own browser never appears. Running the headless instance
// from a private clone of the bundle makes it a separate app to LaunchServices, so the user's browser opens normally.
// An APFS clone shares storage with the original and keeps the code signature, and it is refreshed after the browser
// updates. If the bundle cannot be cloned (for example, it is on another volume), use the original binary as before.
async function managedBinary(browser: Browser): Promise<string> {
  const parent = `${BROWSER_PROFILE_PATH}/apps`;
  const name = browser.app.split("/").at(-1)!;
  const target = `${parent}/${name}`;
  const executable = browser.bin.slice(browser.app.length);
  const plist = "/Contents/Info.plist";
  const current = readFile(`${browser.app}${plist}`);
  if (current && current === readFile(`${target}${plist}`) && exists(`${target}${executable}`)) {
    return `${target}${executable}`;
  }

  Deno.mkdirSync(parent, { recursive: true });
  const fallback = (reason: string) => {
    console.warn(`[apw] using ${browser.bin} directly (${reason}); a Dock click may not open ${browser.name} windows`);
    return browser.bin;
  };
  // `cp -c` falls back to a full copy when cloning is unsupported, so require the same volume before trying.
  if (Deno.statSync(browser.app).dev !== Deno.statSync(parent).dev) return fallback("browser is on another volume");

  const staging = `${parent}/.${name}.${Deno.pid}`;
  remove(staging);
  const { success } = await new Deno.Command("/bin/cp", { args: ["-cR", browser.app, staging], stderr: "null" })
    .output();
  if (!success || !exists(`${staging}${executable}`)) {
    remove(staging);
    return fallback("could not clone the app bundle");
  }
  remove(target);
  Deno.renameSync(staging, target);
  return `${target}${executable}`;
}

export function installedBrowsers(): Browser[] {
  return BROWSERS.filter(({ bin }) => exists(bin));
}

async function debuggerUrl(port: number): Promise<string> {
  const endpoint = `http://127.0.0.1:${port}/json/version`;
  for (let attempt = 0; attempt < 60; attempt++) {
    const data = await fetch(endpoint).then((response) => response.json()).catch(() => ({}));
    if (data.webSocketDebuggerUrl) return data.webSocketDebuggerUrl;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Browser DevTools endpoint did not start");
}

async function loadExtension(port: number): Promise<void> {
  const socket = new WebSocket(await debuggerUrl(port));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Extensions.loadUnpacked timed out")), 15_000);
      const finish = (error?: Error) => {
        clearTimeout(timer);
        error ? reject(error) : resolve();
      };
      socket.onerror = () => finish(new Error("DevTools connection failed"));
      socket.onopen = () =>
        socket.send(JSON.stringify({
          id: 1,
          method: "Extensions.loadUnpacked",
          params: { path: EXTENSION_PATH },
        }));
      socket.onmessage = (event) => {
        const message = JSON.parse(event.data as string);
        if (message.id === 1) finish(message.error && new Error(message.error.message));
      };
    });
  } finally {
    socket.close();
  }
}

export async function launchBrowser(
  browser: Browser,
  config: { port: number; token: string },
): Promise<Deno.ChildProcess> {
  buildExtension(config);
  remove(browser.profile);
  const hosts = `${browser.profile}/NativeMessagingHosts`;
  Deno.mkdirSync(hosts, { recursive: true });
  Deno.copyFileSync(APPLE_MANIFEST, `${hosts}/com.apple.passwordmanager.json`);

  const port = 9500 + Math.floor(Math.random() * 400);
  const child = new Deno.Command(await managedBinary(browser), {
    args: [
      `--user-data-dir=${browser.profile}`,
      `--remote-debugging-port=${port}`,
      "--remote-allow-origins=*",
      "--enable-unsafe-extension-debugging",
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
    ],
    stdout: "null",
    stderr: "null",
  }).spawn();

  try {
    await loadExtension(port);
    return child;
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
}
