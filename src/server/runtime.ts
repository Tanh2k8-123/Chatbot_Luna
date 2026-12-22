import { loadConfig, type AppConfig } from "../config/env.js";
import { getDatabase, type Database } from "../db/database.js";
import { LunaRepository } from "../db/repository.js";
import { FptDeepSeekClient } from "../ai/fptClient.js";
import { stripSensitiveFromLog } from "../ai/privacy.js";
import { CatalogService, loadFreshnessConfig } from "../domain/catalog.js";
import { ContactService } from "../domain/contact.js";
import { KnowledgeService } from "../domain/knowledge.js";
import { LunaChatEngine, type EngineRuntimeOverrides } from "../domain/chatEngine.js";
import type { ApprovedContactConfig, CatalogSnapshot, FreshnessConfig, KnowledgeDocument } from "../domain/types.js";

export interface AppRuntime {
  config: AppConfig;
  db: Database;
  repo: LunaRepository;
  catalogService: CatalogService;
  knowledgeService: KnowledgeService;
  contactService: ContactService;
  llmClient: FptDeepSeekClient;
  engine: LunaChatEngine;
  overrides?: EngineRuntimeOverrides;
}

export async function createAppRuntime(options: {
  config?: AppConfig;
  db?: Database;
  freshness?: FreshnessConfig;
  fixtureSnapshot?: CatalogSnapshot;
  knowledgeDocs?: KnowledgeDocument[];
  contactConfig?: ApprovedContactConfig | null;
  fetchImpl?: typeof fetch;
  llmFetchImpl?: typeof fetch;
  onOutgoingLlmPayload?: (payload: Record<string, unknown>) => void;
  overrides?: EngineRuntimeOverrides;
} = {}): Promise<AppRuntime> {
  const config = options.config ?? loadConfig();
  const db = options.db ?? (await getDatabase(config));
  const repo = new LunaRepository(db);
  const freshness = options.freshness ?? loadFreshnessConfig(config.sourceFreshnessConfig);

  const catalogService = new CatalogService(
    config,
    freshness,
    repo,
    options.fetchImpl ?? fetch,
    options.fixtureSnapshot
  );

  const knowledgeService =
    options.knowledgeDocs !== undefined
      ? new KnowledgeService(options.knowledgeDocs)
      : KnowledgeService.fromFile(config.approvedKnowledgePath);

  const contactService =
    options.contactConfig !== undefined
      ? new ContactService(options.contactConfig, config.appEnv)
      : ContactService.fromSource(config.contactConfigSource, config.appEnv);

  const llmClient = new FptDeepSeekClient({
    config,
    repo,
    fetchImpl: options.llmFetchImpl ?? fetch,
    onOutgoingPayload: options.onOutgoingLlmPayload
  });

  const engine = new LunaChatEngine(
    config,
    repo,
    catalogService,
    knowledgeService,
    contactService,
    llmClient
  );

  return {
    config,
    db,
    repo,
    catalogService,
    knowledgeService,
    contactService,
    llmClient,
    engine,
    overrides: options.overrides
  };
}

let defaultRuntimePromise: Promise<AppRuntime> | null = null;

export function getDefaultRuntime(): Promise<AppRuntime> {
  if (!defaultRuntimePromise) {
    defaultRuntimePromise = createAppRuntime().catch((err) => {
      defaultRuntimePromise = null;
      throw err;
    });
  }
  return defaultRuntimePromise;
}

export function resetDefaultRuntime(): void {
  defaultRuntimePromise = null;
}

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match?.[1] ?? null;
}

export function extractClientIp(request: Request): string {
  const netlifyIp = request.headers.get("x-nf-client-connection-ip");
  if (netlifyIp) return netlifyIp.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]?.trim() || "unknown";
  return "127.0.0.1";
}

export async function readBoundedJson(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; code: string; message: string }> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number.parseInt(contentLength, 10) > maxBytes) {
    return {
      ok: false,
      status: 413,
      code: "INVALID_REQUEST",
      message: "Dữ liệu gửi lên vượt quá giới hạn 16 KB."
    };
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    return {
      ok: false,
      status: 413,
      code: "INVALID_REQUEST",
      message: "Dữ liệu gửi lên vượt quá giới hạn 16 KB."
    };
  }
  if (buf.byteLength === 0) {
    return { ok: true, data: {} };
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      status: 400,
      code: "INVALID_REQUEST",
      message: "Nội dung JSON không hợp lệ."
    };
  }
}

export function logSafeEvent(event: string, fields: Record<string, unknown>): void {
  if (process.env.NODE_ENV === "test" || process.env.APP_ENV === "test") return;
  const payload = stripSensitiveFromLog({
    ts: new Date().toISOString(),
    event,
    ...fields
  });
  console.log(JSON.stringify(payload));
}
