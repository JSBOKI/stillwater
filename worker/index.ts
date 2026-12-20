import { handleApi } from "../server/api-handler.js";
import { createD1Store, type D1Like } from "../server/d1.js";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await handleApi(request, createD1Store(env.DB as D1Like), {
      SINGLE_USER_MODE: env.SINGLE_USER_MODE,
    });
    if (response) return response;
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
