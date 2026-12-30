import { observe } from "../../src/server/http/observe.js";
import { createSessionsCurrentHandler } from "../../src/server/http/index.js";
import { getDefaultRuntime } from "../../src/server/runtime.js";

export default observe("sessions-current", async (request: Request): Promise<Response> => {
  const runtime = await getDefaultRuntime();
  return createSessionsCurrentHandler(runtime)(request);
});
