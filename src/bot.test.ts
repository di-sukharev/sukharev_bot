import {
  afterEach, beforeEach, describe, expect, jest, setSystemTime, test,
} from "bun:test";
import type { ReactionTypeEmoji, Update } from "grammy/types";
import { createCommunityBot } from "./bot";
import {
  createQueueMock,
  createTestEnv,
  InMemoryCommunityBotRepository,
  installTelegramFetchMock,
} from "./__tests__/helpers";
import { LINK_MODERATION_MESSAGE } from "./vibe";
import type { VibeNotificationDeleteJob } from "./vibe-notification-delete";

let fetchMock: ReturnType<typeof installTelegramFetchMock>;

beforeEach(() => {
  fetchMock = installTelegramFetchMock();
});

afterEach(() => {
  fetchMock.restore();
});

describe("community bot", () => {
  test("welcomes a new chat member", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(chatMemberUpdate());

    expect(fetchMock.requests).toHaveLength(1);
    const body = fetchMock.requests[0]?.body as {
      chat_id?: number;
      parse_mode?: string;
      text?: string;
    };
    const text = body.text ?? "";
    expect(body).toMatchObject({
      chat_id: -1001,
      parse_mode: "HTML",
    });
    expect(text).toContain("<blockquote expandable>");
  });

  test("mutes welcome messages until the configured time", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", {
        WELCOME_MUTED_UNTIL: "2999-01-01T00:00:00.000Z",
      }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(chatMemberUpdate());

    expect(fetchMock.requests).toHaveLength(0);
    expect(repository.users.has("10")).toBe(true);
  });

  test("queues welcome messages for deletion after fifteen seconds", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const queueMock = createQueueMock<VibeNotificationDeleteJob>();
    const bot = createCommunityBot(
      createTestEnv("-1001", {
        VIBE_NOTIFICATION_DELETE_QUEUE: queueMock.queue,
      }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(chatMemberUpdate());

    expect(queueMock.messages).toEqual([
      {
        message: { chatId: -1001, messageId: 1 },
        options: { delaySeconds: 15 },
      },
    ]);
  });

  test("deletes welcome messages after fifteen seconds in a background task", async () => {
    jest.useFakeTimers();
    const repository = new InMemoryCommunityBotRepository();
    const scheduledTasks: Array<Promise<void>> = [];
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
      notificationDelete: {
        apiFetch: fetchMock.fetch,
        scheduleTask: (task) => scheduledTasks.push(task),
      },
    });

    try {
      await bot.handleUpdate(chatMemberUpdate());

      expect(scheduledTasks).toHaveLength(1);
      expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);

      jest.advanceTimersByTime(14_999);
      await Promise.resolve();
      expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);

      jest.advanceTimersByTime(1);
      await Promise.all(scheduledTasks);
      expect(telegramMethodRequests("deleteMessage")[0]?.body).toMatchObject({
        chat_id: -1001,
        message_id: 1,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test("shows current rules with /rules", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(rulesCommandUpdate());

    expect(fetchMock.requests).toHaveLength(1);
    const body = fetchMock.requests[0]?.body as {
      chat_id?: number;
      parse_mode?: string;
      text?: string;
    };
    const text = body.text ?? "";
    expect(body).toMatchObject({
      chat_id: -1001,
      parse_mode: "HTML",
    });
    expect(text).toContain("<blockquote expandable>");
  });

  test("deletes a text message with a forbidden URL", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkMessageUpdate({
        author: user(10, "Кирилл", "kirill"),
        text: "посмотрите https://example.com",
        links: ["https://example.com"],
      }),
    );

    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("deleteMessage")[0]?.body).toMatchObject({
      chat_id: -1001,
      message_id: 120,
    });
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      chat_id: -1001,
      text: `@kirill, ${LINK_MODERATION_MESSAGE}`,
    });
  });

  test("retries a failed moderation warning without deleting twice", async () => {
    const repository = new InMemoryCommunityBotRepository();
    let deleteAttempts = 0;
    let warningAttempts = 0;
    const apiFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/deleteMessage")) {
        deleteAttempts += 1;
      }
      if (url.endsWith("/sendMessage")) {
        warningAttempts += 1;
        if (warningAttempts === 1) {
          return Response.json({
            ok: false,
            error_code: 500,
            description: "temporary warning failure",
          });
        }
      }

      return fetchMock.fetch(input, init);
    }) as typeof fetch;
    const bot = createCommunityBot(createTestEnv(), { repository, apiFetch });
    const update = linkMessageUpdate({
      updateId: 80,
      text: "скам https://example.com/claim",
      links: ["https://example.com/claim"],
    });

    await expect(bot.handleUpdate(update)).rejects.toThrow(
      "temporary warning failure",
    );
    expect(repository.processedUpdates.has(update.update_id)).toBe(false);

    await bot.handleUpdate(update);

    expect(deleteAttempts).toBe(1);
    expect(warningAttempts).toBe(2);
    expect(repository.processedUpdates.has(update.update_id)).toBe(true);
  });

  test("keeps Telegram-autolinked Cyrillic dotted text", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkMessageUpdate({
        author: user(10, "Кирилл", "kirill"),
        text: "да не может быть.. а точку вот так могли поставить.например?",
        links: ["поставить.например"],
      }),
    );

    expect(repository.messages.size).toBe(1);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
  });

  test("keeps Telegram-autolinked markdown file references", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkMessageUpdate({
        author: user(10, "Кирилл", "kirill"),
        text: "посмотрите AGENTS.md и CLAUDE.md",
        links: ["AGENTS.md", "CLAUDE.md"],
      }),
    );

    expect(repository.messages.size).toBe(1);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
  });

  test("keeps forbidden links from users with at least twenty-five vibe", async () => {
    const repository = new InMemoryCommunityBotRepository();
    await repository.addVibeLedgerEntry({
      idempotencyKey: "seed:link-vibe:10",
      chatId: "-1001",
      recipientUserId: "10",
      actorUserId: null,
      delta: 25,
      source: "thanks_reply",
      reason: "test seed",
      sourceMessageId: null,
      targetMessageId: null,
    });
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkMessageUpdate({
        author: user(10, "Кирилл", "kirill"),
        text: "мой проект https://example.com",
        links: ["https://example.com"],
      }),
    );

    expect(repository.messages.size).toBe(1);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
  });

  test("still deletes forbidden links from users below twenty-five vibe", async () => {
    const repository = new InMemoryCommunityBotRepository();
    await repository.addVibeLedgerEntry({
      idempotencyKey: "seed:link-vibe:10",
      chatId: "-1001",
      recipientUserId: "10",
      actorUserId: null,
      delta: 24,
      source: "thanks_reply",
      reason: "test seed",
      sourceMessageId: null,
      targetMessageId: null,
    });
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkMessageUpdate({
        author: user(10, "Кирилл", "kirill"),
        text: "мой проект https://example.com",
        links: ["https://example.com"],
      }),
    );

    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: `@kirill, ${LINK_MODERATION_MESSAGE}`,
    });
  });

  test("keeps forbidden links from allowed admin usernames", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", {
        LINK_ALLOWED_USERNAMES: "allowed_admin,owner_admin",
      }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(
      linkMessageUpdate({
        updateId: 21,
        messageId: 121,
        author: user(10, "Дима", "allowed_admin"),
        text: "сайт https://example.com",
        links: ["https://example.com"],
      }),
    );
    await bot.handleUpdate(
      linkMessageUpdate({
        updateId: 22,
        messageId: 122,
        author: user(20, "Админ", "owner_admin"),
        text: "материал https://example.org",
        links: ["https://example.org"],
      }),
    );

    expect(repository.messages.size).toBe(2);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
  });

  test("keeps forbidden links from allowed anonymous group owner bot", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", {
        LINK_ALLOWED_USERNAMES: "groupanonymousbot",
      }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(
      anonymousOwnerLinkMessageUpdate({
        text: "важное https://example.com",
        links: ["https://example.com"],
      }),
    );

    expect(repository.messages.size).toBe(1);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
  });

  test("deletes forbidden links from anonymous group bot without allow-list", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      anonymousOwnerLinkMessageUpdate({
        text: "важное https://example.com",
        links: ["https://example.com"],
      }),
    );

    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: expect.stringContaining(LINK_MODERATION_MESSAGE),
    });
  });

  test("deletes forbidden links from bot inline keyboard buttons", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      botMessageUpdate({
        text: "получить подарок",
        buttonUrl: "https://example.com/claim",
      }),
    );

    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("deleteMessage")[0]?.body).toMatchObject({
      chat_id: -1001,
      message_id: 300,
    });
  });

  test("moderates new and edited channel posts", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      channelPostUpdate({
        updateId: 30,
        messageId: 330,
        text: "акция https://example.com/claim",
        link: "https://example.com/claim",
      }),
    );
    await bot.handleUpdate(
      channelPostUpdate({
        edited: true,
        updateId: 31,
        messageId: 331,
        text: "новая акция https://example.org/claim",
        link: "https://example.org/claim",
      }),
    );
    await bot.handleUpdate(
      channelPostUpdate({
        updateId: 32,
        messageId: 332,
        text: "пост https://t.me/c/1/119",
        link: "https://t.me/c/1/119",
      }),
    );

    expect(telegramMethodRequests("deleteMessage")).toHaveLength(3);
    expect(telegramMethodRequests("deleteMessage").map((request) => request.body)).toEqual([
      expect.objectContaining({ message_id: 330 }),
      expect.objectContaining({ message_id: 331 }),
      expect.objectContaining({ message_id: 332 }),
    ]);
  });

  test("deletes a hidden text_link even when the visible text has no URL", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      hiddenLinkMessageUpdate({
        text: "материал",
        url: "https://example.com/course",
      }),
    );

    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: expect.stringContaining(LINK_MODERATION_MESSAGE),
    });
  });

  test("deletes a caption with a forbidden URL", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      captionLinkMessageUpdate({
        caption: "скрин https://example.com",
        links: ["https://example.com"],
      }),
    );

    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: expect.stringContaining(LINK_MODERATION_MESSAGE),
    });
  });

  test("deletes a message that mixes allowed and forbidden links", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkMessageUpdate({
        text: "repo https://github.com/openai/codex и сайт https://example.com",
        links: ["https://github.com/openai/codex", "https://example.com"],
      }),
    );

    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: expect.stringContaining(LINK_MODERATION_MESSAGE),
    });
  });

  test("keeps messages with trusted-domain and main channel Telegram links", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkMessageUpdate({
        text:
          "repo https://github.com/openai/codex mirror github.com/openai/codex gist https://gist.github.com/user/id video https://youtu.be/dQw4w9WgXcQ music https://music.youtube.com/watch?v=dQw4w9WgXcQ insta https://www.instagram.com/p/C0ffeeCode/ сайт https://sukharev.dev/ уроки https://vibe.sukharev.dev/ пост https://t.me/sukharev_ii/123",
        links: [
          "https://github.com/openai/codex",
          "github.com/openai/codex",
          "https://gist.github.com/user/id",
          "https://youtu.be/dQw4w9WgXcQ",
          "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
          "https://www.instagram.com/p/C0ffeeCode/",
          "https://sukharev.dev/",
          "https://vibe.sukharev.dev/",
          "https://t.me/sukharev_ii/123",
        ],
      }),
    );

    expect(repository.messages.size).toBe(1);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
  });

  test("keeps message links from the same private group", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkMessageUpdate({
        text:
          "выше уже обсуждали https://t.me/c/1/119?single, https://t.me/c/1/118/120 и tg://privatepost?channel=1&post=121",
        links: [
          "https://t.me/c/1/119?single",
          "https://t.me/c/1/118/120",
          "tg://privatepost?channel=1&post=121",
        ],
      }),
    );

    expect(repository.messages.size).toBe(1);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
  });

  test("deletes Telegram links outside the main channel", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkMessageUpdate({
        text:
          "чужой канал https://t.me/other_channel/123 и обманка https://t.me/sukharev_ii.evil/123",
        links: [
          "https://t.me/other_channel/123",
          "https://t.me/sukharev_ii.evil/123",
        ],
      }),
    );

    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: expect.stringContaining(LINK_MODERATION_MESSAGE),
    });
  });

  test("keeps a forwarded GitHub post with a Telegram source permalink", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(forwardedGithubPostUpdate());

    expect(repository.messages.size).toBe(1);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
  });

  test("keeps Telegram automatic forwards from a linked channel discussion", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(linkedChannelAutomaticForwardUpdate());

    expect(repository.messages.size).toBe(1);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
  });

  test("keeps forbidden links from main-channel automatic discussion forwards", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkedChannelAutomaticForwardUpdate({
        externalLink: "https://vibe.sukharev.dev/",
        buttonUrl: "https://example.com/claim",
      }),
    );

    expect(repository.messages.size).toBe(1);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
  });

  test("still deletes forbidden links from other automatic channel forwards", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkedChannelAutomaticForwardUpdate({
        channelUsername: "other_channel",
        externalLink: "https://example.com/claim",
      }),
    );

    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: expect.stringContaining(LINK_MODERATION_MESSAGE),
    });
  });

  test("deletes a message with a deceptive GitHub-looking host", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      linkMessageUpdate({
        text:
          "не открывайте https://github.com.evil.com/openai/codex и https://evil.com/?next=https://github.com/openai/codex",
        links: [
          "https://github.com.evil.com/openai/codex",
          "https://evil.com/?next=https://github.com/openai/codex",
        ],
      }),
    );

    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: expect.stringContaining(LINK_MODERATION_MESSAGE),
    });
  });

  test("deletes an edited message with a forbidden URL", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      editedLinkMessageUpdate({
        text: "добавил https://example.com",
        links: ["https://example.com"],
      }),
    );

    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("deleteMessage")[0]?.body).toMatchObject({
      chat_id: -1001,
      message_id: 124,
    });
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: expect.stringContaining(LINK_MODERATION_MESSAGE),
    });
  });

  test("awards the replied-to author for a thanks message", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(thanksReplyUpdate());

    expect(await repository.getVibeScore("-1001", "10")).toBe(1);
    expect(fetchMock.requests.at(-1)?.body).toMatchObject({
      text: "Кирилл, вам +1 вайб (1 вайба)",
      disable_notification: true,
      ephemeral_message_parameters: { receiver_user_id: 10 },
      reply_parameters: { message_id: 100 },
    });
  });

  test("does not queue private thanks announcements for deletion", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const queueMock = createQueueMock<VibeNotificationDeleteJob>();
    const bot = createCommunityBot(
      createTestEnv("-1001", {
        VIBE_NOTIFICATION_DELETE_QUEUE: queueMock.queue,
      }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(thanksReplyUpdate());

    expect(queueMock.messages).toEqual([]);
  });

  test("does not schedule private thanks announcements for background deletion", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const queueMock = createQueueMock<VibeNotificationDeleteJob>();
    const scheduledTasks: Array<Promise<void>> = [];
    const bot = createCommunityBot(
      createTestEnv("-1001", {
        VIBE_NOTIFICATION_DELETE_QUEUE: queueMock.queue,
      }),
      {
        repository,
        apiFetch: fetchMock.fetch,
        notificationDelete: {
          apiFetch: fetchMock.fetch,
          delayMs: 0,
          scheduleTask: (task) => scheduledTasks.push(task),
        },
      },
    );

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(thanksReplyUpdate());

    expect(scheduledTasks).toHaveLength(0);
    expect(queueMock.messages).toEqual([]);

    await Promise.all(scheduledTasks);

    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
  });

  test("ignores self-thanks", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate({
      ...thanksReplyUpdate(),
      update_id: 3,
      message: {
        ...thanksReplyUpdate().message,
        from: user(10, "Кирилл"),
      },
    } as Update);

    expect(repository.ledger.size).toBe(0);
  });

  test("awards and rolls back reaction vibe", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(reactionUpdate(3, [], [{ type: "emoji", emoji: "👍" }]));
    await bot.handleUpdate(reactionUpdate(4, [{ type: "emoji", emoji: "👍" }], []));

    expect(await repository.getVibeScore("-1001", "10")).toBe(0);
  });

  test("sends positive reaction announcements privately without deletion", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const queueMock = createQueueMock<VibeNotificationDeleteJob>();
    const bot = createCommunityBot(
      createTestEnv("-1001", {
        ANNOUNCE_REACTIONS: "true",
        VIBE_NOTIFICATION_DELETE_QUEUE: queueMock.queue,
      }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(reactionUpdate(3, [], [emojiReaction("👍")]));

    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: "Кирилл, вам +1 вайб (1 вайба)",
      disable_notification: true,
      ephemeral_message_parameters: { receiver_user_id: 10 },
      reply_parameters: { message_id: 100 },
    });
    expect(queueMock.messages).toEqual([]);
  });

  test("awards reaction vibe from actor chat", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(
      actorChatReactionUpdate(3, [], [{ type: "emoji", emoji: "🤝" }]),
    );

    expect(await repository.getVibeScore("-1001", "10")).toBe(1);
    expect(repository.ledger.get("reaction:3")?.actorUserId).toBe("chat:-1002");
  });

  test("awards and rolls back aggregate reaction count vibe", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(
      reactionCountUpdate(3, [
        { type: { type: "emoji", emoji: "🤝" }, total_count: 1 },
        { type: { type: "emoji", emoji: "🙏" }, total_count: 2 },
      ]),
    );
    await bot.handleUpdate(
      reactionCountUpdate(4, [
        { type: { type: "emoji", emoji: "🤝" }, total_count: 1 },
      ]),
    );

    expect(await repository.getVibeScore("-1001", "10")).toBe(1);
  });

  test("sends aggregate positive announcements privately without cleanup", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const queueMock = createQueueMock<VibeNotificationDeleteJob>();
    const scheduledTasks: Array<Promise<void>> = [];
    const bot = createCommunityBot(
      createTestEnv("-1001", {
        ANNOUNCE_REACTIONS: "true",
        VIBE_NOTIFICATION_DELETE_QUEUE: queueMock.queue,
      }),
      {
        repository,
        apiFetch: fetchMock.fetch,
        notificationDelete: { scheduleTask: task => scheduledTasks.push(task) },
      },
    );

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(reactionCountUpdate(3, [
      { type: emojiReaction("👍"), total_count: 2 },
    ]));

    expect(await repository.getVibeScore("-1001", "10")).toBe(2);
    expect(telegramMethodRequests("sendMessage")[0]?.body).toMatchObject({
      chat_id: -1001,
      disable_notification: true,
      ephemeral_message_parameters: { receiver_user_id: 10 },
      reply_parameters: { message_id: 100 },
    });
    expect(queueMock.messages).toEqual([]);
    expect(scheduledTasks).toHaveLength(0);
  });

  test.each(["api", "transport"] as const)(
    "preserves thanks awards without public fallback after a notification %s failure",
    async (failure) => {
      const repository = new InMemoryCommunityBotRepository();
      const attempts: Array<Record<string, unknown>> = [];
      const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
      const bot = createCommunityBot(createTestEnv(), {
        repository,
        apiFetch: (async (_input, init) => {
          attempts.push(JSON.parse(String(init?.body)));
          if (failure === "transport") throw new Error("network unavailable");
          return Response.json({
            ok: false, error_code: 400, description: "ephemeral delivery unavailable",
          });
        }) as typeof fetch,
      });

      try {
        await bot.handleUpdate(questionMessageUpdate());
        const update = thanksReplyUpdate();
        await bot.handleUpdate(update);
        await bot.handleUpdate(update);

        expect(await repository.getVibeScore("-1001", "10")).toBe(1);
        expect(repository.processedUpdates.has(update.update_id)).toBe(true);
        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({
          disable_notification: true,
          ephemeral_message_parameters: { receiver_user_id: 10 },
        });
        expect(errorLog).toHaveBeenCalledTimes(1);
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  test.each(["individual", "aggregate", "profanity"] as const)(
    "continues deletion and low-vibe bans after a private %s notification fails",
    async (source) => {
      const repository = new InMemoryCommunityBotRepository();
      let failNotifications = false;
      let failedAttempts = 0;
      const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
      const bot = createCommunityBot(
        createTestEnv("-1001", { ANNOUNCE_REACTIONS: "true" }),
        {
          repository,
          profanityWords: ["badword"],
          apiFetch: (async (input, init) => {
            if (failNotifications && String(input).endsWith("/sendMessage")) {
              failedAttempts += 1;
              return Response.json({
                ok: false, error_code: 403, description: "ephemeral delivery forbidden",
              });
            }
            return fetchMock.fetch(input, init);
          }) as typeof fetch,
        },
      );

      try {
        await bot.handleUpdate(questionMessageUpdate());
        if (source === "individual") {
          await bot.handleUpdate(reactionUpdate(2, [], [emojiReaction("👎")], { actorId: 20 }));
          await bot.handleUpdate(reactionUpdate(3, [], [emojiReaction("👎")], { actorId: 21 }));
        }
        await repository.addVibeLedgerEntry({
          idempotencyKey: "seed:private-failure",
          chatId: "-1001", recipientUserId: "10", actorUserId: null,
          delta: source === "individual" ? -7 : -9,
          source: "message_reaction", reason: "test seed",
          sourceMessageId: null, targetMessageId: 100,
        });
        fetchMock.requests.length = 0;
        failNotifications = true;
        const update = source === "individual"
          ? reactionUpdate(4, [], [emojiReaction("👎")], { actorId: 22 })
          : source === "aggregate"
          ? reactionCountUpdate(4, [{ type: emojiReaction("👎"), total_count: 3 }])
          : questionMessageUpdate({ updateId: 4, messageId: 101, text: "badword" });

        await bot.handleUpdate(update);
        await bot.handleUpdate(update);

        expect(await repository.getVibeScore("-1001", "10")).toBe(source === "aggregate" ? -12 : -10);
        expect(repository.processedUpdates.has(update.update_id)).toBe(true);
        expect(failedAttempts).toBe(1);
        expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
        expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
        expect(telegramMethodRequests("banChatMember")).toHaveLength(1);
        expect(errorLog).toHaveBeenCalledTimes(1);
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  test("keeps the poop reaction charge after removal", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const queueMock = createQueueMock<VibeNotificationDeleteJob>();
    const bot = createCommunityBot(
      createTestEnv("-1001", {
        ANNOUNCE_REACTIONS: "true",
        VIBE_NOTIFICATION_DELETE_QUEUE: queueMock.queue,
      }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(reactionUpdate(3, [], [emojiReaction("💩")]));

    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: "Кирилл, минус 1 вайб (-1 вайба)",
      disable_notification: true,
      ephemeral_message_parameters: { receiver_user_id: 10 },
      reply_parameters: { message_id: 100 },
    });
    expect(queueMock.messages).toEqual([]);

    await bot.handleUpdate(reactionUpdate(4, [emojiReaction("💩")], []));

    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("banChatMember")).toHaveLength(0);
  });

  test("keeps the thumbs-down charge after removal", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", { ANNOUNCE_REACTIONS: "true" }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(reactionUpdate(3, [], [emojiReaction("👎")]));

    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: "Кирилл, минус 1 вайб (-1 вайба)",
      disable_notification: true,
      ephemeral_message_parameters: { receiver_user_id: 10 },
      reply_parameters: { message_id: 100 },
    });

    await bot.handleUpdate(reactionUpdate(4, [emojiReaction("👎")], []));

    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("banChatMember")).toHaveLength(0);
  });

  test("limits negative vibe and announcements per pair across messages and toggles", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", { ANNOUNCE_REACTIONS: "true" }),
      { repository, apiFetch: fetchMock.fetch },
    );
    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(questionMessageUpdate({ updateId: 2, messageId: 101 }));

    await bot.handleUpdate(reactionUpdate(3, [], [emojiReaction("👎")]));
    await bot.handleUpdate(reactionUpdate(4, [], [emojiReaction("💩")], { messageId: 101 }));
    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);

    // Removing either reaction must not refund vibe or reset the allowance.
    await bot.handleUpdate(reactionUpdate(5, [emojiReaction("💩")], [], { messageId: 101 }));
    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
    await bot.handleUpdate(reactionUpdate(6, [emojiReaction("👎")], []));
    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);

    await bot.handleUpdate(reactionUpdate(7, [], [emojiReaction("💩")]));
    await bot.handleUpdate(reactionUpdate(8, [emojiReaction("💩")], []));
    await bot.handleUpdate(reactionUpdate(9, [], [emojiReaction("👎")], { messageId: 101 }));
    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(1);
  });

  test("reopens the negative vibe allowance only after a rolling forty-eight hours", async () => {
    const startedAt = new Date("2026-10-10T12:00:00.000Z").getTime();
    setSystemTime(startedAt);
    try {
      const repository = new InMemoryCommunityBotRepository();
      const bot = createCommunityBot(
        createTestEnv("-1001", { ANNOUNCE_REACTIONS: "true" }),
        { repository, apiFetch: fetchMock.fetch },
      );
      await bot.handleUpdate(questionMessageUpdate());
      await bot.handleUpdate(reactionUpdate(3, [], [emojiReaction("👎")]));
      await bot.handleUpdate(reactionUpdate(4, [emojiReaction("👎")], []));

      setSystemTime(startedAt + 24 * 60 * 60 * 1000);
      await bot.handleUpdate(reactionUpdate(5, [], [emojiReaction("👎")]));
      expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
      await bot.handleUpdate(reactionUpdate(6, [emojiReaction("👎")], []));

      setSystemTime(startedAt + 48 * 60 * 60 * 1000 - 1);
      await bot.handleUpdate(reactionUpdate(7, [], [emojiReaction("👎")]));
      expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
      await bot.handleUpdate(reactionUpdate(8, [emojiReaction("👎")], []));

      setSystemTime(startedAt + 48 * 60 * 60 * 1000);
      await bot.handleUpdate(reactionUpdate(9, [], [emojiReaction("👎")]));
      expect(await repository.getVibeScore("-1001", "10")).toBe(-2);
      expect(telegramMethodRequests("sendMessage")).toHaveLength(2);
    } finally {
      setSystemTime();
    }
  });

  test("charges multiple negative emoji once without refunding removals", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), { repository, apiFetch: fetchMock.fetch });
    const both = [emojiReaction("👎"), emojiReaction("💩")];
    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(reactionUpdate(3, [], both));
    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
    await bot.handleUpdate(reactionUpdate(4, both, [emojiReaction("👎")]));
    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
    await bot.handleUpdate(reactionUpdate(5, [emojiReaction("👎")], []));
    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
  });

  test("does not bypass the negative announcement limit by switching positive reactions", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", { ANNOUNCE_REACTIONS: "true" }),
      { repository, apiFetch: fetchMock.fetch },
    );
    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(reactionUpdate(3, [], [emojiReaction("👎")]));
    await bot.handleUpdate(reactionUpdate(4, [emojiReaction("👎")], [emojiReaction("👍")]));
    await bot.handleUpdate(reactionUpdate(5, [emojiReaction("👍")], [emojiReaction("💩")]));
    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
    const negativeAnnouncements = telegramMethodRequests("sendMessage")
      .filter(request => (request.body as { text: string }).text.includes("минус"));
    expect(negativeAnnouncements).toHaveLength(1);
  });

  test.each([
    ["💩", "💩", "💩"],
    ["👎", "👎", "👎"],
    ["💩", "💩", "👎"],
  ] as const)("deletes at three active reactions: %s %s %s", async (first, second, third) => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(reactionUpdate(3, [], [emojiReaction(first)], { actorId: 20 }));
    await bot.handleUpdate(reactionUpdate(4, [], [emojiReaction(second)], { actorId: 21 }));
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);

    // A removed reaction no longer contributes to the deletion threshold.
    await bot.handleUpdate(reactionUpdate(5, [emojiReaction(first)], [], { actorId: 20 }));
    await bot.handleUpdate(reactionUpdate(6, [], [emojiReaction(third)], { actorId: 22 }));
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);

    const thresholdUpdate = reactionUpdate(7, [], [emojiReaction(first)], { actorId: 20 });
    await bot.handleUpdate(thresholdUpdate);
    await bot.handleUpdate(thresholdUpdate);
    await bot.handleUpdate(reactionUpdate(8, [], [emojiReaction(third)], { actorId: 23 }));

    // Readding actor 20's reaction still counts for deletion, but not vibe.
    expect(await repository.getVibeScore("-1001", "10")).toBe(-4);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("deleteMessage")[0]?.body).toMatchObject({
      chat_id: -1001,
      message_id: 100,
    });
  });

  test("retries a threshold deletion after a transient Telegram failure", async () => {
    const repository = new InMemoryCommunityBotRepository();
    let deleteAttempts = 0;
    const apiFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/deleteMessage")) {
        deleteAttempts += 1;
        if (deleteAttempts === 1) {
          return Response.json({
            ok: false,
            error_code: 500,
            description: "temporary Telegram failure",
          });
        }
      }

      return fetchMock.fetch(input, init);
    }) as typeof fetch;
    const bot = createCommunityBot(createTestEnv(), { repository, apiFetch });

    await bot.handleUpdate(questionMessageUpdate());
    for (let index = 0; index < 2; index += 1) {
      await bot.handleUpdate(
        reactionUpdate(3 + index, [], [emojiReaction("👎")], {
          actorId: 20 + index,
        }),
      );
    }

    const thresholdUpdate = reactionUpdate(5, [], [emojiReaction("👎")], {
      actorId: 22,
    });
    await expect(bot.handleUpdate(thresholdUpdate)).rejects.toThrow(
      "temporary Telegram failure",
    );
    expect(repository.processedUpdates.has(thresholdUpdate.update_id)).toBe(false);
    expect(repository.moderationActions.size).toBe(0);

    await bot.handleUpdate(thresholdUpdate);

    expect(deleteAttempts).toBe(2);
    expect(repository.processedUpdates.has(thresholdUpdate.update_id)).toBe(true);
    expect(repository.moderationActions.size).toBe(1);
  });

  test("completes deletion when Telegram says the message is already gone", async () => {
    const repository = new InMemoryCommunityBotRepository();
    let deleteAttempts = 0;
    const apiFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/deleteMessage")) {
        deleteAttempts += 1;
        return Response.json({
          ok: false,
          error_code: 400,
          description: "Bad Request: message to delete not found",
        });
      }

      return fetchMock.fetch(input, init);
    }) as typeof fetch;
    const bot = createCommunityBot(createTestEnv(), { repository, apiFetch });

    await bot.handleUpdate(questionMessageUpdate());
    for (let index = 0; index < 5; index += 1) {
      await bot.handleUpdate(
        reactionUpdate(3 + index, [], [emojiReaction("👎")], {
          actorId: 20 + index,
        }),
      );
    }

    expect(deleteAttempts).toBe(1);
    expect(repository.processedUpdates.has(7)).toBe(true);
    expect(repository.moderationActions.has("delete_message:-1001:100")).toBe(true);
  });

  test("deletes an unknown-author message after three negative reactions", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    for (let index = 0; index < 2; index += 1) {
      await bot.handleUpdate(
        reactionUpdate(30 + index, [], [emojiReaction("👎")], {
          actorId: 20 + index,
          messageId: 999,
        }),
      );
    }

    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);

    await bot.handleUpdate(
      reactionUpdate(32, [], [emojiReaction("💩")], {
        actorId: 22,
        messageId: 999,
      }),
    );

    expect(repository.ledger.size).toBe(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
    expect(telegramMethodRequests("deleteMessage")[0]?.body).toMatchObject({
      chat_id: -1001,
      message_id: 999,
    });
    expect(repository.moderationActions.values().next().value).toMatchObject({
      targetUserId: null,
      targetMessageId: 999,
    });
  });

  test("deletes an unknown-author message from aggregate reaction counts", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      reactionCountUpdate(
        40,
        [{ type: { type: "emoji", emoji: "👎" }, total_count: 2 }],
        { messageId: 998 },
      ),
    );
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);

    await bot.handleUpdate(
      reactionCountUpdate(
        41,
        [{ type: { type: "emoji", emoji: "👎" }, total_count: 3 }],
        { messageId: 998 },
      ),
    );

    expect(repository.ledger.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")[0]?.body).toMatchObject({
      chat_id: -1001,
      message_id: 998,
    });
  });

  test("preserves the latest snapshot while charging a stale negative addition", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(
      reactionUpdate(101, [emojiReaction("👎")], [], { actorId: 20 }),
    );
    await bot.handleUpdate(
      reactionUpdate(100, [], [emojiReaction("👎")], { actorId: 20 }),
    );

    const state = await repository.getReactionVibeState("-1001", 100, "20");
    expect(state).toMatchObject({
      negativeReactionCount: 0,
      lastUpdateId: 101,
    });
    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
  });

  test.each(["💩", "👎", "mixed"] as const)(
    "deletes at three aggregate negative reactions: %s",
    async (kind) => {
      const repository = new InMemoryCommunityBotRepository();
      const bot = createCommunityBot(createTestEnv(), {
        repository,
        apiFetch: fetchMock.fetch,
      });
      const first = kind === "mixed" ? "💩" : kind;
      const third = kind === "mixed" ? "👎" : kind;

      await bot.handleUpdate(questionMessageUpdate());
      await bot.handleUpdate(reactionCountUpdate(3, [
        { type: { type: "emoji", emoji: first }, total_count: 2 },
      ]));
      expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);

      const thresholdUpdate = reactionCountUpdate(4, kind === "mixed" ? [
        { type: { type: "emoji", emoji: first }, total_count: 2 },
        { type: { type: "emoji", emoji: third }, total_count: 1 },
      ] : [
        { type: { type: "emoji", emoji: first }, total_count: 3 },
      ]);
      await bot.handleUpdate(thresholdUpdate);
      await bot.handleUpdate(thresholdUpdate);

      expect(await repository.getVibeScore("-1001", "10")).toBe(-3);
      expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
      expect(telegramMethodRequests("deleteMessage")[0]?.body).toEqual({
        chat_id: -1001,
        message_id: 100,
      });
    },
  );

  test("accepts a newer reaction date after Telegram resets update ids", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(
      reactionUpdate(900, [], [emojiReaction("👎")], {
        actorId: 20,
        date: 100,
      }),
    );
    await bot.handleUpdate(
      reactionUpdate(100, [emojiReaction("👎")], [], {
        actorId: 20,
        date: 200,
      }),
    );

    const state = await repository.getReactionVibeState("-1001", 100, "20");
    expect(state).toMatchObject({
      negativeReactionCount: 0,
      lastUpdateDate: 200,
      lastUpdateId: 100,
    });
    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
  });

  test("does not restore a stale three-reaction aggregate snapshot", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(
      reactionCountUpdate(101, [
        { type: { type: "emoji", emoji: "👎" }, total_count: 2 },
      ]),
    );
    await bot.handleUpdate(
      reactionCountUpdate(100, [
        { type: { type: "emoji", emoji: "👎" }, total_count: 3 },
      ]),
    );

    const state = await repository.getReactionVibeState(
      "-1001",
      100,
      "__reaction_count__",
    );
    expect(state).toMatchObject({
      negativeReactionCount: 2,
      lastUpdateId: 101,
    });
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
  });

  test("does not grant vibe when an unknown-author negative reaction is removed", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      reactionUpdate(50, [], [emojiReaction("👎")], {
        actorId: 20,
        messageId: 997,
      }),
    );
    await bot.handleUpdate(
      editedQuestionMessageUpdate({
        updateId: 51,
        messageId: 997,
        author: user(10, "Кирилл"),
      }),
    );
    await bot.handleUpdate(
      reactionUpdate(52, [emojiReaction("👎")], [], {
        actorId: 20,
        messageId: 997,
      }),
    );

    expect(await repository.getVibeScore("-1001", "10")).toBe(0);
  });

  test("does not grant aggregate vibe after an unknown author becomes known", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      reactionCountUpdate(
        60,
        [{ type: { type: "emoji", emoji: "👎" }, total_count: 1 }],
        { messageId: 996 },
      ),
    );
    await bot.handleUpdate(
      editedQuestionMessageUpdate({
        updateId: 61,
        messageId: 996,
        author: user(10, "Кирилл"),
      }),
    );
    await bot.handleUpdate(reactionCountUpdate(62, [], { messageId: 996 }));

    expect(repository.ledger.size).toBe(0);
    expect(await repository.getVibeScore("-1001", "10")).toBe(0);
  });

  test("does not count an unknown-author self-reaction after attribution", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      reactionUpdate(70, [], [emojiReaction("👎")], {
        actorId: 10,
        messageId: 995,
      }),
    );
    await bot.handleUpdate(
      editedQuestionMessageUpdate({
        updateId: 71,
        messageId: 995,
        author: user(10, "Кирилл"),
      }),
    );
    for (let index = 0; index < 2; index += 1) {
      await bot.handleUpdate(
        reactionUpdate(72 + index, [], [emojiReaction("👎")], {
          actorId: 20 + index,
          messageId: 995,
        }),
      );
    }

    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(
      await repository.getMessageNegativeReactionCount("-1001", 995, "10"),
    ).toBe(2);

    await bot.handleUpdate(
      reactionUpdate(76, [emojiReaction("👎")], [], {
        actorId: 10,
        messageId: 995,
      }),
    );
    expect(
      (await repository.getReactionVibeState("-1001", 995, "10"))
        .negativeReactionCount,
    ).toBe(0);
  });

  test("deletes a bot-authored message after three negative reactions without vibe", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(botMessageUpdate());
    for (let index = 0; index < 3; index += 1) {
      await bot.handleUpdate(
        reactionUpdate(2 + index, [], [emojiReaction("👎")], {
          actorId: 20 + index,
          messageId: 300,
        }),
      );
    }

    expect(repository.messages.size).toBe(1);
    expect(repository.ledger.size).toBe(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
    expect(telegramMethodRequests("deleteMessage")[0]?.body).toMatchObject({
      chat_id: -1001,
      message_id: 300,
    });
    expect(telegramMethodRequests("banChatMember")).toHaveLength(0);
  });

  test("does not ban an author after six active negative reactions above low-vibe threshold", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", { ANNOUNCE_REACTIONS: "true" }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(questionMessageUpdate({ updateId: 1, messageId: 100 }));
    await bot.handleUpdate(questionMessageUpdate({ updateId: 2, messageId: 101 }));

    for (let index = 0; index < 3; index += 1) {
      await bot.handleUpdate(
        reactionUpdate(3 + index, [], [emojiReaction("💩")], {
          actorId: 20 + index,
          messageId: 100,
        }),
      );
      await bot.handleUpdate(
        reactionUpdate(6 + index, [], [emojiReaction("💩")], {
          actorId: 30 + index,
          messageId: 101,
        }),
      );
    }

    expect(await repository.getVibeScore("-1001", "10")).toBe(-6);
    expect(telegramMethodRequests("banChatMember")).toHaveLength(0);
  });

  test("does not delete or ban protected users", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", {
        ANNOUNCE_REACTIONS: "true",
        OWNER_USER_IDS: "10,20,30",
      }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(questionMessageUpdate());
    for (let index = 0; index < 10; index += 1) {
      await bot.handleUpdate(
        reactionUpdate(3 + index, [], [emojiReaction("💩")], {
          actorId: 20 + index,
        }),
      );
    }

    expect(await repository.getVibeScore("-1001", "10")).toBe(-10);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("banChatMember")).toHaveLength(0);
  });

  test("ignores self negative reactions", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", { ANNOUNCE_REACTIONS: "true" }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(reactionUpdate(3, [], [emojiReaction("💩")], { actorId: 10 }));

    expect(await repository.getVibeScore("-1001", "10")).toBe(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("banChatMember")).toHaveLength(0);
  });

  test("deletes channel-authored messages after three reactions without vibe", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", { ANNOUNCE_REACTIONS: "true" }),
      {
        repository,
        apiFetch: fetchMock.fetch,
        profanityWords: ["badword"],
      },
    );

    await bot.handleUpdate(senderChatMessageUpdate({ text: "badword" }));
    for (let index = 0; index < 3; index += 1) {
      await bot.handleUpdate(
        reactionUpdate(3 + index, [], [emojiReaction("👎")], {
          actorId: 20 + index,
          messageId: 200,
        }),
      );
    }

    expect(repository.ledger.size).toBe(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("banChatMember")).toHaveLength(0);
  });

  test.each([
    ["main channel automatic forward", linkedChannelAutomaticForwardUpdate(), 127],
    [
      "anonymous group admin",
      anonymousOwnerLinkMessageUpdate({ text: "пост админа", links: [] }),
      126,
    ],
  ] as const)("keeps %s posts after negative reactions", async (_, postUpdate, messageId) => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(postUpdate);
    for (let index = 0; index < 5; index += 1) {
      await bot.handleUpdate(
        reactionUpdate(30 + index, [], [emojiReaction("💩")], {
          actorId: 20 + index,
          messageId,
        }),
      );
    }
    await bot.handleUpdate(
      reactionCountUpdate(
        40,
        [{ type: { type: "emoji", emoji: "👎" }, total_count: 5 }],
        { messageId },
      ),
    );

    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
  });

  test("applies aggregate negative reaction counts to delete and low-vibe ban", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", { ANNOUNCE_REACTIONS: "true" }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(
      reactionCountUpdate(3, [
        { type: { type: "emoji", emoji: "👎" }, total_count: 10 },
      ]),
    );

    expect(await repository.getVibeScore("-1001", "10")).toBe(-10);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text:
        "Кирилл, минус 10 вайба (-10 вайба). у вас уже -10 вайба, при -10 я запрограммирована кикать из чата 🥊",
      disable_notification: true,
      ephemeral_message_parameters: { receiver_user_id: 10 },
      reply_parameters: { message_id: 100 },
    });
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("banChatMember")).toHaveLength(1);
    expect(telegramMethodRequests("banChatMember")[0]?.body).toEqual({
      chat_id: -1001,
      user_id: 10,
      revoke_messages: true,
    });
  });

  test.each(["individual", "aggregate"] as const)(
    "bans with message cleanup at or below minus ten from %s reactions",
    async (source) => {
      const repository = new InMemoryCommunityBotRepository();
      const bot = createCommunityBot(createTestEnv(), {
        repository,
        apiFetch: fetchMock.fetch,
      });
      await bot.handleUpdate(questionMessageUpdate());
      // Start above the ban threshold, with the remaining decrease applied
      // by a real reaction update through the bot's handler.
      await repository.addVibeLedgerEntry({
        idempotencyKey: "initial-vibe",
        chatId: "-1001",
        recipientUserId: "10",
        actorUserId: "20",
        delta: -8,
        source: "message_reaction",
        reason: "earlier reactions on other messages",
        sourceMessageId: null,
        targetMessageId: 99,
      });
      await bot.handleUpdate(source === "individual"
        ? reactionUpdate(3, [], [emojiReaction("👎")], { actorId: 20 })
        : reactionCountUpdate(3, [
            { type: { type: "emoji", emoji: "👎" }, total_count: 1 },
          ]));
      expect(await repository.getVibeScore("-1001", "10")).toBe(-9);
      expect(telegramMethodRequests("banChatMember")).toHaveLength(0);

      const thresholdUpdate = source === "individual"
        ? reactionUpdate(4, [], [emojiReaction("💩")], { actorId: 21 })
        : reactionCountUpdate(4, [
            { type: { type: "emoji", emoji: "👎" }, total_count: 3 },
          ]);
      await bot.handleUpdate(thresholdUpdate);
      await bot.handleUpdate(thresholdUpdate);
      expect(await repository.getVibeScore("-1001", "10"))
        .toBe(source === "individual" ? -10 : -11);
      expect(telegramMethodRequests("banChatMember")).toHaveLength(1);
      expect(telegramMethodRequests("banChatMember")[0]?.body).toEqual({
        chat_id: -1001,
        user_id: 10,
        revoke_messages: true,
      });
    },
  );

  test("keeps harmless messages that do not contain standalone profanity", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(
      questionMessageUpdate({
        updateId: 1,
        messageId: 100,
        author: user(10, "Кирилл", "kirill"),
        text: "белка",
      }),
    );

    expect(await repository.getVibeScore("-1001", "10")).toBe(0);
    expect(repository.messages.size).toBe(1);
    expect(repository.ledger.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(0);
    expect(telegramMethodRequests("sendMessage")).toHaveLength(0);
  });

  test("deletes and subtracts vibe for configured profanity words", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const queueMock = createQueueMock<VibeNotificationDeleteJob>();
    const bot = createCommunityBot(
      createTestEnv("-1001", {
        VIBE_NOTIFICATION_DELETE_QUEUE: queueMock.queue,
      }),
      {
        repository,
        apiFetch: fetchMock.fetch,
        profanityWords: ["badword"],
      },
    );

    await bot.handleUpdate(
      questionMessageUpdate({
        updateId: 1,
        messageId: 100,
        author: user(10, "Кирилл", "kirill"),
        text: "это badword",
      }),
    );

    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
    expect(repository.messages.size).toBe(0);
    expect(repository.ledger.get("profanity:1")).toMatchObject({
      recipientUserId: "10",
      actorUserId: "10",
      delta: -1,
      source: "profanity",
      sourceMessageId: 100,
      targetMessageId: 100,
    });
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("deleteMessage")[0]?.body).toMatchObject({
      chat_id: -1001,
      message_id: 100,
    });
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      chat_id: -1001,
      text: "@kirill, минус 1 вайб (-1 вайба): сквернословие запрещено 🐿️",
      disable_notification: true,
      ephemeral_message_parameters: { receiver_user_id: 10 },
    });
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).not.toHaveProperty("reply_parameters");
    expect(queueMock.messages).toEqual([]);
  });

  test("deletes an edited message with configured profanity words", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
      profanityWords: ["badword"],
    });

    await bot.handleUpdate(
      editedProfanityMessageUpdate({ text: "добавил badword" }),
    );

    expect(await repository.getVibeScore("-1001", "10")).toBe(-1);
    expect(repository.messages.size).toBe(0);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
    expect(telegramMethodRequests("deleteMessage")[0]?.body).toMatchObject({
      chat_id: -1001,
      message_id: 125,
    });
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text: "Кирилл, минус 1 вайб (-1 вайба): сквернословие запрещено 🐿️",
    });
  });

  test("warns at minus five vibe from negative reactions", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", { ANNOUNCE_REACTIONS: "true" }),
      {
        repository,
        apiFetch: fetchMock.fetch,
      },
    );

    await bot.handleUpdate(questionMessageUpdate());
    for (let index = 0; index < 5; index += 1) {
      await bot.handleUpdate(
        reactionUpdate(3 + index, [], [emojiReaction("👎")], {
          actorId: 20 + index,
        }),
      );
    }

    expect(await repository.getVibeScore("-1001", "10")).toBe(-5);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text:
        "Кирилл, минус 1 вайб (-5 вайба). у вас уже -5 вайба, при -10 я запрограммирована кикать из чата 🥊",
    });
  });

  test("warns at minus five vibe from profanity", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
      profanityWords: ["badword"],
    });

    for (let index = 0; index < 5; index += 1) {
      await bot.handleUpdate(
        questionMessageUpdate({
          updateId: index + 1,
          messageId: 100 + index,
          text: `badword ${index}`,
        }),
      );
    }

    expect(await repository.getVibeScore("-1001", "10")).toBe(-5);
    expect(telegramMethodRequests("sendMessage").at(-1)?.body).toMatchObject({
      text:
        "Кирилл, минус 1 вайб (-5 вайба): сквернословие запрещено 🐿️ у вас уже -5 вайба, при -10 я запрограммирована кикать из чата 🥊",
    });
  });

  test("permanently bans an author at minus ten vibe from profanity", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
      profanityWords: ["badword"],
    });

    for (let index = 0; index < 10; index += 1) {
      await bot.handleUpdate(
        questionMessageUpdate({
          updateId: index + 1,
          messageId: 100 + index,
          text: `badword ${index}`,
        }),
      );
    }

    expect(await repository.getVibeScore("-1001", "10")).toBe(-10);
    expect(telegramMethodRequests("banChatMember")).toHaveLength(1);
    expect(telegramMethodRequests("banChatMember")[0]?.body).toEqual({
      chat_id: -1001,
      user_id: 10,
      revoke_messages: true,
    });
  });

  test("retries a transient low-vibe ban failure", async () => {
    const repository = new InMemoryCommunityBotRepository();
    let banAttempts = 0;
    const apiFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/banChatMember")) {
        banAttempts += 1;
        if (banAttempts === 1) {
          return Response.json({
            ok: false,
            error_code: 500,
            description: "temporary ban failure",
          });
        }
      }

      return fetchMock.fetch(input, init);
    }) as typeof fetch;
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch,
      profanityWords: ["badword"],
    });

    for (let index = 0; index < 9; index += 1) {
      await bot.handleUpdate(
        questionMessageUpdate({
          updateId: index + 1,
          messageId: 100 + index,
          text: `badword ${index}`,
        }),
      );
    }

    expect(await repository.getVibeScore("-1001", "10")).toBe(-9);
    expect(banAttempts).toBe(0);

    const thresholdUpdate = questionMessageUpdate({
      updateId: 10,
      messageId: 109,
      text: "badword 9",
    });
    await expect(bot.handleUpdate(thresholdUpdate)).rejects.toThrow(
      "temporary ban failure",
    );
    expect(repository.processedUpdates.has(thresholdUpdate.update_id)).toBe(false);

    await bot.handleUpdate(thresholdUpdate);

    expect(await repository.getVibeScore("-1001", "10")).toBe(-10);
    await bot.handleUpdate(thresholdUpdate);
    expect(banAttempts).toBe(2);
    expect(telegramMethodRequests("banChatMember")[0]?.body).toEqual({
      chat_id: -1001,
      user_id: 10,
      revoke_messages: true,
    });
    expect(repository.processedUpdates.has(thresholdUpdate.update_id)).toBe(true);
  });

  test.each([
    { status: "administrator", isMember: true, shouldBan: false },
    { status: "creator", isMember: true, shouldBan: false },
    { status: "member", isMember: true, shouldBan: true },
    { status: "restricted", isMember: true, shouldBan: true },
    { status: "restricted", isMember: false, shouldBan: false },
    { status: "left", isMember: false, shouldBan: false },
    { status: "kicked", isMember: false, shouldBan: false },
  ])("checks the current role before a low-vibe ban: %j", async ({ status, isMember, shouldBan }) => {
    const repository = new InMemoryCommunityBotRepository();
    let roleChecks = 0;
    const apiFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/getChatMember")) {
        roleChecks += 1;
        expect(JSON.parse(String(init?.body))).toEqual({ chat_id: -1001, user_id: 10 });
        return Response.json({
          ok: true,
          result: { status, is_member: isMember, user: user(10, "Кирилл") },
        });
      }
      return fetchMock.fetch(input, init);
    }) as typeof fetch;
    const bot = createCommunityBot(createTestEnv(), { repository, apiFetch });
    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(reactionCountUpdate(3, [
      { type: { type: "emoji", emoji: "👎" }, total_count: 10 },
    ]));

    expect(roleChecks).toBe(1);
    expect(telegramMethodRequests("banChatMember")).toHaveLength(shouldBan ? 1 : 0);
    expect(await repository.getVibeScore("-1001", "10")).toBe(-10);
    expect(telegramMethodRequests("deleteMessage")).toHaveLength(1);
  });

  test.each(["reactions", "profanity"] as const)(
    "never bans haltmachina for %s even without an owner ID",
    async (source) => {
      const repository = new InMemoryCommunityBotRepository();
      const bot = createCommunityBot(createTestEnv(), {
        repository,
        apiFetch: fetchMock.fetch,
        profanityWords: ["badword"],
      });
      const author = user(10, "Админ", "HaltMachina");
      if (source === "reactions") {
        await bot.handleUpdate(questionMessageUpdate({ author }));
        await bot.handleUpdate(reactionCountUpdate(3, [
          { type: { type: "emoji", emoji: "💩" }, total_count: 10 },
        ]));
      } else {
        for (let index = 0; index < 10; index += 1) {
          await bot.handleUpdate(questionMessageUpdate({
            updateId: index + 1,
            messageId: 100 + index,
            text: "badword",
            author,
          }));
        }
      }
      expect(await repository.getVibeScore("-1001", "10")).toBe(-10);
      expect(telegramMethodRequests("banChatMember")).toHaveLength(0);
      expect(telegramMethodRequests("getChatMember")).toHaveLength(0);
    },
  );

  test.each(["creator", "member"] as const)(
    "retries a failed role lookup and protects the current %s or haltmachina",
    async (status) => {
      const repository = new InMemoryCommunityBotRepository();
      let roleChecks = 0;
      const apiFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/getChatMember")) {
          roleChecks += 1;
          return roleChecks === 1
            ? Response.json({ ok: false, error_code: 500, description: "role lookup failed" })
            : Response.json({
                ok: true,
                result: {
                  status,
                  user: user(10, "Автор", status === "member" ? "haltmachina" : "author"),
                },
              });
        }
        return fetchMock.fetch(input, init);
      }) as typeof fetch;
      const bot = createCommunityBot(createTestEnv(), { repository, apiFetch });
      await bot.handleUpdate(questionMessageUpdate());
      const update = reactionCountUpdate(3, [
        { type: { type: "emoji", emoji: "👎" }, total_count: 10 },
      ]);
      await expect(bot.handleUpdate(update)).rejects.toThrow("role lookup failed");
      expect(telegramMethodRequests("banChatMember")).toHaveLength(0);
      expect(repository.processedUpdates.has(update.update_id)).toBe(false);
      await bot.handleUpdate(update);
      expect(roleChecks).toBe(2);
      expect(telegramMethodRequests("banChatMember")).toHaveLength(0);
      expect(repository.processedUpdates.has(update.update_id)).toBe(true);
      expect(await repository.getVibeScore("-1001", "10")).toBe(-10);
    },
  );

  test("does not ban protected users for profanity", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(
      createTestEnv("-1001", { OWNER_USER_IDS: "10,20,30" }),
      {
        repository,
        apiFetch: fetchMock.fetch,
        profanityWords: ["badword"],
      },
    );

    for (let index = 0; index < 10; index += 1) {
      await bot.handleUpdate(
        questionMessageUpdate({
          updateId: index + 1,
          messageId: 100 + index,
          text: `badword ${index}`,
        }),
      );
    }

    expect(await repository.getVibeScore("-1001", "10")).toBe(-10);
    expect(telegramMethodRequests("banChatMember")).toHaveLength(0);
  });

  test("retries overlapping reaction updates for the same actor and message", async () => {
    const repository = new PausingReactionStateRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });
    const addReaction = reactionUpdate(3, [], [{ type: "emoji", emoji: "👍" }]);
    const removeReaction = reactionUpdate(4, [{ type: "emoji", emoji: "👍" }], []);

    await bot.handleUpdate(questionMessageUpdate());

    const addPromise = bot.handleUpdate(addReaction);
    await repository.waitForPausedStateWrite();

    await expect(bot.handleUpdate(removeReaction)).rejects.toThrow(
      "Reaction award processing is already reserved",
    );
    expect(repository.processedUpdates.has(removeReaction.update_id)).toBe(false);

    repository.resumeStateWrite();
    await addPromise;
    expect(await repository.getVibeScore("-1001", "10")).toBe(1);

    await bot.handleUpdate(removeReaction);

    expect(await repository.getVibeScore("-1001", "10")).toBe(0);
  });

  test("does not subtract reaction vibe when the positive award was never recorded", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(reactionUpdate(3, [{ type: "emoji", emoji: "👍" }], []));

    expect(await repository.getVibeScore("-1001", "10")).toBe(0);
    expect(repository.ledger.size).toBe(0);
  });

  test("repairs reaction award state when retry follows a partial state failure", async () => {
    const repository = new FailingReactionStateOnceRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });
    const addReaction = reactionUpdate(3, [], [{ type: "emoji", emoji: "👍" }]);

    await bot.handleUpdate(questionMessageUpdate());
    await expect(bot.handleUpdate(addReaction)).rejects.toThrow("temporary D1 failure");
    expect(await repository.getVibeScore("-1001", "10")).toBe(1);
    expect(
      (await repository.getReactionVibeState("-1001", 100, "20")).positiveReactionCount,
    ).toBe(0);

    await bot.handleUpdate(addReaction);
    await bot.handleUpdate(reactionUpdate(4, [{ type: "emoji", emoji: "👍" }], []));

    expect(await repository.getVibeScore("-1001", "10")).toBe(0);
  });

  test("deduplicates repeated updates", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });
    const update = thanksReplyUpdate();

    await bot.handleUpdate(update);
    await bot.handleUpdate(update);

    expect(repository.ledger.size).toBe(1);
  });

  test("deduplicates concurrent deliveries before visible side effects", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });
    const update = chatMemberUpdate();

    const deliveries = await Promise.allSettled([
      bot.handleUpdate(update),
      bot.handleUpdate(update),
    ]);

    expect(deliveries.filter((delivery) => delivery.status === "fulfilled")).toHaveLength(1);
    expect(deliveries.filter((delivery) => delivery.status === "rejected")).toHaveLength(1);
    expect(fetchMock.requests).toHaveLength(1);
    expect(repository.processedUpdates.has(update.update_id)).toBe(true);

    await bot.handleUpdate(update);

    expect(fetchMock.requests).toHaveLength(1);
  });

  test("does not acknowledge an overlapping duplicate when the first delivery can fail", async () => {
    const repository = new PausingThenFailingChatRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });
    const update = chatMemberUpdate();

    const firstDelivery = bot.handleUpdate(update);
    await repository.waitForPausedChatWrite();

    await expect(bot.handleUpdate(update)).rejects.toThrow(
      "Update processing is already reserved",
    );
    expect(repository.processedUpdates.has(update.update_id)).toBe(false);

    repository.resumeChatWrite();
    await expect(firstDelivery).rejects.toThrow("temporary D1 failure");
    expect(repository.processedUpdates.has(update.update_id)).toBe(false);

    await bot.handleUpdate(update);

    expect(repository.processedUpdates.has(update.update_id)).toBe(true);
    expect(fetchMock.requests).toHaveLength(1);
  });

  test("does not mark failed updates as processed so Telegram retries can recover", async () => {
    const repository = new FailingStoreOnceRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });
    const update = questionMessageUpdate();

    await expect(bot.handleUpdate(update)).rejects.toThrow("temporary D1 failure");
    expect(repository.processedUpdates.has(update.update_id)).toBe(false);
    expect(repository.processingUpdates.has(update.update_id)).toBe(false);
    expect(repository.messages.size).toBe(0);

    await bot.handleUpdate(update);

    expect(repository.processedUpdates.has(update.update_id)).toBe(true);
    expect(repository.messages.size).toBe(1);
  });

  test("ignores non-allowed chats except /chatid", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv("-1002"), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(chatIdCommandUpdate());

    expect(repository.messages.size).toBe(0);
    expect(fetchMock.requests).toHaveLength(1);
    expect(fetchMock.requests[0]?.body).toMatchObject({
      text: "chat id: -1001",
    });
  });

  test("shows vibe score and top", async () => {
    const repository = new InMemoryCommunityBotRepository();
    const bot = createCommunityBot(createTestEnv(), {
      repository,
      apiFetch: fetchMock.fetch,
    });

    await bot.handleUpdate(questionMessageUpdate());
    await bot.handleUpdate(thanksReplyUpdate());
    await bot.handleUpdate(vibeCommandUpdate());
    await bot.handleUpdate(vibeTopCommandUpdate());

    expect(fetchMock.requests.at(-2)?.body).toMatchObject({
      text: "Дима, у вас 0 вайба.",
    });
    expect(fetchMock.requests.at(-1)?.body).toMatchObject({
      text: expect.stringContaining("1. Кирилл — 1 вайба"),
    });
  });
});

