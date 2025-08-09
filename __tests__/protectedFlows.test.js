// __tests__/protectedFlows.test.js
/**
 * Contract tests for three protected button flows:
 *  - predict_now_*   → showModal() once; NO reply()/deferReply()/editReply()
 *  - predict_dm_*    → reply(ephemeral) once; user.send() once; editReply() once
 *  - remind_later_*  → reply(ephemeral) once
 */

jest.mock('node-cron', () => ({ schedule: jest.fn() }));

// Minimal fake Discord SDK so importing index.js won't try to really connect
let capturedHandlers = {};
class FakeClient {
  constructor() {
    this.on = (evt, cb) => { capturedHandlers[evt] = cb; };
    this.once = (evt, cb) => { capturedHandlers[evt] = cb; };
    this.login = jest.fn();
    this.guilds = { cache: { first: () => ({
      id: 'guild-1',
      members: { cache: new Map() },
      channels: { cache: new Map(), find: () => null }
    })}};
    this.channels = { cache: new Map() };
    this.user = { tag: 'TestBot#0000' };
  }
}
class Chainable {
  setCustomId() { return this; }
  setLabel() { return this; }
  setStyle() { return this; }
  setTitle() { return this; }
  addComponents() { return this; }
  setColor() { return this; }
  setDescription() { return this; }
  addFields() { return this; }
  setFields() { return this; }
  setURL() { return this; }
}
const fakeRoutes = { applicationGuildCommands: jest.fn(() => 'route') };
class FakeREST { constructor(){ this.put = jest.fn(async () => {}); } }
class FakeSlash {
  constructor(){ this._json = {}; }
  setName(){ return this; }
  setDescription(){ return this; }
  addStringOption(){ return this; }
  addUserOption(){ return this; }
  toJSON(){ return this._json; }
}
const PermissionsBitField = { Flags: { ManageMessages: 1 } };

jest.mock('discord.js', () => ({
  Client: FakeClient,
  GatewayIntentBits: { Guilds: 1, GuildMembers: 2, GuildMessages: 4, MessageContent: 8 },
  Partials: { Channel: 1 },
  EmbedBuilder: Chainable,
  ActionRowBuilder: Chainable,
  ButtonBuilder: Chainable,
  ButtonStyle: { Primary: 1, Secondary: 2, Link: 3 },
  ModalBuilder: Chainable,
  TextInputBuilder: Chainable,
  TextInputStyle: { Short: 1 },
  PermissionsBitField,
  REST: FakeREST,
  Routes: fakeRoutes,
  SlashCommandBuilder: FakeSlash
}));

// Sheets mocked so handlers can run without Google API
jest.mock('../sheets.js', () => ({
  ensureBotMessagesSheet: jest.fn(async () => {}),
  getMessageLinks: jest.fn(async () => new Map()),
  getFixtures: jest.fn(async () => [
    ['Monday','A vs B','12:00'],
    ['Tuesday','C vs D','13:00']
  ]),
  getPredictions: jest.fn(async () => []),
  updatePrediction: jest.fn(async () => {}),
  setFinalScore: jest.fn(async () => {})
}));

// Import the real index.js (this will register the interactionCreate handler into capturedHandlers)
import '../index.js';

function makeButtonInteraction(customId) {
  const replies = {
    reply: jest.fn(async () => {}),
    editReply: jest.fn(async () => {}),
    deferReply: jest.fn(async () => {})
  };
  return {
    isButton: () => true,
    isChatInputCommand: () => false,
    isModalSubmit: () => false,
    customId,
    channelId: 'chan-1',
    message: { id: 'msg-1' },
    user: { id: 'user-1', send: jest.fn(async () => {}) },
    ...replies
  };
}

describe('Protected button flows', () => {
  test('predict_now_* → showModal once; NO reply/defer/edit', async () => {
    const showModal = jest.fn(async () => {});
    const interaction = {
      ...makeButtonInteraction('predict_now_0_123_456'),
      showModal
    };
    await capturedHandlers['interactionCreate'](interaction);

    expect(showModal).toHaveBeenCalledTimes(1);
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  test('predict_dm_* → reply(ephemeral) once; user.send once; editReply once', async () => {
    const interaction = makeButtonInteraction('predict_dm_0_123_456');
    await capturedHandlers['interactionCreate'](interaction);

    expect(interaction.reply).toHaveBeenCalledTimes(1);
    expect(interaction.reply.mock.calls[0][0]).toMatchObject({ ephemeral: true });
    expect(interaction.user.send).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
  });

  test('remind_later_* → reply(ephemeral) once', async () => {
    const interaction = makeButtonInteraction('remind_later_0');
    await capturedHandlers['interactionCreate'](interaction);

    expect(interaction.reply).toHaveBeenCalledTimes(1);
    expect(interaction.reply.mock.calls[0][0]).toMatchObject({ ephemeral: true });
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(interaction.deferReply).not.toHaveBeenCalled();
  });
});
