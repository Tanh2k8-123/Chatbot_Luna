import { observe } from "../../src/server/http/observe.js";
import { createEventsHandler } from "../../src/server/http/index.js";
import { getDefaultRuntime } from "../../src/server/runtime.js";

export default observe("events", async (request: Request): Promise<Response> => {
  const runtime = await getDefaultRuntime();
  return createEventsHandler(runtime)(request);
});
