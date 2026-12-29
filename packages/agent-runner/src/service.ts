import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LABEL = "com.nootion.runner";

const at = (home: string, file: string) => path.join(home, ".nootion", file);
const plist = (home: string) => path.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
const UNIT = "nootion-runner.service";
const unit = (home: string) => path.join(home, ".config", "systemd", "user", UNIT);
/** For root, as on a server, where nobody logs in. */
const systemUnit = `/etc/systemd/system/${UNIT}`;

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

const FORWARDED_ENV_KEYS = ["LANG", "LC_ALL", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "NOOTION_DISABLE_QUOTA_PROBE"] as const;

/** What macOS starts at login: the runner in the Aqua GUI session (for Keychain access), inheriting HOME/USER/SHELL/TMPDIR and PATH. */
export function launchAgent(home: string, node: string, searchPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const log = at(home, "runner.log");
  let user = env.USER || env.LOGNAME || "";
  let shell = env.SHELL || "";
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
    ...(env.TMPDIR ? ([["TMPDIR", env.TMPDIR]] as [string, string][]) : []),
    ...FORWARDED_ENV_KEYS.flatMap((k) => (env[k] ? ([[k, env[k]!]] as [string, string][]) : [])),
  ];
  const envXml = vars.map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProgramArguments</key>
  <array><string>${xml(node)}</string><string>${xml(at(home, "runner.mjs"))}</string><string>--background</string></array>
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
export function systemdUnit(home: string, node: string, searchPath: string, system = false): string {
  const quoted = (text: string) => `"${text.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%")}"`;
  return `[Unit]
Description=Nootion agents
${system ? "Wants=network-online.target\nAfter=network-online.target\n" : ""}StartLimitIntervalSec=0

[Service]
ExecStart=${quoted(node)} ${quoted(at(home, "runner.mjs"))} --background
Environment=${quoted(`PATH=${searchPath}`)} ${quoted(`HOME=${home}`)}
StandardOutput=append:${at(home, "runner.log").replace(/%/g, "%%")}
StandardError=append:${at(home, "runner.log").replace(/%/g, "%%")}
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
export function withCron(crontab: string, home: string, node: string, searchPath: string): string {
  const mark = `# nootion-runner ${home}`;
  const kept = crontab
    .trimEnd()
    .split("\n")
    .filter((line) => !line.endsWith(mark));
  const quoted = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
  // A percent sign ends the command in a crontab.
  const command = `PATH=${quoted(searchPath)} ${quoted(node)} ${quoted(at(home, "runner.mjs"))} ensure >/dev/null 2>&1 ${mark}`.replace(/%/g, "\\%");
  const text = [...kept, ...(node ? [`@reboot ${command}`, `*/10 * * * * ${command}`] : [])].join("\n").trim();
  return text ? `${text}\n` : "";
}

/** Sets or clears what cron starts. False when there is no cron at work. */
function setCron(home: string, on: boolean): boolean {
  if (process.platform !== "linux" || !isOwnHome(home)) return false;
  if (on && !["cron", "crond", "busybox crond"].some((name) => output("pgrep", [name.includes(" ") ? "-f" : "-x", name]))) return false;
  const now = output("crontab", ["-l"]) ?? "";
  const next = withCron(now, home, on ? process.execPath : "", process.env.PATH ?? "");
  return next.trim() === now.trim() || output("crontab", ["-"], next) !== null;
}

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

/** Sets or clears what Windows starts at login. */
function setWindowsLogin(home: string, on: boolean): boolean {
  if (process.platform !== "win32" || !isOwnHome(home)) return false;
  if (!on) return quietly("reg", ["delete", RUN_KEY, "/v", "NootionRunner", "/f"]);
  const quoted = (text: string) => `'${text.replace(/'/g, "''")}'`;
  const command = `powershell -NoProfile -WindowStyle Hidden -Command "& ${quoted(process.execPath)} ${quoted(at(home, "runner.mjs"))} ensure"`;
  return quietly("reg", ["add", RUN_KEY, "/v", "NootionRunner", "/t", "REG_SZ", "/d", command, "/f"]);
}

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o600 });
};

/** Whether the runner started with `start` still runs. */
export function runningInBackground(home: string): boolean {
  if (process.platform === "darwin" && fs.existsSync(plist(home))) return quietly("launchctl", ["print", `gui/${os.userInfo().uid}/${LABEL}`]);
  if (process.platform === "linux" && fs.existsSync(unit(home))) return quietly("systemctl", ["--user", "is-active", "--quiet", UNIT]);
  if (process.platform === "linux" && isRoot() && isOwnHome(home) && fs.existsSync(systemUnit)) return quietly("systemctl", ["is-active", "--quiet", UNIT]);
  return ownProcess(home) !== null;
}

