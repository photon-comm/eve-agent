import { createMemoryState } from "@chat-adapter/state-memory";
import { createPhotonAdapter, type PhotonAdapter } from "@photon-ai/chat-adapter";
import type { Message, Thread } from "chat";
import {
  chatSdkChannel,
  type ChatSdkChannelContext,
  messageToUserContent,
} from "eve/channels/chat-sdk";

const setupHint =
  process.env.RAILWAY_PROJECT_ID &&
  !process.env.VERCEL &&
  !process.env.OPENROUTER_API_KEY?.trim() &&
  !process.env.AI_GATEWAY_API_KEY?.trim()
    ? "Eve needs a model key. Set OPENROUTER_API_KEY or AI_GATEWAY_API_KEY in Railway service variables, then redeploy."
    : undefined;
if (setupHint) console.error(setupHint);

// Receives messages from Photon at POST /eve/v1/photon and sends the agent's
// replies back through the same conversation. The adapter reads
// PHOTON_PROJECT_ID, PHOTON_API_KEY, PHOTON_WEBHOOK_SECRET and PHOTON_API_URL.
export const { bot, channel, send } = chatSdkChannel({
  userName: "eve",
  adapters: { photon: photonAdapter() },
  state: createMemoryState(),
  // Not every platform can edit a sent message, so each reply goes out once,
  // complete.
  streaming: false,
  // A message that arrives while the agent is replying steers that reply.
  concurrency: "concurrent",
  events: {
    "turn.failed": (error, channel) =>
      postFailure(channel, "I hit an error while handling your request", error),
    "session.failed": (error, channel) =>
      postFailure(channel, "This session could not recover from an error", error),
  },
});

bot.onDirectMessage(dispatch);
bot.onNewMention(dispatch);
bot.onNewMessage(/[\s\S]*/, dispatch);

export default channel;

// A terminal failure emits turn.failed followed by session.failed with the
// same error ID. Keep the receipt in this session only, after delivery.
async function postFailure(
  { thread, state }: ChatSdkChannelContext,
  prefix: string,
  { message, details }: { message: string; details?: unknown },
): Promise<void> {
  if (!thread) return;
  const info = details && typeof details === "object" ? details : {};
  const id = "errorId" in info && typeof info.errorId === "string" ? info.errorId.trim() : "";
  if (id && state.lastPostedErrorId === id) return;

  const name = "name" in info && typeof info.name === "string" ? info.name.trim() : "";
  const text = message.trim();
  const hint = [name, text.length > 160 ? text.slice(0, 159).trimEnd() + "…" : text]
    .filter(Boolean)
    .join(": ");
  const lines = [
    `${prefix}${hint ? ` (${hint})` : ""}.`,
    "Please try again, rephrase, or reach out if it keeps failing.",
  ];
  if (id) lines.push(`Error id: ${id}`);
  await thread.post(lines.join("\n\n"));
  if (id) state.lastPostedErrorId = id;
}

// eve also runs this file when it builds, and the adapter checks its keys as
// soon as it is created. Creating it on first use lets the agent build, and
// `eve dev` start, without Photon keys.
function photonAdapter(): PhotonAdapter {
  let adapter: PhotonAdapter | undefined;
  const real = () => (adapter ??= createPhotonAdapter());
  return new Proxy({} as PhotonAdapter, {
    get: (_, key) => {
      const value = Reflect.get(real(), key);
      return typeof value === "function" ? value.bind(real()) : value;
    },
    has: (_, key) => Reflect.has(real(), key),
    set: (_, key, value) => Reflect.set(real(), key, value),
  });
}

async function dispatch(thread: Thread, message: Message): Promise<void> {
  const allowed = allowedUsers();
  // userName is the sender's handle, such as a phone number or an email
  // address, or their Photon user ID when Photon has no handle for them.
  if (allowed && !allowed.has(normalizeHandle(message.author.userName))) {
    // Not on the list: no reply and no read receipt.
    return;
  }
  if (setupHint && message.author.isBot) return;
  try {
    await bot.getAdapter("photon").markAsRead(thread.id, message.id);
  } catch {
    // A missing read receipt shouldn't stop the reply.
  }
  const content = messageToUserContent(message);
  if (typeof content === "string" ? content.trim() === "" : content.length === 0) {
    return;
  }
  if (setupHint) {
    await thread.post(setupHint);
    return;
  }
  await send(content, {
    thread,
    auth: {
      attributes: message.author.userName ? { user_name: message.author.userName } : {},
      authenticator: "photon",
      issuer: "photon",
      principalId: `photon:${message.author.userId}`,
      principalType: message.author.isBot === true ? "service" : "user",
      subject: message.author.userId,
    },
  });
}

// PHOTON_ALLOWED_USERS is a comma-separated list of the handles the agent
// answers, such as phone numbers (E.164) and email addresses. When it is
// empty, the agent answers everyone.
function allowedUsers(): Set<string> | undefined {
  const handles = (process.env.PHOTON_ALLOWED_USERS ?? "")
    .split(",")
    .map(normalizeHandle)
    .filter(Boolean);
  return handles.length > 0 ? new Set(handles) : undefined;
}

// "+1 (555) 123-4567" becomes "+15551234567". Other handles, such as email
// addresses, are lowercased.
function normalizeHandle(handle: string): string {
  const value = handle.trim().toLowerCase();
  return /^[\d\s().+-]+$/.test(value) ? value.replace(/[^\d+]/g, "") : value;
}
