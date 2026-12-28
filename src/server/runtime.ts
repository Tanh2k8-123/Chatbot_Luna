import type { CatalogSnapshot } from "../contracts/index.js";
import type { FreshnessConfig } from "../modules/catalog/index.js";
import { createCatalog, loadFreshnessConfig, type CatalogService } from "../modules/catalog/index.js";
import { LunaChatEngine, type EngineRuntimeOverrides } from "../modules/chat/index.js";
import type { ApprovedContactConfig } from "../modules/contact/index.js";
import { ContactService } from "../modules/contact/index.js";
import { createConversations, type Conversations } from "../modules/conversation/index.js";
import { createInteractions, type InteractionApi } from "../modules/interactions/index.js";
import type { KnowledgeDocument } from "../modules/knowledge/index.js";
import { KnowledgeService } from "../modules/knowledge/index.js";
import { loadConfig, type AppConfig } from "../platform/config/index.js";
import { getDatabase, type Database } from "../platform/db/index.js";
import { createModelClient } from "../platform/llm/index.js";
import { createRateLimiter, type RateLimits } from "../platform/rate-limit/index.js";

export interface AppRuntime {
  config: AppConfig;
  databaseKind: Database["kind"];
  close: Database["close"];
  ping: Database["ping"];
  cleanupExpiredDetailRecords(days: number, now?: Date): Promise<number>;
  conversations: Conversations;
  interactions: InteractionApi;
  rateLimits: RateLimits;
  catalogService: CatalogService;
  contactService: ContactService;
  engine: LunaChatEngine;
  overrides?: EngineRuntimeOverrides;
}

export async function createAppRuntime(
  options: {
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
  } = {}
): Promise<AppRuntime> {
  const config = options.config ?? loadConfig();
  const db = options.db ?? (await getDatabase(config));
  const conversations = createConversations(db);
  const rateLimits = createRateLimiter(db);
  const interactions = createInteractions(db, conversations);
  const freshness = options.freshness ?? loadFreshnessConfig(config.sourceFreshnessConfig);

  const catalogService = createCatalog(
    config,
    freshness,
    db,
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

  const llmClient = createModelClient(db, {
    config,
    fetchImpl: options.llmFetchImpl ?? fetch,
    onOutgoingPayload: options.onOutgoingLlmPayload
  });

  const engine = new LunaChatEngine(
    config,
    conversations,
    catalogService,
    knowledgeService,
    contactService,
    llmClient
  );

  return {
    config,
    databaseKind: db.kind,
    close: () => db.close(),
    ping: () => db.ping(),
    async cleanupExpiredDetailRecords(days, now = new Date()) {
      const count = await conversations.cleanupExpiredDetailRecords(days, now);
      await rateLimits.cleanupWindows(now);
      return count;
    },
    conversations,
    interactions,
    rateLimits,
    catalogService,
    contactService,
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
