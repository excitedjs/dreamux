/**
 * `FeishuRoutingStore` is Feishu's single durable-fact commit authority
 * (TeamLeader failure ledger item 19, `.agents/tasks/architecture/
 * minimize-provider-boundaries/README.md`). A rejected write must never
 * mutate the live in-memory document, and a change becomes readable only
 * after its own atomic write lands on disk — never through an unrelated
 * later write.
 *
 * These tests drive the store directly rather than through `FeishuRouting`,
 * because the commit-authority contract is a property of the store's
 * `update()` method itself: prepare against the last *committed* document,
 * serialize concurrent preparations, and publish only after persistence
 * succeeds.
 */
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TransactionalStore } from '@excitedjs/dreamux-utils';
import type { FeishuRoutingDocument } from '../src/routing/document.js';
import {
  readRoutingDocument,
  routingDocumentPath,
  routingDocumentFilename,
  updateRoutingDocument,
} from '../src/routing/store.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dreamux-feishu-store-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function newStore(
  channelId = 'chan-store',
): TransactionalStore<FeishuRoutingDocument> {
  const options = { dispatcherId: 'disp-1', channelId, stateDir: dir };
  return new TransactionalStore({
    path: routingDocumentPath(options),
    load: () => readRoutingDocument(options),
  });
}

