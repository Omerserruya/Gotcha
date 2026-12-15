import { describe, expect, it } from 'vitest';

import { timelineSchema } from './customer-detail';
import { customerRowSchema, personLabel } from './customers';
import { conversationRowSchema } from './inbox';
import { personHitSchema } from './outbound';

/**
 * ★★ ONE RULE AT THE DATA'S DOOR (Supervisor, dev walk 2, 14.12). Rows saved
 * before Backend a666f8f9e carry "Visitor from <host>" as the customer's
 * name - prod too, and rewriting them is a data write. Every contract that
 * carries a customer's name reads it as none, so no screen can draw it (or
 * its "VF" initials).
 */
describe('★★ "Visitor from <host>" never arrives as a name', () => {
  it('a conversation', () => {
    const row = conversationRowSchema.parse({
      id: 'c1',
      status: 'OPEN',
      channel: 'WEBCHAT',
      customerName: 'Visitor from 127.0.0.1',
    });
    expect(row.customerName).toBeNull();
    expect(
      conversationRowSchema.parse({ id: 'c2', status: 'OPEN', customerName: 'Dana' }).customerName,
    ).toBe('Dana');
  });

  it('a customer’s page: the contact', () => {
    const parsed = timelineSchema.parse({
      identityChannels: [
        {
          channel: 'WEBCHAT',
          externalId: 'sess_1',
          displayName: 'Visitor from x.com',
          source: 'linked',
        },
      ],
      contact: {
        id: 'k1',
        displayName: 'Website Visitor',
        externalId: 'sess_1',
        channel: 'WEBCHAT',
      },
      events: [],
      page: { limit: 50, types: ['message'], nextCursor: null, hasMore: false },
      coverage: {},
      totals: {
        conversations: 0,
        messages: 0,
        handovers: 0,
        aiActions: 0,
        conversationScanTruncated: false,
      },
    });
    expect(parsed.contact?.displayName).toBeNull();
    expect(parsed.identityChannels[0]!.displayName).toBeNull();
    expect(parsed.identityChannels[0]!.externalId).toBe('sess_1');
  });

  it('★ a customer row: no name, and the server’s label from it is no label - the channel’s word', () => {
    const row = customerRowSchema.parse({
      id: 'k1',
      externalId: 'sess_1',
      channel: 'WEBCHAT',
      displayName: 'Visitor from shop.example.com',
      displayLabel: 'Visitor from shop.example.com',
    });
    expect(row.displayName).toBeNull();
    expect(personLabel(row)).toStrictEqual({ generic: 'WEBCHAT' });
  });

  it('a person in New Message search', () => {
    const hit = personHitSchema.parse({
      id: 'p1',
      displayName: 'Visitor from x.com',
      channels: [{ contactId: 'k1', channel: 'WEBCHAT', address: 'sess_1' }],
    });
    expect(hit.displayName).toBeNull();
  });
});
