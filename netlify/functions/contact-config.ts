import { observe } from "../../src/server/http/observe.js";
import { createContactConfigHandler } from "../../src/server/http/index.js";
import { getDefaultRuntime } from "../../src/server/runtime.js";

export default observe("contact-config", async (request: Request): Promise<Response> => {
  const runtime = await getDefaultRuntime();
  return createContactConfigHandler(runtime)(request);
});