describe('FeishuRoutingStore — commit authority', () => {
  it('a failed write leaves the prior committed in-memory value unchanged, and does not reach disk', async () => {
    const store = newStore();
    await store.load();

    // Commit A successfully.
    await updateRoutingDocument(store, dir, (doc) => {
      doc.bindings.push({
        target: { kind: 'group', chat_id: 'oc_a' },
        display: null,
        team_name: 'team-a',
        root_message_id: null,
        space_id: null,
        created_at: 1,
        updated_at: 1,
      });
      return true;
    });
    expect(store.current.bindings).toHaveLength(1);

    // Break the state directory so the *next* write cannot persist: replace
    // it with a regular file. `ensureOwnerOnlyDir`'s recursive mkdir throws
    // deterministically (EEXIST) on a non-directory path, with no reliance on
    // filesystem permissions/uid.
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, 'not a directory');

    await expect(
      updateRoutingDocument(store, dir, (doc) => {
        doc.bindings.push({
          target: { kind: 'group', chat_id: 'oc_b' },
          display: null,
          team_name: 'team-b',
          root_message_id: null,
          space_id: null,
          created_at: 2,
          updated_at: 2,
        });
        return true;
      }),
    ).rejects.toThrow();

    // The rejected write never became the live value: still just A.
    expect(store.current.bindings.map((b) => b.team_name)).toEqual(['team-a']);

    // Repair the directory and commit C. It must be prepared against the
    // last *committed* document (A), not against the failed B.
    unlinkSync(dir);
    await updateRoutingDocument(store, dir, (doc) => {
      doc.bindings.push({
        target: { kind: 'group', chat_id: 'oc_c' },
        display: null,
        team_name: 'team-c',
        root_message_id: null,
        space_id: null,
        created_at: 3,
        updated_at: 3,
      });
      return true;
    });

    expect(store.current.bindings.map((b) => b.team_name).sort()).toEqual([
      'team-a',
      'team-c',
    ]);

    // The failed B write must never become durable through the later,
    // unrelated C commit: reload from a *fresh* store instance and prove
    // disk holds exactly A + C.
    const reloaded = newStore();
    await reloaded.load();
    expect(reloaded.current.bindings.map((b) => b.team_name).sort()).toEqual([
      'team-a',
      'team-c',
    ]);
  });

  it("serializes concurrent updates: the second mutator sees the first mutator's change as its base", async () => {
    const store = newStore('chan-concurrent');
    await store.load();

    // Two updates queued back-to-back without awaiting the first. If they
    // were prepared against the same stale base rather than serialized, one
    // of the two pushes would be lost.
    const first = updateRoutingDocument(store, dir, (doc) => {
      doc.bindings.push({
        target: { kind: 'group', chat_id: 'oc_1' },
        display: null,
        team_name: 'team-1',
        root_message_id: null,
        space_id: null,
        created_at: 1,
        updated_at: 1,
      });
      return true;
    });
    const second = updateRoutingDocument(store, dir, (doc) => {
      // At the moment this mutator runs, it must already see whatever the
      // first commit produced (this is the doc it is handed).
      expect(doc.bindings.some((b) => b.team_name === 'team-1')).toBe(true);
      doc.bindings.push({
        target: { kind: 'group', chat_id: 'oc_2' },
        display: null,
        team_name: 'team-2',
        root_message_id: null,
        space_id: null,
        created_at: 2,
        updated_at: 2,
      });
      return true;
    });

    await Promise.all([first, second]);
    expect(store.current.bindings.map((b) => b.team_name).sort()).toEqual([
      'team-1',
      'team-2',
    ]);
  });

  it('an idempotent mutator that reports no change writes nothing and does not bump updated_at', async () => {
    const store = newStore('chan-idempotent');
    await store.load();
    const before = store.current.updated_at;

    await updateRoutingDocument(store, dir, () => false);

    expect(store.current.updated_at).toBe(before);
  });

  it('drain() resolves even after a commit failed, so session close never hangs on a broken write', async () => {
    const store = newStore('chan-drain');
    await store.load();
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, 'not a directory');

    await expect(
      updateRoutingDocument(store, dir, (doc) => {
        doc.bindings.push({
          target: { kind: 'group', chat_id: 'oc_x' },
          display: null,
          team_name: 'team-x',
          root_message_id: null,
          space_id: null,
          created_at: 1,
          updated_at: 1,
        });
        return true;
      }),
    ).rejects.toThrow();

    await expect(store.drain()).resolves.toBeUndefined();
  });

  it('a document from an incompatible version fails loud on load rather than silently upgrading', async () => {
    const channelId = 'chan-incompatible';
    const filename = routingDocumentFilename(channelId);
    writeFileSync(
      join(dir, filename),
      JSON.stringify({
        version: 999,
        dispatcher_id: 'disp-1',
        channel_id: channelId,
        bindings: [],
        spaces: [],
        updated_at: 1,
      }),
    );
    const store = newStore(channelId);
    await expect(store.load()).rejects.toThrow(/unsupported version/);
  });

  it('routingDocumentFilename is stable for a given channel id and differs across channel ids', () => {
    const a1 = routingDocumentFilename('channel-a');
    const a2 = routingDocumentFilename('channel-a');
    const b = routingDocumentFilename('channel-b');
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
  });

  it('routingDocumentFilename is byte-identical to its on-disk format, for a plain id and one needing slugging', () => {
    // This is a persisted-state filename: a stability/uniqueness check alone
    // would still pass if the format itself changed underneath (e.g. digest
    // length, separator, slug charset), silently orphaning documents written
    // before the change. Pin the exact literal so any such drift fails loud.
    expect(routingDocumentFilename('acme-channel')).toBe(
      'feishu-routing.acme-channel.346ef64c6b5c.json',
    );
    expect(routingDocumentFilename('acme/beta channel!')).toBe(
      'feishu-routing.acme-beta-channel.39187d92107b.json',
    );
  });

  it('persists the committed document to the exact filename the store reads back', async () => {
    const channelId = 'chan-roundtrip';
    const store = newStore(channelId);
    await store.load();
    await updateRoutingDocument(store, dir, (doc) => {
      doc.bindings.push({
        target: { kind: 'group', chat_id: 'oc_r' },
        display: null,
        team_name: 'team-r',
        root_message_id: null,
        space_id: null,
        created_at: 1,
        updated_at: 1,
      });
      return true;
    });
    const filename = routingDocumentFilename(channelId);
    const onDisk = JSON.parse(readFileSync(join(dir, filename), 'utf8')) as {
      bindings: Array<{ team_name: string }>;
    };
    expect(onDisk.bindings.map((b) => b.team_name)).toEqual(['team-r']);
  });
});

