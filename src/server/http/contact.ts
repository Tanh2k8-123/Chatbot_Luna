import type { AppRuntime } from "../runtime.js";
import { withLunaCors } from "./cors.js";

type Dependencies = Pick<AppRuntime, "config" | "overrides"> & {
  contactService: Pick<AppRuntime["contactService"], "getActiveContact">;
};

export function createContactConfigHandler(
  runtime: Dependencies
): (request: Request) => Promise<Response> {
  return withLunaCors(runtime.config, { methods: ["GET"], allowNoOrigin: true }, async () => {
    const active = runtime.contactService.getActiveContact(runtime.overrides?.now);
    if (!active) {
      return Response.json({ enabled: false, version: null, contact: null }, { status: 200 });
    }
    return Response.json(
      {
        enabled: true,
        version: active.version,
        contact: {
          phone: active.phone,
          url: active.url,
          hours: active.hours
        }
      },
      { status: 200 }
    );
  });
}
