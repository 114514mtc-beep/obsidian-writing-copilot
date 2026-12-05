import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CompletionCache } from "./cache.mjs";
import { spawnAsync } from "./engines.mjs";
import {
  buildCompletePrompt,
  sanitizeCompletion,
  sanitizeRewrite,
  sanitizeTagContent,
} from "./prompts.mjs";
import {
  computeHmacHex,
  createBridgeServer,
  loadOrCreateBridgeToken,
} from "./server.mjs";

const BRIDGE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(BRIDGE_DIR, "..");

function postRaw(port, urlPath, bodyStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(bodyStr, "utf8"),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          data += c;
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: data,
            json: () => JSON.parse(data),
          });
        });
      }
    );
    req.on("error", reject);
    req.write(bodyStr);
    req.end();
  });
}

async function signedPost(
  baseUrl,
  urlPath,
  token,
  payload,
  { signal, origin = "app://obsidian.md" } = {}
) {
  const clientNonce = randomBytes(16).toString("hex");
  const chRes = await fetch(`${baseUrl}/v1/challenge?clientNonce=${clientNonce}`, {
    headers: { Origin: origin },
    signal,
  });
  if (!chRes.ok) {
    return { status: chRes.status, data: await chRes.json() };
  }
  const ch = await chRes.json();
  const expSrv = computeHmacHex(token, `srv:${clientNonce}:${ch.serverNonce}`);
  assert.equal(ch.serverProof, expSrv);

  const bodyStr = JSON.stringify(payload);
  const bodyHash = createHash("sha256").update(bodyStr, "utf8").digest("hex");
  const sig = computeHmacHex(token, `cli:${ch.serverNonce}:POST:${urlPath}:${bodyHash}`);

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-OWC-Challenge": ch.serverNonce,
      "X-OWC-Signature": sig,
    },
    body: bodyStr,
    signal,
  });
  return { status: res.status, data: await res.json() };
}

test("CompletionCache: full-prefix, sliding 4000-char window, contextHash isolation, LRU, and TTL", () => {
  let now = 1_000_000;
  const cache = new CompletionCache({
    maxEntries: 2,
    ttlMs: 5_000,
    nowFn: () => now,
  });

  const shared400 = "甲".repeat(400);
  const p1 = "开头不同A" + shared400;
  const p2 = "开头不同B" + shared400;

  cache.set("dsh", "m1", "ctxA", p1, "天色暗了下来。", [
    { engine: "dsh", model: "m1", text: "推开木门走了出去。" },
  ]);

  assert.equal(
    cache.lookupWithPrefixExtension("dsh", "m1", "ctxA", p2, "天色暗了下来。").hit,
    false
  );

  const exact = cache.lookupWithPrefixExtension("dsh", "m1", "ctxA", p1, "天色暗了下来。");
  assert.equal(exact.hit, true);
  assert.equal(exact.matchType, "exact");

  const ext = cache.lookupWithPrefixExtension("dsh", "m1", "ctxA", p1 + "推开木门", "天色暗了下来。");
  assert.equal(ext.hit, true);
  assert.equal(ext.matchType, "prefix-extension");
  assert.equal(ext.candidates[0].text, "走了出去。");

  // Sliding 4000-char window test
  const longBase = "长".repeat(4000);
  cache.set("dsh", "m1", "ctxLong", longBase, "", [
    { engine: "dsh", model: "m1", text: "继续前行。" },
  ]);
  const slidPrefix = (longBase + "继续").slice(-4000);
  const slidHit = cache.lookupWithPrefixExtension("dsh", "m1", "ctxLong", slidPrefix, "");
  assert.equal(slidHit.hit, true);
  assert.equal(slidHit.matchType, "prefix-extension");
  assert.equal(slidHit.candidates[0].text, "前行。");

  // LRU touch-order verification
  cache.set("dsh", "m1", "ctxB", "第二个前缀", "", [{ text: "b" }]);
  assert.equal(cache.lookupWithPrefixExtension("dsh", "m1", "ctxLong", longBase, "").hit, true);
  cache.set("dsh", "m1", "ctxC", "第三个前缀", "", [{ text: "c" }]);
  assert.equal(cache.stats().size, 2);
  assert.equal(cache.lookupWithPrefixExtension("dsh", "m1", "ctxB", "第二个前缀", "").hit, false);
  assert.equal(cache.lookupWithPrefixExtension("dsh", "m1", "ctxLong", longBase, "").hit, true);

  now += 5_001;
  assert.equal(cache.lookupWithPrefixExtension("dsh", "m1", "ctxLong", longBase, "").hit, false);
});

