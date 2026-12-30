import { observe } from "../../src/server/http/observe.js";
import { loadConfig } from "../../src/platform/config/index.js";
import { withLunaCors } from "../../src/server/http/cors.js";

export default observe("health-live", async (request: Request): Promise<Response> => {
  const config = loadConfig();
  return withLunaCors(
    config,
    { methods: ["GET"], allowNoOrigin: true },
    async () => Response.json({ status: "ok" }, { status: 200 })
  )(request);
});
