import * as lark from '@larksuiteoapi/node-sdk';
import type { Readable } from 'node:stream';

import {
  sendFeishuMessage,
  type MessageSendResponse,
  type OutboundTarget,
} from './outbound-message.js';
import { uploadImage, uploadFile } from './uploads.js';
import {
  assertMessageContentFits,
  cardContents,
  type FeishuTextMessageType,
} from './message-content.js';
import {
  connectionErrorLogLine,
  reconnectedLogLine,
  reconnectingLogLine,
  startupTimeoutLogLine,
} from './connection.js';
import {
  createTransportDiagnostics,
  type TransportLogger,
} from './diagnostics.js';
import {
  normalizeMessageReadItem,
  threadRootOf,
  type FeishuMessageReader,
  type FeishuMessageReadRequest,
  type FeishuMessageReadResponse,
} from './message-read.js';
import {
  readDocComment,
  type FeishuDocCommentRequest,
  type FeishuDocCommentText,
} from './doc-comment.js';
import { createFeishuCotClient, type FeishuCotClient } from './cot.js';
import {
  createSelfIdentityCache,
  resolveAppOwner,
  type FeishuAppOwnerIdentity,
} from './identity.js';
export {
  FEISHU_APP_OWNER_TYPE_ENTERPRISE_MEMBER,
  type FeishuAppOwnerIdentity,
} from './identity.js';
export type {
  FeishuMessageReadItem,
  FeishuMessageReadRequest,
  FeishuMessageReadResponse,
  FeishuMessageReader,
} from './message-read.js';
export type {
  FeishuCommentAnchor,
  FeishuCommentSegment,
  FeishuDocCommentRequest,
  FeishuDocCommentText,
} from './doc-comment.js';

const WS_HANDSHAKE_TIMEOUT_MS = 15_000;
const WS_STARTUP_GRACE_MS = 30_000;

/** One sent message and where the platform placed it. */
export interface FeishuSentMessage {
  readonly messageId: string;
  readonly chatId: string;
  readonly threadId: string | undefined;
}

export interface FeishuSendResult {
  /** One entry per message part sent, in order. Empty if Feishu omitted ids. */
  readonly messages: readonly FeishuSentMessage[];
}

/** A failed send after earlier platform receipts; the original error is cause. */
export class FeishuPartialSendError extends Error {
  constructor(
    readonly messages: readonly FeishuSentMessage[],
    cause: unknown,
  ) {
    super(
      `${cause instanceof Error ? cause.message : String(cause)}; already sent message_ids: ${messages.map((m) => m.messageId).join(', ')}`,
      { cause },
    );
  }
}

export interface FeishuSendOptions {
  messageType?: FeishuTextMessageType;
  cardWidth?: 'fill';
  signal?: AbortSignal;
}

/**
 * Build the landing place for one sent message from its create/reply
 * response, or `undefined` when the platform reported no `message_id`.
 *
 * `chat_id` is present on every `im/v1/messages` create/reply response
 * alongside `message_id`, so it is read directly rather than guarded.
 */
function sentMessageFrom(
  data: MessageSendResponse['data'],
): FeishuSentMessage | undefined {
  if (data === undefined) return undefined;
  const messageId = data.message_id;
  if (messageId === undefined || messageId === '') return undefined;
  return {
    messageId,
    chatId: data.chat_id as string,
    threadId: data.thread_id,
  };
}

/**
 * A chat's effective conversation format. `topic` means new conversations are
 * topics — a native topic group, or an ordinary group switched to thread
 * message format. `group` means plain chat message format. The raw platform
 * fields that establish this (`chat_mode`, `group_message_type`) never leave
 * this transport.
 */
export type FeishuChatMode = 'p2p' | 'group' | 'topic';

/**
 * The chat-get fields this transport reads. `group_message_type` is how an
 * ordinary group states its current message format: `thread` means topics,
 * anything else means plain chat.
 */
interface FeishuChatGetData {
  chat_mode?: string;
  group_message_type?: string;
  name?: string;
}

function feishuChatClient(client: lark.Client): {
  chat?:
    | { get?: (input: unknown) => Promise<{ data?: FeishuChatGetData }> }
    | undefined;
} {
  const root = client as unknown as {
    im?: {
      chat?: {
        get?: (input: unknown) => Promise<{ data?: FeishuChatGetData }>;
      };
    };
  };
  return { chat: root.im?.chat };
}

