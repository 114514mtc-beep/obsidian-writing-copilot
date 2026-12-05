import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";

import { createBridgeServer } from "../bridge/server.mjs";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = mkdtempSync(path.join(os.tmpdir(), "owc-plugin-test-"));
const bundlePath = path.join(tmpDir, "plugin-helpers.mjs");

await esbuild.build({
  stdin: {
    contents: `
      export { EditorState } from "@codemirror/state";
      export { BridgeClient } from "./src/bridgeClient.ts";
      export { computeDiff } from "./src/diff.ts";
      export {
        cycleGhostEffect,
        ghostStateField,
        setGhostEffect,
        setGhostLoadingEffect,
      } from "./src/ghostText.ts";
      export {
        findNextClauseEnd,
        isAiDisabledFromRawText,
        stripFrontmatter,
        validateLoopbackUrl,
      } from "./src/textUtils.ts";
    `,
    resolveDir: PLUGIN_DIR,
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  outfile: bundlePath,
});

const helpers = await import(pathToFileURL(bundlePath).href);

test.after(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

test("validateLoopbackUrl enforces http loopback only", () => {
  assert.equal(helpers.validateLoopbackUrl("http://127.0.0.1:18765").valid, true);
  assert.equal(helpers.validateLoopbackUrl("http://localhost:18765/").valid, true);
  assert.equal(helpers.validateLoopbackUrl("http://[::1]:18765").valid, true);

  assert.equal(helpers.validateLoopbackUrl("https://127.0.0.1:18765").valid, false);
  assert.equal(helpers.validateLoopbackUrl("http://192.168.1.5:18765").valid, false);
  assert.equal(helpers.validateLoopbackUrl("http://127.0.0.1.evil.com").valid, false);
  assert.equal(helpers.validateLoopbackUrl("http://user:pass@127.0.0.1:18765").valid, false);
});

test("isAiDisabledFromRawText handles quoted keys, yaml parser, malformed YAML, and unterminated frontmatter", () => {
  const offDoc = "---\ntitle: 隐私笔记\nai: off\n---\n正文内容";
  assert.equal(helpers.isAiDisabledFromRawText(offDoc), true);
  assert.equal(helpers.stripFrontmatter(offDoc), "正文内容");

  const quotedDoc = '---\n"ai": off\n---\n隐藏大纲';
  assert.equal(helpers.isAiDisabledFromRawText(quotedDoc), true);
  assert.equal(helpers.isAiDisabledFromRawText(quotedDoc, () => ({ ai: "off" })), true);

  const unterminatedDoc = "---\nai: off\n绝密大纲内容";
  assert.equal(helpers.isAiDisabledFromRawText(unterminatedDoc), true);
  assert.equal(helpers.isAiDisabledFromRawText(unterminatedDoc, () => ({})), true);
  assert.equal(helpers.stripFrontmatter(unterminatedDoc), "");

  assert.equal(
    helpers.isAiDisabledFromRawText("---\nbad: [unclosed\n---\n正文", () => {
      throw new Error("Invalid YAML");
    }),
    true
  );

  const onDoc = "---\nai: true\n---\n公开正文";
  assert.equal(helpers.isAiDisabledFromRawText(onDoc, () => ({ ai: true })), false);
  assert.equal(helpers.stripFrontmatter(onDoc), "公开正文");
  assert.equal(helpers.isAiDisabledFromRawText("无 frontmatter 正文"), false);
});

test("BridgeClient: end-to-end HMAC flow against real bridge server + non-JSON error + substitute refusal", async () => {
  const TEST_TOKEN = "real-shared-secret-token-12345678";
  const auditPath = path.join(tmpDir, "client-test-audit.jsonl");

  const bridge = createBridgeServer({
    authToken: TEST_TOKEN,
    auditLogPath: auditPath,
    detectEnginesFn: () => ({
      antigravity: { available: true, defaultModel: "g" },
      dsh: { available: true, defaultModel: "d" },
      codex: { available: true, defaultModel: "c" },
    }),
    invokeEngineFn: async (engine) => ({
      ok: true,
      engine,
      model: "mock",
      text: "续写或改写输出",
      latencyMs: 3,
      exitCode: 0,
      errorCode: null,
      error: null,
    }),
  });
  await new Promise((r) => bridge.listen(0, "127.0.0.1", r));
  const realPort = bridge.address().port;

  try {
    const client = new helpers.BridgeClient(`http://127.0.0.1:${realPort}`, TEST_TOKEN);
    const h = await client.health();
    assert.equal(h.ok, true);
    assert.equal(await client.verifyAuth(), true);

    const comp = await client.complete({ engine: "dsh", prefix: "前文", suffix: "" });
    assert.equal(comp.ok, true);
    assert.equal(comp.candidates[0].text, "续写或改写输出");

    const rw = await client.rewrite({ engine: "dsh", instruction: "润色", selection: "原文" });
    assert.equal(rw.ok, true);
    assert.equal(rw.rewritten, "续写或改写输出");

    const rev = await client.review({ engines: ["dsh"], text: "审校正文" });
    assert.equal(rev.ok, true);
    assert.equal(rev.results[0].text, "续写或改写输出");
  } finally {
    await new Promise((r) => bridge.close(r));
  }

  // Substitute listener & non-JSON error handling
  let receivedPosts = 0;
  const fakeSubstitute = http.createServer((req, res) => {
    if (req.url?.startsWith("/v1/challenge")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "obsidian-writing-copilot-bridge",
          serverNonce: "deadbeef01234567deadbeef01234567",
          serverProof: "0".repeat(64),
        })
      );
      return;
    }
    if (req.url === "/v1/health") {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("Bad Gateway HTML");
      return;
    }
    receivedPosts += 1;
    res.writeHead(200).end("{}");
  });

  await new Promise((r) => fakeSubstitute.listen(0, "127.0.0.1", r));
  const subPort = fakeSubstitute.address().port;
  try {
    const client = new helpers.BridgeClient(`http://127.0.0.1:${subPort}`, TEST_TOKEN);
    await assert.rejects(client.health(), /Health check failed \(502\)/);
    await assert.rejects(
      client.complete({ engine: "dsh", prefix: "SECRET_MANUSCRIPT_TEXT", suffix: "" }),
      /HMAC verification failed/
    );
    assert.equal(receivedPosts, 0);
  } finally {
    await new Promise((r) => fakeSubstitute.close(r));
  }
});

