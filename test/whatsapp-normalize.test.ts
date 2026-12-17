import { BufferJSON } from 'baileys';
import type { Chat, Contact, GroupMetadata, WAMessage } from 'baileys';
import { describe, expect, it } from 'vitest';
import {
  canonicalJid,
  normalizeChat,
  normalizeContact,
  normalizeGroup,
  normalizeJid,
  normalizeMessage,
  toNumber,
} from '../src/whatsapp/normalize.js';

const ME = '12025550100@s.whatsapp.net';
const ALICE = '12025550101@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';

function wa(key: Record<string, unknown>, message: unknown, extra: Record<string, unknown> = {}): WAMessage {
  return { key, message, messageTimestamp: 1_736_931_600, ...extra } as unknown as WAMessage;
}

const direct = (id: string, message: unknown, extra: Record<string, unknown> = {}) =>
  wa({ remoteJid: ALICE, id, fromMe: false }, message, extra);

describe('normalizeMessage', () => {
  it('reads a plain conversation', () => {
    const m = normalizeMessage(direct('A1', { conversation: 'hello' }, { pushName: 'Alice' }), { meJid: ME });
    expect(m).toMatchObject({
      id: 'A1',
      chatJid: ALICE,
      senderJid: ALICE,
      senderName: 'Alice',
      fromMe: false,
      type: 'text',
      text: 'hello',
      replyToId: null,
      media: null,
      raw: null,
      timestamp: 1_736_931_600_000,
    });
  });

  it('reads an extended text message and its reply target', () => {
    const m = normalizeMessage(
      direct('A2', { extendedTextMessage: { text: 'see link', contextInfo: { stanzaId: 'A1' } } }),
    );
    expect(m).toMatchObject({ type: 'text', text: 'see link', replyToId: 'A1' });
  });

  it('uses the caption as text for an image and keeps the raw message', () => {
    const m = normalizeMessage(
      direct('I1', {
        imageMessage: {
          mimetype: 'image/jpeg',
          caption: 'sunset',
          fileLength: { low: 2048, high: 0, unsigned: true },
          mediaKey: new Uint8Array([1, 2, 3]),
        },
      }),
    );
    expect(m).toMatchObject({ type: 'image', text: 'sunset' });
    expect(m?.media).toEqual({ mimeType: 'image/jpeg', fileName: null, size: 2048, seconds: null });
    const revived = JSON.parse(JSON.stringify(m?.raw), BufferJSON.reviver) as {
      message: { imageMessage: { mediaKey: Buffer } };
    };
    expect(Buffer.isBuffer(revived.message.imageMessage.mediaKey)).toBe(true);
    expect([...revived.message.imageMessage.mediaKey]).toEqual([1, 2, 3]);
  });

  it('reads a video with its duration', () => {
    const m = normalizeMessage(direct('V1', { videoMessage: { mimetype: 'video/mp4', seconds: 12, fileLength: '9000' } }));
    expect(m).toMatchObject({ type: 'video', text: null });
    expect(m?.media).toMatchObject({ seconds: 12, size: 9000 });
    expect(m?.raw).not.toBeNull();
  });

  it('marks push-to-talk audio as a voice note', () => {
    const m = normalizeMessage(
      direct('P1', { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 7 } }),
    );
    expect(m).toMatchObject({ type: 'voice' });
    expect(m?.media).toMatchObject({ mimeType: 'audio/ogg; codecs=opus', seconds: 7 });
    expect(m?.raw).not.toBeNull();
  });

  it('keeps ordinary audio as audio', () => {
    expect(normalizeMessage(direct('P2', { audioMessage: { mimetype: 'audio/mpeg', ptt: false } }))?.type).toBe('audio');
  });

  it('reads a document with its file name and caption', () => {
    const m = normalizeMessage(
      direct('D1', { documentMessage: { mimetype: 'application/pdf', fileName: 'report.pdf', caption: 'Q3' } }),
    );
    expect(m).toMatchObject({ type: 'document', text: 'Q3' });
    expect(m?.media?.fileName).toBe('report.pdf');
  });

  it('accepts a document without a file name', () => {
    const m = normalizeMessage(direct('D2', { documentMessage: { mimetype: 'application/pdf' } }));
    expect(m?.type).toBe('document');
    expect(m?.media).toEqual({ mimeType: 'application/pdf', fileName: null, size: null, seconds: null });
    expect(m?.text).toBeNull();
  });

  it('reads a sticker', () => {
    const m = normalizeMessage(direct('S1', { stickerMessage: { mimetype: 'image/webp' } }));
    expect(m).toMatchObject({ type: 'sticker', text: null });
    expect(m?.raw).not.toBeNull();
  });

  it('describes a location in text', () => {
    const m = normalizeMessage(
      direct('L1', { locationMessage: { degreesLatitude: 48.85, degreesLongitude: 2.35, name: 'Eiffel Tower' } }),
    );
    expect(m?.type).toBe('location');
    expect(m?.text).toBe('Location: Eiffel Tower (48.85, 2.35)');
  });

  it('describes a single contact card and a contact list', () => {
    expect(normalizeMessage(direct('C1', { contactMessage: { displayName: 'Ben Carter' } }))?.text).toBe(
      'Contact: Ben Carter',
    );
    const list = normalizeMessage(
      direct('C2', { contactsArrayMessage: { contacts: [{ displayName: 'Ben' }, { displayName: 'Chloe' }] } }),
    );
    expect(list).toMatchObject({ type: 'contact', text: 'Contacts: Ben, Chloe' });
  });

  it('reads a reaction as the emoji pointing at the target message', () => {
    const m = normalizeMessage(direct('R1', { reactionMessage: { text: '\u{1F44D}', key: { id: 'A1' } } }));
    expect(m).toMatchObject({ type: 'reaction', text: '\u{1F44D}', replyToId: 'A1' });
  });

  it('unwraps ephemeral and view-once wrappers', () => {
    const ephemeral = normalizeMessage(direct('E1', { ephemeralMessage: { message: { conversation: 'vanishing' } } }));
    expect(ephemeral).toMatchObject({ type: 'text', text: 'vanishing' });
    const viewOnce = normalizeMessage(
      direct('E2', { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg', caption: 'once' } } } }),
    );
    expect(viewOnce).toMatchObject({ type: 'image', text: 'once' });
  });

  it('unwraps a document with caption wrapper', () => {
    const m = normalizeMessage(
      direct('E3', {
        documentWithCaptionMessage: {
          message: { documentMessage: { mimetype: 'application/pdf', fileName: 'a.pdf', caption: 'read me' } },
        },
      }),
    );
    expect(m).toMatchObject({ type: 'document', text: 'read me' });
  });

  it('turns an edited message into an update of the original id', () => {
    const fromEdit = normalizeMessage(
      direct('A1', { editedMessage: { message: { protocolMessage: { type: 14, key: { id: 'A1' }, editedMessage: { conversation: 'fixed text' } } } } }),
    );
    expect(fromEdit).toMatchObject({ id: 'A1', text: 'fixed text', type: 'text' });
    const wrapped = normalizeMessage(direct('A1', { editedMessage: { message: { conversation: 'new body' } } }));
    expect(wrapped).toMatchObject({ id: 'A1', text: 'new body' });
  });

  it('ignores protocol messages that are not edits', () => {
    expect(normalizeMessage(direct('X1', { protocolMessage: { type: 0, key: { id: 'A1' } } }))).toBeNull();
    expect(normalizeMessage(direct('X2', { protocolMessage: { type: 5 } }))).toBeNull();
  });

  it('ignores status updates and messages without content or id', () => {
    expect(normalizeMessage(wa({ remoteJid: 'status@broadcast', id: 'S', fromMe: false }, { conversation: 'x' }))).toBeNull();
    expect(normalizeMessage(direct('N1', undefined))).toBeNull();
    expect(normalizeMessage(wa({ remoteJid: ALICE, fromMe: false }, { conversation: 'x' }))).toBeNull();
  });

  it('renders buttons as readable text', () => {
    const m = normalizeMessage(
      direct('B1', {
        buttonsMessage: {
          contentText: 'Pick one',
          footerText: 'Shop',
          buttons: [{ buttonText: { displayText: 'Yes' } }, { buttonText: { displayText: 'No' } }],
        },
      }),
    );
    expect(m?.type).toBe('text');
    expect(m?.text).toBe('Pick one\n- Yes\n- No\nShop');
  });

  it('renders a list message and its answer', () => {
    const list = normalizeMessage(
      direct('B2', {
        listMessage: {
          title: 'Menu',
          description: 'Choose',
          sections: [{ rows: [{ title: 'Pizza' }, { title: 'Pasta' }] }],
        },
      }),
    );
    expect(list?.text).toBe('Menu\nChoose\n- Pizza\n- Pasta');
    const answer = normalizeMessage(direct('B3', { listResponseMessage: { title: 'Pizza', description: 'Margherita' } }));
    expect(answer?.text).toBe('Pizza\nMargherita');
  });

  it('renders interactive native flow messages and button replies', () => {
    const m = normalizeMessage(
      direct('B4', {
        interactiveMessage: {
          header: { title: 'Order ready' },
          body: { text: 'Your order is ready.' },
          footer: { text: 'Thanks' },
          nativeFlowMessage: {
            buttons: [{ name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Track order' }) }],
          },
        },
      }),
    );
    expect(m?.text).toBe('Order ready\nYour order is ready.\n- Track order\nThanks');
    expect(normalizeMessage(direct('B5', { buttonsResponseMessage: { selectedDisplayText: 'Yes' } }))?.text).toBe('Yes');
    expect(
      normalizeMessage(
        direct('B6', { interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: '{"title":"Option B"}' } } }),
      )?.text,
    ).toBe('Option B');
  });

  it('renders a template message with its buttons', () => {
    const m = normalizeMessage(
      direct('B7', {
        templateMessage: {
          hydratedTemplate: {
            hydratedContentText: 'Hello from the shop',
            hydratedButtons: [{ quickReplyButton: { displayText: 'Reply' } }],
          },
        },
      }),
    );
    expect(m?.text).toBe('Hello from the shop\n- Reply');
  });

  it('keeps unknown content as type other', () => {
    const m = normalizeMessage(direct('O1', { somethingNewMessage: {} }));
    expect(m).toMatchObject({ type: 'other', text: null, raw: null });
  });

  it('describes a poll', () => {
    const m = normalizeMessage(
      direct('Q1', { pollCreationMessageV3: { name: 'Lunch?', options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }] } }),
    );
    expect(m?.text).toBe('Poll: Lunch?\n- Pizza\n- Sushi');
  });

  describe('senders and chats', () => {
    it('attributes messages sent from the phone to the account', () => {
      const m = normalizeMessage(
        wa({ remoteJid: ALICE, id: 'M1', fromMe: true }, { conversation: 'from my phone' }, { pushName: 'Me' }),
        { meJid: `${ME.replace('@', ':12@')}` },
      );
      expect(m).toMatchObject({ fromMe: true, senderJid: ME, chatJid: ALICE, senderName: null });
    });

    it('takes the participant as sender in a group', () => {
      const m = normalizeMessage(
        wa({ remoteJid: GROUP, id: 'G1', fromMe: false, participant: '12025550102:3@s.whatsapp.net' }, { conversation: 'hi all' }, { pushName: 'Ben' }),
      );
      expect(m).toMatchObject({ chatJid: GROUP, senderJid: '12025550102@s.whatsapp.net', senderName: 'Ben' });
    });

    it('uses the account as sender of its own group messages', () => {
      const m = normalizeMessage(wa({ remoteJid: GROUP, id: 'G2', fromMe: true }, { conversation: 'me' }), { meJid: ME });
      expect(m).toMatchObject({ fromMe: true, senderJid: ME });
    });

    it('prefers the phone JID over the LID through the alt field', () => {
      const m = normalizeMessage(
        wa({ remoteJid: '100000000000101@lid', remoteJidAlt: ALICE, id: 'L1', fromMe: false }, { conversation: 'lid chat' }),
      );
      expect(m).toMatchObject({ chatJid: ALICE, senderJid: ALICE });
    });

    it('resolves a LID participant in a group through participantAlt and the mapping', () => {
      const viaAlt = normalizeMessage(
        wa({ remoteJid: GROUP, id: 'L2', fromMe: false, participant: '100000000000102@lid', participantAlt: '12025550102@s.whatsapp.net' }, { conversation: 'x' }),
      );
      expect(viaAlt?.senderJid).toBe('12025550102@s.whatsapp.net');
      const viaMap = normalizeMessage(
        wa({ remoteJid: GROUP, id: 'L3', fromMe: false, participant: '100000000000103@lid' }, { conversation: 'x' }),
        { pnForLid: (lid) => (lid === '100000000000103@lid' ? '12025550103@s.whatsapp.net' : null) },
      );
      expect(viaMap?.senderJid).toBe('12025550103@s.whatsapp.net');
      const unknown = normalizeMessage(
        wa({ remoteJid: GROUP, id: 'L4', fromMe: false, participant: '100000000000104@lid' }, { conversation: 'x' }),
      );
      expect(unknown?.senderJid).toBe('100000000000104@lid');
    });

    it('asks the context for a display name', () => {
      const m = normalizeMessage(direct('N2', { conversation: 'yo' }), { nameFor: (jid) => (jid === ALICE ? 'Alice Moreau' : null) });
      expect(m?.senderName).toBe('Alice Moreau');
    });
  });
});

