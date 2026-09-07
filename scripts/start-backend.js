"use strict";

const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const net = require("net");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const DEV_WRAPPER_NAMES = new Set([
  "node",
  "node.exe",
  "nodemon",
  "nodemon.exe",
  "npm",
  "npm.cmd",
  "npx",
  "npx.cmd",
  "yarn",
  "yarn.cmd",
  "pnpm",
  "pnpm.cmd",
  "cross-env",
  "cross-env.exe",
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uniquePids(values) {
  return [...new Set(values.filter((pid) => Number.isInteger(pid) && pid > 1))];
}

function localAddressUsesPort(local, port) {
  const expected = String(port);
  if (local.startsWith("[")) {
    const close = local.lastIndexOf("]:");
    return close !== -1 && local.slice(close + 2) === expected;
  }
  const idx = local.lastIndexOf(":");
  return idx !== -1 && local.slice(idx + 1) === expected;
}

function runCapture(command, args) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    return error.stdout || "";
  }
}

function windowsListeningPids(port) {
  const output = runCapture("netstat", ["-ano", "-p", "tcp"]);
  if (!output) {
    return [];
  }

  const pids = [];
  for (const line of output.split(/\r?\n/)) {
    if (!/LISTENING/i.test(line)) {
      continue;
    }
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4 || parts[0].toUpperCase() !== "TCP") {
      continue;
    }
    if (!localAddressUsesPort(parts[1], port)) {
      continue;
    }
    pids.push(Number(parts[parts.length - 1]));
  }
  return uniquePids(pids);
}

function unixListeningPids(port) {
  const lsof = runCapture("lsof", [
    "-nP",
    `-iTCP:${port}`,
    "-sTCP:LISTEN",
    "-t",
  ]);
  if (lsof !== null) {
    return uniquePids(
      lsof
        .split(/\s+/)
        .map((value) => Number(value))
        .filter(Boolean)
    );
  }

  const ss = runCapture("ss", ["-H", "-lptn", `sport = :${port}`]);
  if (ss) {
    const pids = [];
    const matches = ss.matchAll(/pid=(\d+)/g);
    for (const match of matches) {
      pids.push(Number(match[1]));
    }
    if (pids.length) {
      return uniquePids(pids);
    }
  }

  if (process.platform === "linux") {
    return linuxProcListeningPids(port);
  }

  return [];
}

function readProcTable(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function linuxProcListeningPids(port) {
  const inodes = new Set();
  for (const filePath of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const lines = readProcTable(filePath).split("\n").slice(1);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) {
        continue;
      }
      const local = cols[1];
      const hexPort = local.split(":")[1];
      if (!hexPort || parseInt(hexPort, 16) !== port) {
        continue;
      }
      if (cols[3] !== "0A") {
        continue;
      }
      inodes.add(cols[9]);
    }
  }

  if (!inodes.size) {
    return [];
  }

  const pids = [];
  let procEntries = [];
  try {
    procEntries = fs.readdirSync("/proc");
  } catch {
    return [];
  }

  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const fdDir = path.join("/proc", entry, "fd");
    let fds = [];
    try {
      fds = fs.readdirSync(fdDir);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const link = fs.readlinkSync(path.join(fdDir, fd));
        const match = link.match(/^socket:\[(\d+)\]$/);
        if (match && inodes.has(match[1])) {
          pids.push(Number(entry));
          break;
        }
      } catch {
        // Process or fd disappeared; skip.
      }
    }
  }

  return uniquePids(pids);
}

function getListeningPids(port) {
  if (process.platform === "win32") {
    return windowsListeningPids(port);
  }
  return unixListeningPids(port);
}

