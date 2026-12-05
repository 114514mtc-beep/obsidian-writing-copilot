import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { appendFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CompletionCache } from "./cache.mjs";
import { detectEngines, invokeEngine } from "./engines.mjs";
import {
  buildCompletePrompt,
  buildReviewPrompt,
  buildRewritePrompt,
  sanitizeCompletion,
  sanitizeRewrite,
} from "./prompts.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.join(__dirname, "logs");
const AUDIT_LOG_PATH = path.join(LOG_DIR, "audit.jsonl");
const DEFAULT_TOKEN_PATH = path.join(__dirname, ".bridge-token");
const DEFAULT_PID_PATH = path.join(__dirname, ".bridge.pid.json");
const SERVER_SCRIPT_PATH = fileURLToPath(import.meta.url);

const HOST = "127.0.0.1";
const SERVICE_ID = "obsidian-writing-copilot-bridge";
const ALLOWED_ENGINES = new Set(["antigravity", "dsh", "codex"]);
const ALLOWED_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const ALLOWED_ORIGIN_RE = /^(app:\/\/obsidian\.md|capacitor:\/\/localhost)$/i;

const MAX_REWRITE_SELECTION_CHARS = 12000;
const MAX_REVIEW_TEXT_CHARS = 16000;
const CHALLENGE_TTL_MS = 30_000;
const MAX_CHALLENGES = 2048;

export function resolvePort() {
  const raw = Number(process.env.PORT ?? 18765);
  if (!Number.isInteger(raw) || raw < 1 || raw > 65535) {
    throw new Error(`Invalid PORT: ${process.env.PORT}`);
  }
  return raw;
}

