import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createLunaClient,
  readPageContext,
  slugifyOptionLabel
} from "../frontend/widget/luna-client.mjs";
import type { CatalogSnapshot } from "../src/contracts/index.js";

const G0_CATALOG = JSON.parse(
  readFileSync(path.resolve(process.cwd(), "backend/data/review/catalog.json"), "utf8")
) as CatalogSnapshot;

describe("Widget client (luna-client.mjs)", () => {
  it("matches all 42 G0 catalog variant IDs from #sp/ and #pdOpts", () => {
    for (const v of G0_CATALOG.variants) {
      const ctx = readPageContext(
        { hash: `#sp/${v.product_id}` } as Location,
        {
          querySelector: () =>
            v.source_option ? { dataset: { po: v.source_option } } : null
        } as unknown as Document
      );
      expect(ctx.product_id).toBe(v.product_id);
      expect(ctx.variant_id).toBe(v.source_option ? v.variant_id : null);
      if (v.source_option) {
        expect(`${v.product_id}:${slugifyOptionLabel(v.source_option)}`).toBe(v.variant_id);
      }
    }
  });

  it("rejects untrusted API base URLs and preserves client_message_id on retry", async () => {
    expect(() => createLunaClient("https://evil.example/api")).toThrow("INVALID_LUNA_API");

    const store = new Map<string, string>();
    globalThis.sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
      key: () => null,
      length: 0
    };

    const origFetch = globalThis.fetch;
    const seenIds: string[] = [];
    const seenUrls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.endsWith("/sessions")) {
        return Response.json({ session_token: "luna_sess_demo_1" });
      }
      if (u.endsWith("/sessions-current") && init?.method === "DELETE") {
        return Response.json({ revoked: true });
      }
      const parsed = JSON.parse(String(init?.body));
      seenIds.push(parsed.client_message_id);
      return Response.json({
        turn_id: "turn_1",
        status: "answered",
        answer: "OK",
        products: [{ product_id: "1", variant_id: "1:a" }]
      });
    }) as typeof fetch;

    try {
      const client = createLunaClient("https://luna-site-b.netlify.app/.netlify/functions");
      const turn = client.newTurn("Đèn học dưới 150k");
      const reply1 = await client.sendTurn(turn);
      client.rememberList(reply1);
      // Retry exact same turn keeps client_message_id
      await client.sendTurn(turn);
      expect(seenIds[0]).toBe(turn.client_message_id);
      expect(seenIds[1]).toBe(turn.client_message_id);
      expect(seenUrls).toEqual([
        "https://luna-site-b.netlify.app/.netlify/functions/sessions",
        "https://luna-site-b.netlify.app/.netlify/functions/chat",
        "https://luna-site-b.netlify.app/.netlify/functions/chat"
      ]);

      await client.revokeSession();
      expect(client.getSessionToken()).toBeNull();
      expect(seenUrls.at(-1)).toBe(
        "https://luna-site-b.netlify.app/.netlify/functions/sessions-current"
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
