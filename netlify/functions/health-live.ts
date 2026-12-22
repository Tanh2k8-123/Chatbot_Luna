import { loadConfig } from "../../src/config/env.js";
import { withLunaCors } from "../../src/server/cors.js";

export default async (request: Request): Promise<Response> => {
  const config = loadConfig();
  return withLunaCors(
    config,
    { methods: ["GET"], allowNoOrigin: true },
    async () => Response.json({ status: "ok" }, { status: 200 })
  )(request);
};