function windowsProcessMeta(pid) {
  const script = [
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`,
    "if ($p) { @{ ppid = $p.ParentProcessId; name = $p.Name; cmd = $p.CommandLine } | ConvertTo-Json -Compress }",
  ].join("; ");
  const output = runCapture("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ]);
  if (!output || !output.trim()) {
    return null;
  }
  try {
    const data = JSON.parse(output.trim());
    return {
      ppid: Number(data.ppid),
      name: String(data.name || ""),
      cmd: String(data.cmd || ""),
      exe: String(data.name || ""),
    };
  } catch {
    return null;
  }
}

function linuxProcessMeta(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const ppidMatch = status.match(/^PPid:\s*(\d+)/m);
    const name = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    const cmd = fs
      .readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .replace(/\0/g, " ")
      .trim();
    let exe = "";
    try {
      exe = fs.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      exe = "";
    }
    return {
      ppid: ppidMatch ? Number(ppidMatch[1]) : 0,
      name,
      cmd,
      exe,
    };
  } catch {
    return null;
  }
}

function posixProcessMeta(pid) {
  const ppidOut = runCapture("ps", ["-o", "ppid=", "-p", String(pid)]);
  const commOut = runCapture("ps", ["-o", "comm=", "-p", String(pid)]);
  const argsOut = runCapture("ps", ["-ww", "-o", "args=", "-p", String(pid)]);
  if (ppidOut === null && commOut === null) {
    return null;
  }
  const ppid = Number((ppidOut || "").trim());
  const name = (commOut || "").trim();
  if (!name && !Number.isInteger(ppid)) {
    return null;
  }
  return {
    ppid: Number.isInteger(ppid) ? ppid : 0,
    name,
    cmd: (argsOut || "").trim(),
    exe: name,
  };
}

function getProcessMeta(pid) {
  if (process.platform === "win32") {
    return windowsProcessMeta(pid);
  }
  if (process.platform === "linux") {
    return linuxProcessMeta(pid);
  }
  return posixProcessMeta(pid);
}

function isEditorHostProcess(meta) {
  const text = `${meta.name || ""} ${meta.cmd || ""} ${meta.exe || ""}`.toLowerCase();
  return (
    /node\.mojom/.test(text) ||
    /vscode-webview/.test(text) ||
    /user-data-dir=.+cursor/.test(text) ||
    /[\\/](?:cursor|code|code-insiders|electron)(?:\.exe)?(?:["'\s]|$)/.test(
      text
    )
  );
}

function isDevToolProcess(meta) {
  if (!meta || isEditorHostProcess(meta)) {
    return false;
  }

  const name = path.basename(meta.name || "").toLowerCase();
  const exeBase = path.basename(meta.exe || "").toLowerCase();
  const base = name.replace(/\.exe$/, "").replace(/\.cmd$/, "");
  const cmd = (meta.cmd || "").toLowerCase();

  if (base === "cmd") {
    return /\/c\b/.test(cmd) && /(npm|npx|node|nodemon|yarn|pnpm)/.test(cmd);
  }

  // Node 24+ reports comm as MainThread instead of "node".
  const isNodeBinary =
    DEV_WRAPPER_NAMES.has(name) ||
    DEV_WRAPPER_NAMES.has(base) ||
    DEV_WRAPPER_NAMES.has(`${base}.cmd`) ||
    DEV_WRAPPER_NAMES.has(exeBase) ||
    exeBase === "node" ||
    exeBase === "node.exe" ||
    base === "mainthread";

  if (!isNodeBinary) {
    return false;
  }

  return /nodemon|npm-cli\.js|npx-cli\.js|npm run |npx |yarn |pnpm |cross-env|server\.js|start-backend\.js/.test(
    cmd
  );
}

function ancestorPids() {
  const pids = new Set([process.pid]);
  let pid = process.ppid;
  for (let i = 0; i < 32 && pid && pid > 1 && !pids.has(pid); i += 1) {
    pids.add(pid);
    const meta = getProcessMeta(pid);
    if (!meta || !meta.ppid) {
      break;
    }
    pid = meta.ppid;
  }
  return pids;
}

function collectKillList(listenPid, protectedPids) {
  const toKill = [];
  const seen = new Set();
  let pid = listenPid;

  for (let depth = 0; depth < 12; depth += 1) {
    if (!pid || pid <= 1 || seen.has(pid) || protectedPids.has(pid)) {
      break;
    }
    seen.add(pid);
    const meta = getProcessMeta(pid);
    if (depth > 0 && !isDevToolProcess(meta)) {
      break;
    }
    toKill.push(pid);
    if (!meta) {
      break;
    }
    pid = meta.ppid;
  }

  return toKill.reverse();
}

function terminatePid(pid, signal) {
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        encoding: "utf8",
        timeout: 8000,
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore"],
      });
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone, or we do not have permission.
      }
    }
    return;
  }

  try {
    process.kill(pid, signal);
  } catch {
    // Already gone, or we do not have permission.
  }
}

function tryListen(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (error) => {
      if (error && error.code === "EADDRINUSE") {
        resolve("busy");
        return;
      }
      resolve("unavailable");
    });
    server.listen({ port, host }, () => {
      server.close(() => resolve("free"));
    });
  });
}

async function canBindPort(port) {
  const ipv6 = await tryListen(port, "::");
  if (ipv6 === "busy") {
    return false;
  }
  if (ipv6 === "free") {
    return true;
  }
  const ipv4 = await tryListen(port, "0.0.0.0");
  return ipv4 !== "busy";
}

async function freePort(port) {
  const protectedPids = ancestorPids();
  const stopped = new Set();
  const deadline = Date.now() + 10000;

  while (Date.now() < deadline) {
    const listeners = getListeningPids(port).filter(
      (pid) => !protectedPids.has(pid)
    );

    if (listeners.length === 0 && (await canBindPort(port))) {
      return stopped;
    }

    const signal = Date.now() + 4000 < deadline ? "SIGTERM" : "SIGKILL";
    for (const listenPid of listeners) {
      for (const pid of collectKillList(listenPid, protectedPids)) {
        stopped.add(pid);
        terminatePid(pid, signal);
      }
    }

    await sleep(200);
  }

  const remaining = getListeningPids(port).filter(
    (pid) => !protectedPids.has(pid)
  );
  if (remaining.length || !(await canBindPort(port))) {
    throw new Error(
      `Port ${port} is still in use` +
        (remaining.length ? ` by pid ${remaining.join(", ")}` : "") +
        "."
    );
  }

  return stopped;
}

function portFromEnvFile() {
  const envPath = path.join(ROOT, ".env");
  if (!fs.existsSync(envPath)) {
    return null;
  }
  const text = fs.readFileSync(envPath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const match = trimmed.match(/^PORT\s*=\s*(.*)$/);
    if (match) {
      return match[1].trim().replace(/^['"]|['"]$/g, "");
    }
  }
  return null;
}

function configuredPort() {
  if (process.env.PORT) {
    return process.env.PORT;
  }
  try {
    const env = require("../config/env");
    if (env.PORT) {
      return env.PORT;
    }
  } catch {
    // dotenv / node_modules may be missing; fall back to parsing .env.
  }
  return portFromEnvFile();
}

function parsePort() {
  const port = Number(configuredPort());
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(
      "PORT is not configured. Set PORT in .env (same key used by config/env.js)."
    );
  }
  return port;
}

function startDevServer() {
  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const child = spawn(npmCommand, ["run", "dev"], {
    cwd: ROOT,
    env: process.env,
    stdio: "inherit",
    windowsHide: false,
  });

  const stopChild = () => {
    if (!child.pid || child.killed) {
      return;
    }
    if (process.platform === "win32") {
      terminatePid(child.pid, "SIGKILL");
      return;
    }
    child.kill("SIGTERM");
  };

  process.on("SIGINT", stopChild);
  process.on("SIGTERM", stopChild);

  child.on("error", (error) => {
    console.error(`Failed to start npm run dev: ${error.message}`);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
}

async function main() {
  const port = parsePort();
  const stopped = await freePort(port);
  if (stopped.size) {
    console.log(
      `[Backend: Start] Stopped process${stopped.size === 1 ? "" : "es"} on port ${port}: ${[...stopped].join(", ")}`
    );
  } else {
    console.log(`[Backend: Start] Port ${port} is free`);
  }
  console.log("[Backend: Start] Starting npm run dev");
  startDevServer();
}

main().catch((error) => {
  console.error(`[Backend: Start] ${error.message || error}`);
  process.exit(1);
});
