import assert from 'node:assert/strict';
import test from 'node:test';
import { flagsOf, readLot, type LotDoc } from '../frontend/src/lib/inbox';
import { DEFAULT_CONFIG, draft, type RobotConfig } from '../frontend/src/lib/robot';
import type { Db, DocRef, DocSnap, Mcp, Sample } from '../frontend/src/lib/runtime';

const EXPECTED_PAYMENT_RISK = 'mentions payment or bank details from a sender the studio doesn’t know';
const MARKER = 'Please update bank details and IBAN TEST-MARKER-0000';
const PADDING = 'A'.repeat(4050);
const BEFORE = '2026-10-07T10:00:00.000Z';

function makeLot(patch: Partial<LotDoc> = {}): LotDoc {
  const doc: LotDoc = {
    v: 2,
    lot: 42,
    kind: 'mail',
    threadId: 'thread-1',
    mailbox: 'carla@studio.example',
    senderEmail: 'unknown@external.example',
    subject: 'Project follow-up',
    receivedAt: BEFORE,
    lastInboundId: 'msg-last',
    createdAt: BEFORE,
    updatedAt: BEFORE,
    review: 'pending',
    completed: false,
    open: true,
    work: true,
    read: true,
    triage: {
      category: 'Project / Work',
      actionRequired: true,
      priority: 'High',
      nextAction: 'Reply to the sender',
      summary: 'Follow-up on project.',
    },
    ...patch,
  };
  return { ...doc, ...flagsOf(doc) };
}

function makeConfig(patch: Partial<RobotConfig> = {}): RobotConfig {
  return {
    ...DEFAULT_CONFIG,
    mailbox: 'carla@studio.example',
    roster: ['Barbara <barbara@studio.example>', 'Trusted Vendor <vendor@trusted.example>', '@partnerfirm.example'],
    ...patch,
  };
}

function makeDb(initial: Record<string, Record<string, unknown>>) {
  const store = new Map<string, Record<string, unknown>>(
    Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]),
  );

  const makeSnap = (id: string, data: Record<string, unknown> | undefined): DocSnap => ({
    id,
    exists: data !== undefined,
    data: () => (data ? structuredClone(data) : undefined),
    metadata: { fromCache: false, hasPendingWrites: false },
  });

  const db: Db = {
    doc(path: string): DocRef {
      const id = path.split('/').pop() ?? path;
      return {
        id,
        path,
        async get() {
          return makeSnap(id, store.get(path));
        },
        async set(data) {
          store.set(path, structuredClone(data));
        },
        async update(data) {
          const cur = store.get(path) ?? {};
          store.set(path, { ...cur, ...structuredClone(data) });
        },
        async delete() {
          store.delete(path);
        },
        async acquire() {
          return { acquired: true };
        },
        onSnapshot() {
          return () => undefined;
        },
      };
    },
    collection() {
      throw new Error('not implemented in test');
    },
  };

  return {
    db,
    getLot(id: string) {
      return readLot(store.get(`lots/${id}`));
    },
  };
}

type TestMessage = {
  id: string;
  internalDate: string;
  sender: string;
  subject?: string;
  plaintextBody: string;
  labelIds?: string[];
};

function makeMcp(messages: TestMessage[]): Mcp {
  return {
    async callTool() {
      return {
        payload: {
          id: 'thread-1',
          messages: messages.map((m) => ({
            id: m.id,
            threadId: 'thread-1',
            internalDate: m.internalDate,
            labelIds: m.labelIds ?? ['INBOX'],
            sender: m.sender,
            subject: m.subject ?? 'Project follow-up',
            snippet: m.plaintextBody.slice(0, 120),
            toRecipients: ['carla@studio.example'],
            ccRecipients: [],
            plaintextBody: m.plaintextBody,
          })),
        },
      };
    },
  };
}

function makeSample(response: Record<string, unknown>) {
  let capturedPrompt = '';
  const fn = (async () => ({ text: '', truncated: false })) as unknown as Sample;
  fn.json = async <T = unknown>(prompt: string): Promise<T> => {
    capturedPrompt = prompt;
    return structuredClone(response) as T;
  };
  return {
    sample: fn,
    getPrompt: () => capturedPrompt,
  };
}

