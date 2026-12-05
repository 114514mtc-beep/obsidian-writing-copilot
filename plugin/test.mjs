import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import esbuild from "esbuild";

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "owc-plugin-test-"));
const bundlePath = path.join(tmpDir, "plugin-helpers.mjs");

await esbuild.build({
  stdin: {
    contents: `
      export { BridgeClient } from "./src/bridgeClient.ts";
      export { computeDiff } from "./src/diff.ts";
      export {
        findNextClauseEnd,
        isAiDisabledFromRawText,
        stripFrontmatter,
        validateLoopbackUrl,
      } from "./src/textUtils.ts";
    `,
    resolveDir: process.cwd(),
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
  assert.equal(
    helpers.isAiDisabledFromRawText(quotedDoc, () => ({ ai: "off" })),
    true
  );

  // Unterminated frontmatter header MUST fail closed (never leak body)
  const unterminatedDoc = "---\nai: off\n绝密大纲内容";
  assert.equal(helpers.isAiDisabledFromRawText(unterminatedDoc), true);
  assert.equal(
    helpers.isAiDisabledFromRawText(unterminatedDoc, () => ({})),
    true
  );
  assert.equal(helpers.stripFrontmatter(unterminatedDoc), "");

  // Fail closed when frontmatter YAML parser throws
  assert.equal(
    helpers.isAiDisabledFromRawText("---\nbad: [unclosed\n---\n正文", () => {
      throw new Error("Invalid YAML");
    }),
    true
  );

  const onDoc = "---\nai: true\n---\n公开正文";
  assert.equal(
    helpers.isAiDisabledFromRawText(onDoc, () => ({ ai: true })),
    false
  );
  assert.equal(helpers.stripFrontmatter(onDoc), "公开正文");

  assert.equal(helpers.isAiDisabledFromRawText("无 frontmatter 正文"), false);
});

test("BridgeClient refuses to send manuscript content or token to an unauthenticated substitute listener", async () => {
  let receivedPosts = 0;
  let receivedSecretsOrBody = false;

  const fakeSubstitute = http.createServer((req, res) => {
    if (req.url?.startsWith("/v1/challenge")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "obsidian-writing-copilot-bridge",
          serverNonce: "deadbeef01234567deadbeef01234567",
          serverProof: "0000000000000000000000000000000000000000000000000000000000000000",
        })
      );
      return;
    }
    receivedPosts += 1;
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (body.includes("SECRET_MANUSCRIPT") || req.headers["x-owc-token"]) {
        receivedSecretsOrBody = true;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, candidates: [] }));
    });
  });

  await new Promise((r) => fakeSubstitute.listen(0, "127.0.0.1", r));
  const { port } = fakeSubstitute.address();
  try {
    const client = new helpers.BridgeClient(
      `http://127.0.0.1:${port}`,
      "real-shared-secret-token-12345678"
    );
    await assert.rejects(
      client.complete({
        engine: "dsh",
        prefix: "SECRET_MANUSCRIPT_TEXT",
        suffix: "",
      }),
      /HMAC verification failed/
    );
    assert.equal(receivedPosts, 0, "Substitute listener must receive 0 POST requests");
    assert.equal(receivedSecretsOrBody, false);
  } finally {
    await new Promise((r) => fakeSubstitute.close(r));
  }
});

test("findNextClauseEnd splits Chinese clauses and never splits emoji surrogate pairs or ZWJ clusters", () => {
  const text1 = "他推开木门，看见院里积水。";
  const cut1 = helpers.findNextClauseEnd(text1);
  assert.equal(text1.slice(0, cut1), "他推开木门，");

  const text2 = "“走吧。”他低声道";
  const cut2 = helpers.findNextClauseEnd(text2);
  assert.equal(text2.slice(0, cut2), "“走吧。”");

  const emojiText = "abcdefghijklm😀rest";
  assert.equal(emojiText.slice(0, helpers.findNextClauseEnd(emojiText)), "abcdefghijklm😀");

  const zwjText = "abcdefghijklm👨‍👩‍👧‍👦rest";
  assert.equal(zwjText.slice(0, helpers.findNextClauseEnd(zwjText)), "abcdefghijklm👨‍👩‍👧‍👦");
});

test("computeDiff generates clean equal/del/ins segments for Chinese text", () => {
  const segs = helpers.computeDiff("窗外下着大雨，他走出去。", "窗外下着细雨，他快步走出去。");
  const rebuiltOld = segs.filter((s) => s.op !== "ins").map((s) => s.text).join("");
  const rebuiltNew = segs.filter((s) => s.op !== "del").map((s) => s.text).join("");
  assert.equal(rebuiltOld, "窗外下着大雨，他走出去。");
  assert.equal(rebuiltNew, "窗外下着细雨，他快步走出去。");
});
