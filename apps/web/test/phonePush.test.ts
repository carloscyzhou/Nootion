import { afterEach, beforeEach, expect, it, vi } from "vitest";

const calls: string[] = [];
let devices: { id: string }[] = [];
let made = 0;
vi.mock("../src/lib/api", () => ({
  api: async (path: string, opts?: { method?: string }) => {
    calls.push(`${opts?.method ?? "GET"} ${path}`);
    if (opts?.method === "POST") {
      const device = { id: `d${++made}`, secret: "s", fcm: null };
      devices.push(device);
      return device;
    }
    if (opts?.method === "DELETE") devices = devices.filter((d) => !path.endsWith(d.id));
    return { devices };
  },
}));
const { disablePhonePush, enablePhonePush, listenForPhonePush, phonePushOn } = await import("../src/lib/nativeApp");

const told: { type: string; id?: string }[] = [];
/** The registration the app holds. */
let held: string | null = null;
/** What the app answers "push-ready" with; null: notifications were refused. */
let token: string | null | undefined;
beforeEach(() => {
  calls.length = told.length = 0;
  devices = [];
  token = "t1";
  held = null;
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  });
  const page = Object.assign(new EventTarget(), {
    nootionApp: {
      switchServer: () => {},
      send: (message: string) => {
        const said = JSON.parse(message) as { type: string; id?: string };
        told.push(said);
        if (said.type === "push-device") held = said.id!;
        if (said.type === "push-ready" && token !== undefined) {
          setTimeout(() => page.dispatchEvent(new CustomEvent("nootion:push-token", { detail: { platform: "ios", token, sandbox: false, name: "iPhone", device: held } })));
        }
      },
    },
  });
  vi.stubGlobal("window", page);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("registers a phone once, anew when its token changes, and leaves it off once turned off", async () => {
  let stop = listenForPhonePush();
  await vi.waitFor(() => expect(told.map((m) => m.type)).toEqual(["push-ready", "push-device"]));
  expect(phonePushOn()).toBe(true);
  stop();

  // The next start of the app: nothing new.
  calls.length = 0;
  stop = listenForPhonePush();
  await vi.waitFor(() => expect(calls).toEqual(["GET /push/devices"]));
  stop();

  // Installed again, it no longer has what it connects with.
  held = null;
  calls.length = 0;
  stop = listenForPhonePush();
  await vi.waitFor(() => expect(calls.map((c) => c.split(" ")[0])).toEqual(["POST", "DELETE"]));
  stop();

  token = "t2";
  const first = devices[0]!.id;
  stop = listenForPhonePush();
  await vi.waitFor(() => expect(calls).toContain(`DELETE /push/devices/${first}`));
  expect(devices).toHaveLength(1);

  await disablePhonePush(true);
  expect(devices).toEqual([]);
  expect(told.at(-1)!.type).toBe("push-off");
  stop();
  told.length = 0;
  stop = listenForPhonePush();
  expect(told).toEqual([]);

  expect(await enablePhonePush()).toBe(true);
  stop();
});

it("stays off when the person refuses", async () => {
  vi.useFakeTimers();
  token = undefined;
  const stop = listenForPhonePush();
  const asked = enablePhonePush();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await asked).toBe(false);
  stop();
});
