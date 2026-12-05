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
import os from "node:os";
import path from "node:path";
import test from "node:test";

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

async function signedPost(baseUrl, urlPath, token, payload, { signal, origin = "app://obsidian.md" } = {}) {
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

test("CompletionCache: full-prefix key, prefix-extension, contextHash isolation, LRU touch order, and TTL expiry", () => {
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

  assert.equal(
    cache.lookupWithPrefixExtension("dsh", "m1", "ctxB", p1, "天色暗了下来。").hit,
    false
  );

  cache.set("dsh", "m1", "ctxB", "第二个前缀", "", [{ text: "b" }]);
  assert.equal(cache.lookupWithPrefixExtension("dsh", "m1", "ctxA", p1, "天色暗了下来。").hit, true);
  cache.set("dsh", "m1", "ctxC", "第三个前缀", "", [{ text: "c" }]);
  assert.equal(cache.stats().size, 2);
  assert.equal(cache.lookupWithPrefixExtension("dsh", "m1", "ctxB", "第二个前缀", "").hit, false);
  assert.equal(cache.lookupWithPrefixExtension("dsh", "m1", "ctxA", p1, "天色暗了下来。").hit, true);

  now += 5_001;
  assert.equal(cache.lookupWithPrefixExtension("dsh", "m1", "ctxA", p1, "天色暗了下来。").hit, false);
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

test("spawnAsync terminates child and grandchild on timeout and keeps cleanupPromise pending when delayed", async () => {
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
    // 1. Normal tree termination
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
    try {
      process.kill(gcPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "Grandchild process should be terminated");

    // 2. Delayed termination helper: caller returns after killGraceMs, while cleanupPromise stays pending until kill completes
    let releaseDelayedKill;
    const delayedKillPromise = new Promise((r) => (releaseDelayedKill = r));
    let cleanupSettled = false;

    const res2 = await spawnAsync({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 120,
      killGraceMs: 100,
      terminateTreeFn: async (child) => {
        await delayedKillPromise;
        try { child.kill(); } catch {}
      },
    });
    assert.equal(res2.errorCode, "timeout");
    res2.cleanupPromise.then(() => {
      cleanupSettled = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(cleanupSettled, false, "cleanupPromise must remain pending while termination is delayed");
    releaseDelayedKill();
    await res2.cleanupPromise;
    assert.equal(cleanupSettled, true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("server: HMAC auth, slot retention across delayed cleanup, prefetch disconnect, limits, 413, and audit sanitization", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "owc-bridge-test-"));
  const auditPath = path.join(tmpDir, "audit.jsonl");
  const TEST_TOKEN = "test-bridge-token-0123456789abcdef";

  let engineCalls = 0;
  let abortedCalls = 0;
  let holdGate = null;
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

    if (holdGate) {
      const gate = holdGate;
      await new Promise((resolve) => {
        const onAbort = () => {
          abortedCalls += 1;
          resolve();
        };
        if (opts.signal?.aborted) {
          onAbort();
          return;
        }
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        gate.promise.then(resolve);
      });
      if (opts.signal?.aborted) {
        return {
          ok: false,
          engine,
          model: "fake-model",
          text: "",
          latencyMs: 5,
          exitCode: -1,
          errorCode: "aborted",
          error: "Aborted",
        };
      }
    }

    return {
      ok: true,
      engine,
      model: "fake-model",
      text: `这是第${callNum}次续写结果。`,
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
    // 1. Health
    const hRes = await fetch(`${base}/v1/health`);
    assert.equal(hRes.status, 200);
    const hData = await hRes.json();
    assert.equal(hData.ok, true);
    assert.equal(hData.service, "obsidian-writing-copilot-bridge");
    assert.equal(hData.authScheme, "hmac-sha256-challenge");

    // 2. Host & Origin checks
    const badHost = await postRaw(
      port,
      "/v1/complete",
      JSON.stringify({ engine: "dsh", prefix: "正文" }),
      { Host: "evil.example:18765" }
    );
    assert.equal(badHost.status, 403);

    for (const badOrigin of ["https://evil.example", "http://localhost:3000"]) {
      const r = await fetch(`${base}/v1/complete`, {
        method: "POST",
        headers: { Origin: badOrigin, "Content-Type": "application/json" },
        body: JSON.stringify({ engine: "dsh", prefix: "正文" }),
      });
      assert.equal(r.status, 403);
    }

    // 3. Unsigned POST -> 401
    const noSig = await fetch(`${base}/v1/complete`, {
      method: "POST",
      headers: { Origin: "app://obsidian.md", "Content-Type": "application/json" },
      body: JSON.stringify({ engine: "dsh", prefix: "正文" }),
    });
    assert.equal(noSig.status, 401);

    // 4. Signed completion succeeds
    const first = await signedPost(base, "/v1/complete", TEST_TOKEN, {
      engine: "dsh",
      vaultNamespace: "v_test1",
      documentPath: "note-1.md",
      prefix: "窗外下着细雨，",
      suffix: "",
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.ok, true);
    assert.equal(first.data.cached, false);

    // 5. Delayed cleanup retains activeJobs slot after HTTP response returns
    let releaseCleanup;
    delayedCleanupGate = { promise: new Promise((r) => (releaseCleanup = r)) };
    const delayedRes = await signedPost(base, "/v1/complete", TEST_TOKEN, {
      engine: "dsh",
      prefix: "TRIGGER_DELAYED_CLEANUP",
      suffix: "",
    });
    assert.equal(delayedRes.status, 502);
    assert.equal(server.getActiveJobs(), 1, "Slot must remain held until cleanup finishes");

    // Another 2-engine request hits 429 while 1 of 2 slots is still held by uncleaned process
    const saturated = await signedPost(base, "/v1/review", TEST_TOKEN, {
      engines: ["dsh", "codex"],
      text: "测试饱和",
    });
    assert.equal(saturated.status, 429);

    releaseCleanup();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(server.getActiveJobs(), 0, "Slot released once cleanup completes");

    // 6. Lone prefetch disconnect aborts engine & cleans inFlight
    let resolvePrefetchGate;
    holdGate = { promise: new Promise((r) => (resolvePrefetchGate = r)) };
    const acPrefetch = new AbortController();
    const pPrefetch = signedPost(
      base,
      "/v1/complete",
      TEST_TOKEN,
      {
        engine: "dsh",
        vaultNamespace: "v_test1",
        documentPath: "note-pf.md",
        prefix: "孤立预取断开测试，",
        suffix: "",
        prefetch: true,
      },
      { signal: acPrefetch.signal }
    ).catch((e) => e);

    await new Promise((r) => setTimeout(r, 40));
    acPrefetch.abort();
    await pPrefetch;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(abortedCalls, 1);
    resolvePrefetchGate();
    holdGate = null;

    // 7. Prefetch joined by foreground client
    let resolveJoinGate;
    holdGate = { promise: new Promise((r) => (resolveJoinGate = r)) };
    const acPf2 = new AbortController();
    const pPf2 = signedPost(
      base,
      "/v1/complete",
      TEST_TOKEN,
      {
        engine: "dsh",
        vaultNamespace: "v_test1",
        documentPath: "note-join.md",
        prefix: "预取转前台测试，",
        suffix: "",
        prefetch: true,
      },
      { signal: acPf2.signal }
    ).catch((e) => e);

    await new Promise((r) => setTimeout(r, 40));
    const pFg = signedPost(base, "/v1/complete", TEST_TOKEN, {
      engine: "dsh",
      vaultNamespace: "v_test1",
      documentPath: "note-join.md",
      prefix: "预取转前台测试，",
      suffix: "",
      prefetch: false,
    });

    await new Promise((r) => setTimeout(r, 40));
    acPf2.abort();
    await pPf2;
    resolveJoinGate();
    holdGate = null;
    const fgRes = await pFg;
    assert.equal(fgRes.status, 200);
    assert.equal(fgRes.data.ok, true);
    assert.equal(fgRes.data.cached, true);
    assert.equal(fgRes.data.matchType, "in-flight");

    // 8. Duplicate engine (400), concurrency limit (429), rewrite bounds (12000/12001), 413
    const dupRes = await signedPost(base, "/v1/complete", TEST_TOKEN, {
      engine: ["dsh", "dsh"],
      prefix: "测试",
    });
    assert.equal(dupRes.status, 400);

    const rwOk = await signedPost(base, "/v1/rewrite", TEST_TOKEN, {
      engine: "dsh",
      selection: "字".repeat(12000),
    });
    assert.equal(rwOk.status, 200);

    const rwTooBig = await signedPost(base, "/v1/rewrite", TEST_TOKEN, {
      engine: "dsh",
      selection: "字".repeat(12001),
    });
    assert.equal(rwTooBig.status, 400);

    const hugeBody = JSON.stringify({ engine: "dsh", prefix: "A".repeat(270 * 1024) });
    const tooLargeRes = await postRaw(port, "/v1/complete", hugeBody, {
      Origin: "app://obsidian.md",
    });
    assert.equal(tooLargeRes.status, 413);
    assert.equal(tooLargeRes.json().ok, false);

    // 9. Audit log sanitization
    const failRes = await signedPost(base, "/v1/complete", TEST_TOKEN, {
      engine: "dsh",
      prefix: "TRIGGER_FAIL_SENTINEL",
    });
    assert.equal(failRes.status, 502);

    const auditContent = await readFile(auditPath, "utf8");
    assert.ok(auditContent.includes('"errorCode":"dsh:cli_error"'));
    assert.equal(auditContent.includes("PRIVATE_SECRET_SENTINEL_DO_NOT_LOG"), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test(
  "install-to-vault.ps1 handles O'Brien path and rolls back / preserves backup when a destination file is locked",
  { skip: process.platform !== "win32" },
  async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "owc-O'Brien-"));
    let lockChild = null;
    try {
      const repoCopy = path.join(tmpRoot, "repo");
      const bridgeCopy = path.join(repoCopy, "bridge");
      const pluginCopy = path.join(repoCopy, "plugin");
      const scriptsCopy = path.join(repoCopy, "scripts");
      const vaultDir = path.join(tmpRoot, "vault");
      const obsDir = path.join(vaultDir, ".obsidian");
      const installedPluginDir = path.join(obsDir, "plugins", "obsidian-writing-copilot");

      mkdirSync(bridgeCopy, { recursive: true });
      mkdirSync(pluginCopy, { recursive: true });
      mkdirSync(scriptsCopy, { recursive: true });
      mkdirSync(obsDir, { recursive: true });

      copyFileSync(path.resolve("server.mjs"), path.join(bridgeCopy, "server.mjs"));
      copyFileSync(path.resolve("cache.mjs"), path.join(bridgeCopy, "cache.mjs"));
      copyFileSync(path.resolve("engines.mjs"), path.join(bridgeCopy, "engines.mjs"));
      copyFileSync(path.resolve("prompts.mjs"), path.join(bridgeCopy, "prompts.mjs"));
      copyFileSync(path.resolve("../scripts/install-to-vault.ps1"), path.join(scriptsCopy, "install-to-vault.ps1"));

      copyFileSync(path.resolve("../plugin/manifest.json"), path.join(pluginCopy, "manifest.json"));
      copyFileSync(path.resolve("../plugin/styles.css"), path.join(pluginCopy, "styles.css"));
      writeFileSync(path.join(pluginCopy, "main.js"), "// new built bundle\n", "utf8");

      // 1. First install into O'Brien path succeeds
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
      assert.ok(existsSync(installedDataPath));
      const parsed = JSON.parse(readFileSync(installedDataPath, "utf8"));
      assert.ok(typeof parsed.bridgeToken === "string" && parsed.bridgeToken.length >= 32);

      // 2. Modify manifest.json on source and lock destination styles.css exclusively, then verify rollback restores manifest.json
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
      assert.notEqual(psFail.status, 0, "Expected install to fail on locked styles.css");
      const afterRollbackManifest = readFileSync(path.join(installedPluginDir, "manifest.json"), "utf8");
      assert.equal(afterRollbackManifest, origManifest, "Earlier replaced manifest.json must be rolled back");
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
  "start-bridge.ps1 -Stop gracefully shuts down verified bridge and terminates active child/grandchild",
  { skip: process.platform !== "win32" },
  async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "owc-stop-test-"));
    const port = 18879;
    const childPidFile = path.join(tmpRoot, "engine-child.pid");
    const grandchildPidFile = path.join(tmpRoot, "engine-grandchild.pid");
    const fakeCodexJs = path.join(tmpRoot, "fake-codex.cjs");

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
          path.resolve("../scripts/start-bridge.ps1"),
          "-Background",
          "-Port",
          String(port),
        ],
        { encoding: "utf8" }
      );
      assert.equal(startRes.status, 0, `start-bridge failed: ${startRes.stderr}\n${startRes.stdout}`);

      const token = loadOrCreateBridgeToken(path.resolve(".bridge-token"));
      const base = `http://127.0.0.1:${port}`;
      const hRes = await fetch(`${base}/v1/health`);
      assert.equal(hRes.status, 200);

      // Start an active engine request that spawns child + grandchild
      const inFlightReq = signedPost(base, "/v1/complete", token, {
        engine: "codex",
        prefix: "正在测试停机时活跃进程树清理，",
        suffix: "",
      }).catch(() => null);

      const waitDeadline = Date.now() + 5000;
      while (Date.now() < waitDeadline && !existsSync(grandchildPidFile)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(existsSync(childPidFile), "Expected fake engine child PID file");
      assert.ok(existsSync(grandchildPidFile), "Expected fake engine grandchild PID file");

      const childPid = Number(readFileSync(childPidFile, "utf8").trim());
      const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());

      // Stop bridge via -Stop while child+grandchild are active
      const stopRes = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          path.resolve("../scripts/start-bridge.ps1"),
          "-Stop",
          "-Port",
          String(port),
        ],
        { encoding: "utf8" }
      );
      assert.equal(stopRes.status, 0, `start-bridge -Stop failed: ${stopRes.stderr}\n${stopRes.stdout}`);
      await inFlightReq;

      let reachable = true;
      try {
        await fetch(`${base}/v1/health`);
      } catch {
        reachable = false;
      }
      assert.equal(reachable, false, "Bridge should no longer be reachable after -Stop");

      await new Promise((r) => setTimeout(r, 150));
      for (const pid of [childPid, grandchildPid]) {
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        assert.equal(alive, false, `Process ${pid} should be terminated after -Stop`);
      }
    } finally {
      if (prevCodexJs === undefined) delete process.env.CODEX_JS;
      else process.env.CODEX_JS = prevCodexJs;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
);
