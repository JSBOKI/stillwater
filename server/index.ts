import { createApp } from "./app.js";

const parsedPort = Number(process.env.PORT);
const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 8787;
const host = "0.0.0.0";

if (process.env.STILLWATER_TEST !== "1") {
  const app = await createApp();
  app.listen(port, host, () => {
    console.log(`Stillwater listening on http://${host}:${port}`);
  });
}
