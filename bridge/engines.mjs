import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { open as openFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DSH_FAST_PATCH = path.join(__dirname, "dsh-fast.patch.yml");
export const SANDBOX_CWD = path.join(__dirname, ".sandbox-cwd");
const LOCAL_CONFIG_PATH = path.join(__dirname, "config.local.json");

const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_AGY_PROMPT_CHARS = 24000;
const KILL_GRACE_MS = 3000;

function loadLocalConfig() {
  try {
    if (existsSync(LOCAL_CONFIG_PATH)) {
      const raw = readFileSync(LOCAL_CONFIG_PATH, "utf8");
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    }
  } catch {
    // Ignore malformed local config and fall back to env/PATH discovery
  }
  return {};
}

function findOnPath(candidates) {
  const pathEnv = process.env.PATH || "";
  if (!pathEnv) return null;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of candidates) {
      const full = path.join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

function isBatchWrapper(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".cmd" || ext === ".bat";
}

function resolveExecutableSetting(rawValue, { rejectBatch = false } = {}) {
  if (!rawValue || typeof rawValue !== "string") return "";
  const trimmed = rawValue.trim();
  if (!trimmed) return "";

  let resolved = trimmed;
  if (!trimmed.includes("/") && !trimmed.includes("\\")) {
    const names = rejectBatch
      ? [trimmed, `${trimmed}.exe`]
      : [trimmed, `${trimmed}.exe`, `${trimmed}.cmd`];
    resolved = findOnPath(names) || "";
  }
  if (!resolved) return "";
  if (rejectBatch && isBatchWrapper(resolved)) {
    return "";
  }
  return resolved;
}

function resolveCodexFromBin(binPath) {
  const candidatesToCheck = [binPath];
  try {
    candidatesToCheck.push(realpathSync(binPath));
  } catch {
    // ignore
  }
  for (const candidate of candidatesToCheck) {
    const dir = path.dirname(candidate);
    const direct = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
    if (existsSync(direct)) return direct;
    const lib = path.resolve(dir, "../lib/node_modules/@openai/codex/bin/codex.js");
    if (existsSync(lib)) return lib;
    if (path.basename(candidate).toLowerCase() === "codex.js" && existsSync(candidate)) {
      return candidate;
    }
  }
  return "";
}

function resolveEnginePaths() {
  const localCfg = loadLocalConfig();

  const agyCandidate = resolveExecutableSetting(
    process.env.AGY_EXE || localCfg.agyExe || "",
    { rejectBatch: true }
  );
  const agyExe = agyCandidate || findOnPath(["agy.exe", "agy"]) || "";

  let dshExe = resolveExecutableSetting(
    process.env.DSH_EXE || localCfg.dshExe || "",
    { rejectBatch: true }
  );
  let dshAppAsar = process.env.DSH_APP_ASAR || localCfg.dshAppAsar || "";
  let dshCliJs = process.env.DSH_CLI_JS || localCfg.dshCliJs || "";

  if (!dshExe || !dshAppAsar || !dshCliJs) {
    const dshBin = findOnPath(["dsh.cmd", "dsh"]);
    if (dshBin) {
      const binDir = path.dirname(dshBin);
      const derivedExe = path.resolve(binDir, "../../../../DeepSeek Harness.exe");
      const derivedAsar = path.resolve(binDir, "../../../app.asar");
      const derivedCli = path.join(
        derivedAsar,
        "dsh",
        "node_modules",
        "@deepseek-ai",
        "dsh-desktop-host",
        "lib",
        "cli.js"
      );
      if (!dshExe && existsSync(derivedExe)) dshExe = derivedExe;
      if (!dshAppAsar && existsSync(derivedAsar)) dshAppAsar = derivedAsar;
      if (!dshCliJs && dshAppAsar) dshCliJs = derivedCli;
    }
  }

  let codexJs = resolveExecutableSetting(
    process.env.CODEX_JS || localCfg.codexJs || ""
  );
  if (codexJs && isBatchWrapper(codexJs)) {
    codexJs = resolveCodexFromBin(codexJs);
  }
  if (!codexJs) {
    const npmCodexWin = path.join(
      os.homedir(),
      "AppData",
      "Roaming",
      "npm",
      "node_modules",
      "@openai",
      "codex",
      "bin",
      "codex.js"
    );
    if (existsSync(npmCodexWin)) {
      codexJs = npmCodexWin;
    } else {
      const codexBin = findOnPath(["codex.cmd", "codex"]);
      if (codexBin) {
        codexJs = resolveCodexFromBin(codexBin);
      }
    }
  }

  return { agyExe, dshExe, dshAppAsar, dshCliJs, codexJs };
}

function ensureSandboxCwd() {
  if (!existsSync(SANDBOX_CWD)) {
    mkdirSync(SANDBOX_CWD, { recursive: true });
  }
  return SANDBOX_CWD;
}

export function detectEngines() {
  const { agyExe, dshExe, dshAppAsar, dshCliJs, codexJs } =
    resolveEnginePaths();
  return {
    antigravity: {
      available: Boolean(agyExe && existsSync(agyExe) && !isBatchWrapper(agyExe)),
      defaultModel: "gemini-4-hydrogen-low",
    },
    dsh: {
      available: Boolean(
        dshExe &&
          existsSync(dshExe) &&
          !isBatchWrapper(dshExe) &&
          dshAppAsar &&
          existsSync(dshAppAsar) &&
          dshCliJs
      ),
      defaultModel: "deepseek-flash",
    },
    codex: {
      available: Boolean(codexJs && existsSync(codexJs)),
      defaultModel: "gpt-6.2-sol",
    },
  };
}

function terminateProcessTreeAsync(child) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    if (process.platform === "win32" && child.pid) {
      try {
        const killer = spawn(
          "taskkill",
          ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true, stdio: "ignore" }
        );
        killer.on("error", () => {
          try {
            if (!child.killed) child.kill("SIGKILL");
          } catch {}
          done();
        });
        killer.on("close", () => {
          try {
            if (!child.killed) child.kill();
          } catch {}
          done();
        });
        return;
      } catch {
        // fall through to direct kill
      }
    } else if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // ignore ESRCH
      }
    }

    try {
      if (!child.killed) child.kill("SIGKILL");
    } catch {
      // ignore
    }
    done();
  });
}