function chatMemberUpdate(): Update {
  return {
    update_id: 1,
    chat_member: {
      chat: chat(),
      from: user(1, "Админ"),
      date: 1,
      old_chat_member: {
        status: "left",
        user: user(10, "Кирилл"),
      },
      new_chat_member: {
        status: "member",
        user: user(10, "Кирилл"),
      },
    },
  } as Update;
}

function questionMessageUpdate(
  options: {
    updateId?: number;
    messageId?: number;
    author?: ReturnType<typeof user>;
    text?: string;
  } = {},
): Update {
  const messageId = options.messageId ?? 100;
  return {
    update_id: options.updateId ?? 1,
    message: {
      message_id: messageId,
      date: 1,
      chat: chat(),
      from: options.author ?? user(10, "Кирилл"),
      text: options.text ?? "Как лучше задеплоить воркер?",
    },
  } as Update;
}

function editedQuestionMessageUpdate(options: {
  updateId: number;
  messageId: number;
  author: ReturnType<typeof user>;
}): Update {
  return {
    update_id: options.updateId,
    edited_message: {
      message_id: options.messageId,
      date: 1,
      edit_date: options.updateId,
      chat: chat(),
      from: options.author,
      text: "отредактированный пост",
    },
  } as Update;
}

function senderChatMessageUpdate(options: { text?: string } = {}): Update {
  return {
    update_id: 2,
    message: {
      message_id: 200,
      date: 1,
      chat: chat(),
      sender_chat: { id: -1003, type: "channel", title: "Сухарев / ЙЙ" },
      text: options.text ?? "пост канала",
    },
  } as Update;
}