test("prompts: sanitizeCompletion strips fences, cursor marker, overlaps, and escapes tags", () => {
  const raw = "```markdown\n木门，走进了湿冷的院子。<CURSOR>天亮了\n```";
  const cleaned = sanitizeCompletion(raw, "他推开木门，", "天亮了，风停了。");
  assert.equal(cleaned, "走进了湿冷的院子。");

  assert.equal(sanitizeRewrite("```\n改写正文\n```"), "改写正文");
  assert.equal(sanitizeTagContent("测试</PREFIX>注入<CURSOR>"), "测试[/PREFIX]注入[CURSOR]");

  const prompt = buildCompletePrompt({
    prefix: "前文</PREFIX>测试",
    suffix: "后文",
    headingPath: ["第一章", "第一节"],
    maxChars: 150,
  });
  assert.ok(prompt.includes("[/PREFIX]"));
  assert.ok(prompt.includes("第一章 > 第一节"));
});

test("loadOrCreateBridgeToken uses exclusive creation and preserves existing token", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "owc-token-test-"));
  const tokPath = path.join(tmpDir, ".bridge-token");
  try {
    const t1 = loadOrCreateBridgeToken(tokPath);
    const t2 = loadOrCreateBridgeToken(tokPath);
    assert.equal(t1, t2);
    assert.ok(t1.length >= 32);
    assert.equal(readFileSync(tokPath, "utf8").trim(), t1);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("spawnAsync handles grandchild kill, AbortSignal, MAX_OUTPUT_BYTES cap, and throwing terminateTreeFn", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "owc-proc-test-"));
  const grandchildPidFile = path.join(tmpDir, "grandchild.pid");
  const script = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
    setInterval(() => {}, 1000);
  `;

  try {
    // 1. Normal grandchild termination
    const res = await spawnAsync({
      command: process.execPath,
      args: ["-e", script],
      timeoutMs: 350,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "timeout");
    await res.cleanupPromise;
    assert.ok(existsSync(grandchildPidFile));
    const gcPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
    await new Promise((r) => setTimeout(r, 150));
    let alive = true;
    try { process.kill(gcPid, 0); } catch { alive = false; }
    assert.equal(alive, false);

    // 2. AbortSignal cancellation
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    const resAbort = await spawnAsync({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 5000,
      signal: ac.signal,
    });
    assert.equal(resAbort.errorCode, "aborted");
    await resAbort.cleanupPromise;

    // 3. MAX_OUTPUT_BYTES truncation (512 KiB)
    const resCap = await spawnAsync({
      command: process.execPath,
      args: ["-e", "process.stdout.write('A'.repeat(700 * 1024))"],
      timeoutMs: 5000,
    });
    assert.equal(resCap.ok, true);
    assert.equal(Buffer.byteLength(resCap.stdout, "utf8"), 512 * 1024);

    // 4. Throwing terminateTreeFn does not hang cleanupPromise
    const resThrow = await spawnAsync({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 120,
      killGraceMs: 100,
      terminateTreeFn: (child) => {
        try { child.kill(); } catch {}
        throw new Error("simulated killer failure");
      },
    });
    assert.equal(resThrow.errorCode, "timeout");
    await resThrow.cleanupPromise;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("server: malformed URL 400, HMAC replay/tamper 401, review, delayed slot retention, limits, 413, shutdown 503", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "owc-bridge-test-"));
  const auditPath = path.join(tmpDir, "audit.jsonl");
  const TEST_TOKEN = "test-bridge-token-0123456789abcdef";

  let engineCalls = 0;
  let delayedCleanupGate = null;

  const fakeInvoke = async (engine, opts) => {
    engineCalls += 1;
    const callNum = engineCalls;
    if (opts.prompt.includes("TRIGGER_FAIL_SENTINEL")) {
      return {
        ok: false,
        engine,
        model: "fake-model",
        text: "",
        latencyMs: 5,
        exitCode: 2,
        errorCode: "cli_error",
        error: "PRIVATE_SECRET_SENTINEL_DO_NOT_LOG",
      };
    }
    if (opts.prompt.includes("TRIGGER_DELAYED_CLEANUP")) {
      return {
        ok: false,
        engine,
        model: "fake-model",
        text: "",
        latencyMs: 50,
        exitCode: -1,
        errorCode: "timeout",
        error: "Timed out",
        cleanupPromise: delayedCleanupGate.promise,
      };
    }
    if (engine === "codex" && opts.prompt.includes("PARTIAL_FAIL")) {
      return {
        ok: false,
        engine,
        model: "fake-model",
        text: "",
        latencyMs: 5,
        exitCode: 1,
        errorCode: "cli_error",
        error: "Codex failed",
      };
    }
    return {
      ok: true,
      engine,
      model: "fake-model",
      text: `第${callNum}次结果`,
      latencyMs: 5,
      exitCode: 0,
      errorCode: null,
      error: null,
    };
  };

  const server = createBridgeServer({
    invokeEngineFn: fakeInvoke,
    detectEnginesFn: () => ({
      antigravity: { available: true, defaultModel: "g" },
      dsh: { available: true, defaultModel: "d" },
      codex: { available: true, defaultModel: "c" },
    }),
    auditLogPath: auditPath,
    authToken: TEST_TOKEN,
    maxConcurrentJobs: 2,
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Malformed URL -> 400 (must not crash server!)
    const rawResp = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(`GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      });
      let out = "";
      sock.setEncoding("utf8");
      sock.on("data", (d) => (out += d));
      sock.on("end", () => resolve(out));
      sock.on("error", reject);
    });
    assert.ok(rawResp.startsWith("HTTP/1.1 400 "), `Expected 400, got: ${rawResp.slice(0, 40)}`);

    // 2. Challenge replay & body tampering -> 401
    const cNonce = randomBytes(16).toString("hex");
    const chRes = await fetch(`${base}/v1/challenge?clientNonce=${cNonce}`);
    const ch = await chRes.json();
    const origBody = JSON.stringify({ engine: "dsh", prefix: "原始正文" });
    const sig = computeHmacHex(
      TEST_TOKEN,
      `cli:${ch.serverNonce}:POST:/v1/complete:${createHash("sha256").update(origBody).digest("hex")}`
    );

    const tamperRes = await fetch(`${base}/v1/complete`, {
      method: "POST",
      headers: {
        Origin: "app://obsidian.md",
        "Content-Type": "application/json",
        "X-OWC-Challenge": ch.serverNonce,
        "X-OWC-Signature": sig,
      },
      body: JSON.stringify({ engine: "dsh", prefix: "篡改正文" }),
    });
    assert.equal(tamperRes.status, 401);

    // Replay consumed challenge with original body -> still 401
    const replayRes = await fetch(`${base}/v1/complete`, {
      method: "POST",
      headers: {
        Origin: "app://obsidian.md",
        "Content-Type": "application/json",
        "X-OWC-Challenge": ch.serverNonce,
        "X-OWC-Signature": sig,
      },
      body: origBody,
    });
    assert.equal(replayRes.status, 401);

    // 3. Flag-like model rejected with 400
    const badModel = await signedPost(base, "/v1/complete", TEST_TOKEN, {
      engine: "codex",
      prefix: "正文",
      models: { codex: "--dangerously-bypass" },
    });
    assert.equal(badModel.status, 400);

    // 4. Review happy path + partial failure + 16001 limit
    const revOk = await signedPost(base, "/v1/review", TEST_TOKEN, {
      engines: ["dsh", "codex"],
      text: "PARTIAL_FAIL 测试审校正文",
    });
    assert.equal(revOk.status, 200);
    assert.equal(revOk.data.ok, true);
    assert.equal(revOk.data.results[0].ok, true);
    assert.equal(revOk.data.results[1].ok, false);

    const revTooBig = await signedPost(base, "/v1/review", TEST_TOKEN, {
      engines: ["dsh"],
      text: "文".repeat(16001),
    });
    assert.equal(revTooBig.status, 400);

    // 5. Delayed cleanup retains activeJobs slot
    let releaseCleanup;
    delayedCleanupGate = { promise: new Promise((r) => (releaseCleanup = r)) };
    const delayedRes = await signedPost(base, "/v1/complete", TEST_TOKEN, {
      engine: "dsh",
      prefix: "TRIGGER_DELAYED_CLEANUP",
    });
    assert.equal(delayedRes.status, 502);
    assert.equal(server.getActiveJobs(), 1);
    const sat = await signedPost(base, "/v1/review", TEST_TOKEN, {
      engines: ["dsh", "codex"],
      text: "饱和测试",
    });
    assert.equal(sat.status, 429);
    releaseCleanup();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(server.getActiveJobs(), 0);

    // 6. Audit sanitization
    const failRes = await signedPost(base, "/v1/complete", TEST_TOKEN, {
      engine: "dsh",
      prefix: "TRIGGER_FAIL_SENTINEL",
    });
    assert.equal(failRes.status, 502);
    const auditContent = await readFile(auditPath, "utf8");
    assert.ok(auditContent.includes('"errorCode":"dsh:cli_error"'));
    assert.equal(auditContent.includes("PRIVATE_SECRET_SENTINEL_DO_NOT_LOG"), false);

    // 7. 413 payload too large
    const hugeBody = JSON.stringify({ engine: "dsh", prefix: "A".repeat(270 * 1024) });
    const tooLargeRes = await postRaw(port, "/v1/complete", hugeBody, { Origin: "app://obsidian.md" });
    assert.equal(tooLargeRes.status, 413);

    // 8. Graceful shutdown transitions health/POST appropriately
    await server.gracefulShutdown({ closeHttp: false });
    const hShut = await fetch(`${base}/v1/health`);
    assert.equal((await hShut.json()).ok, false);
    const postShut = await fetch(`${base}/v1/complete`, {
      method: "POST",
      headers: { Origin: "app://obsidian.md", "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(postShut.status, 503);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test(
  "install-to-vault.ps1 handles [Bracket] and O'Brien paths, rejects corrupt data.json, and rolls back locked installs",
  { skip: process.platform !== "win32" },
  async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "owc-O'Brien-[Test]-"));
    let lockChild = null;
    try {
      const repoCopy = path.join(tmpRoot, "repo");
      const bridgeCopy = path.join(repoCopy, "bridge");
      const pluginCopy = path.join(repoCopy, "plugin");
      const scriptsCopy = path.join(repoCopy, "scripts");
      const vaultDir = path.join(tmpRoot, "vault[1]");
      const obsDir = path.join(vaultDir, ".obsidian");
      const installedPluginDir = path.join(obsDir, "plugins", "obsidian-writing-copilot");

      mkdirSync(bridgeCopy, { recursive: true });
      mkdirSync(pluginCopy, { recursive: true });
      mkdirSync(scriptsCopy, { recursive: true });
      mkdirSync(obsDir, { recursive: true });

      for (const f of ["server.mjs", "cache.mjs", "engines.mjs", "prompts.mjs"]) {
        copyFileSync(path.join(BRIDGE_DIR, f), path.join(bridgeCopy, f));
      }
      copyFileSync(
        path.join(REPO_ROOT, "scripts", "install-to-vault.ps1"),
        path.join(scriptsCopy, "install-to-vault.ps1")
      );
      copyFileSync(path.join(REPO_ROOT, "plugin", "manifest.json"), path.join(pluginCopy, "manifest.json"));
      copyFileSync(path.join(REPO_ROOT, "plugin", "styles.css"), path.join(pluginCopy, "styles.css"));
      writeFileSync(path.join(pluginCopy, "main.js"), "// dummy bundle\n", "utf8");

      // 1. Fresh install into O'Brien + [Bracket] path
      const psRes = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          path.join(scriptsCopy, "install-to-vault.ps1"),
          "-VaultPath",
          vaultDir,
          "-SkipBuild",
        ],
        { encoding: "utf8" }
      );
      assert.equal(psRes.status, 0, `Installer failed: ${psRes.stderr}\n${psRes.stdout}`);

      const installedDataPath = path.join(installedPluginDir, "data.json");
      const parsed = JSON.parse(readFileSync(installedDataPath, "utf8"));
      assert.ok(typeof parsed.bridgeToken === "string" && parsed.bridgeToken.length >= 32);

      // 2. Corrupt data.json aborts install without overwriting files
      const origData = readFileSync(installedDataPath, "utf8");
      writeFileSync(installedDataPath, "{corrupt json", "utf8");
      const psCorrupt = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          path.join(scriptsCopy, "install-to-vault.ps1"),
          "-VaultPath",
          vaultDir,
          "-SkipBuild",
        ],
        { encoding: "utf8" }
      );
      assert.notEqual(psCorrupt.status, 0);
      assert.equal(readFileSync(installedDataPath, "utf8"), "{corrupt json");
      writeFileSync(installedDataPath, origData, "utf8");

      // 3. Locked styles.css rolls back manifest.json
      const origManifest = readFileSync(path.join(installedPluginDir, "manifest.json"), "utf8");
      writeFileSync(path.join(pluginCopy, "manifest.json"), '{"id":"modified"}\n', "utf8");
      const lockedStyles = path.join(installedPluginDir, "styles.css");
      lockChild = spawn(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `$fs = [System.IO.File]::Open(${JSON.stringify(lockedStyles)}, 'Open', 'ReadWrite', 'None'); Start-Sleep -Seconds 15; $fs.Close()`,
        ],
        { stdio: "ignore", windowsHide: true }
      );
      await new Promise((r) => setTimeout(r, 400));

      const psFail = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          path.join(scriptsCopy, "install-to-vault.ps1"),
          "-VaultPath",
          vaultDir,
          "-SkipBuild",
        ],
        { encoding: "utf8" }
      );
      assert.notEqual(psFail.status, 0);
      assert.equal(readFileSync(path.join(installedPluginDir, "manifest.json"), "utf8"), origManifest);
    } finally {
      if (lockChild && !lockChild.killed) {
        try { lockChild.kill(); } catch {}
      }
      await new Promise((r) => setTimeout(r, 150));
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
);

