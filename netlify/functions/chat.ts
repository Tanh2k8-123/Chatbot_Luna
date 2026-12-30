import { observe } from "../../src/server/http/observe.js";
import { createChatHandler } from "../../src/server/http/index.js";
import { getDefaultRuntime } from "../../src/server/runtime.js";

export default observe("chat", async (request: Request): Promise<Response> => {
  const runtime = await getDefaultRuntime();
  return createChatHandler(runtime)(request);
});