export function loadOrCreateBridgeToken(tokenPath = DEFAULT_TOKEN_PATH) {
  if (process.env.OWC_BRIDGE_TOKEN && process.env.OWC_BRIDGE_TOKEN.trim()) {
    return process.env.OWC_BRIDGE_TOKEN.trim();
  }

  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 16) {
      return existing;
    }
    throw new Error(`Existing bridge token file is invalid: ${tokenPath}`);
  }

  const generated = randomBytes(32).toString("hex");
  try {
    writeFileSync(tokenPath, `${generated}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    return generated;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "EEXIST") {
      const winner = readFileSync(tokenPath, "utf8").trim();
      if (winner.length >= 16) {
        return winner;
      }
    }
    throw new Error(
      `Failed to persist bridge token at ${tokenPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function computeHmacHex(token, message) {
  return createHmac("sha256", token).update(message, "utf8").digest("hex");
}

function sha256Hex(rawBuf) {
  return createHash("sha256").update(rawBuf).digest("hex");
}

function isHostAllowed(hostHeader) {
  if (!hostHeader) return false;
  return ALLOWED_HOST_RE.test(String(hostHeader).trim());
}

function isOriginAllowed(origin) {
  if (!origin) return true;
  return ALLOWED_ORIGIN_RE.test(String(origin).trim());
}

function constantTimeHexEquals(provided, expectedHex) {
  if (typeof provided !== "string" || !provided) return false;
  const a = Buffer.from(provided.trim().toLowerCase(), "utf8");
  const b = Buffer.from(expectedHex.toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, X-OWC-Challenge, X-OWC-Signature"
  );
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(body);
}

async function readRawJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        chunks.length = 0;
        const err = new Error("Payload too large");
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (failed) return;
      try {
        const rawBuf = Buffer.concat(chunks);
        const rawText = rawBuf.toString("utf8");
        const parsed = rawText ? JSON.parse(rawText) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("JSON body must be an object");
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve({ rawBuf, parsed });
      } catch (parseErr) {
        const err = new Error(`Invalid JSON: ${parseErr.message}`);
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}

function resolveEnginesList(engineSpec) {
  if (Array.isArray(engineSpec)) {
    return engineSpec.map((e) => String(e).trim()).filter(Boolean);
  }
  if (engineSpec === "multi") {
    return ["dsh", "antigravity"];
  }
  if (typeof engineSpec === "string" && engineSpec.trim()) {
    return [engineSpec.trim()];
  }
  return ["dsh"];
}

function validateEngines(engines) {
  if (engines.length === 0) {
    return "At least one engine is required";
  }
  if (engines.length > ALLOWED_ENGINES.size) {
    return `Too many engines specified (max ${ALLOWED_ENGINES.size})`;
  }
  const seen = new Set();
  for (const eng of engines) {
    if (!ALLOWED_ENGINES.has(eng)) {
      return `Unsupported engine: ${eng}`;
    }
    if (seen.has(eng)) {
      return `Duplicate engine specified: ${eng}`;
    }
    seen.add(eng);
  }
  return null;
}

function validateModels(models) {
  if (!models || typeof models !== "object") return null;
  for (const [key, val] of Object.entries(models)) {
    if (val === undefined || val === null || val === "") continue;
    const s = String(val).trim();
    if (s.length > 128 || s.startsWith("-") || /[\s\r\n\0]/.test(s)) {
      return `Invalid model identifier for ${key}`;
    }
  }
  return null;
}

function resolveCompleteEngineOpts(engineName, models = {}) {
  switch (engineName) {
    case "antigravity":
      return {
        model: String(models.antigravity || "gemini-4-hydrogen-low"),
        effort: "low",
        timeoutMs: 30000,
      };
    case "dsh":
      return {
        model: "dsh:headless(fast-patch)",
        fast: true,
        timeoutMs: 40000,
      };
    case "codex":
      return {
        model: String(models.codex || "gpt-6.2-sol"),
        effort: "low",
        timeoutMs: 40000,
      };
    default:
      return {};
  }
}

function resolveQualityEngineOpts(engineName, models = {}) {
  switch (engineName) {
    case "antigravity":
      return {
        model: String(models.antigravityQuality || "gemini-4-hydrogen-medium"),
        effort: "medium",
        timeoutMs: 60000,
      };
    case "dsh":
      return {
        model: "dsh:headless",
        fast: false,
        timeoutMs: 60000,
      };
    case "codex":
      return {
        model: String(models.codexQuality || "gpt-6.2-astra"),
        effort: "medium",
        timeoutMs: 60000,
      };
    default:
      return {};
  }
}

function computeContextHash({
  vaultNamespace,
  documentPath,
  headingPath,
  linkedContext,
  styleGuide,
  maxChars,
}) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        vaultNamespace: String(vaultNamespace || ""),
        documentPath: String(documentPath || ""),
        headingPath: Array.isArray(headingPath) ? headingPath : [],
        linkedContext: String(linkedContext || ""),
        styleGuide: String(styleGuide || ""),
        maxChars,
      }),
      "utf8"
    )
    .digest("hex");
}

