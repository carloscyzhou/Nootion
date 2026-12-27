import { createInterface } from "node:readline";
import type { AgentKind } from "@nootion/shared";
import { savedConnections } from "./connect.js";

type Message = { id?: string | number | null; method?: string };

/** The messages in an answer: one as JSON, or several as a stream of events. */
export function answersIn(contentType: string, body: string): string[] {
  if (!contentType.includes("text/event-stream")) return body.trim() ? [body.trim()] : [];
  return body.split(/\r?\n\r?\n/).flatMap((event) => {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .join("");
    return data ? [data] : [];
  });
}

/**
 * Nootion's MCP server for apps that only start servers of their own (Claude's desktop app): what they write is sent
 * there with the agent's token, read each time from where it is kept. The app's settings hold no key.
 */
export async function bridge(
  kind: AgentKind,
  home: string,
  input: NodeJS.ReadableStream = process.stdin,
  write = (line: string) => void process.stdout.write(`${line}\n`),
) {
  let session: string | null = null;
  const send = async (line: string) => {
    const message = JSON.parse(line) as Message;
    try {
      const connection = savedConnections(home).find((c) => c.kind === kind);
      if (!connection) throw new Error("This app is no longer connected to Nootion: copy a new command there.");
      const res = await fetch(`${connection.baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${connection.token}`,
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body: line,
      });
      session = res.headers.get("mcp-session-id") ?? session;
      if (res.status === 401) throw new Error("Nootion refused this agent: it was disconnected, or connected again elsewhere.");
      for (const answer of answersIn(res.headers.get("content-type") ?? "", await res.text())) write(JSON.stringify(JSON.parse(answer)));
    } catch (err) {
      if (message.id !== undefined && message.id !== null) {
        write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: (err as Error).message } }));
      }
    }
  };
  // The first answer gives the session: what follows waits for it.
  let first: Promise<void> | null = null;
  const all: Promise<void>[] = [];
  for await (const line of createInterface({ input })) {
    if (!line.trim()) continue;
    const sent: Promise<void> = first ? first.then(() => send(line)) : send(line);
    first ??= sent;
    all.push(sent);
    if (all.length > 100) await Promise.all(all.splice(0));
  }
  await Promise.all(all);
}
