export type EngineId = "dsh" | "antigravity" | "codex";
export type CompleteEngineSpec = EngineId | "multi";

export interface WritingCopilotSettings {
  bridgeUrl: string;
  bridgeToken: string;
  defaultEngine: CompleteEngineSpec;
  antigravityModel: string;
  antigravityQualityModel: string;
  codexModel: string;
  codexQualityModel: string;
  autoTrigger: boolean;
  prefetchOnSentenceEnd: boolean;
  debounceMs: number;
  maxChars: number;
  includeLinkedNotes: boolean;
  maxLinkedNotes: number;
  includeWritingFolder: boolean;
  showInlineBadge: boolean;
}

export const DEFAULT_SETTINGS: WritingCopilotSettings = {
  bridgeUrl: "http://127.0.0.1:18765",
  bridgeToken: "",
  defaultEngine: "dsh",
  antigravityModel: "gemini-4-hydrogen-low",
  antigravityQualityModel: "gemini-4-hydrogen-medium",
  codexModel: "gpt-6.2-sol",
  codexQualityModel: "gpt-6.2-astra",
  autoTrigger: true,
  prefetchOnSentenceEnd: true,
  debounceMs: 450,
  maxChars: 220,
  includeLinkedNotes: true,
  maxLinkedNotes: 3,
  includeWritingFolder: true,
  showInlineBadge: true,
};

export interface Candidate {
  engine: string;
  model: string;
  text: string;
  latencyMs?: number;
}

export interface CompleteRequest {
  engine: CompleteEngineSpec | EngineId[];
  vaultNamespace?: string;
  documentPath?: string;
  prefix: string;
  suffix: string;
  headingPath?: string[];
  linkedContext?: string;
  styleGuide?: string;
  maxChars?: number;
  prefetch?: boolean;
  models?: {
    antigravity?: string;
    codex?: string;
  };
}

export interface CompleteResponse {
  ok: boolean;
  cached?: boolean;
  matchType?: string;
  latencyMs?: number;
  candidates: Candidate[];
  errorCode?: string;
  error?: string;
}

export interface RewriteRequest {
  engine: EngineId;
  instruction: string;
  selection: string;
  prefix?: string;
  suffix?: string;
  linkedContext?: string;
  styleGuide?: string;
  models?: {
    antigravityQuality?: string;
    codexQuality?: string;
  };
}

export interface RewriteResponse {
  ok: boolean;
  engine: string;
  model: string;
  original: string;
  rewritten: string;
  latencyMs?: number;
  errorCode?: string;
  error?: string | null;
}

export interface ReviewRequest {
  engines: EngineId[];
  text: string;
  focus?: string;
  linkedContext?: string;
  styleGuide?: string;
  models?: {
    antigravityQuality?: string;
    codexQuality?: string;
  };
}

export interface ReviewResultItem {
  engine: string;
  role: string;
  model: string;
  ok: boolean;
  text: string;
  latencyMs?: number;
  errorCode?: string;
  error?: string | null;
}

export interface ReviewResponse {
  ok: boolean;
  results: ReviewResultItem[];
}

export interface HealthResponse {
  ok: boolean;
  service?: string;
  host: string;
  port: number;
  authRequired?: boolean;
  engines: Record<
    string,
    {
      available: boolean;
      defaultModel: string;
    }
  >;
  cache?: {
    size: number;
    maxEntries: number;
    inFlight: number;
    hits: number;
    misses: number;
  };
}
