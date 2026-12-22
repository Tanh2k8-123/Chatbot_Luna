import { loadConfig } from "../../src/config/env.js";
import { withLunaCors } from "../../src/server/cors.js";
import { createHealthReadyHandler } from "../../src/server/handlers.js";
import { getDefaultRuntime } from "../../src/server/runtime.js";

export default async (request: Request): Promise<Response> => {
  try {
    const runtime = await getDefaultRuntime();
    return await createHealthReadyHandler(runtime)(request);
  } catch {
    const config = loadConfig();
    return withLunaCors(
      config,
      { methods: ["GET"], allowNoOrigin: true },
      async () =>
        Response.json(
          {
            status: "degraded",
            dependencies: {
              database: "unavailable",
              chat_enabled: config.chatEnabled
            }
          },
          { status: 503 }
        )
    )(request);
  }
};
