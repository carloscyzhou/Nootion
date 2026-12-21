import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
});

describe("HTML files shown in an HTML block", () => {
  it("run their scripts there, sandboxed without an origin; otherwise they are downloads", async () => {
    const ws = await boris.personalWorkspace();
    const pageId = await boris.createPage(ws, "Demo");
    const boundary = "----nootion";
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="demo.html"\r\nContent-Type: text/html\r\n\r\n`),
      Buffer.from("<canvas></canvas><script>draw()</script>"),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await boris.request("POST", `/api/pages/${pageId}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
    const url = up.json().attachment.url as string;

    const plain = await boris.get(url);
    expect(plain.headers["content-type"]).toBe("application/octet-stream");
    expect(plain.headers["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");

    const shown = await boris.get(`${url}?embed`);
    expect(shown.headers["content-type"]).toContain("text/html");
    const csp = String(shown.headers["content-security-policy"]);
    expect(csp).toMatch(/^sandbox allow-scripts /);
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("'unsafe-inline'");
    expect(shown.body).toContain("<script>draw()</script>");
  });
});