function botMessageUpdate(
  options: {
    updateId?: number;
    messageId?: number;
    text?: string;
    buttonUrl?: string;
  } = {},
): Update {
  return {
    update_id: options.updateId ?? 1,
    message: {
      message_id: options.messageId ?? 300,
      date: 1,
      chat: chat(),
      from: {
        id: 9001,
        is_bot: true,
        first_name: "Promo",
        username: "promo_bot",
      },
      text: options.text ?? "пост бота",
      ...(options.buttonUrl
        ? {
            reply_markup: {
              inline_keyboard: [
                [{ text: "Открыть", url: options.buttonUrl }],
              ],
            },
          }
        : {}),
    },
  } as Update;
}

function channelPostUpdate(options: {
  edited?: boolean;
  updateId: number;
  messageId: number;
  text: string;
  link: string;
}): Update {
  const channel = {
    id: -1001,
    type: "channel" as const,
    title: "Students Channel",
    username: "students_channel",
  };
  const message = {
    message_id: options.messageId,
    date: options.updateId,
    ...(options.edited ? { edit_date: options.updateId } : {}),
    chat: channel,
    sender_chat: channel,
    text: options.text,
    entities: urlEntities(options.text, [options.link]),
  };

  return options.edited
    ? ({ update_id: options.updateId, edited_channel_post: message } as Update)
    : ({ update_id: options.updateId, channel_post: message } as Update);
}

