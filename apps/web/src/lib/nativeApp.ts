import type { PushDevice } from "@nootion/shared";
import { api } from "./api";

/**
 * What the Nootion app for Android adds to a server's pages (apps/desktop/src-tauri/src/lib.rs): it has no menu
 * bar to go back to its server picker, so the web app shows a "Switch server" button instead. Undefined in a
 * browser and in the desktop app, which has its menu.
 */
interface NootionApp {
  switchServer: () => void;
  /** Tells the phone app something, as JSON. Missing in apps without notifications. */
  send?: (message: string) => void;
}
const nativeApp = () => (window as { nootionApp?: NootionApp }).nootionApp;

/** What the phone app is known by to Apple or Google; an Android phone does without a token. */
export interface PhoneToken {
  platform: "ios" | "android";
  token: string | null;
  sandbox: boolean;
  name: string;
  /** The id it holds from an earlier registration; null once it lost it (installed again, refused by the server). */
  device: string | null;
}

export const hasPhonePush = () => typeof nativeApp()?.send === "function";
const tellApp = (message: object) => nativeApp()?.send?.(JSON.stringify(message));

// This phone as the server knows it, and whether its person wants no notifications on it.
const DEVICE = "nootion-push-device";
const OFF = "nootion-push-off";

export const phonePushOn = () => !!localStorage.getItem(DEVICE);

let registering: Promise<void> = Promise.resolve();
async function register({ device: held, ...phone }: PhoneToken): Promise<void> {
  const known = JSON.parse(localStorage.getItem(DEVICE) ?? "null") as { id: string; token: string | null } | null;
  if (known && known.id === held && known.token === phone.token) {
    const { devices } = await api<{ devices: PushDevice[] }>("/push/devices");
    if (devices.some((d) => d.id === known.id)) return;
  }
  const device = await api<{ id: string; secret: string; fcm: object | null }>("/push/devices", { method: "POST", body: phone });
  localStorage.setItem(DEVICE, JSON.stringify({ id: device.id, token: phone.token }));
  tellApp({ type: "push-device", ...device });
  if (known) await api(`/push/devices/${known.id}`, { method: "DELETE" }).catch(() => {});
}

/** While someone is signed in: the phone receives their notifications, unless they turned them off. Its token may change at any time. */
export function listenForPhonePush(): () => void {
  if (!hasPhonePush()) return () => {};
  const onToken = (e: Event) => {
    const phone = (e as CustomEvent<PhoneToken>).detail;
    // One after the other: a second token while the first is sent would register the phone twice.
    if (!localStorage.getItem(OFF)) registering = registering.then(() => register(phone)).catch((err) => console.error("Couldn't register this phone", err));
  };
  window.addEventListener("nootion:push-token", onToken);
  if (!localStorage.getItem(OFF)) tellApp({ type: "push-ready" });
  return () => window.removeEventListener("nootion:push-token", onToken);
}

/** Asks the app for notifications: true once this phone is registered, false when nothing came (they were refused). */
export async function enablePhonePush(): Promise<boolean> {
  localStorage.removeItem(OFF);
  // As long as someone may take to answer the system's question.
  const asked = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 30_000);
    window.addEventListener("nootion:push-token", () => (clearTimeout(timer), resolve()), { once: true });
  });
  tellApp({ type: "push-ready" });
  await asked;
  await registering;
  return phonePushOn();
}

/** This phone receives nothing more; `keepOff` also after the next sign-in. */
export async function disablePhonePush(keepOff: boolean): Promise<void> {
  const known = JSON.parse(localStorage.getItem(DEVICE) ?? "null") as { id: string } | null;
  if (keepOff) localStorage.setItem(OFF, "1");
  tellApp({ type: "push-off" });
  if (known) await api(`/push/devices/${known.id}`, { method: "DELETE" });
  localStorage.removeItem(DEVICE);
}

export function switchServerAction(): (() => void) | undefined {
  const app = nativeApp();
  return typeof app?.switchServer === "function" ? () => app.switchServer() : undefined;
}
