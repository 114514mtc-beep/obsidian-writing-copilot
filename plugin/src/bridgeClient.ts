import { validateLoopbackUrl } from "./textUtils";
import {
  CompleteRequest,
  CompleteResponse,
  HealthResponse,
  ReviewRequest,
  ReviewResponse,
  RewriteRequest,
  RewriteResponse,
} from "./types";

const EXPECTED_SERVICE_ID = "obsidian-writing-copilot-bridge";

function bytesToHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function randomHex(byteCount = 16): string {
  const arr = new Uint8Array(byteCount);
  globalThis.crypto.getRandomValues(arr);
  return bytesToHex(arr);
}

async function sha256Hex(text: string): Promise<string> {
  const enc = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", enc);
  return bytesToHex(digest);
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message)
  );
  return bytesToHex(sig);
}

function constantTimeHexEquals(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (normA.length !== normB.length || normA.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < normA.length; i++) {
    diff |= normA.charCodeAt(i) ^ normB.charCodeAt(i);
  }
  return diff === 0;
}

async function parseJsonSafe<T>(res: Response, contextLabel: string): Promise<T> {
  const rawText = await res.text();
  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw new Error(`${contextLabel} returned non-JSON response (${res.status})`);
  }
}

interface ChallengeResponse {
  ok: boolean;
  service?: string;
  serverNonce?: string;
  serverProof?: string;
}

export class BridgeClient {
  private baseUrl: string;
  private token: string;

  constructor(baseUrl: string, token = "") {
    this.baseUrl = "http://127.0.0.1:18765";
    this.token = token.trim();
    this.setBaseUrl(baseUrl);
  }

  setBaseUrl(url: string): void {
    const check = validateLoopbackUrl(url);
    if (!check.valid || !check.normalized) {
      throw new Error(check.error || "Invalid loopback Bridge URL");
    }
    this.baseUrl = check.normalized;
  }

  setToken(token: string): void {
    this.token = token.trim();
  }

  private async performChallenge(signal?: AbortSignal): Promise<string> {
    if (!this.token) {
      throw new Error("未配置本地网关令牌 (bridgeToken)，请先在设置或安装脚本中同步");
    }

    const clientNonce = randomHex(16);
    const chRes = await fetch(
      `${this.baseUrl}/v1/challenge?clientNonce=${encodeURIComponent(clientNonce)}`,
      {
        method: "GET",
        redirect: "error",
        signal,
      }
    );
    if (!chRes.ok) {
      throw new Error(`Bridge challenge failed (${chRes.status})`);
    }
    const chData = await parseJsonSafe<ChallengeResponse>(chRes, "Bridge challenge");
    if (
      !chData.ok ||
      chData.service !== EXPECTED_SERVICE_ID ||
      !chData.serverNonce ||
      !chData.serverProof
    ) {
      throw new Error(
        `Bridge identity check failed on ${this.baseUrl}; refusing to send note content`
      );
    }

    const expectedServerProof = await hmacSha256Hex(
      this.token,
      `srv:${clientNonce}:${chData.serverNonce}`
    );
    if (!constantTimeHexEquals(chData.serverProof, expectedServerProof)) {
      throw new Error(
        `Bridge HMAC verification failed on ${this.baseUrl}; refusing to send note content`
      );
    }

    return chData.serverNonce;
  }

  private async postAuthenticated<T>(
    urlPath: string,
    payload: unknown,
    signal?: AbortSignal
  ): Promise<{ status: number; data: T }> {
    const serverNonce = await this.performChallenge(signal);
    const bodyText = JSON.stringify(payload);
    const bodyHash = await sha256Hex(bodyText);
    const clientSig = await hmacSha256Hex(
      this.token,
      `cli:${serverNonce}:POST:${urlPath}:${bodyHash}`
    );

    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-OWC-Challenge": serverNonce,
        "X-OWC-Signature": clientSig,
      },
      body: bodyText,
      redirect: "error",
      signal,
    });
    const data = await parseJsonSafe<T>(res, `Bridge ${urlPath}`);
    return { status: res.status, data };
  }

  async verifyAuth(signal?: AbortSignal): Promise<boolean> {
    await this.performChallenge(signal);
    return true;
  }

  async health(signal?: AbortSignal): Promise<HealthResponse> {
    const res = await fetch(`${this.baseUrl}/v1/health`, {
      method: "GET",
      redirect: "error",
      signal,
    });
    if (!res.ok) {
      throw new Error(`Health check failed (${res.status})`);
    }
    const data = await parseJsonSafe<HealthResponse>(res, "Bridge /v1/health");
    if (!data.ok || data.service !== EXPECTED_SERVICE_ID) {
      throw new Error(
        `Unexpected service on ${this.baseUrl} (expected ${EXPECTED_SERVICE_ID})`
      );
    }
    return data;
  }

  async complete(
    req: CompleteRequest,
    signal?: AbortSignal
  ): Promise<CompleteResponse> {
    const { status, data } = await this.postAuthenticated<CompleteResponse>(
      "/v1/complete",
      req,
      signal
    );
    if (status >= 400 && (!data.candidates || data.candidates.length === 0)) {
      throw new Error(data.error || `Complete failed (${status})`);
    }
    return data;
  }

  async rewrite(
    req: RewriteRequest,
    signal?: AbortSignal
  ): Promise<RewriteResponse> {
    const { status, data } = await this.postAuthenticated<RewriteResponse>(
      "/v1/rewrite",
      req,
      signal
    );
    if (status >= 400 && !data.rewritten) {
      throw new Error(data.error || `Rewrite failed (${status})`);
    }
    return data;
  }

  async review(
    req: ReviewRequest,
    signal?: AbortSignal
  ): Promise<ReviewResponse> {
    const { status, data } = await this.postAuthenticated<
      ReviewResponse & { error?: string }
    >("/v1/review", req, signal);
    if (status >= 400) {
      throw new Error(data.error || `Review failed (${status})`);
    }
    return data;
  }
}
