import http from "node:http";
import { expect, it } from "vitest";
import { ADMIN, makeApp, setupAdmin } from "./helpers.js";

it("closes without waiting for the kept connection of a request answered meanwhile", async () => {
  const app = await makeApp();
  await setupAdmin(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as { port: number };
  const agent = new http.Agent({ keepAlive: true });
  const received = new Promise((resolve) => app.server.once("request", resolve));
  const status = new Promise((resolve, reject) => {
    const req = http.request({ port, host: "127.0.0.1", path: "/api/auth/login", method: "POST", agent, headers: { "content-type": "application/json" } }, (res) => {
      res.resume().on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ email: ADMIN.email, password: ADMIN.password }));
  });
  try {
    await received;
    const closed = app.close().then(() => "closed");
    expect(await status).toBe(200);
    expect(await Promise.race([closed, new Promise((r) => setTimeout(r, 2000, "still open"))])).toBe("closed");
  } finally {
    agent.destroy();
  }
});
