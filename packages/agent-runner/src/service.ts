import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LABEL = "com.nootion.runner";

const at = (home: string, file: string) => path.join(home, ".nootion", file);
const plist = (home: string) => path.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
const unit = (home: string) => path.join(home, ".config", "systemd", "user", "nootion-runner.service");

const quietly = (binary: string, args: string[]): boolean => {
  try {
    execFileSync(binary, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** What macOS starts at login: the runner, with the PATH of the terminal it was connected from, where the CLIs are. */
export function launchAgent(home: string, node: string, searchPath: string): string {
  const log = at(home, "runner.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(node)}</string><string>${xml(at(home, "runner.mjs"))}</string><string>--background</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(searchPath)}</string></dict>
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
export function systemdUnit(home: string, node: string, searchPath: string): string {
  const quoted = (text: string) => `"${text.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%")}"`;
  return `[Unit]
Description=Nootion agents

[Service]
ExecStart=${quoted(node)} ${quoted(at(home, "runner.mjs"))} --background
Environment=${quoted(`PATH=${searchPath}`)}
WorkingDirectory=${home.replace(/%/g, "%%")}
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`;
}

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o600 });
};

/** Whether the runner started with `start` still runs. */
export function runningInBackground(home: string): boolean {
  if (process.platform === "darwin" && fs.existsSync(plist(home))) return quietly("launchctl", ["print", `gui/${os.userInfo().uid}/${LABEL}`]);
  if (process.platform === "linux" && fs.existsSync(unit(home))) return quietly("systemctl", ["--user", "is-active", "--quiet", "nootion-runner.service"]);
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
        : execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    ).trim();
  } catch {
    return "";
  }
}

/**
 * Runs the runner in the background, in place of the one that did. "login": the system starts it again after a login;
 * "now": only until the computer is turned off, where the system offers nothing for it.
 */
export function installService(home: string): "login" | "now" {
  stopService(home);
  const node = process.execPath;
  const searchPath = process.env.PATH ?? "";
  if (process.platform === "darwin") {
    write(plist(home), launchAgent(home, node, searchPath));
    if (quietly("launchctl", ["bootstrap", `gui/${os.userInfo().uid}`, plist(home)])) return "login";
    fs.rmSync(plist(home), { force: true });
  } else if (process.platform === "linux" && quietly("systemctl", ["--user", "show-environment"])) {
    write(unit(home), systemdUnit(home, node, searchPath));
    if (quietly("systemctl", ["--user", "daemon-reload"]) && quietly("systemctl", ["--user", "enable", "--now", "nootion-runner.service"])) return "login";
    fs.rmSync(unit(home), { force: true });
  }
  const log = fs.openSync(at(home, "runner.log"), "a", 0o600);
  const child = spawn(node, [at(home, "runner.mjs"), "--background"], { cwd: home, detached: true, stdio: ["ignore", log, log], windowsHide: true });
  child.unref();
  fs.closeSync(log);
  if (child.pid) write(at(home, "runner.pid"), JSON.stringify({ pid: child.pid, started: startOf(child.pid) }));
  return "now";
}

/** Stops the runner in the background, and takes it out of what starts at login. */
export function stopService(home: string) {
  if (process.platform === "darwin" && fs.existsSync(plist(home))) {
    quietly("launchctl", ["bootout", `gui/${os.userInfo().uid}/${LABEL}`]);
    fs.rmSync(plist(home), { force: true });
  }
  if (process.platform === "linux" && fs.existsSync(unit(home))) {
    quietly("systemctl", ["--user", "disable", "--now", "nootion-runner.service"]);
    fs.rmSync(unit(home), { force: true });
  }
  const pid = ownProcess(home);
  if (pid) {
    try {
      process.kill(pid);
    } catch {
      // Gone meanwhile.
    }
  }
  fs.rmSync(at(home, "runner.pid"), { force: true });
}