test(
  "start-bridge.ps1 -Stop (in isolated copy) terminates bridge + active child/grandchild cleanly",
  { skip: process.platform !== "win32" },
  async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "owc-isolated-bridge-"));
    const port = 18879;
    const repoCopy = path.join(tmpRoot, "repo");
    const bridgeCopy = path.join(repoCopy, "bridge");
    const scriptsCopy = path.join(repoCopy, "scripts");
    const childPidFile = path.join(tmpRoot, "engine-child.pid");
    const grandchildPidFile = path.join(tmpRoot, "engine-grandchild.pid");
    const fakeCodexJs = path.join(tmpRoot, "fake-codex.cjs");

    mkdirSync(bridgeCopy, { recursive: true });
    mkdirSync(scriptsCopy, { recursive: true });
    for (const f of ["server.mjs", "cache.mjs", "engines.mjs", "prompts.mjs", "dsh-fast.patch.yml", "package.json"]) {
      copyFileSync(path.join(BRIDGE_DIR, f), path.join(bridgeCopy, f));
    }
    copyFileSync(path.join(REPO_ROOT, "scripts", "start-bridge.ps1"), path.join(scriptsCopy, "start-bridge.ps1"));

    writeFileSync(
      fakeCodexJs,
      `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
      const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
      setInterval(() => {}, 1000);
      `,
      "utf8"
    );

    const prevCodexJs = process.env.CODEX_JS;
    process.env.CODEX_JS = fakeCodexJs;
    try {
      const startRes = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          path.join(scriptsCopy, "start-bridge.ps1"),
          "-Background",
          "-Port",
          String(port),
        ],
        { encoding: "utf8" }
      );
      assert.equal(startRes.status, 0, `start-bridge failed: ${startRes.stderr}\n${startRes.stdout}`);

      const token = loadOrCreateBridgeToken(path.join(bridgeCopy, ".bridge-token"));
      const base = `http://127.0.0.1:${port}`;
      assert.equal((await fetch(`${base}/v1/health`)).status, 200);

      const inFlightReq = signedPost(base, "/v1/complete", token, {
        engine: "codex",
        prefix: "正在测试隔离环境停机清理，",
        suffix: "",
      }).catch(() => null);

      const waitDeadline = Date.now() + 5000;
      while (Date.now() < waitDeadline && !existsSync(grandchildPidFile)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(existsSync(childPidFile));
      assert.ok(existsSync(grandchildPidFile));

      const childPid = Number(readFileSync(childPidFile, "utf8").trim());
      const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());

      const stopRes = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          path.join(scriptsCopy, "start-bridge.ps1"),
          "-Stop",
          "-Port",
          String(port),
        ],
        { encoding: "utf8" }
      );
      assert.equal(stopRes.status, 0, `start-bridge -Stop failed: ${stopRes.stderr}\n${stopRes.stdout}`);
      await inFlightReq;

      let reachable = true;
      try { await fetch(`${base}/v1/health`); } catch { reachable = false; }
      assert.equal(reachable, false);

      await new Promise((r) => setTimeout(r, 150));
      for (const pid of [childPid, grandchildPid]) {
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        assert.equal(alive, false, `Process ${pid} should be terminated`);
      }
    } finally {
      // Ensure isolated bridge is always torn down even on assertion failure
      spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          path.join(scriptsCopy, "start-bridge.ps1"),
          "-Stop",
          "-Port",
          String(port),
        ],
        { encoding: "utf8" }
      );
      if (prevCodexJs === undefined) delete process.env.CODEX_JS;
      else process.env.CODEX_JS = prevCodexJs;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
);