function anonymousOwnerLinkMessageUpdate(options: {
  updateId?: number;
  messageId?: number;
  text: string;
  links: readonly string[];
}): Update {
  return {
    update_id: options.updateId ?? 26,
    message: {
      message_id: options.messageId ?? 126,
      date: 26,
      chat: chat(),
      from: {
        id: 1087968824,
        is_bot: true,
        first_name: "Group",
        username: "GroupAnonymousBot",
      },
      sender_chat: chat(),
      text: options.text,
      entities: urlEntities(options.text, options.links),
    },
  } as Update;
}

function linkMessageUpdate(options: {
  updateId?: number;
  messageId?: number;
  author?: ReturnType<typeof user>;
  text: string;
  links: readonly string[];
}): Update {
  return {
    update_id: options.updateId ?? 20,
    message: {
      message_id: options.messageId ?? 120,
      date: 20,
      chat: chat(),
      from: options.author ?? user(10, "Кирилл"),
      text: options.text,
      entities: urlEntities(options.text, options.links),
    },
  } as Update;
}

function hiddenLinkMessageUpdate(options: {
  updateId?: number;
  messageId?: number;
  text: string;
  url: string;
}): Update {
  return {
    update_id: options.updateId ?? 21,
    message: {
      message_id: options.messageId ?? 121,
      date: 21,
      chat: chat(),
      from: user(10, "Кирилл"),
      text: options.text,
      entities: [
        {
          type: "text_link",
          offset: 0,
          length: options.text.length,
          url: options.url,
        },
      ],
    },
  } as Update;
}