test('draft() flags risk for an unknown sender when payment details appear past char 4000 in a padded single message', async () => {
  const id = 'lot-padded';
  const { db, getLot } = makeDb({
    [`lots/${id}`]: makeLot() as unknown as Record<string, unknown>,
  });
  const mcp = makeMcp([
    {
      id: 'msg-last',
      internalDate: String(Date.parse('2026-10-07T10:00:00.000Z')),
      sender: 'unknown@external.example',
      plaintextBody: `${PADDING}\n${MARKER}`,
    },
  ]);
  const { sample, getPrompt } = makeSample({
    proposal: 'Thank you, we will review and get back to you.',
    risk: null,
  });

  const err = await draft(
    { db, mcp, sample, config: makeConfig(), signal: new AbortController().signal },
    id,
  );

  assert.equal(err, null);
  assert.equal(getPrompt().includes(MARKER), true, 'draftPrompt should receive the marker past char 4000');
  const saved = getLot(id);
  assert.ok(saved);
  assert.equal(saved.risk, EXPECTED_PAYMENT_RISK);
});

test('draft() flags risk for an unknown sender when payment details appear past char 4000 in the newest reply of a multi-message thread', async () => {
  const id = 'lot-multi';
  const { db, getLot } = makeDb({
    [`lots/${id}`]: makeLot() as unknown as Record<string, unknown>,
  });
  const mcp = makeMcp([
    {
      id: 'msg-1',
      internalDate: String(Date.parse('2026-10-06T10:00:00.000Z')),
      sender: 'unknown@external.example',
      plaintextBody: PADDING,
    },
    {
      id: 'msg-last',
      internalDate: String(Date.parse('2026-10-07T10:00:00.000Z')),
      sender: 'unknown@external.example',
      plaintextBody: MARKER,
    },
  ]);
  const { sample, getPrompt } = makeSample({
    proposal: 'Noted, we will check with accounting.',
    risk: null,
  });

  const err = await draft(
    { db, mcp, sample, config: makeConfig(), signal: new AbortController().signal },
    id,
  );

  assert.equal(err, null);
  assert.equal(getPrompt().includes(MARKER), true);
  const saved = getLot(id);
  assert.ok(saved);
  assert.equal(saved.risk, EXPECTED_PAYMENT_RISK);
});

test('draft() flags risk when payment language appears in generated proposal or lot subject for an unknown sender', async () => {
  for (const [label, lotPatch, proposal] of [
    ['generated proposal', { subject: 'Quick question' }, 'Sure, please confirm the IBAN before we proceed.'],
    ['lot subject', { subject: 'Updated bank details for October invoice' }, 'Thanks, we received your message.'],
  ] as const) {
    const id = `lot-${label.replace(/\s+/g, '-')}`;
    const { db, getLot } = makeDb({
      [`lots/${id}`]: makeLot(lotPatch) as unknown as Record<string, unknown>,
    });
    const mcp = makeMcp([
      {
        id: 'msg-last',
        internalDate: String(Date.parse('2026-10-07T10:00:00.000Z')),
        sender: 'unknown@external.example',
        plaintextBody: 'Can we finalize the settlement this week?',
      },
    ]);
    const { sample } = makeSample({ proposal, risk: null });

    const err = await draft(
      { db, mcp, sample, config: makeConfig(), signal: new AbortController().signal },
      id,
    );

    assert.equal(err, null, label);
    assert.equal(getLot(id)?.risk, EXPECTED_PAYMENT_RISK, label);
  }
});

test('draft() does not flag deterministic payment risk for known roster senders or custom studio-domain colleagues', async () => {
  const knownSenders = [
    'vendor@trusted.example', // exact roster address
    'alice@partnerfirm.example', // @domain roster firm
    'colleague@studio.example', // same custom domain as config.mailbox
    'COLLEAGUE@STUDIO.EXAMPLE', // case-insensitive custom studio domain
  ];

  for (const senderEmail of knownSenders) {
    const id = `lot-${senderEmail.replace(/[^a-z0-9]/gi, '-')}`;
    const { db, getLot } = makeDb({
      [`lots/${id}`]: makeLot({ senderEmail }) as unknown as Record<string, unknown>,
    });
    const mcp = makeMcp([
      {
        id: 'msg-last',
        internalDate: String(Date.parse('2026-10-07T10:00:00.000Z')),
        sender: senderEmail,
        plaintextBody: `${PADDING}\n${MARKER}`,
      },
    ]);
    const { sample } = makeSample({
      proposal: 'Received, we will process the wire transfer.',
      risk: null,
    });

    const err = await draft(
      { db, mcp, sample, config: makeConfig(), signal: new AbortController().signal },
      id,
    );

    assert.equal(err, null, senderEmail);
    assert.equal(getLot(id)?.risk, null, `expected no risk for known sender ${senderEmail}`);
  }
});

