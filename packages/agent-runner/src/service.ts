import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ServiceProfile {
  /** Directory for runner.log and runner.pid (defaults to `~/.nootion`). */
  dataDir?: string;
  /** Optional profile/account suffix for multi-user or multi-account isolation on the same machine. */
  serviceId?: string;
  /** CLI selector flag passed to runner.mjs (`--profile` by default, `--account` for managed accounts). */
  cliFlag?: "--profile" | "--account";
  /** Value passed after `cliFlag` (defaults to `serviceId`). */
  cliValue?: string;
  /** Extra isolated environment variables forwarded to the OS service (e.g. CLAUDE_CONFIG_DIR, GEMINI_CLI_HOME). */
  env?: Record<string, string>;
}

const selectorArgs = (profile?: ServiceProfile): string[] => {
  const val = profile?.cliValue ?? profile?.serviceId;
  if (!val) return [];
  return [profile?.cliFlag ?? "--profile", val];
};

const LABEL = "com.nootion.runner";

const labelOf = (serviceId?: string) => (serviceId ? `${LABEL}.${serviceId}` : LABEL);
const unitNameOf = (serviceId?: string) => (serviceId ? `nootion-runner-${serviceId}.service` : "nootion-runner.service");
const dataAt = (home: string, file: string, profile?: ServiceProfile) => path.join(profile?.dataDir ?? path.join(home, ".nootion"), file);
const scriptAt = (home: string) => path.join(home, ".nootion", "runner.mjs");
const plist = (home: string, serviceId?: string) => path.join(home, "Library", "LaunchAgents", `${labelOf(serviceId)}.plist`);
const unit = (home: string, serviceId?: string) => path.join(home, ".config", "systemd", "user", unitNameOf(serviceId));
/** For root, as on a server, where nobody logs in. */
const systemUnit = (serviceId?: string) => `/etc/systemd/system/${unitNameOf(serviceId)}`;

/** What starts with the computer is set for the person's own home only: never from a copy of it, as in a test. */
const isOwnHome = (home: string) => path.resolve(home) === path.resolve(os.userInfo().homedir);
const isRoot = () => process.getuid?.() === 0;

const output = (binary: string, args: string[], input?: string): string | null => {
  try {
    return execFileSync(binary, args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "ignore"] });
  } catch {
    return null;
  }
};