describe('FeishuRoutingStore — binding row decoding', () => {
  const channelId = 'chan-binding-decoder';
  const binding = {
    target: { kind: 'group', chat_id: 'oc_binding' },
    display: null,
    team_name: 'team-a',
    root_message_id: null,
    space_id: null,
    created_at: 1,
    updated_at: 1,
  };

  function writeBinding(row: unknown): void {
    writeFileSync(
      join(dir, routingDocumentFilename(channelId)),
      JSON.stringify({
        version: 1,
        dispatcher_id: 'disp-1',
        channel_id: channelId,
        bindings: [row],
        spaces: [],
        updated_at: 1,
      }),
    );
  }

  it.each([
    { name: 'missing', value: undefined },
    { name: 'null', value: null },
    { name: 'number', value: 1 },
    { name: 'boolean', value: true },
    { name: 'array', value: [] },
    { name: 'object', value: {} },
  ])('refuses a $name team_name while reading the file', async ({ value }) => {
    writeBinding({ ...binding, team_name: value });

    await expect(
      readRoutingDocument({
        dispatcherId: 'disp-1',
        channelId,
        stateDir: dir,
      }),
    ).rejects.toThrow(/a binding row is malformed/);
  });

  it.each([
    { name: 'valid binding', row: binding },
    { name: 'unknown field', row: { ...binding, origin: 'retired' } },
    {
      name: 'absent root_message_id',
      row: { ...binding, root_message_id: undefined },
    },
  ])('keeps a $name readable', async ({ row }) => {
    writeBinding(row);

    const document = await readRoutingDocument({
      dispatcherId: 'disp-1',
      channelId,
      stateDir: dir,
    });
    expect(document.bindings).toEqual([binding]);
  });
});

describe('FeishuRoutingStore — the subscriptions section', () => {
  it('reads a document written before the section existed as an empty list, not undefined', async () => {
    const channelId = 'chan-no-subscriptions';
    writeFileSync(
      join(dir, routingDocumentFilename(channelId)),
      JSON.stringify({
        version: 1,
        dispatcher_id: 'disp-1',
        channel_id: channelId,
        bindings: [],
        spaces: [],
        updated_at: 1,
      }),
    );
    const store = newStore(channelId);
    await store.load();

    expect(store.current.subscriptions).toEqual([]);
  });

  it('a present-but-malformed subscriptions section fails loud like the two beside it', async () => {
    const channelId = 'chan-bad-subscriptions';
    writeFileSync(
      join(dir, routingDocumentFilename(channelId)),
      JSON.stringify({
        version: 1,
        dispatcher_id: 'disp-1',
        channel_id: channelId,
        bindings: [],
        spaces: [],
        subscriptions: { doc_tok: 'team-a' },
        updated_at: 1,
      }),
    );
    const store = newStore(channelId);

    await expect(store.load()).rejects.toThrow(/missing a section/);
  });

  it('a committed subscription survives a store round-trip', async () => {
    const channelId = 'chan-subscription-roundtrip';
    const store = newStore(channelId);
    await store.load();
    await updateRoutingDocument(store, dir, (doc) => {
      doc.subscriptions.push({
        file_token: 'doc_tok',
        file_type: 'docx',
        team_name: null,
        created_at: 7,
      });
      return true;
    });

    const reloaded = newStore(channelId);
    await reloaded.load();
    expect(reloaded.current.subscriptions).toEqual([
      {
        file_token: 'doc_tok',
        file_type: 'docx',
        team_name: null,
        created_at: 7,
      },
    ]);
  });
});

