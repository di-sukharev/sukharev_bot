// Existing deployments can still receive deletion jobs queued before the switch to private messages.
export type VibeNotificationDeleteJob = {
  chatId: number | string;
  messageId: number;
};

type TelegramDeleteMessageEnv = {
  BOT_TOKEN?: string;
};

export async function processVibeNotificationDeleteQueue(
  messages: readonly Message<VibeNotificationDeleteJob>[],
  env: TelegramDeleteMessageEnv,
  apiFetch: typeof fetch = fetch,
): Promise<void> {
  for (const message of messages) {
    await deleteTelegramMessage(env, message.body, apiFetch);
  }
}

async function deleteTelegramMessage(
  env: TelegramDeleteMessageEnv,
  job: VibeNotificationDeleteJob,
  apiFetch: typeof fetch,
): Promise<void> {
  if (!env.BOT_TOKEN) {
    throw new Error("BOT_TOKEN is required to delete queued vibe notifications");
  }

  const response = await apiFetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/deleteMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: job.chatId,
        message_id: job.messageId,
      }),
    },
  );
  const result = await response.json().catch(() => null);

  if (response.ok && isTelegramOk(result)) {
    return;
  }

  if (isIgnorableDeleteError(result)) {
    return;
  }

  throw new Error(`Telegram deleteMessage failed: ${JSON.stringify(result)}`);
}

function isTelegramOk(result: unknown): result is { ok: true } {
  return Boolean(result && typeof result === "object" && "ok" in result && result.ok);
}

function isIgnorableDeleteError(result: unknown): boolean {
  if (!result || typeof result !== "object") {
    return false;
  }

  const error = result as { error_code?: number; description?: string };
  if (error.error_code !== 400 || !error.description) {
    return false;
  }

  const description = error.description.toLowerCase();
  return (
    description.includes("message to delete not found") ||
    description.includes("message can't be deleted") ||
    description.includes("message cannot be deleted")
  );
}