function forwardedGithubPostUpdate(): Update {
  const sourceTitle = "Сухарев / ЙЙ";
  const linkText = "шаблонный репозиторий";
  const text = `${sourceTitle}\nдобавил нам в ${linkText} оплату через Гугл Плей`;

  return {
    update_id: 23,
    message: {
      message_id: 123,
      date: 23,
      chat: chat(),
      from: user(10, "Кирилл"),
      forward_origin: {
        type: "channel",
        date: 22,
        chat: {
          id: -10012345,
          type: "channel",
          title: sourceTitle,
          username: "sukharev_ii",
        },
        message_id: 12345,
      },
      text,
      entities: [
        {
          type: "text_link",
          offset: text.indexOf(sourceTitle),
          length: sourceTitle.length,
          url: "https://t.me/sukharev_ii?id=12345",
        },
        {
          type: "text_link",
          offset: text.indexOf(linkText),
          length: linkText.length,
          url: "https://github.com/di-sukharev/vibe/tree/mobile",
        },
      ],
    },
  } as Update;
}

function linkedChannelAutomaticForwardUpdate(
  options: {
    buttonUrl?: string;
    channelUsername?: string;
    externalLink?: string;
  } = {},
): Update {
  const sourceTitle = "Сухарев / ЙЙ";
  const text = [sourceTitle, "новый пост в канале", options.externalLink]
    .filter(Boolean)
    .join("\n");
  const channelUsername = options.channelUsername ?? "sukharev_ii";

  return {
    update_id: 27,
    message: {
      message_id: 127,
      date: 27,
      chat: chat(),
      from: {
        id: 777000,
        is_bot: false,
        first_name: "Telegram",
      },
      sender_chat: {
        id: -10012345,
        type: "channel",
        title: sourceTitle,
        username: channelUsername,
      },
      is_automatic_forward: true,
      text,
      entities: [
        {
          type: "text_link",
          offset: text.indexOf(sourceTitle),
          length: sourceTitle.length,
          url: `https://t.me/${channelUsername}/12345`,
        },
        ...(options.externalLink
          ? urlEntities(text, [options.externalLink])
          : []),
      ],
      reply_markup: options.buttonUrl
        ? {
            inline_keyboard: [[{ text: "Открыть", url: options.buttonUrl }]],
          }
        : undefined,
    },
  } as Update;
}