/**
 * The effective conversation format one chat-get response establishes.
 *
 * `chat_mode=group` is the mutable case: the same group answers `topic` while
 * it uses thread message format and `group` after it switches back, which is
 * why callers observe this per use instead of remembering it.
 */
function effectiveChatMode(
  data: FeishuChatGetData | undefined,
): FeishuChatMode | undefined {
  const mode = data?.chat_mode;
  if (mode === 'topic') return 'topic';
  if (mode === 'group') {
    return data?.group_message_type === 'thread' ? 'topic' : 'group';
  }
  return mode === 'p2p' ? 'p2p' : undefined;
}

type FeishuContactUserRequest = {
  path: { user_id: string };
  params: { user_id_type: 'open_id' };
};
type FeishuContactUserResponse = {
  code?: number;
  data?: { user?: { name?: string } };
};
type FeishuContactUserApi = {
  get(input: FeishuContactUserRequest): Promise<FeishuContactUserResponse>;
};

function contactUserApi(client: lark.Client): FeishuContactUserApi | undefined {
  return (
    client as unknown as {
      contact?: { v3?: { user?: FeishuContactUserApi } };
    }
  ).contact?.v3?.user;
}

async function fetchUserName(
  client: lark.Client,
  openId: string,
): Promise<string | undefined> {
  const user = contactUserApi(client);
  if (openId === '' || user === undefined) return undefined;
  const response = await user.get({
    path: { user_id: openId },
    params: { user_id_type: 'open_id' },
  });
  if (response.code !== undefined && response.code !== 0) return undefined;
  const name = response.data?.user?.name;
  return typeof name === 'string' && name !== '' ? name : undefined;
}

/**
 * What a metadata read actually established.
 *
 * A caller uses this read as a permission proof, and the three answers it used
 * to collapse into `null` are not one fact: a token Feishu reports in
 * `failed_list` proves this app cannot see the document, a type the metadata
 * API does not take proves only that, and a request that failed proves nothing
 * at all — so it is not an answer here, it is a rejected promise.
 */
export type FeishuDocMetaResult =
  | { readonly kind: 'visible' }
  | { readonly kind: 'invisible' }
  | { readonly kind: 'unsupported_type' };

/** The document a wiki node points at. */
export interface FeishuWikiNode {
  objToken: string;
  objType: string;
}

export type FeishuMessageResourceType = 'file' | 'image';

export interface FeishuMessageResourceRequest {
  messageId: string;
  fileKey: string;
  type: FeishuMessageResourceType;
}

export interface FeishuMessageResourceResponse {
  stream: Readable;
  headers: Record<string, unknown>;
}

export interface FeishuMessageResourceFetcher {
  fetchMessageResource(
    request: FeishuMessageResourceRequest,
  ): Promise<FeishuMessageResourceResponse>;
}

const META_DOC_TYPES = [
  'doc',
  'docx',
  'sheet',
  'bitable',
  'mindnote',
  'file',
  'wiki',
  'folder',
  'synced_block',
  'slides',
] as const;
type MetaDocType = (typeof META_DOC_TYPES)[number];

function asMetaDocType(fileType: string): MetaDocType | undefined {
  return (META_DOC_TYPES as readonly string[]).includes(fileType)
    ? (fileType as MetaDocType)
    : undefined;
}

export type RouteHandler = (raw: unknown) => Promise<unknown>;

export type InboundRoutes = Record<string, RouteHandler>;

