#!/usr/bin/env node
// Install or remove the Antigravity Rune plugin in a Rune user plugins directory.
// Usage: node scripts/install-rune-plugin.mjs [--link] [--uninstall] [--dry-run]
//          [--target <dir>] [--channel dev|stable|beta|debug]

import { cpSync, existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ID = "opencode-agy-client";
const CHANNEL_APP_IDS = {
  dev: "rune-opencode",
  stable: "rune-opencode.stable",
  beta: "rune-opencode.beta",
  debug: "rune-opencode.debug",
};

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pluginSource = join(repoRoot, "src", "rune");

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function usage() {
  return [
    "usage: node scripts/install-rune-plugin.mjs [--link] [--uninstall] [--dry-run]",
    "         [--target <dir>] [--channel dev|stable|beta|debug]",
  ].join("\n");
}

function parseArgs(argv) {
  const options = { link: false, uninstall: false, dryRun: false, target: undefined, channel: "dev" };
  const valueFlags = new Map([
    ["--target", "target"],
    ["--channel", "channel"],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--link") {
      options.link = true;
      continue;
    }
    if (arg === "--uninstall") {
      options.uninstall = true;
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      console.log(usage());
      process.exit(0);
    }
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (!valueFlags.has(flag)) {
      fail(`unknown argument "${arg}"\n${usage()}`);
    }
    let value;
    if (eq === -1) {
      value = argv[i + 1];
      i += 1;
      if (value === undefined) fail(`${flag} requires a value`);
    } else {
      value = arg.slice(eq + 1);
    }
    if (value.trim() === "") fail(`${flag} requires a value`);
    options[valueFlags.get(flag)] = value;
  }
  if (!Object.prototype.hasOwnProperty.call(CHANNEL_APP_IDS, options.channel)) {
    fail(`unknown --channel "${options.channel}" (expected dev, stable, beta, or debug)`);
  }
  return options;
}

function platformDataDir(appId) {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (typeof appData !== "string" || appData.trim() === "") {
      fail("APPDATA is not set; pass --target <dir> or set RUNE_DIRS_ROOT");
    }
    return join(appData.trim(), appId);
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", appId);
  }
  const xdgDataHome = process.env.XDG_DATA_HOME;
  const dataHome =
    typeof xdgDataHome === "string" && xdgDataHome.trim() !== ""
      ? xdgDataHome.trim()
      : join(homedir(), ".local", "share");
  return join(dataHome, appId);
}

/** Resolves the destination folder: --target, then RUNE_DIRS_ROOT, then the platform data dir. */
function resolveDestination(options) {
  if (options.target !== undefined) return resolve(options.target);
  const dirsRoot = process.env.RUNE_DIRS_ROOT;
  if (typeof dirsRoot === "string" && dirsRoot.trim() !== "") {
    return join(resolve(dirsRoot.trim()), "plugins", PLUGIN_ID);
  }
  return join(platformDataDir(CHANNEL_APP_IDS[options.channel]), "plugins", PLUGIN_ID);
}

function removePath(target) {
  let stats;
  try {
    stats = lstatSync(target);
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
  if (stats.isSymbolicLink()) {
    unlinkSync(target);
  } else {
    rmSync(target, { recursive: true, force: true });
  }
  return true;
}

function install(source, target, link) {
  mkdirSync(dirname(target), { recursive: true });
  removePath(target);
  if (link) {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(source, target, linkType);
    return "symlink";
  }
  cpSync(source, target, { recursive: true, force: true });
  return "copy";
}

const options = parseArgs(process.argv.slice(2));
const target = resolveDestination(options);

if (options.uninstall) {
  const exists = existsSync(target);
  if (!exists) {
    console.log(`Rune plugin not installed: ${target}`);
    process.exit(0);
  }
  if (options.dryRun) {
    console.log(`Dry run: would remove ${target}`);
    process.exit(0);
  }
  removePath(target);
  console.log(`Removed Rune plugin: ${target}`);
  process.exit(0);
}

if (!existsSync(join(pluginSource, "plugin.toml"))) {
  fail(`Rune plugin source not found at ${pluginSource} (expected plugin.toml)`);
}

const mode = options.link ? "symlink" : "copy";

if (options.dryRun) {
  console.log(`Dry run: would install ${pluginSource} -> ${target} (${mode})`);
  process.exit(0);
}

const installedMode = install(pluginSource, target, options.link);
console.log(`Installed Rune plugin: ${target} (${installedMode} from ${pluginSource})`);
