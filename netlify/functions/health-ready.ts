import { observe } from "../../src/server/http/observe.js";
import { loadConfig } from "../../src/platform/config/index.js";
import { withLunaCors } from "../../src/server/http/cors.js";
import { createHealthReadyHandler } from "../../src/server/http/index.js";
import { getDefaultRuntime } from "../../src/server/runtime.js";

export default observe("health-ready", async (request: Request): Promise<Response> => {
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
});