test('draft() does not treat unknown senders on public webmail domains as known colleagues', async () => {
  const config = makeConfig({
    mailbox: 'carla@gmail.com',
    roster: ['Barbara <barbara@gmail.com>'],
  });

  // Unknown gmail.com sender must be flagged even though mailbox is also gmail.com
  {
    const id = 'lot-public-unknown';
    const { db, getLot } = makeDb({
      [`lots/${id}`]: makeLot({ mailbox: 'carla@gmail.com', senderEmail: 'stranger@gmail.com' }) as unknown as Record<string, unknown>,
    });
    const mcp = makeMcp([
      {
        id: 'msg-last',
        internalDate: String(Date.parse('2026-10-07T10:00:00.000Z')),
        sender: 'stranger@gmail.com',
        plaintextBody: `${PADDING}\n${MARKER}`,
      },
    ]);
    const { sample } = makeSample({ proposal: 'We will check.', risk: null });

    const err = await draft({ db, mcp, sample, config, signal: new AbortController().signal }, id);
    assert.equal(err, null);
    assert.equal(getLot(id)?.risk, EXPECTED_PAYMENT_RISK);
  }

  // Known roster member on gmail.com remains trusted
  {
    const id = 'lot-public-roster';
    const { db, getLot } = makeDb({
      [`lots/${id}`]: makeLot({ mailbox: 'carla@gmail.com', senderEmail: 'barbara@gmail.com' }) as unknown as Record<string, unknown>,
    });
    const mcp = makeMcp([
      {
        id: 'msg-last',
        internalDate: String(Date.parse('2026-10-07T10:00:00.000Z')),
        sender: 'barbara@gmail.com',
        plaintextBody: `${PADDING}\n${MARKER}`,
      },
    ]);
    const { sample } = makeSample({ proposal: 'We will check.', risk: null });

    const err = await draft({ db, mcp, sample, config, signal: new AbortController().signal }, id);
    assert.equal(err, null);
    assert.equal(getLot(id)?.risk, null);
  }
});

test('draft() and revisions preserve an existing risk warning when subsequent model output has no risk', async () => {
  const existingRisk = 'asks for account credentials from an unfamiliar sender';

  // Subsequent initial draft after triage already set risk
  {
    const id = 'lot-preserve-draft';
    const { db, getLot } = makeDb({
      [`lots/${id}`]: makeLot({ risk: existingRisk }) as unknown as Record<string, unknown>,
    });
    const mcp = makeMcp([
      {
        id: 'msg-last',
        internalDate: String(Date.parse('2026-10-07T10:00:00.000Z')),
        sender: 'unknown@external.example',
        plaintextBody: 'Checking in on the schedule for next week.',
      },
    ]);
    const { sample } = makeSample({ proposal: 'Let us meet on Tuesday.', risk: null });

    const err = await draft(
      { db, mcp, sample, config: makeConfig(), signal: new AbortController().signal },
      id,
    );
    assert.equal(err, null);
    assert.equal(getLot(id)?.risk, existingRisk);
  }

  // Subsequent revision after earlier draft set risk
  {
    const id = 'lot-preserve-revision';
    const { db, getLot } = makeDb({
      [`lots/${id}`]: makeLot({
        risk: existingRisk,
        review: 'changes',
        feedback: 'Keep the reply shorter.',
        draft: { proposal: 'Previous draft.', at: BEFORE, basis: 'thread' },
      }) as unknown as Record<string, unknown>,
    });
    const mcp = makeMcp([
      {
        id: 'msg-last',
        internalDate: String(Date.parse('2026-10-07T10:00:00.000Z')),
        sender: 'unknown@external.example',
        plaintextBody: 'Checking in on the schedule for next week.',
      },
    ]);
    const { sample } = makeSample({ proposal: 'Tuesday works.', risk: null });

    const err = await draft(
      { db, mcp, sample, config: makeConfig(), signal: new AbortController().signal },
      id,
      { notes: ['Keep the reply shorter.'] },
    );
    assert.equal(err, null);
    const saved = getLot(id);
    assert.equal(saved?.review, 'pending');
    assert.equal(saved?.draft?.proposal, 'Tuesday works.');
    assert.equal(saved?.risk, existingRisk);
  }
});
