import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { redactPii } from "../../platform/privacy/index.js";
import type { ApprovedContactConfig } from "./types.js";
import type { TurnAction } from "../../contracts/index.js";

const contactSchema = z.object({
  version: z.string().min(1).nullable(),
  approved: z.boolean(),
  phone: z.string().min(1).nullable(),
  url: z.string().url().nullable().optional(),
  hours: z.string().nullable().optional(),
  valid_until: z.string().nullable().optional(),
  revoked_at: z.string().nullable().optional()
});

export interface ActiveContact {
  version: string;
  phone: string;
  url: string | null;
  hours: string | null;
}

export class ContactService {
  constructor(
    private readonly rawConfig: ApprovedContactConfig | null,
    private readonly appEnv: "local" | "staging" | "production" | "test"
  ) {}

  static fromSource(
    sourcePath: string,
    appEnv: "local" | "staging" | "production" | "test"
  ): ContactService {
    if (!sourcePath.trim()) {
      return new ContactService(null, appEnv);
    }
    try {
      const fullPath = path.resolve(process.cwd(), sourcePath);
      const parsed = contactSchema.safeParse(JSON.parse(readFileSync(fullPath, "utf8")));
      if (!parsed.success) return new ContactService(null, appEnv);
      return new ContactService(
        {
          version: parsed.data.version,
          approved: parsed.data.approved,
          phone: parsed.data.phone,
          url: parsed.data.url ?? null,
          hours: parsed.data.hours ?? null,
          valid_until: parsed.data.valid_until ?? null,
          revoked_at: parsed.data.revoked_at ?? null
        },
        appEnv
      );
    } catch {
      return new ContactService(null, appEnv);
    }
  }

  /**
   * Returns an active approved Zalo contact ONLY when:
   * - approved === true
   * - non-empty version and phone
   * - not revoked and not expired
   * - never accepts TEST_ONLY in production
   * - URL only allowed if valid https: (never auto-fabricated)
   */
  getActiveContact(now: Date = new Date()): ActiveContact | null {
    const cfg = this.rawConfig;
    if (!cfg || !cfg.approved || !cfg.version || !cfg.phone) return null;
    const phone = cfg.phone.trim();
    if (!phone) return null;
    if (this.appEnv === "production" && phone.toUpperCase() === "TEST_ONLY") {
      return null;
    }
    if (cfg.revoked_at && Date.parse(cfg.revoked_at) <= now.getTime()) {
      return null;
    }
    if (cfg.valid_until && Date.parse(cfg.valid_until) <= now.getTime()) {
      return null;
    }
    let safeUrl: string | null = null;
    if (cfg.url) {
      try {
        const u = new URL(cfg.url);
        if (u.protocol === "https:") {
          safeUrl = u.toString();
        }
      } catch {
        safeUrl = null;
      }
    }
    return {
      version: cfg.version,
      phone,
      url: safeUrl,
      hours: cfg.hours ?? null
    };
  }

  /**
   * Builds a neutral, PII-redacted copyable question strictly from verified fields.
   * NEVER inserts phone numbers, order IDs, addresses, emails, or full chat history.
   */
  buildNeutralQuestionSummary(params: {
    productName?: string | null;
    variantLabel?: string | null;
    issueText: string;
    preservedCatalogIds?: ReadonlySet<string>;
  }): string {
    const safeIssue = redactPii(params.issueText, params.preservedCatalogIds)
      .redacted.replace(/\s+/g, " ")
      .replace(/\[(?:SĐT|EMAIL|MÃ_ĐƠN|ĐỊA_CHỈ|BÍ_MẬT)\]/g, "")
      .replace(/[,.;:\s]{2,}/g, " ")
      .trim();

    const target = [params.productName, params.variantLabel]
      .filter((s): s is string => Boolean(s && s.trim()))
      .join(" — ");

    if (target) {
      return `Chào shop, mình cần hỏi về ${target}: ${safeIssue || "nhờ shop kiểm tra giúp thông tin sản phẩm."}`;
    }
    return `Chào shop, ${safeIssue || "nhờ shop hỗ trợ kiểm tra giúp mình với ạ."}`;
  }

  buildContactActions(params: {
    activeContact: ActiveContact | null;
    copyQuestionText: string;
    startActionIndex?: number;
  }): TurnAction[] {
    const actions: TurnAction[] = [];
    let idx = params.startActionIndex ?? 1;

    if (params.activeContact) {
      if (params.activeContact.url) {
        actions.push({
          id: `a${idx++}`,
          type: "open_zalo",
          url: params.activeContact.url
        });
      }
      actions.push({
        id: `a${idx++}`,
        type: "copy_number",
        phone: params.activeContact.phone,
        hours: params.activeContact.hours
      });
    }

    if (params.copyQuestionText.trim()) {
      actions.push({
        id: `a${idx++}`,
        type: "copy_question",
        text: params.copyQuestionText.trim()
      });
    }

    return actions;
  }
}