async function readBoundedUtf8File(filePath, maxBytes = MAX_OUTPUT_BYTES) {
  const fh = await openFile(filePath, "r");
  try {
    const stat = await fh.stat();
    const toRead = Math.min(stat.size, maxBytes);
    if (toRead <= 0) return "";
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

export function spawnAsync({
  command,
  args,
  cwd,
  env,
  stdinText,
  timeoutMs = 30000,
  signal,
  killGraceMs = KILL_GRACE_MS,
  terminateTreeFn = terminateProcessTreeAsync,
}) {
  if (signal?.aborted) {
    return Promise.resolve({
      ok: false,
      code: -1,
      stdout: "",
      stderr: "",
      errorCode: "aborted",
      error: "Aborted",
      latencyMs: 0,
      cleanupPromise: Promise.resolve(),
    });
  }

  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    let terminatedReason = null;
    let treeKilled = false;
    let childClosed = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timer = null;
    let killGraceTimer = null;

    let resolveCleanup;
    const cleanupPromise = new Promise((r) => {
      resolveCleanup = r;
    });

    const child = spawn(command, args, {
      cwd: cwd || ensureSandboxCwd(),
      env: env || process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const finishCaller = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve({
        ...result,
        latencyMs: Date.now() - start,
        cleanupPromise,
      });
    };

    const maybeFinishCleanup = (exitCode = -1) => {
      if (treeKilled && childClosed) {
        resolveCleanup();
        if (terminatedReason) {
          finishCaller({
            ok: false,
            code: exitCode,
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
            errorCode: terminatedReason.code,
            error: terminatedReason.message,
          });
        }
      }
    };

    const requestStop = (reasonCode, reasonMessage) => {
      if (terminatedReason) return;
      terminatedReason = { code: reasonCode, message: reasonMessage };

      // Promptly return timeout/abort to caller after grace window,
      // while keeping cleanupPromise pending (and holding server slot!) until treeKilled && childClosed are observed.
      killGraceTimer = setTimeout(() => {
        finishCaller({
          ok: false,
          code: -1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          errorCode: reasonCode,
          error: reasonMessage,
        });
      }, killGraceMs);

      try {
        Promise.resolve(terminateTreeFn(child))
          .catch(() => {})
          .finally(() => {
            treeKilled = true;
            maybeFinishCleanup(-1);
          });
      } catch {
        treeKilled = true;
        maybeFinishCleanup(-1);
      }
    };

    const onAbort = () => {
      requestStop("aborted", "Aborted");
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => {
      requestStop("timeout", `Timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      const room = MAX_OUTPUT_BYTES - stdoutBytes;
      const slice = buf.length > room ? buf.subarray(0, room) : buf;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    child.stderr.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      const room = MAX_OUTPUT_BYTES - stderrBytes;
      const slice = buf.length > room ? buf.subarray(0, room) : buf;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if child terminates before stdin flush completes
    });

    child.on("error", (err) => {
      childClosed = true;
      treeKilled = true;
      resolveCleanup();
      finishCaller({
        ok: false,
        code: -1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        errorCode: "spawn_error",
        error: `Spawn error: ${err.message}`,
      });
    });

    child.on("close", (code) => {
      childClosed = true;
      if (terminatedReason) {
        maybeFinishCleanup(code ?? -1);
        return;
      }
      treeKilled = true;
      resolveCleanup();
      finishCaller({
        ok: code === 0,
        code: code ?? -1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        errorCode: code === 0 ? null : "cli_error",
        error: code === 0 ? null : `Exited with code ${code}`,
      });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  });
}

function parseCodexJsonl(stdoutText) {
  let lastAgentText = "";
  const errors = [];
  for (const rawLine of stdoutText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === "error" || ev.type === "turn.failed") {
        const msg =
          ev.message ||
          ev.error?.message ||
          (typeof ev.error === "string" ? ev.error : null);
        if (msg) errors.push(msg);
      }
      if (
        ev.type === "item.completed" &&
        ev.item &&
        (ev.item.type === "agent_message" || ev.item.type === "message")
      ) {
        if (typeof ev.item.text === "string" && ev.item.text.trim()) {
          lastAgentText = ev.item.text.trim();
        } else if (Array.isArray(ev.item.content)) {
          const joined = ev.item.content
            .map((p) => (typeof p?.text === "string" ? p.text : ""))
            .filter(Boolean)
            .join("\n")
            .trim();
          if (joined) lastAgentText = joined;
        }
      }
    } catch {
      // ignore non-JSON diagnostic lines
    }
  }
  return { lastAgentText, errors };
}

export async function runAntigravity({
  prompt,
  model = "gemini-4-hydrogen-low",
  effort = "low",
  timeoutMs = 30000,
  signal,
}) {
  const { agyExe } = resolveEnginePaths();
  if (!agyExe || !existsSync(agyExe) || isBatchWrapper(agyExe)) {
    return {
      ok: false,
      engine: "antigravity",
      model,
      text: "",
      latencyMs: 0,
      exitCode: -1,
      errorCode: "engine_unavailable",
      error: "Antigravity native binary (agy) not found; configure AGY_EXE or config.local.json",
    };
  }

  if (prompt.length > MAX_AGY_PROMPT_CHARS) {
    return {
      ok: false,
      engine: "antigravity",
      model,
      text: "",
      latencyMs: 0,
      exitCode: -1,
      errorCode: "prompt_too_large",
      error: `Prompt exceeds Antigravity CLI limit (${MAX_AGY_PROMPT_CHARS} chars)`,
    };
  }

  const args = [
    "--disable-slash-commands",
    "--output-format",
    "text",
    "--model",
    model,
    "--effort",
    effort,
    `-p=${prompt}`,
  ];

  const res = await spawnAsync({
    command: agyExe,
    args,
    timeoutMs,
    signal,
  });

  const text = (res.stdout || "").trim();
  if (res.ok && text) {
    return {
      ok: true,
      engine: "antigravity",
      model,
      text,
      latencyMs: res.latencyMs,
      exitCode: res.code,
      errorCode: null,
      error: null,
      cleanupPromise: res.cleanupPromise,
    };
  }

  return {
    ok: false,
    engine: "antigravity",
    model,
    text: "",
    latencyMs: res.latencyMs,
    exitCode: res.code,
    errorCode: res.errorCode || "empty_output",
    error: res.error || "Antigravity returned empty output",
    cleanupPromise: res.cleanupPromise,
  };
}

export async function runDsh({
  prompt,
  fast = true,
  timeoutMs = 45000,
  signal,
}) {
  const modelLabel = fast ? "dsh:headless(fast-patch)" : "dsh:headless";
  const { dshExe, dshAppAsar, dshCliJs } = resolveEnginePaths();
  if (
    !dshExe ||
    !existsSync(dshExe) ||
    isBatchWrapper(dshExe) ||
    !dshAppAsar ||
    !existsSync(dshAppAsar) ||
    !dshCliJs
  ) {
    return {
      ok: false,
      engine: "dsh",
      model: modelLabel,
      text: "",
      latencyMs: 0,
      exitCode: -1,
      errorCode: "engine_unavailable",
      error: "DeepSeek Harness runtime not found; configure DSH_EXE/DSH_APP_ASAR or config.local.json",
    };
  }

  const args = ["--expose-internals", dshCliJs, "--profile", "headless"];
  if (fast && existsSync(DSH_FAST_PATCH)) {
    args.push("--patch", DSH_FAST_PATCH);
  }
  args.push("--approval-policy", "never", "-");

  const res = await spawnAsync({
    command: dshExe,
    args,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdinText: prompt,
    timeoutMs,
    signal,
  });

  const text = (res.stdout || "").trim();
  if (res.ok && text) {
    return {
      ok: true,
      engine: "dsh",
      model: modelLabel,
      text,
      latencyMs: res.latencyMs,
      exitCode: res.code,
      errorCode: null,
      error: null,
      cleanupPromise: res.cleanupPromise,
    };
  }

  return {
    ok: false,
    engine: "dsh",
    model: modelLabel,
    text: "",
    latencyMs: res.latencyMs,
    exitCode: res.code,
    errorCode: res.errorCode || "empty_output",
    error: res.error || "DSH returned empty output",
    cleanupPromise: res.cleanupPromise,
  };
}

export async function runCodex({
  prompt,
  model = "gpt-6.2-sol",
  effort = "low",
  timeoutMs = 45000,
  signal,
}) {
  const { codexJs } = resolveEnginePaths();
  if (!codexJs || !existsSync(codexJs)) {
    return {
      ok: false,
      engine: "codex",
      model,
      text: "",
      latencyMs: 0,
      exitCode: -1,
      errorCode: "engine_unavailable",
      error: "Codex CLI (codex.js) not found; configure CODEX_JS or config.local.json",
    };
  }

  const tmpOut = path.join(os.tmpdir(), `owc-codex-${randomUUID()}.txt`);
  const args = [
    codexJs,
    "exec",
    "--json",
    "--skip-git-repo-check",
    "-s",
    "read-only",
    "-m",
    model,
    "-c",
    `model_reasoning_effort=${JSON.stringify(effort)}`,
    "-o",
    tmpOut,
    "-",
  ];

  let res;
  try {
    res = await spawnAsync({
      command: process.execPath,
      args,
      stdinText: prompt,
      timeoutMs,
      signal,
    });

    let fileOut = "";
    try {
      fileOut = (await readBoundedUtf8File(tmpOut, MAX_OUTPUT_BYTES)).trim();
    } catch {
      // ignore missing file on early error
    }

    const parsed = parseCodexJsonl(res.stdout || "");
    const finalText = fileOut || parsed.lastAgentText;

    if (res.ok && finalText) {
      return {
        ok: true,
        engine: "codex",
        model,
        text: finalText,
        latencyMs: res.latencyMs,
        exitCode: res.code,
        errorCode: null,
        error: null,
        cleanupPromise: res.cleanupPromise,
      };
    }

    return {
      ok: false,
      engine: "codex",
      model,
      text: "",
      latencyMs: res.latencyMs,
      exitCode: res.code,
      errorCode: res.errorCode || (parsed.errors.length > 0 ? "cli_error" : "empty_output"),
      error: res.error || "Codex returned empty output",
      cleanupPromise: res.cleanupPromise,
    };
  } finally {
    if (res?.cleanupPromise) {
      void res.cleanupPromise.finally(() => unlink(tmpOut).catch(() => {}));
    } else {
      await unlink(tmpOut).catch(() => {});
    }
  }
}

export async function invokeEngine(engineName, opts) {
  switch (engineName) {
    case "antigravity":
      return runAntigravity(opts);
    case "dsh":
      return runDsh(opts);
    case "codex":
      return runCodex(opts);
    default:
      return {
        ok: false,
        engine: String(engineName),
        model: "",
        text: "",
        latencyMs: 0,
        exitCode: -1,
        errorCode: "unknown_engine",
        error: `Unknown engine: ${engineName}`,
        cleanupPromise: Promise.resolve(),
      };
  }
}