/** The runner started here, if it still is the process with its number. */
function ownProcess(home: string): number | null {
  try {
    const { pid, started } = JSON.parse(fs.readFileSync(at(home, "runner.pid"), "utf8")) as { pid: number; started: string };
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
export function installService(home: string): Kept {
  stopService(home);
  trimLog(home);
  const node = process.execPath;
  const searchPath = process.env.PATH ?? "";
  if (process.platform === "darwin") {
    const file = plist(home);
    const domain = `gui/${os.userInfo().uid}`;
    write(file, launchAgent(home, node, searchPath));
    // `launchctl bootout` completes asynchronously on macOS; retry briefly before falling back.
    for (let attempt = 0; attempt < 5; attempt++) {
      if (quietly("launchctl", ["bootstrap", domain, file])) return "login";
      pauseSync(200);
    }
    fs.rmSync(file, { force: true });
    console.warn(
      `WARN: launchctl bootstrap ${domain} failed (often when invoked from SSH without a GUI Aqua session). ` +
        `Falling back to a detached process — macOS Keychain credentials for claude/agy may be unavailable until restarted from a local Terminal with: node ~/.nootion/runner.mjs start`,
    );
  } else if (process.platform === "linux" && isRoot() && isOwnHome(home) && fs.existsSync("/run/systemd/system")) {
    write(systemUnit, systemdUnit(home, node, searchPath, true));
    if (quietly("systemctl", ["daemon-reload"]) && quietly("systemctl", ["enable", "--now", UNIT])) return "boot";
    fs.rmSync(systemUnit, { force: true });
  } else if (process.platform === "linux" && quietly("systemctl", ["--user", "show-environment"])) {
    write(unit(home), systemdUnit(home, node, searchPath));
    if (quietly("systemctl", ["--user", "daemon-reload"]) && quietly("systemctl", ["--user", "enable", "--now", UNIT])) {
      // Allowed to run without its person being logged in, where they may ask for that themselves.
      return quietly("loginctl", ["enable-linger", os.userInfo().username]) ? "boot" : "login";
    }
    fs.rmSync(unit(home), { force: true });
  }
  startProcess(home);
  if (setCron(home, true)) return "boot";
  return setWindowsLogin(home, true) ? "login" : "now";
}

/** Starts it as a process of its own, watched by another one, unless it runs already. */
export function startProcess(home: string) {
  if (runningInBackground(home)) return;
  const log = fs.openSync(at(home, "runner.log"), "a", 0o600);
  const child = spawn(process.execPath, [at(home, "runner.mjs"), "--watch"], { cwd: home, detached: true, stdio: ["ignore", log, log], windowsHide: true });
  child.unref();
  fs.closeSync(log);
  if (child.pid) write(at(home, "runner.pid"), JSON.stringify({ pid: child.pid, started: startOf(child.pid) }));
}

/** Runs the runner, and again whenever it ends in an error: a little later each time it fails at once. */
export function watch(home: string): void {
  let wait = 5000;
  const run = () => {
    const began = Date.now();
    const child = spawn(process.execPath, [at(home, "runner.mjs"), "--background"], { cwd: home, stdio: "inherit", windowsHide: true });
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
export function trimLog(home: string, limit = 5_000_000) {
  const file = at(home, "runner.log");
  try {
    if (fs.statSync(file).size <= limit) return;
    const text = fs.readFileSync(file);
    fs.writeFileSync(file, text.subarray(text.length - Math.floor(limit / 5)));
  } catch {
    // None yet.
  }
}

/** Stops the runner in the background, and takes it out of what starts at login. */
export function stopService(home: string) {
  if (process.platform === "darwin" && fs.existsSync(plist(home))) {
    quietly("launchctl", ["bootout", `gui/${os.userInfo().uid}/${LABEL}`]);
    fs.rmSync(plist(home), { force: true });
  }
  if (process.platform === "linux" && fs.existsSync(unit(home))) {
    quietly("systemctl", ["--user", "disable", "--now", UNIT]);
    fs.rmSync(unit(home), { force: true });
  }
  if (process.platform === "linux" && isRoot() && isOwnHome(home) && fs.existsSync(systemUnit)) {
    quietly("systemctl", ["disable", "--now", UNIT]);
    fs.rmSync(systemUnit, { force: true });
  }
  setCron(home, false);
  setWindowsLogin(home, false);
  const pid = ownProcess(home);
  if (pid) {
    try {
      // With the runner it watches, which Windows doesn't tell.
      if (process.platform === "win32") quietly("taskkill", ["/PID", String(pid), "/T", "/F"]);
      else process.kill(pid);
    } catch {
      // Gone meanwhile.
    }
  }
  fs.rmSync(at(home, "runner.pid"), { force: true });
}
