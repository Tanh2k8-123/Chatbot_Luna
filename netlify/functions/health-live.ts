import { createHealthLiveHandler } from "../../src/server/handlers.js";
import { getDefaultRuntime } from "../../src/server/runtime.js";

export default async (request: Request): Promise<Response> => {
  const runtime = await getDefaultRuntime();
  return createHealthLiveHandler(runtime)(request);
};