describe('FeishuRoutingStore — binding access overrides and cot_preferences', () => {
  it('reads legacy V1 routing docs without cot_preferences or access overrides cleanly', async () => {
    const channelId = 'chan-legacy-v1';
    writeFileSync(
      join(dir, routingDocumentFilename(channelId)),
      JSON.stringify({
        version: 1,
        dispatcher_id: 'disp-1',
        channel_id: channelId,
        bindings: [
          {
            target: { kind: 'group', chat_id: 'oc_legacy' },
            display: null,
            team_name: 'team-legacy',
            space_id: null,
            root_message_id: null,
            created_at: 1,
            updated_at: 1,
          },
        ],
        spaces: [],
        updated_at: 1,
      }),
    );
    const store = newStore(channelId);
    await store.load();
    expect(store.current.cot_preferences).toBeUndefined();
    expect(store.current.dispatcher_cot_mode).toBeUndefined();
    expect(store.current.bindings[0]).not.toHaveProperty('trust_group');
    expect(store.current.bindings[0]).not.toHaveProperty('require_mention');
  });

  it('reads legacy boolean cot_preferences as on/off without rebuild', async () => {
    const channelId = 'chan-legacy-bool-cot';
    writeFileSync(
      join(dir, routingDocumentFilename(channelId)),
      JSON.stringify({
        version: 1,
        dispatcher_id: 'disp-1',
        channel_id: channelId,
        bindings: [],
        spaces: [],
        cot_preferences: { 'team-a': true, 'team-b': false },
        updated_at: 1,
      }),
    );
    const store = newStore(channelId);
    await store.load();
    expect(store.current.cot_preferences).toEqual({
      'team-a': 'on',
      'team-b': 'off',
    });
  });

  it('round-trips trust_group, require_mention, cot_preferences, and dispatcher_cot_mode', async () => {
    const channelId = 'chan-overrides-roundtrip';
    const store = newStore(channelId);
    await store.load();
    await updateRoutingDocument(store, dir, (doc) => {
      doc.bindings.push({
        target: { kind: 'group', chat_id: 'oc_g' },
        display: null,
        team_name: 'team-a',
        space_id: null,
        root_message_id: null,
        trust_group: true,
        require_mention: false,
        created_at: 1,
        updated_at: 1,
      });
      doc.cot_preferences = {
        'team-a': 'off',
        'team-b': 'on',
        'team-c': 'verbose',
      };
      doc.dispatcher_cot_mode = 'on';
      return true;
    });
    const reloaded = newStore(channelId);
    await reloaded.load();
    expect(reloaded.current.bindings[0]).toMatchObject({
      trust_group: true,
      require_mention: false,
    });
    expect(reloaded.current.cot_preferences).toEqual({
      'team-a': 'off',
      'team-b': 'on',
      'team-c': 'verbose',
    });
    expect(reloaded.current.dispatcher_cot_mode).toBe('on');
  });

  it.each([
    { name: 'array cot_preferences', patch: { cot_preferences: [] } },
    { name: 'null cot_preferences', patch: { cot_preferences: null } },
    {
      name: 'invalid string cot_preferences value',
      patch: { cot_preferences: { 'team-a': 'standard' } },
    },
    {
      name: 'numeric cot_preferences value',
      patch: { cot_preferences: { 'team-a': 1 } },
    },
    {
      name: 'empty key in cot_preferences',
      patch: { cot_preferences: { '': 'on' } },
    },
  ])('fails loud on malformed $name', async ({ patch }) => {
    const channelId = 'chan-bad-cot';
    writeFileSync(
      join(dir, routingDocumentFilename(channelId)),
      JSON.stringify({
        version: 1,
        dispatcher_id: 'disp-1',
        channel_id: channelId,
        bindings: [],
        spaces: [],
        updated_at: 1,
        ...patch,
      }),
    );
    await expect(newStore(channelId).load()).rejects.toThrow(/cot_preferences/);
  });

  it.each([
    { name: 'boolean dispatcher_cot_mode', value: true },
    { name: 'null dispatcher_cot_mode', value: null },
    { name: 'unknown string dispatcher_cot_mode', value: 'full' },
  ])('fails loud on malformed $name', async ({ value }) => {
    const channelId = 'chan-bad-dispatcher-cot';
    writeFileSync(
      join(dir, routingDocumentFilename(channelId)),
      JSON.stringify({
        version: 1,
        dispatcher_id: 'disp-1',
        channel_id: channelId,
        bindings: [],
        spaces: [],
        dispatcher_cot_mode: value,
        updated_at: 1,
      }),
    );
    await expect(newStore(channelId).load()).rejects.toThrow(
      /dispatcher_cot_mode/,
    );
  });

  it.each([
    {
      name: 'non-boolean trust_group',
      row: {
        target: { kind: 'group', chat_id: 'oc_1' },
        display: null,
        team_name: 'team-a',
        space_id: null,
        root_message_id: null,
        trust_group: 'yes',
        created_at: 1,
        updated_at: 1,
      },
    },
    {
      name: 'non-boolean require_mention',
      row: {
        target: { kind: 'group', chat_id: 'oc_1' },
        display: null,
        team_name: 'team-a',
        space_id: null,
        root_message_id: null,
        require_mention: null,
        created_at: 1,
        updated_at: 1,
      },
    },
    {
      name: 'topic binding with trust_group',
      row: {
        target: { kind: 'topic', chat_id: 'oc_1', thread_id: 'omt_1' },
        display: null,
        team_name: 'team-a',
        space_id: null,
        root_message_id: null,
        trust_group: true,
        created_at: 1,
        updated_at: 1,
      },
    },
  ])('fails loud on $name', async ({ row }) => {
    const channelId = 'chan-bad-binding-access';
    writeFileSync(
      join(dir, routingDocumentFilename(channelId)),
      JSON.stringify({
        version: 1,
        dispatcher_id: 'disp-1',
        channel_id: channelId,
        bindings: [row],
        spaces: [],
        updated_at: 1,
      }),
    );
    await expect(newStore(channelId).load()).rejects.toThrow(
      /a binding row is malformed/,
    );
  });
});