export function createBridgeServer({
  invokeEngineFn = invokeEngine,
  detectEnginesFn = detectEngines,
  auditLogPath = AUDIT_LOG_PATH,
  port = resolvePort(),
  authToken = loadOrCreateBridgeToken(),
  maxConcurrentJobs = 6,
  nowFn = () => Date.now(),
  cacheTtlMs,
  cacheMaxEntries,
  onGracefulShutdown,
} = {}) {
  const cache = new CompletionCache({
    nowFn,
    ...(cacheTtlMs !== undefined ? { ttlMs: cacheTtlMs } : {}),
    ...(cacheMaxEntries !== undefined ? { maxEntries: cacheMaxEntries } : {}),
  });

  const challenges = new Map();
  const activeControllers = new Set();
  const activeJobPromises = new Set();
  let activeJobs = 0;
  let shuttingDown = false;

  function pruneChallenges() {
    const now = nowFn();
    for (const [k, exp] of challenges.entries()) {
      if (now > exp) challenges.delete(k);
    }
    while (challenges.size > MAX_CHALLENGES) {
      const oldest = challenges.keys().next().value;
      challenges.delete(oldest);
    }
  }

  function issueChallenge(clientNonce) {
    pruneChallenges();
    const serverNonce = randomBytes(16).toString("hex");
    challenges.set(serverNonce, nowFn() + CHALLENGE_TTL_MS);
    const serverProof = computeHmacHex(
      authToken,
      `srv:${clientNonce}:${serverNonce}`
    );
    return { serverNonce, serverProof };
  }

  function verifySignedRequest(req, urlPath, rawBuf) {
    const serverNonce = String(req.headers["x-owc-challenge"] || "").trim();
    const providedSig = String(req.headers["x-owc-signature"] || "").trim();
    if (!serverNonce || !providedSig) return false;

    pruneChallenges();
    const exp = challenges.get(serverNonce);
    if (!exp || nowFn() > exp) return false;
    challenges.delete(serverNonce); // single-use challenge

    const bodyHash = sha256Hex(rawBuf);
    const expectedSig = computeHmacHex(
      authToken,
      `cli:${serverNonce}:${req.method}:${urlPath}:${bodyHash}`
    );
    return constantTimeHexEquals(providedSig, expectedSig);
  }

  async function writeAudit(record) {
    try {
      const dir = path.dirname(auditLogPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const line =
        JSON.stringify({ ts: new Date(nowFn()).toISOString(), ...record }) + "\n";
      await appendFile(auditLogPath, line, "utf8");
    } catch {
      // never fail request because of audit log
    }
  }

  function trackAbortController(ctrl) {
    activeControllers.add(ctrl);
    return () => activeControllers.delete(ctrl);
  }

  // Slot and activeJobPromises stay held until BOTH engine return AND confirmed child-tree cleanup complete!
  function runEngineWithSlot(engineName, opts) {
    activeJobs += 1;
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      activeJobs = Math.max(0, activeJobs - 1);
    };

    let resolveFullJob;
    const fullJobPromise = new Promise((r) => {
      resolveFullJob = r;
    });
    activeJobPromises.add(fullJobPromise);

    const finalizeJob = () => {
      releaseOnce();
      activeJobPromises.delete(fullJobPromise);
      resolveFullJob();
    };

    return (async () => {
      try {
        const res = await invokeEngineFn(engineName, opts);
        if (res && typeof res.cleanupPromise?.then === "function") {
          void res.cleanupPromise.then(finalizeJob, finalizeJob);
        } else {
          finalizeJob();
        }
        return res;
      } catch (err) {
        finalizeJob();
        throw err;
      }
    })();
  }

  async function handleComplete(req, res, body) {
    const start = nowFn();
    const prefix = String(body.prefix || "").slice(-4000);
    const suffix = String(body.suffix || "").slice(0, 1500);
    if (!prefix.trim()) {
      sendJson(res, 400, { ok: false, error: "prefix is required" });
      return;
    }

    const engines = resolveEnginesList(body.engine);
    const engineErr = validateEngines(engines);
    if (engineErr) {
      sendJson(res, 400, { ok: false, error: engineErr });
      return;
    }

    const maxChars = Math.min(800, Math.max(40, Number(body.maxChars) || 220));
    const models = body.models && typeof body.models === "object" ? body.models : {};
    const modelErr = validateModels(models);
    if (modelErr) {
      sendJson(res, 400, { ok: false, error: modelErr });
      return;
    }
    const engineKey = engines.join("+");
    const modelKey = engines
      .map((e) => resolveCompleteEngineOpts(e, models).model || "")
      .join("+");
    const prefetch = Boolean(body.prefetch);

    const vaultNamespace = String(body.vaultNamespace || "").slice(0, 128);
    const documentPath = String(body.documentPath || "").slice(0, 500);
    const headingPath = Array.isArray(body.headingPath)
      ? body.headingPath.slice(0, 10).map((h) => String(h).slice(0, 200))
      : [];
    const linkedContext = String(body.linkedContext || "").slice(0, 4000);
    const styleGuide = String(body.styleGuide || "").slice(0, 3000);
    const contextHash = computeContextHash({
      vaultNamespace,
      documentPath,
      headingPath,
      linkedContext,
      styleGuide,
      maxChars,
    });

    const cached = cache.lookupWithPrefixExtension(
      engineKey,
      modelKey,
      contextHash,
      prefix,
      suffix
    );
    if (cached.hit) {
      const latencyMs = nowFn() - start;
      await writeAudit({
        endpoint: "/v1/complete",
        engine: engineKey,
        model: modelKey,
        promptChars: prefix.length + suffix.length,
        outputChars: cached.candidates.reduce((n, c) => n + c.text.length, 0),
        latencyMs,
        cached: true,
        matchType: cached.matchType,
        prefetch,
        ok: true,
      });
      sendJson(res, 200, {
        ok: true,
        cached: true,
        matchType: cached.matchType,
        latencyMs,
        candidates: cached.candidates,
      });
      return;
    }

    const exactKey = cache.buildKey(engineKey, modelKey, contextHash, prefix, suffix);
    let inFlightEntry = cache.getInFlight(exactKey);
    const joinedExisting = Boolean(inFlightEntry);
    let clientAborted = false;

    if (!inFlightEntry) {
      if (activeJobs + engines.length > maxConcurrentJobs) {
        sendJson(res, 429, {
          ok: false,
          errorCode: "bridge_busy",
          error: "Bridge busy: concurrent job limit reached",
        });
        return;
      }

      const abortController = new AbortController();
      const untrack = trackAbortController(abortController);
      const prompt = buildCompletePrompt({
        prefix,
        suffix,
        headingPath,
        linkedContext,
        styleGuide,
        maxChars,
      });

      const entry = {
        abortController,
        waiters: 0,
        anyPrefetch: prefetch,
        promise: null,
      };

      entry.promise = (async () => {
        try {
          const settled = await Promise.allSettled(
            engines.map(async (eng) => {
              const opts = resolveCompleteEngineOpts(eng, models);
              const r = await runEngineWithSlot(eng, {
                ...opts,
                prompt,
                signal: abortController.signal,
              });
              const clean = r.ok ? sanitizeCompletion(r.text, prefix, suffix) : "";
              return { ...r, cleanText: clean };
            })
          );

          const candidates = [];
          const errorCodes = [];
          let lastExitCode = 0;

          for (const item of settled) {
            if (item.status === "fulfilled") {
              const val = item.value;
              if (val.ok && val.cleanText) {
                candidates.push({
                  engine: val.engine,
                  model: val.model,
                  text: val.cleanText,
                  latencyMs: val.latencyMs,
                });
              } else {
                if (val.errorCode && val.errorCode !== "aborted") {
                  errorCodes.push(`${val.engine}:${val.errorCode}`);
                } else if (val.ok && !val.cleanText) {
                  errorCodes.push(`${val.engine}:empty_output`);
                }
                if (typeof val.exitCode === "number" && val.exitCode !== 0) {
                  lastExitCode = val.exitCode;
                }
              }
            } else {
              errorCodes.push("internal_error");
            }
          }

          const out =
            candidates.length > 0
              ? { ok: true, candidates }
              : {
                  ok: false,
                  candidates: [],
                  errorCode: errorCodes.join(",") || "no_candidates",
                  error: errorCodes.join(" | ") || "No candidates generated",
                };

          if (candidates.length > 0) {
            cache.set(engineKey, modelKey, contextHash, prefix, suffix, candidates);
          }

          await writeAudit({
            endpoint: "/v1/complete",
            engine: engineKey,
            model: modelKey,
            promptChars: prompt.length,
            outputChars: candidates.reduce((n, c) => n + c.text.length, 0),
            latencyMs: nowFn() - start,
            cached: false,
            prefetch: entry.anyPrefetch,
            ok: out.ok,
            ...(out.ok ? {} : { errorCode: out.errorCode, exitCode: lastExitCode }),
          });

          return out;
        } finally {
          untrack();
        }
      })();

      cache.setInFlight(exactKey, entry);
      inFlightEntry = entry;
    }

    if (prefetch) {
      inFlightEntry.anyPrefetch = true;
    }

    inFlightEntry.waiters += 1;
    let waiterReleased = false;
    const releaseWaiter = (abortedByDisconnect) => {
      if (waiterReleased) return;
      waiterReleased = true;
      if (abortedByDisconnect) clientAborted = true;
      inFlightEntry.waiters = Math.max(0, inFlightEntry.waiters - 1);
      if (abortedByDisconnect && inFlightEntry.waiters === 0) {
        cache.deleteInFlight(exactKey, inFlightEntry);
        inFlightEntry.abortController.abort();
      }
    };

    res.on("close", () => {
      if (!res.writableEnded) {
        releaseWaiter(true);
      }
    });
    if (res.closed && !res.writableEnded) {
      releaseWaiter(true);
    }

    const result = await inFlightEntry.promise;
    releaseWaiter(false);

    if (clientAborted) {
      if (!res.writableEnded) res.end();
      return;
    }

    sendJson(res, result.ok ? 200 : 502, {
      ...result,
      cached: joinedExisting && result.ok,
      matchType: joinedExisting && result.ok ? "in-flight" : undefined,
      latencyMs: nowFn() - start,
    });
  }

  async function handleRewrite(req, res, body) {
    const selection = String(body.selection || "");
    if (!selection.trim()) {
      sendJson(res, 400, { ok: false, error: "selection is required" });
      return;
    }
    if (selection.length > MAX_REWRITE_SELECTION_CHARS) {
      sendJson(res, 400, {
        ok: false,
        errorCode: "selection_too_large",
        error: `selection exceeds maximum length of ${MAX_REWRITE_SELECTION_CHARS} characters`,
      });
      return;
    }

    const engine =
      typeof body.engine === "string" && body.engine.trim()
        ? body.engine.trim()
        : "dsh";
    if (!ALLOWED_ENGINES.has(engine)) {
      sendJson(res, 400, { ok: false, error: `Unsupported engine: ${engine}` });
      return;
    }

    if (activeJobs + 1 > maxConcurrentJobs) {
      sendJson(res, 429, {
        ok: false,
        errorCode: "bridge_busy",
        error: "Bridge busy: concurrent job limit reached",
      });
      return;
    }

    const models = body.models && typeof body.models === "object" ? body.models : {};
    const modelErr = validateModels(models);
    if (modelErr) {
      sendJson(res, 400, { ok: false, error: modelErr });
      return;
    }
    const opts = resolveQualityEngineOpts(engine, models);
    const abortController = new AbortController();
    const untrack = trackAbortController(abortController);
    res.on("close", () => {
      if (!res.writableEnded) abortController.abort();
    });
    if (res.closed && !res.writableEnded) {
      abortController.abort();
    }

    const prompt = buildRewritePrompt({
      instruction: String(body.instruction || "润色得更自然流畅").slice(0, 500),
      selection,
      prefix: String(body.prefix || "").slice(-1500),
      suffix: String(body.suffix || "").slice(0, 800),
      linkedContext: String(body.linkedContext || "").slice(0, 4000),
      styleGuide: String(body.styleGuide || "").slice(0, 3000),
    });

    try {
      const r = await runEngineWithSlot(engine, {
        ...opts,
        prompt,
        signal: abortController.signal,
      });
      const rewritten = r.ok ? sanitizeRewrite(r.text) : "";
      const ok = r.ok && Boolean(rewritten);
      const errorCode = ok ? null : r.errorCode || "empty_output";

      await writeAudit({
        endpoint: "/v1/rewrite",
        engine,
        model: r.model,
        promptChars: prompt.length,
        outputChars: rewritten.length,
        latencyMs: r.latencyMs,
        ok,
        ...(ok ? {} : { errorCode, exitCode: r.exitCode ?? -1 }),
      });

      if (abortController.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }

      sendJson(res, ok ? 200 : 502, {
        ok,
        engine,
        model: r.model,
        original: selection,
        rewritten,
        latencyMs: r.latencyMs,
        ...(ok ? {} : { errorCode, error: r.error || "Empty rewrite result" }),
      });
    } finally {
      untrack();
    }
  }

  async function handleReview(req, res, body) {
    const text = String(body.text || "");
    if (!text.trim()) {
      sendJson(res, 400, { ok: false, error: "text is required" });
      return;
    }
    if (text.length > MAX_REVIEW_TEXT_CHARS) {
      sendJson(res, 400, {
        ok: false,
        errorCode: "text_too_large",
        error: `text exceeds maximum length of ${MAX_REVIEW_TEXT_CHARS} characters`,
      });
      return;
    }

    const engines = resolveEnginesList(
      body.engines || ["dsh", "codex", "antigravity"]
    );
    const engineErr = validateEngines(engines);
    if (engineErr) {
      sendJson(res, 400, { ok: false, error: engineErr });
      return;
    }

    if (activeJobs + engines.length > maxConcurrentJobs) {
      sendJson(res, 429, {
        ok: false,
        errorCode: "bridge_busy",
        error: "Bridge busy: concurrent job limit reached",
      });
      return;
    }

    const models = body.models && typeof body.models === "object" ? body.models : {};
    const modelErr = validateModels(models);
    if (modelErr) {
      sendJson(res, 400, { ok: false, error: modelErr });
      return;
    }
    const abortController = new AbortController();
    const untrack = trackAbortController(abortController);
    res.on("close", () => {
      if (!res.writableEnded) abortController.abort();
    });
    if (res.closed && !res.writableEnded) {
      abortController.abort();
    }

    try {
      const results = await Promise.all(
        engines.map(async (engine) => {
          const opts = resolveQualityEngineOpts(engine, models);
          const prompt = buildReviewPrompt({
            role: engine,
            text,
            focus: String(body.focus || "").slice(0, 500),
            linkedContext: String(body.linkedContext || "").slice(0, 4000),
            styleGuide: String(body.styleGuide || "").slice(0, 3000),
          });
          const r = await runEngineWithSlot(engine, {
            ...opts,
            prompt,
            signal: abortController.signal,
          });
          const ok = Boolean(r.ok && r.text);
          const errorCode = ok ? null : r.errorCode || "empty_output";

          await writeAudit({
            endpoint: "/v1/review",
            engine,
            model: r.model,
            promptChars: prompt.length,
            outputChars: (r.text || "").length,
            latencyMs: r.latencyMs,
            ok,
            ...(ok ? {} : { errorCode, exitCode: r.exitCode ?? -1 }),
          });
          return {
            engine,
            role: engine,
            model: r.model,
            ok,
            text: r.text || "",
            latencyMs: r.latencyMs,
            ...(ok ? {} : { errorCode, error: r.error || "Empty review result" }),
          };
        })
      );

      if (abortController.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }

      sendJson(res, 200, {
        ok: results.some((r) => r.ok),
        results,
      });
    } finally {
      untrack();
    }
  }

  const server = http.createServer(async (req, res) => {
    if (!isHostAllowed(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: "Forbidden host" });
      return;
    }

    const origin = req.headers.origin;
    if (!isOriginAllowed(origin)) {
      sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }
    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    let reqUrl;
    try {
      reqUrl = new URL(req.url || "/", `http://${HOST}:${port}`);
    } catch {
      sendJson(res, 400, { ok: false, error: "Invalid request URL" });
      return;
    }
    const urlPath = reqUrl.pathname;

    try {
      if (req.method === "GET" && urlPath === "/v1/health") {
        sendJson(res, 200, {
          ok: !shuttingDown,
          service: SERVICE_ID,
          host: HOST,
          port,
          authRequired: true,
          authScheme: "hmac-sha256-challenge",
          activeJobs,
          maxConcurrentJobs,
          engines: detectEnginesFn(),
          cache: cache.stats(),
        });
        return;
      }

      if (req.method === "GET" && urlPath === "/v1/challenge") {
        const clientNonce = String(reqUrl.searchParams.get("clientNonce") || "").trim();
        if (!/^[a-fA-F0-9]{16,64}$/.test(clientNonce)) {
          sendJson(res, 400, { ok: false, error: "Valid hex clientNonce is required" });
          return;
        }
        const { serverNonce, serverProof } = issueChallenge(clientNonce);
        sendJson(res, 200, {
          ok: true,
          service: SERVICE_ID,
          serverNonce,
          serverProof,
        });
        return;
      }

      if (req.method === "POST") {
        if (shuttingDown) {
          sendJson(res, 503, { ok: false, error: "Bridge is shutting down" });
          return;
        }

        let rawBuf;
        let body;
        try {
          const parsedBody = await readRawJsonBody(req);
          rawBuf = parsedBody.rawBuf;
          body = parsedBody.parsed;
        } catch (err) {
          const status =
            err && typeof err === "object" && "statusCode" in err
              ? Number(err.statusCode)
              : 400;
          sendJson(res, status, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }

        if (!verifySignedRequest(req, urlPath, rawBuf)) {
          sendJson(res, 401, {
            ok: false,
            errorCode: "unauthorized",
            error: "Missing or invalid HMAC challenge signature",
          });
          return;
        }

        if (urlPath === "/v1/shutdown") {
          await server.gracefulShutdown({ closeHttp: false });
          res.setHeader("Connection", "close");
          sendJson(res, 200, { ok: true, stopped: true });
          server.close(() => {
            if (typeof onGracefulShutdown === "function") {
              onGracefulShutdown();
            }
          });
          server.closeIdleConnections?.();
          return;
        }

        if (urlPath === "/v1/complete") {
          await handleComplete(req, res, body);
          return;
        }
        if (urlPath === "/v1/rewrite") {
          await handleRewrite(req, res, body);
          return;
        }
        if (urlPath === "/v1/review") {
          await handleReview(req, res, body);
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      if (!res.writableEnded) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  server.gracefulShutdown = async ({ closeHttp = true } = {}) => {
    shuttingDown = true;
    for (const ctrl of activeControllers) {
      ctrl.abort();
    }
    if (activeJobPromises.size > 0) {
      await Promise.allSettled(Array.from(activeJobPromises));
    }
    if (closeHttp && server.listening) {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections?.();
      });
    }
  };

  server.getActiveJobs = () => activeJobs;
  return server;
}

function writePidMetadata(port) {
  try {
    writeFileSync(
      DEFAULT_PID_PATH,
      JSON.stringify({
        service: SERVICE_ID,
        pid: process.pid,
        port,
        scriptPath: SERVER_SCRIPT_PATH,
        startedAt: new Date().toISOString(),
      }) + "\n",
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {
    // ignore pid file write failure
  }
}

function removePidMetadata() {
  try {
    if (existsSync(DEFAULT_PID_PATH)) {
      const raw = JSON.parse(readFileSync(DEFAULT_PID_PATH, "utf8"));
      if (raw?.pid === process.pid) {
        unlinkSync(DEFAULT_PID_PATH);
      }
    }
  } catch {
    // ignore
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const port = resolvePort();
  const server = createBridgeServer({
    port,
    onGracefulShutdown: () => {
      removePidMetadata();
      process.exit(0);
    },
  });
  server.listen(port, HOST, () => {
    writePidMetadata(port);
    console.log(`[writing-copilot-bridge] listening on http://${HOST}:${port}`);
    console.log(
      `[writing-copilot-bridge] engines:`,
      JSON.stringify(detectEngines())
    );
  });
  const handleSignal = () => {
    void server.gracefulShutdown().finally(() => {
      removePidMetadata();
      process.exit(0);
    });
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  process.on("exit", removePidMetadata);
}