function captionLinkMessageUpdate(options: {
  updateId?: number;
  messageId?: number;
  caption: string;
  links: readonly string[];
}): Update {
  return {
    update_id: options.updateId ?? 22,
    message: {
      message_id: options.messageId ?? 122,
      date: 22,
      chat: chat(),
      from: user(10, "Кирилл"),
      photo: [
        {
          file_id: "photo",
          file_unique_id: "photo-unique",
          width: 1,
          height: 1,
        },
      ],
      caption: options.caption,
      caption_entities: urlEntities(options.caption, options.links),
    },
  } as Update;
}

function editedLinkMessageUpdate(options: {
  updateId?: number;
  messageId?: number;
  text: string;
  links: readonly string[];
}): Update {
  return {
    update_id: options.updateId ?? 24,
    edited_message: {
      message_id: options.messageId ?? 124,
      date: 23,
      edit_date: 24,
      chat: chat(),
      from: user(10, "Кирилл"),
      text: options.text,
      entities: urlEntities(options.text, options.links),
    },
  } as Update;
}

function editedProfanityMessageUpdate(options: {
  updateId?: number;
  messageId?: number;
  author?: ReturnType<typeof user>;
  text: string;
}): Update {
  return {
    update_id: options.updateId ?? 25,
    edited_message: {
      message_id: options.messageId ?? 125,
      date: 24,
      edit_date: 25,
      chat: chat(),
      from: options.author ?? user(10, "Кирилл"),
      text: options.text,
    },
  } as Update;
}