test("ghostStateField: preserves activeIndex by candidate identity and clears loading on cursor move", () => {
  let state = helpers.EditorState.create({
    doc: "前文",
    selection: { anchor: 2 },
    extensions: [helpers.ghostStateField],
  });

  // Set 3 candidates and cycle to index 1 ("甲乙丙")
  state = state.update({
    effects: helpers.setGhostEffect.of({
      pos: 2,
      showBadge: true,
      candidates: [
        { engine: "dsh", model: "m", text: "完全不同" },
        { engine: "antigravity", model: "m", text: "甲乙丙" },
        { engine: "codex", model: "m", text: "甲乙丁" },
      ],
    }),
  }).state;

  state = state.update({ effects: helpers.cycleGhostEffect.of(1) }).state;
  assert.equal(state.field(helpers.ghostStateField).activeIndex, 1);

  // Typing "甲" drops candidate 0 ("完全不同") while retaining 1 & 2; activeIndex MUST stay pointing to "乙丙" (new index 0!)
  state = state.update({
    changes: { from: 2, to: 2, insert: "甲" },
    selection: { anchor: 3 },
  }).state;

  const gf = state.field(helpers.ghostStateField);
  assert.equal(gf.candidates.length, 2);
  assert.equal(gf.candidates[gf.activeIndex].text, "乙丙");

  // Loading state clears when cursor moves even if pos === null
  state = state.update({ effects: helpers.setGhostLoadingEffect.of(true) }).state;
  assert.equal(state.field(helpers.ghostStateField).loading, true);
  state = state.update({ selection: { anchor: 0 } }).state;
  assert.equal(state.field(helpers.ghostStateField).loading, false);
});

test("findNextClauseEnd & computeDiff handle Chinese clauses and astral emoji surrogate pairs safely", () => {
  const text1 = "他推开木门，看见院里积水。";
  assert.equal(text1.slice(0, helpers.findNextClauseEnd(text1)), "他推开木门，");

  const text2 = "“走吧。”他低声道";
  assert.equal(text2.slice(0, helpers.findNextClauseEnd(text2)), "“走吧。”");

  const emojiText = "abcdefghijklm😀rest";
  assert.equal(emojiText.slice(0, helpers.findNextClauseEnd(emojiText)), "abcdefghijklm😀");

  const zwjText = "abcdefghijklm👨‍👩‍👧‍👦rest";
  assert.equal(zwjText.slice(0, helpers.findNextClauseEnd(zwjText)), "abcdefghijklm👨‍👩‍👧‍👦");

  // computeDiff must NOT produce lone UTF-16 surrogates when diffing 😀 vs 😁
  const emojiDiff = helpers.computeDiff("心情😀不错", "心情😁不错");
  for (const seg of emojiDiff) {
    assert.equal(/\p{Surrogate}/u.test(seg.text), false, "No lone surrogates allowed in diff segment");
  }
  const segs = helpers.computeDiff("窗外下着大雨，他走出去。", "窗外下着细雨，他快步走出去。");
  assert.equal(segs.filter((s) => s.op !== "ins").map((s) => s.text).join(""), "窗外下着大雨，他走出去。");
  assert.equal(segs.filter((s) => s.op !== "del").map((s) => s.text).join(""), "窗外下着细雨，他快步走出去。");
});
