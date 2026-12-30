import { observe } from "../../src/server/http/observe.js";
import { createFeedbackHandler } from "../../src/server/http/index.js";
import { getDefaultRuntime } from "../../src/server/runtime.js";

export default observe("feedback", async (request: Request): Promise<Response> => {
  const runtime = await getDefaultRuntime();
  return createFeedbackHandler(runtime)(request);
});
