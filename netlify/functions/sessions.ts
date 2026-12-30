import { observe } from "../../src/server/http/observe.js";
import { createSessionsHandler } from "../../src/server/http/index.js";
import { getDefaultRuntime } from "../../src/server/runtime.js";

export default observe("sessions", async (request: Request): Promise<Response> => {
  const runtime = await getDefaultRuntime();
  return createSessionsHandler(runtime)(request);
});