export interface FeishuTransport {
  readonly appId: string;
  readonly selfId: string | undefined;
  readonly selfName: string | undefined;
  /**
   * Retry the bot's own identity while it is still unresolved.
   *
   * A healthy `start` resolves it before the socket opens, so this is a no-op
   * on the ordinary path. It exists for the start whose lookup failed: only a
   * successful lookup is cached, so identity stays unresolved and the next
   * caller decides when to ask again. Bounded end to end by the lookup's own
   * deadline, because the SDK's HTTP client has no timeout of its own.
   */
  ensureSelfIdentity(): Promise<void>;
  start(routes: InboundRoutes): Promise<void>;
  send(
    target: OutboundTarget,
    text: string,
    options?: FeishuSendOptions,
  ): Promise<FeishuSendResult>;
  uploadImage(bytes: Buffer): Promise<string>;
  uploadFile(input: { fileName: string; bytes: Buffer }): Promise<string>;
  sendFile(target: OutboundTarget, fileKey: string): Promise<FeishuSendResult>;
  sendCard(
    target: OutboundTarget,
    card: unknown,
    options?: FeishuSendOptions,
  ): Promise<FeishuSendResult>;
  /**
   * Optional capability for custom transports; callers must fail safe when absent.
   *
   * The result is the chat's effective conversation format, not its raw
   * `chat_mode`: `topic` covers both a native topic group (`chat_mode=topic`)
   * and an ordinary group currently using thread message format
   * (`chat_mode=group`, `group_message_type=thread`). A custom transport
   * reports effective format through this same capability.
   */
  getChatMode?(chatId: string): Promise<FeishuChatMode | undefined>;
  /** Optional best-effort lookup of a chat's current Feishu name. */
  resolveChatName?(chatId: string): Promise<string | undefined>;
  addReaction(messageId: string, emoji: string): Promise<string>;
  /** Optional reaction removal; custom transports that omit it degrade fail-open. */
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  /** Repaint an already-sent card in place, by message id. */
  editCard(messageId: string, card: unknown): Promise<void>;
  fetchDocMeta(
    fileToken: string,
    fileType: string,
  ): Promise<FeishuDocMetaResult>;
  /**
   * The text of the one comment a request names, or `null` when the thread
   * Feishu returns does not hold it. Every `null` means the same thing to a
   * caller — there is no text to show — so it is one value and not a
   * discriminated result.
   */
  fetchDocCommentText(
    request: FeishuDocCommentRequest,
  ): Promise<FeishuDocCommentText | null>;
  /**
   * The document a wiki node holds, or `null` when this app cannot see that
   * node. A wiki URL names the node, while every comment API — and the
   * comment event itself — names the object inside it.
   */
  resolveWikiNode(token: string): Promise<FeishuWikiNode | null>;
  fetchMessageResource(
    request: FeishuMessageResourceRequest,
  ): Promise<FeishuMessageResourceResponse>;
  readMessage?(
    request: FeishuMessageReadRequest,
  ): Promise<FeishuMessageReadResponse>;
  /**
   * The message a topic's replies hang under, asked of the platform by topic
   * id, or `undefined` when the topic lists no message. Optional like the
   * other reads: callers must fail safe when a custom transport lacks it.
   */
  readThreadRoot?(threadId: string): Promise<string | undefined>;
  /** Optional best-effort contact lookup for an accepted human sender. */
  resolveUserName?(openId: string): Promise<string | undefined>;
  /**
   * Optional COT (chain-of-thought) message operations. Absent on a custom or
   * older transport; callers must treat absence as "no COT surface" and keep
   * working without one.
   */
  readonly cot?: FeishuCotClient;
  resolveAppOwner(): Promise<FeishuAppOwnerIdentity>;
  close(): Promise<void>;
}

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
}

export interface FeishuTransportOptions {
  client?: lark.Client;
  logger?: TransportLogger | undefined;
}

/**
 * Suppresses the Lark SDK's own client/dispatcher/WebSocket logging (R39: no
 * SDK diagnostic log, redacted or not — see `diagnostics.ts`'s module doc).
 * Omitting `logger` entirely is not equivalent: the SDK falls back to its own
 * `defaultLogger`, which writes unredacted args straight to `console.log` /
 * `console.warn` — reopening the credential leak this seam existed to close
 * and, for `console.log`/`console.info`/`console.debug`, writing to stdout,
 * which an MCP stdio transport reserves for the JSON-RPC stream. One shared
 * no-op object silences all three SDK clients without either regression.
 */
const NOOP_SDK_LOGGER: lark.Logger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};