describe('helpers', () => {
  it('strips device suffixes', () => {
    expect(normalizeJid('12025550101:7@s.whatsapp.net')).toBe(ALICE);
    expect(normalizeJid('100000000000101:2@lid')).toBe('100000000000101@lid');
    expect(canonicalJid('100000000000101@lid', undefined)).toBe('100000000000101@lid');
  });

  it('converts numbers, strings and Long objects', () => {
    expect(toNumber(5)).toBe(5);
    expect(toNumber('42')).toBe(42);
    expect(toNumber({ low: 10, high: 1 })).toBe(10 + 4294967296);
    expect(toNumber({ toNumber: () => 9 })).toBe(9);
    expect(toNumber(null)).toBeNull();
    expect(toNumber('')).toBeNull();
  });
});

describe('normalizeChat, normalizeContact, normalizeGroup', () => {
  it('converts a chat with its timestamp in milliseconds', () => {
    const chat = { id: GROUP, name: 'Weekend Hike', conversationTimestamp: 1_736_931_600, unreadCount: 3 } as unknown as Chat;
    expect(normalizeChat(chat)).toEqual({
      jid: GROUP,
      name: 'Weekend Hike',
      isGroup: true,
      lastMessageAt: 1_736_931_600_000,
      unreadCount: 3,
    });
  });

  it('maps a LID chat to the phone JID and skips broadcasts', () => {
    const chat = { id: '100000000000101@lid', pnJid: ALICE, displayName: 'Alice' } as unknown as Chat;
    expect(normalizeChat(chat)).toMatchObject({ jid: ALICE, name: 'Alice', isGroup: false, lastMessageAt: null });
    expect(normalizeChat({ id: 'status@broadcast' } as unknown as Chat)).toBeNull();
  });

  it('keeps both names and the alternate JID of a contact', () => {
    const contact = { id: '100000000000101@lid', phoneNumber: ALICE, name: 'Alice Moreau', notify: 'Alice' } as Contact;
    expect(normalizeContact(contact)).toEqual({
      jid: ALICE,
      name: 'Alice Moreau',
      pushName: 'Alice',
      phone: '12025550101',
      altJid: '100000000000101@lid',
    });
  });

  it('handles a plain phone contact and ignores groups', () => {
    expect(normalizeContact({ id: ALICE, notify: 'Al' } as Contact)).toEqual({
      jid: ALICE,
      name: null,
      pushName: 'Al',
      phone: '12025550101',
      altJid: null,
    });
    expect(normalizeContact({ id: GROUP } as Contact)).toBeNull();
  });

  it('converts group metadata', () => {
    const meta = {
      id: GROUP,
      subject: 'Weekend Hike',
      desc: 'Trails',
      owner: '100000000000101@lid',
      ownerPn: ALICE,
      creation: 1_700_000_000,
      participants: [
        { id: ALICE, admin: 'superadmin' },
        { id: '100000000000102@lid', phoneNumber: '12025550102@s.whatsapp.net', admin: null },
      ],
    } as unknown as GroupMetadata;
    expect(normalizeGroup(meta)).toEqual({
      jid: GROUP,
      subject: 'Weekend Hike',
      description: 'Trails',
      ownerJid: ALICE,
      createdAt: 1_700_000_000_000,
      participants: [
        { jid: ALICE, isAdmin: true, isSuperAdmin: true },
        { jid: '12025550102@s.whatsapp.net', isAdmin: false, isSuperAdmin: false },
      ],
    });
  });
});