const quietly = (binary: string, args: string[]): boolean => {
  try {
    execFileSync(binary, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const FORWARDED_ENV_KEYS = [
  "LANG",
  "LC_ALL",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "COPILOT_HOME",
  "GEMINI_CLI_HOME",
  "NOOTION_PROFILE",
  "NOOTION_ACCOUNT_ID",
  "NOOTION_DATA_DIR",
  "NOOTION_CLI_CONFIG_DIR",
  "NOOTION_DISABLE_QUOTA_PROBE",
  "NOOTION_CLI_MAX_CONCURRENT",
] as const;

/** What macOS starts at login: the runner in the Aqua GUI session (for Keychain access), inheriting HOME/USER/SHELL/TMPDIR and PATH. */
export function launchAgent(home: string, node: string, searchPath: string, env: NodeJS.ProcessEnv = process.env, profile?: ServiceProfile): string {
  const label = labelOf(profile?.serviceId);
  const log = dataAt(home, "runner.log", profile);
  const sel = selectorArgs(profile);
  const profileArgs = sel.map((a) => `<string>${xml(a)}</string>`).join("");
  const mergedEnv: Record<string, string | undefined> = { ...env, ...(profile?.env ?? {}) };
  let user = mergedEnv.USER || mergedEnv.LOGNAME || "";
  let shell = mergedEnv.SHELL || "";
  try {
    const info = os.userInfo();
    if (!user) user = info.username;
    if (!shell && info.shell) shell = info.shell;
  } catch {
    // Ignore when userInfo cannot be read.
  }
  const vars: [string, string][] = [
    ["PATH", searchPath],
    ["HOME", home],
    ...(user ? ([["USER", user], ["LOGNAME", user]] as [string, string][]) : []),
    ...(shell ? ([["SHELL", shell]] as [string, string][]) : []),
    ...(mergedEnv.TMPDIR ? ([["TMPDIR", mergedEnv.TMPDIR]] as [string, string][]) : []),
    ...FORWARDED_ENV_KEYS.flatMap((k) => (mergedEnv[k] ? ([[k, mergedEnv[k]!]] as [string, string][]) : [])),
  ];
  const seen = new Set(vars.map(([k]) => k));
  for (const [k, v] of Object.entries(profile?.env ?? {})) {
    if (v && !seen.has(k)) vars.push([k, v]);
  }
  const envXml = vars.map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProgramArguments</key>
  <array><string>${xml(node)}</string><string>${xml(scriptAt(home))}</string><string>--background</string>${profileArgs}</array>
  <key>EnvironmentVariables</key><dict>${envXml}</dict>
  <key>WorkingDirectory</key><string>${xml(home)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

/** The same for systemd, whose quoted values take their backslashes, quotes and percents escaped. */
export function systemdUnit(home: string, node: string, searchPath: string, system = false, profile?: ServiceProfile): string {
  const quoted = (text: string) => `"${text.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%")}"`;
  const log = dataAt(home, "runner.log", profile).replace(/%/g, "%%");
  const sel = selectorArgs(profile);
  const profileArgs = sel.length ? ` ${sel[0]} ${quoted(sel[1]!)}` : "";
  const extraEnv = Object.entries(profile?.env ?? {})
    .map(([k, v]) => ` ${quoted(`${k}=${v}`)}`)
    .join("");
  return `[Unit]
Description=Nootion agents${profile?.serviceId ? ` (${profile.serviceId})` : ""}
${system ? "Wants=network-online.target\nAfter=network-online.target\n" : ""}StartLimitIntervalSec=0

[Service]
ExecStart=${quoted(node)} ${quoted(scriptAt(home))} --background${profileArgs}
Environment=${quoted(`PATH=${searchPath}`)} ${quoted(`HOME=${home}`)}${extraEnv}
StandardOutput=append:${log}
StandardError=append:${log}
WorkingDirectory=${home.replace(/%/g, "%%")}
Restart=on-failure
RestartSec=30

[Install]
WantedBy=${system ? "multi-user" : "default"}.target
`;
}

/**
 * The crontab of someone with the runner in it, for a Linux that has cron but no systemd to ask: it is started with the
 * computer, and again within ten minutes if it went away. Without it when `node` is empty.
 */
export function withCron(crontab: string, home: string, node: string, searchPath: string, profile?: ServiceProfile): string {
  const mark = profile?.serviceId ? `# nootion-runner ${home} ${profile.serviceId}` : `# nootion-runner ${home}`;
  const kept = crontab
    .trimEnd()
    .split("\n")
    .filter((line) => !line.endsWith(mark));
  const quoted = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
  const sel = selectorArgs(profile);
  const profileArgs = sel.length ? ` ${sel[0]} ${quoted(sel[1]!)}` : "";
  // A percent sign ends the command in a crontab.
  const command = `PATH=${quoted(searchPath)} ${quoted(node)} ${quoted(scriptAt(home))} ensure${profileArgs} >/dev/null 2>&1 ${mark}`.replace(/%/g, "\\%");
  const text = [...kept, ...(node ? [`@reboot ${command}`, `*/10 * * * * ${command}`] : [])].join("\n").trim();
  return text ? `${text}\n` : "";
}

/** Sets or clears what cron starts. False when there is no cron at work. */
function setCron(home: string, on: boolean, profile?: ServiceProfile): boolean {
  if (process.platform !== "linux" || !isOwnHome(home)) return false;
  if (on && !["cron", "crond", "busybox crond"].some((name) => output("pgrep", [name.includes(" ") ? "-f" : "-x", name]))) return false;
  const now = output("crontab", ["-l"]) ?? "";
  const next = withCron(now, home, on ? process.execPath : "", process.env.PATH ?? "", profile);
  return next.trim() === now.trim() || output("crontab", ["-"], next) !== null;
}

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

/** Sets or clears what Windows starts at login. */
function setWindowsLogin(home: string, on: boolean, profile?: ServiceProfile): boolean {
  if (process.platform !== "win32" || !isOwnHome(home)) return false;
  const valueName = profile?.serviceId ? `NootionRunner-${profile.serviceId}` : "NootionRunner";
  if (!on) return quietly("reg", ["delete", RUN_KEY, "/v", valueName, "/f"]);
  const quoted = (text: string) => `'${text.replace(/'/g, "''")}'`;
  const sel = selectorArgs(profile);
  const profileArgs = sel.length ? ` ${sel[0]} ${quoted(sel[1]!)}` : "";
  const command = `powershell -NoProfile -WindowStyle Hidden -Command "& ${quoted(process.execPath)} ${quoted(scriptAt(home))} ensure${profileArgs}"`;
  return quietly("reg", ["add", RUN_KEY, "/v", valueName, "/t", "REG_SZ", "/d", command, "/f"]);
}

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o600 });
};

/** Only the top-level job state counts. Nested resource groups can also be active. */
export function launchState(output: string): "running" | "inactive" | "unknown" {
  const state = /^\s*state = (.+)$/m.exec(output)?.[1]?.trim();
  if (state === "running") return "running";
  return state === "not running" || state === "exited" || state === "inactive" ? "inactive" : "unknown";
}

const launchTarget = (sid?: string) => `gui/${os.userInfo().uid}/${labelOf(sid)}`;

function jobState(sid?: string) {
  try {
    return launchState(execFileSync("launchctl", ["print", launchTarget(sid)], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000,
    }));
  } catch {
    return "unknown";
  }
}

/** A missed update restart leaves the job registered. Never bootstrap a removed job or kill a replacement. */
export function recoverLaunchJob(
  sid: string,
  missed: Set<string>,
  state = jobState(sid),
  start = () => quietly("launchctl", ["kickstart", launchTarget(sid)]),
) {
  if (state !== "inactive") {
    missed.delete(sid);
    return;
  }
  if (!missed.delete(sid)) {
    missed.add(sid);
    return;
  }
  return start() ? "requested" : "failed";
}

/** Whether the runner started with `start` still runs. */
export function runningInBackground(home: string, profile?: ServiceProfile): boolean {
  const sid = profile?.serviceId;
  if (process.platform === "darwin" && fs.existsSync(plist(home, sid))) return jobState(sid) === "running";
  if (process.platform === "linux" && fs.existsSync(unit(home, sid))) return quietly("systemctl", ["--user", "is-active", "--quiet", unitNameOf(sid)]);
  if (process.platform === "linux" && isRoot() && isOwnHome(home) && fs.existsSync(systemUnit(sid))) return quietly("systemctl", ["is-active", "--quiet", unitNameOf(sid)]);
  return ownProcess(home, profile) !== null;
}

/** The runner started here, if it still is the process with its number. */
function ownProcess(home: string, profile?: ServiceProfile): number | null {
  try {
    const { pid, started } = JSON.parse(fs.readFileSync(dataAt(home, "runner.pid", profile), "utf8")) as { pid: number; started: string };
    return started && startOf(pid) === started ? pid : null;
  } catch {
    return null;
  }
}

/** When a process started, which tells it from a later one with the same number. */
function startOf(pid: number): string {
  try {
    return (
      process.platform === "win32"
        ? execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).StartTime.Ticks`], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          })
        : // Written the same whatever the language of the terminal: it is compared later, maybe from another one.
          execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] })
    ).trim();
  } catch {
    return "";
  }
}

/** What brings the runner back: "boot", with the computer; "login", once its person logs in; "now", nothing does. */
export type Kept = "boot" | "login" | "now";

const pauseSync = (ms: number) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Fallback if SharedArrayBuffer is unavailable.
  }
};

/**
 * Runs the runner in the background, in place of the one that did, and has the system start it again after a restart,
 * by what it offers for that. Everywhere it is started again after a crash.
 */
export function installService(home: string, profile?: ServiceProfile): Kept {
  stopService(home, profile);
  trimLog(home, undefined, profile);
  const node = process.execPath;
  const searchPath = process.env.PATH ?? "";
  const sid = profile?.serviceId;
  if (process.platform === "darwin") {
    const file = plist(home, sid);
    const domain = `gui/${os.userInfo().uid}`;
    write(file, launchAgent(home, node, searchPath, process.env, profile));
    // `launchctl bootout` completes asynchronously on macOS; retry briefly before falling back.
    for (let attempt = 0; attempt < 5; attempt++) {
      if (quietly("launchctl", ["bootstrap", domain, file])) return "login";
      pauseSync(200);
    }
    fs.rmSync(file, { force: true });
    console.warn(
      `WARN: launchctl bootstrap ${domain} failed (often when invoked from SSH without a GUI Aqua session). ` +
        `Do not start the runner via SSH: open Remote Desktop / local GUI Terminal and run: node ~/.nootion/runner.mjs start${sid ? ` --profile ${sid}` : ""}`,
    );
  } else if (process.platform === "linux" && isRoot() && isOwnHome(home) && fs.existsSync("/run/systemd/system")) {
    const u = systemUnit(sid);
    write(u, systemdUnit(home, node, searchPath, true, profile));
    if (quietly("systemctl", ["daemon-reload"]) && quietly("systemctl", ["enable", "--now", unitNameOf(sid)])) return "boot";
    fs.rmSync(u, { force: true });
  } else if (process.platform === "linux" && quietly("systemctl", ["--user", "show-environment"])) {
    const u = unit(home, sid);
    write(u, systemdUnit(home, node, searchPath, false, profile));
    if (quietly("systemctl", ["--user", "daemon-reload"]) && quietly("systemctl", ["--user", "enable", "--now", unitNameOf(sid)])) {
      // Allowed to run without its person being logged in, where they may ask for that themselves.
      return quietly("loginctl", ["enable-linger", os.userInfo().username]) ? "boot" : "login";
    }
    fs.rmSync(u, { force: true });
  }
  startProcess(home, profile);
  if (setCron(home, true, profile)) return "boot";
  return setWindowsLogin(home, true, profile) ? "login" : "now";
}

/** Starts it as a process of its own, watched by another one, unless it runs already. */
export function startProcess(home: string, profile?: ServiceProfile) {
  if (runningInBackground(home, profile)) return;
  const logFile = dataAt(home, "runner.log", profile);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const log = fs.openSync(logFile, "a", 0o600);
  const watchArgs = [scriptAt(home), "--watch", ...selectorArgs(profile)];
  const child = spawn(process.execPath, watchArgs, {
    cwd: home,
    env: { ...process.env, ...(profile?.env ?? {}) },
    detached: true,
    stdio: ["ignore", log, log],
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(log);
  if (child.pid) write(dataAt(home, "runner.pid", profile), JSON.stringify({ pid: child.pid, started: startOf(child.pid) }));
}

/** Runs the runner, and again whenever it ends in an error: a little later each time it fails at once. */
export function watch(home: string, profile?: ServiceProfile): void {
  let wait = 5000;
  const bgArgs = [scriptAt(home), "--background", ...selectorArgs(profile)];
  const run = () => {
    const began = Date.now();
    const child = spawn(process.execPath, bgArgs, { cwd: home, env: { ...process.env, ...(profile?.env ?? {}) }, stdio: "inherit", windowsHide: true });
    const stop = () => child.kill();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    let ended = false;
    const next = (code: number | null, signal: string | null) => {
      if (ended) return;
      ended = true;
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      // Stopped, or with nothing left to do.
      if (code === 0 || signal === "SIGTERM" || signal === "SIGINT") return;
      wait = Date.now() - began > 60_000 ? 5000 : Math.min(wait * 2, 300_000);
      console.error(`${new Date().toISOString()} WARN  The runner ended (${signal ?? code}): started again in ${wait / 1000} s`);
      setTimeout(run, wait);
    };
    child.on("exit", next);
    child.on("error", () => next(1, null));
  };
  run();
}

/** Keeps the end of a log that has grown long. */
export function trimLog(home: string, limit = 5_000_000, profile?: ServiceProfile) {
  const file = dataAt(home, "runner.log", profile);
  try {
    if (fs.statSync(file).size <= limit) return;
    const text = fs.readFileSync(file);
    fs.writeFileSync(file, text.subarray(text.length - Math.floor(limit / 5)));
  } catch {
    // None yet.
  }
}

/** Stops the runner in the background, and takes it out of what starts at login. */
export function stopService(home: string, profile?: ServiceProfile) {
  const sid = profile?.serviceId;
  if (process.platform === "darwin" && fs.existsSync(plist(home, sid))) {
    quietly("launchctl", ["bootout", `gui/${os.userInfo().uid}/${labelOf(sid)}`]);
    fs.rmSync(plist(home, sid), { force: true });
  }
  if (process.platform === "linux" && fs.existsSync(unit(home, sid))) {
    quietly("systemctl", ["--user", "disable", "--now", unitNameOf(sid)]);
    fs.rmSync(unit(home, sid), { force: true });
  }
  if (process.platform === "linux" && isRoot() && isOwnHome(home) && fs.existsSync(systemUnit(sid))) {
    quietly("systemctl", ["disable", "--now", unitNameOf(sid)]);
    fs.rmSync(systemUnit(sid), { force: true });
  }
  setCron(home, false, profile);
  setWindowsLogin(home, false, profile);
  const pid = ownProcess(home, profile);
  if (pid) {
    try {
      // With the runner it watches, which Windows doesn't tell.
      if (process.platform === "win32") quietly("taskkill", ["/PID", String(pid), "/T", "/F"]);
      else process.kill(pid);
    } catch {
      // Gone meanwhile.
    }
  }
  fs.rmSync(dataAt(home, "runner.pid", profile), { force: true });
}