export function createFeishuTransport(
  creds: FeishuCredentials,
  options: FeishuTransportOptions = {},
): FeishuTransport & FeishuMessageReader {
  const diag = createTransportDiagnostics(options.logger);
  const client =
    options.client ??
    new lark.Client({
      appId: creds.appId,
      appSecret: creds.appSecret,
      logger: NOOP_SDK_LOGGER,
    });
  let wsClient: lark.WSClient | undefined;
  const selfIdentity = createSelfIdentityCache(client, diag);

  async function openInbound(routes: InboundRoutes): Promise<void> {
    // Resolved once here, before the socket opens, so a healthy start never
    // makes an inbound wait for identity. A start whose lookup failed leaves it
    // unresolved for a caller to retry through `ensureSelfIdentity` — see the
    // note on `createSelfIdentityCache`.
    await selfIdentity.ensureResolved();

    const dispatcher = new lark.EventDispatcher({
      logger: NOOP_SDK_LOGGER,
    }).register(routes);
    let markReady: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });

    const ws = new lark.WSClient({
      appId: creds.appId,
      appSecret: creds.appSecret,
      logger: NOOP_SDK_LOGGER,
      handshakeTimeoutMs: WS_HANDSHAKE_TIMEOUT_MS,
      autoReconnect: true,
      onReady: () => {
        diag.connection('Feishu WebSocket connection is ready');
        markReady();
      },
      onReconnecting: () => diag.connection(reconnectingLogLine()),
      onReconnected: () => diag.connection(reconnectedLogLine()),
      onError: (err) => diag.connection(connectionErrorLogLine(err), 'error'),
    });
    wsClient = ws;

    void ws.start({ eventDispatcher: dispatcher }).catch((err: unknown) => {
      diag.connection(connectionErrorLogLine(err), 'error');
    });
    const cameUp = await raceConnectionReady(ready);
    if (!cameUp) {
      const gaveUp = ws.getConnectionStatus().state === 'failed';
      diag.connection(
        startupTimeoutLogLine(WS_STARTUP_GRACE_MS, gaveUp),
        'error',
      );
      ws.close();
      throw new Error(
        `Feishu inbound WebSocket for app ${creds.appId} did not connect within ${WS_STARTUP_GRACE_MS}ms`,
      );
    }
  }

  return {
    get appId(): string {
      return creds.appId;
    },

    get selfId(): string | undefined {
      return selfIdentity.resolved?.openId;
    },

    get selfName(): string | undefined {
      return selfIdentity.resolved?.appName;
    },

    async ensureSelfIdentity(): Promise<void> {
      await selfIdentity.ensureResolved();
    },

    async start(routes: InboundRoutes): Promise<void> {
      await openInbound(routes);
    },

    async send(
      target: OutboundTarget,
      text: string,
      options?: FeishuSendOptions,
    ): Promise<FeishuSendResult> {
      const messages: FeishuSentMessage[] = [];
      const messageType = options?.messageType ?? 'interactive';
      try {
        for (const content of cardContents(
          text,
          messageType,
          options?.cardWidth,
        )) {
          const res = await sendFeishuMessage(
            client,
            target,
            content,
            messageType,
            options?.signal,
          );
          const sent = sentMessageFrom(res.data);
          if (sent !== undefined) messages.push(sent);
        }
      } catch (err) {
        if (messages.length === 0) throw err;
        throw new FeishuPartialSendError(messages, err);
      }
      return { messages };
    },

    uploadImage(bytes) {
      return uploadImage(client, bytes);
    },
    uploadFile(input) {
      return uploadFile(client, input);
    },
    async sendFile(target, fileKey) {
      const res = await sendFeishuMessage(
        client,
        target,
        JSON.stringify({ file_key: fileKey }),
        'file',
      );
      const sent = sentMessageFrom(res.data);
      return { messages: sent !== undefined ? [sent] : [] };
    },

    async sendCard(
      target: OutboundTarget,
      card: unknown,
      options?: FeishuSendOptions,
    ): Promise<FeishuSendResult> {
      const content = JSON.stringify(card);
      assertMessageContentFits(content);
      const res = await sendFeishuMessage(
        client,
        target,
        content,
        'interactive',
        options?.signal,
      );
      const sent = sentMessageFrom(res.data);
      return { messages: sent !== undefined ? [sent] : [] };
    },

    async getChatMode(chatId: string): Promise<FeishuChatMode | undefined> {
      const chatClient = feishuChatClient(client);
      if (chatClient.chat?.get === undefined) {
        throw new Error(
          'Feishu chat get API is not available in this SDK/client; upgrade the Feishu transport client.',
        );
      }
      const res = await chatClient.chat.get({ path: { chat_id: chatId } });
      return effectiveChatMode(res.data);
    },

    async resolveChatName(chatId: string): Promise<string | undefined> {
      const chatClient = feishuChatClient(client);
      if (chatClient.chat?.get === undefined) return undefined;
      const res = await chatClient.chat.get({ path: { chat_id: chatId } });
      const name = res.data?.name;
      return typeof name === 'string' && name !== '' ? name : undefined;
    },

    async addReaction(messageId: string, emoji: string): Promise<string> {
      const res = await client.im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emoji } },
      });
      return res.data?.reaction_id ?? '';
    },

    async removeReaction(messageId: string, reactionId: string): Promise<void> {
      await client.im.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
    },

    async editCard(messageId: string, card: unknown): Promise<void> {
      const cardContent = JSON.stringify(card);
      assertMessageContentFits(cardContent);
      await client.im.message.patch({
        path: { message_id: messageId },
        data: { content: cardContent },
      });
    },

    async fetchDocMeta(
      fileToken: string,
      fileType: string,
    ): Promise<FeishuDocMetaResult> {
      const dt = asMetaDocType(fileType);
      if (!dt) return { kind: 'unsupported_type' };
      const res = await client.drive.meta.batchQuery({
        data: { request_docs: [{ doc_token: fileToken, doc_type: dt }] },
      });
      if (res.data?.metas?.some((row) => row.doc_token === fileToken)) {
        return { kind: 'visible' };
      }
      if (res.data?.failed_list?.some((row) => row.token === fileToken)) {
        return { kind: 'invisible' };
      }
      // Neither list claims the token, so nothing here was established. Saying
      // "invisible" would send an operator to fix permissions that are fine.
      throw new Error(
        `Feishu returned no metadata verdict for ${fileToken} ` +
          `(code ${res.code ?? 'none'}: ${res.msg ?? ''})`,
      );
    },

    async fetchDocCommentText(
      request: FeishuDocCommentRequest,
    ): Promise<FeishuDocCommentText | null> {
      return readDocComment(client, request);
    },

    async resolveWikiNode(token: string): Promise<FeishuWikiNode | null> {
      const res = await client.wiki.v2.space.getNode({ params: { token } });
      // A non-zero business code arrives on a successful HTTP response, so it
      // has to be read here: rate limiting or a revoked scope is not this app
      // failing to see the node, and must not be reported as one.
      if (res.code !== undefined && res.code !== 0) {
        throw new Error(
          `Feishu wiki node lookup for ${token} failed ` +
            `(code ${res.code}: ${res.msg ?? ''})`,
        );
      }
      const node = res.data?.node;
      if (node?.obj_token === undefined || node.obj_token === '') return null;
      return { objToken: node.obj_token, objType: node.obj_type };
    },

    async fetchMessageResource(
      request: FeishuMessageResourceRequest,
    ): Promise<FeishuMessageResourceResponse> {
      const res = await client.im.v1.messageResource.get({
        path: {
          message_id: request.messageId,
          file_key: request.fileKey,
        },
        params: { type: request.type },
      });
      return {
        stream: res.getReadableStream(),
        headers: res.headers as Record<string, unknown>,
      };
    },

    async readMessage(
      request: FeishuMessageReadRequest,
    ): Promise<FeishuMessageReadResponse> {
      const res = await client.im.v1.message.get({
        path: { message_id: request.messageId },
      });
      return {
        items: (res.data?.items ?? []).map(normalizeMessageReadItem),
      };
    },

    async readThreadRoot(threadId: string): Promise<string | undefined> {
      const res = await client.im.v1.message.list({
        params: {
          container_id_type: 'thread',
          container_id: threadId,
          sort_type: 'ByCreateTimeAsc',
          page_size: 1,
        },
      });
      // A business failure arrives as a non-zero code on a successful HTTP
      // response; reading it as an empty topic would report "no root" for a
      // request that never answered.
      if (res.code !== undefined && res.code !== 0) {
        throw new Error(
          `Feishu topic message list for ${threadId} failed ` +
            `(code ${res.code}: ${res.msg ?? ''})`,
        );
      }
      return threadRootOf(res.data?.items?.[0]);
    },

    resolveUserName(openId: string): Promise<string | undefined> {
      return fetchUserName(client, openId);
    },

    cot: createFeishuCotClient(client),

    async resolveAppOwner(): Promise<FeishuAppOwnerIdentity> {
      return resolveAppOwner(client, diag, creds.appId);
    },

    async close(): Promise<void> {
      try {
        wsClient?.close();
      } catch (err) {
        diag.diagnostic('error while closing the Feishu WebSocket:', err);
      }
      wsClient = undefined;
    },
  };
}

function raceConnectionReady(ready: Promise<void>): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), WS_STARTUP_GRACE_MS);
    void ready.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
