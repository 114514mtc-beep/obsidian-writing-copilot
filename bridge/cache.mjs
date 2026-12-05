import { createHash } from "node:crypto";

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const PREFIX_TAIL_LEN = 400;
const SUFFIX_HEAD_LEN = 120;
const MAX_PREFIX_EXTENSION_LEN = 60;

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function tailOf(text, len) {
  if (!text) return "";
  return text.length <= len ? text : text.slice(text.length - len);
}

function headOf(text, len) {
  if (!text) return "";
  return text.length <= len ? text : text.slice(0, len);
}

export class CompletionCache {
  constructor({
    maxEntries = DEFAULT_MAX_ENTRIES,
    ttlMs = DEFAULT_TTL_MS,
    nowFn = () => Date.now(),
  } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.nowFn = nowFn;
    this.entries = new Map();
    this.inFlight = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  // Exact keys & in-flight joins hash the FULL effective prefix and suffix
  buildKey(engineKey, modelKey, contextHash, prefix, suffix) {
    return `${engineKey}|${modelKey || "default"}|${contextHash || "none"}|${sha256(prefix || "")}|${sha256(suffix || "")}`;
  }

  _pruneExpired(now = this.nowFn()) {
    for (const [key, entry] of this.entries.entries()) {
      if (now - entry.createdAt > this.ttlMs) {
        this.entries.delete(key);
      }
    }
  }

  _touch(key, entry) {
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
    }
  }

  set(engineKey, modelKey, contextHash, prefix, suffix, candidates) {
    const now = this.nowFn();
    this._pruneExpired(now);
    const ctx = contextHash || "none";
    const key = this.buildKey(engineKey, modelKey, ctx, prefix, suffix);
    const entry = {
      key,
      engineKey,
      modelKey: modelKey || "default",
      contextHash: ctx,
      fullPrefix: prefix || "",
      fullSuffixHash: sha256(suffix || ""),
      prefixTail: tailOf(prefix, PREFIX_TAIL_LEN),
      suffixHead: headOf(suffix, SUFFIX_HEAD_LEN),
      candidates,
      createdAt: now,
    };
    this._touch(key, entry);
    return entry;
  }

  lookupWithPrefixExtension(engineKey, modelKey, contextHash, prefix, suffix) {
    const now = this.nowFn();
    this._pruneExpired(now);

    const ctx = contextHash || "none";
    const exactKey = this.buildKey(engineKey, modelKey, ctx, prefix, suffix);
    const exact = this.entries.get(exactKey);
    if (exact) {
      this._touch(exactKey, exact);
      this.hits += 1;
      return {
        hit: true,
        matchType: "exact",
        candidates: exact.candidates,
      };
    }

    const suffixHash = sha256(suffix || "");
    const normalizedModel = modelKey || "default";

    const allEntries = Array.from(this.entries.values()).reverse();
    for (const entry of allEntries) {
      if (entry.engineKey !== engineKey) continue;
      if (entry.modelKey !== normalizedModel) continue;
      if (entry.contextHash !== ctx) continue;
      if (entry.fullSuffixHash !== suffixHash) continue;
      if (!entry.fullPrefix || !(prefix || "").startsWith(entry.fullPrefix)) continue;

      const typed = prefix.slice(entry.fullPrefix.length);
      if (!typed || typed.length > MAX_PREFIX_EXTENSION_LEN) continue;

      const matched = [];
      for (const c of entry.candidates) {
        if (c.text && c.text.startsWith(typed)) {
          const rem = c.text.slice(typed.length);
          if (rem) {
            matched.push({ ...c, text: rem });
          }
        }
      }
      if (matched.length > 0) {
        this._touch(entry.key, entry);
        this.hits += 1;
        return {
          hit: true,
          matchType: "prefix-extension",
          candidates: matched,
        };
      }
    }

    this.misses += 1;
    return { hit: false, matchType: null, candidates: [] };
  }

  getInFlight(key) {
    return this.inFlight.get(key) || null;
  }

  setInFlight(key, entry) {
    this.inFlight.set(key, entry);
    const p =
      entry && typeof entry.promise?.then === "function"
        ? entry.promise
        : entry;
    if (p && typeof p.then === "function") {
      const cleanup = () => {
        if (this.inFlight.get(key) === entry) {
          this.inFlight.delete(key);
        }
      };
      p.then(cleanup, cleanup);
    }
  }

  deleteInFlight(key, entry) {
    if (this.inFlight.get(key) === entry) {
      this.inFlight.delete(key);
    }
  }

  stats() {
    this._pruneExpired();
    return {
      size: this.entries.size,
      maxEntries: this.maxEntries,
      inFlight: this.inFlight.size,
      hits: this.hits,
      misses: this.misses,
    };
  }
}