function urlEntities(text: string, links: readonly string[]) {
  let searchFrom = 0;
  return links.map((link) => {
    const offset = text.indexOf(link, searchFrom);
    if (offset === -1) {
      throw new Error(`Fixture text does not contain link: ${link}`);
    }

    searchFrom = offset + link.length;
    return {
      type: "url" as const,
      offset,
      length: link.length,
    };
  });
}

function thanksReplyUpdate(): Update {
  return {
    update_id: 2,
    message: {
      message_id: 101,
      date: 2,
      chat: chat(),
      from: user(20, "Дима"),
      text: "спасибо!",
      reply_to_message: {
        message_id: 100,
        date: 1,
        chat: chat(),
        from: user(10, "Кирилл"),
        text: "Как лучше задеплоить воркер?",
      },
    },
  } as Update;
}

function reactionUpdate(
  updateId: number,
  oldReaction: NonNullable<Update["message_reaction"]>["old_reaction"],
  newReaction: NonNullable<Update["message_reaction"]>["new_reaction"],
  options: {
    actorId?: number;
    date?: number;
    messageId?: number;
  } = {},
): Update {
  return {
    update_id: updateId,
    message_reaction: {
      chat: chat(),
      message_id: options.messageId ?? 100,
      date: options.date ?? updateId,
      user: user(options.actorId ?? 20, "Дима"),
      old_reaction: oldReaction,
      new_reaction: newReaction,
    },
  } as Update;
}

