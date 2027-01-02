import { describe, expect, it } from "vitest";
import {
  parseRunnerAccountProxy,
  runnerAccountProxyUpdateInput,
  runnerAccountProxyEnv,
  runnerAccountProxyUrl,
  sanitizeRunnerAccountProxy,
} from "@nootion/shared";

describe("runner account proxy helpers", () => {
  it("treats empty or none as no proxy and rejects bad host or port", () => {
    expect(parseRunnerAccountProxy(null)).toBeNull();
    expect(parseRunnerAccountProxy({ protocol: "none" })).toBeNull();
    expect(parseRunnerAccountProxy({ protocol: "http", host: "proxy.lan", port: 8080 })).toEqual({
      protocol: "http",
      host: "proxy.lan",
      port: 8080,
    });
    expect(parseRunnerAccountProxy({ protocol: "ftp", host: "proxy.lan", port: 8080 })).toBeNull();
    expect(parseRunnerAccountProxy({ protocol: "http", host: "bad host", port: 8080 })).toBeNull();
    expect(parseRunnerAccountProxy({ protocol: "http", host: "proxy.lan", port: 0 })).toBeNull();
    expect(parseRunnerAccountProxy({ protocol: "http", host: "proxy.lan", port: 65536 })).toBeNull();
    expect(runnerAccountProxyUpdateInput.safeParse({ proxy: { protocol: "none" } }).success).toBe(true);
    expect(runnerAccountProxyUpdateInput.safeParse({ proxy: { protocol: "http", host: "proxy.lan", port: 8080 } }).success).toBe(true);
    expect(runnerAccountProxyUpdateInput.safeParse({ proxy: { protocol: "http", host: "bad host", port: 8080 } }).success).toBe(false);
  });

  it("builds encoded HTTP and SOCKS URLs and injects standard env vars", () => {
    const url = runnerAccountProxyUrl({
      protocol: "socks5",
      host: "127.0.0.1",
      port: 1080,
      username: "u ser",
      password: "p@ss:1",
    });
    expect(url).toBe("socks5h://u%20ser:p%40ss%3A1@127.0.0.1:1080");
    expect(runnerAccountProxyEnv({ protocol: "http", host: "proxy.lan", port: 8080 })).toEqual({
      HTTP_PROXY: "http://proxy.lan:8080",
      HTTPS_PROXY: "http://proxy.lan:8080",
      ALL_PROXY: "http://proxy.lan:8080",
      http_proxy: "http://proxy.lan:8080",
      https_proxy: "http://proxy.lan:8080",
      all_proxy: "http://proxy.lan:8080",
    });
    expect(runnerAccountProxyEnv(null)).toEqual({});
  });

  it("sanitizes to protocol, host:port and auth flag without secrets", () => {
    expect(
      sanitizeRunnerAccountProxy({
        protocol: "https",
        host: "proxy.lan",
        port: 443,
        username: "alice",
        password: "secret-value",
      }),
    ).toEqual({ protocol: "https", hostPort: "proxy.lan:443", hasAuth: true });
    expect(JSON.stringify(sanitizeRunnerAccountProxy({ protocol: "http", host: "h", port: 1, password: "x" }))).not.toMatch(
      /secret|password|alice/i,
    );
  });
});