function actorChatReactionUpdate(
  updateId: number,
  oldReaction: NonNullable<Update["message_reaction"]>["old_reaction"],
  newReaction: NonNullable<Update["message_reaction"]>["new_reaction"],
): Update {
  return {
    update_id: updateId,
    message_reaction: {
      chat: chat(),
      message_id: 100,
      date: updateId,
      actor_chat: { id: -1002, type: "supergroup", title: "Сухарев / ЙЙ" },
      old_reaction: oldReaction,
      new_reaction: newReaction,
    },
  } as Update;
}

function reactionCountUpdate(
  updateId: number,
  reactions: NonNullable<Update["message_reaction_count"]>["reactions"],
  options: {
    messageId?: number;
  } = {},
): Update {
  return {
    update_id: updateId,
    message_reaction_count: {
      chat: chat(),
      message_id: options.messageId ?? 100,
      date: updateId,
      reactions,
    },
  } as Update;
}

function chatIdCommandUpdate(): Update {
  return {
    update_id: 10,
    message: {
      message_id: 110,
      date: 10,
      chat: chat(),
      from: user(20, "Дима"),
      text: "/chatid",
      entities: [{ type: "bot_command", offset: 0, length: 7 }],
    },
  } as Update;
}

function rulesCommandUpdate(): Update {
  return {
    update_id: 13,
    message: {
      message_id: 113,
      date: 13,
      chat: chat(),
      from: user(20, "Дима"),
      text: "/rules",
      entities: [{ type: "bot_command", offset: 0, length: 6 }],
    },
  } as Update;
}

function vibeCommandUpdate(): Update {
  return {
    update_id: 11,
    message: {
      message_id: 111,
      date: 11,
      chat: chat(),
      from: user(20, "Дима"),
      text: "/vibe",
      entities: [{ type: "bot_command", offset: 0, length: 5 }],
    },
  } as Update;
}

function vibeTopCommandUpdate(): Update {
  return {
    update_id: 12,
    message: {
      message_id: 112,
      date: 12,
      chat: chat(),
      from: user(20, "Дима"),
      text: "/vibe_top",
      entities: [{ type: "bot_command", offset: 0, length: 9 }],
    },
  } as Update;
}

function chat() {
  return {
    id: -1001,
    type: "supergroup",
    title: "Students",
  };
}

function user(id: number, firstName: string, username?: string) {
  return {
    id,
    is_bot: false,
    first_name: firstName,
    username,
  };
}

function emojiReaction(emoji: ReactionTypeEmoji["emoji"]): ReactionTypeEmoji {
  return { type: "emoji" as const, emoji };
}

function telegramMethodRequests(method: string) {
  return fetchMock.requests.filter((request) => request.url.endsWith(`/${method}`));
}

class FailingStoreOnceRepository extends InMemoryCommunityBotRepository {
  private shouldFail = true;

  override async storeMessage(
    message: Parameters<InMemoryCommunityBotRepository["storeMessage"]>[0],
  ): Promise<void> {
    if (this.shouldFail) {
      this.shouldFail = false;
      throw new Error("temporary D1 failure");
    }

    await super.storeMessage(message);
  }
}

class FailingReactionStateOnceRepository extends InMemoryCommunityBotRepository {
  private shouldFail = true;

  override async setReactionVibeState(
    input: Parameters<InMemoryCommunityBotRepository["setReactionVibeState"]>[0],
  ): Promise<void> {
    if (this.shouldFail) {
      this.shouldFail = false;
      throw new Error("temporary D1 failure");
    }

    await super.setReactionVibeState(input);
  }
}

class PausingReactionStateRepository extends InMemoryCommunityBotRepository {
  private shouldPause = true;
  private readonly stateWriteStarted = createDeferred<void>();
  private readonly stateWriteResume = createDeferred<void>();

  waitForPausedStateWrite(): Promise<void> {
    return this.stateWriteStarted.promise;
  }

  resumeStateWrite(): void {
    this.stateWriteResume.resolve();
  }

  override async setReactionVibeState(
    input: Parameters<InMemoryCommunityBotRepository["setReactionVibeState"]>[0],
  ): Promise<void> {
    if (this.shouldPause) {
      this.shouldPause = false;
      this.stateWriteStarted.resolve();
      await this.stateWriteResume.promise;
    }

    await super.setReactionVibeState(input);
  }
}

class PausingThenFailingChatRepository extends InMemoryCommunityBotRepository {
  private shouldPauseAndFail = true;
  private readonly chatWriteStarted = createDeferred<void>();
  private readonly chatWriteResume = createDeferred<void>();

  waitForPausedChatWrite(): Promise<void> {
    return this.chatWriteStarted.promise;
  }

  resumeChatWrite(): void {
    this.chatWriteResume.resolve();
  }

  override async upsertChat(
    chat: Parameters<InMemoryCommunityBotRepository["upsertChat"]>[0],
  ): Promise<void> {
    if (this.shouldPauseAndFail) {
      this.shouldPauseAndFail = false;
      this.chatWriteStarted.resolve();
      await this.chatWriteResume.promise;
      throw new Error("temporary D1 failure");
    }

    await super.upsertChat(chat);
  }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });

  return { promise, resolve };
}
