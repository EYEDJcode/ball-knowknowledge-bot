// index.js (resilient + Sheets persistence for fixture message IDs)
import cron from 'node-cron';
import 'dotenv/config';
import { DateTime } from 'luxon';
import {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  PermissionsBitField,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  REST,
  Routes,
  SlashCommandBuilder
} from 'discord.js';
import { scorePick } from './utils.js';
import * as sheets from './sheets.js';

// ──────────────────────────────────────────────────────────────────────────────
// 0) Global error logging & tiny logger
// ──────────────────────────────────────────────────────────────────────────────
process.on('unhandledRejection', err => console.error(err));
function log(...args) { console.log(new Date().toISOString(), ...args); }

// ──────────────────────────────────────────────────────────────────────────────
// 1) RAM cache of fixture index → { channelId, messageId } (hydrated from Sheets)
// ──────────────────────────────────────────────────────────────────────────────
const fixtureMsgIndex = new Map();

// Throttle set to prevent duplicate DMs: key = `${userId}:${fixtureIndex}`
const dmSendGuard = new Set();

// ──────────────────────────────────────────────────────────────────────────────
// 2) Discord client
// ──────────────────────────────────────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Channel]
});

// ──────────────────────────────────────────────────────────────────────────────
// 3) Helpers
// ──────────────────────────────────────────────────────────────────────────────
async function adminAlert(err) {
  console.error(err);
  try {
    const ch = client.channels.cache.find(c => c.name === 'admin-alerts' && c.isTextBased());
    if (ch) await ch.send(`🚨 Error: ${err?.message || err}`);
  } catch {}
}

function weekKeyNow() {
  // Monday date in Europe/London, e.g. "2025-08-04"
  return DateTime.now().setZone('Europe/London').startOf('week').toISODate();
}

async function hydrateFixtureMapFromSheets() {
  try {
    const guild = client.guilds.cache.first();
    if (!guild) return;
    await sheets.ensureBotMessagesSheet();
    const links = await sheets.getMessageLinks({ guildId: guild.id, weekKey: weekKeyNow() });
    fixtureMsgIndex.clear();
    for (const [fi, rec] of links.entries()) fixtureMsgIndex.set(fi, rec);
    log(`Hydrated fixtureMsgIndex with ${fixtureMsgIndex.size} rows`);
  } catch (e) {
    await adminAlert(e);
  }
}

function _chunkButtons(buttons, size = 5) {
  const rows = [];
  for (let i = 0; i < buttons.length; i += size) {
    rows.push(new ActionRowBuilder().addComponents(...buttons.slice(i, i + size)));
  }
  return rows;
}

async function refreshFixturePredictionsField(fixtureIndex, channelId, messageId) {
  try {
    const [players] = await Promise.all([sheets.getPredictions()]);
    const guild = client.guilds.cache.first();
    const channel = guild?.channels.cache.get(channelId);
    if (!channel?.isTextBased()) return;
    const msg = await channel.messages.fetch(messageId).catch(() => null);
    if (!msg) return;

    const lines = [];
    for (const [uid, ...picks] of players) {
      const pick = picks[fixtureIndex];
      if (!pick) continue;
      const member = guild.members.cache.get(uid);
      const name = member?.user?.username || uid;
      lines.push(`• ${name}: ${pick}`);
    }

    let value = lines.length ? lines.join('\n') : '—';
    if (value.length > 1024) {
      let out = '';
      let used = 0;
      for (const line of lines) {
        if (out.length + line.length + 1 > 1000) break;
        out += (out ? '\n' : '') + line;
        used++;
      }
      value = `${out}\n… and ${lines.length - used} more`;
    }

    const original = msg.embeds?.[0];
    const embed = original ? EmbedBuilder.from(original) : new EmbedBuilder();
    const fields = [...(embed.data.fields || [])];
    const idx = fields.findIndex(f => f.name === 'Predictions');
    if (idx >= 0) fields[idx].value = value; else fields.push({ name: 'Predictions', value });
    embed.setFields(fields);
    await msg.edit({ embeds: [embed], components: msg.components });
  } catch (e) {
    await adminAlert(e);
  }
}

async function buildStandingsEmbed() {
  const [players, results] = await Promise.all([sheets.getPredictions(), sheets.getResults()]);
  const stats = players
    .map(([id, ...picks]) => {
      const m = client.guilds.cache.first()?.members.cache.get(id);
      const username = m?.user.username || id;
      const scores = picks.map((p, i) => scorePick(p, results[i] || ''));
      return { username, total: scores.reduce((a, b) => a + b, 0), gdCount: scores.filter(x => x === 2).length };
    })
    .sort((a, b) => b.total - a.total || b.gdCount - a.gdCount);

  const desc = stats.map((u, i) => `${i + 1}. **${u.username}** — ${u.total} pts (GD: ${u.gdCount})`).join('\n');
  return new EmbedBuilder()
    .setTitle('🏆 Daily Prediction League — Weekly Standings')
    .setColor('Gold')
    .setDescription(desc || 'No data yet.');
}

async function sendStandingsToChannel() {
  const embed = await buildStandingsEmbed();
  const components = [];
  if (process.env.STANDINGS_SHEET_URL) {
    components.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setLabel('View Full Standings').setStyle(ButtonStyle.Link).setURL(process.env.STANDINGS_SHEET_URL)
    ));
  }
  const ch = client.guilds.cache.find(g => g)?.channels.cache.find(c => c.name === 'standings' && c.isTextBased());
  if (ch) await ch.send({ embeds: [embed], components });
}

async function getStats(period, userId) {
  const [fixtures, players, results] = await Promise.all([sheets.getFixtures(), sheets.getPredictions(), sheets.getResults()]);
  const now = DateTime.now().setZone('Europe/London');
  const weekStart = now.startOf('week');
  const monthStart = now.startOf('month');
  const row = players.find(r => r[0] === userId);
  if (!row) return null;
  let total = 0, exact = 0, gd = 0;
  row.slice(1).forEach((pick, i) => {
    const kick = fixtures[i]?.[2] || '00:00';
    const [h, m] = kick.split(':').map(x => parseInt(x, 10) || 0);
    const dt = weekStart.plus({ days: i }).set({ hour: h, minute: m });
    if (period === 'month' && (dt < monthStart || dt > monthStart.endOf('month'))) return;
    const pts = scorePick(pick, results[i] || '');
    if (pts === 3) exact++;
    if (pts === 2) gd++;
    total += pts;
  });
  return { total, exact, gd };
}
function formatPeriod(p) { return p === 'all' ? 'All-Time' : p.charAt(0).toUpperCase() + p.slice(1); }

// ──────────────────────────────────────────────────────────────────────────────
// 4) Post-kickoff reports (≈90m) + channel summary
// ──────────────────────────────────────────────────────────────────────────────
async function sendPostKickoffReports() {
  log('↳ sendPostKickoffReports()');
  try {
    const [fixtures, players, results] = await Promise.all([sheets.getFixtures(), sheets.getPredictions(), sheets.getResults()]);
    const now = DateTime.now().setZone('Europe/London');
    const weekStart = now.startOf('week');
    const channel = client.guilds.cache.first()?.channels.cache.find(c => c.name === 'daily-predictions' && c.isTextBased());
    const summary = [];

    for (let i = 0; i < fixtures.length; i++) {
      const row = fixtures[i] || [];
      const match = row[1] || `Fixture #${i + 1}`;
      const kick = row[2] || '00:00';
      const reported = row[6];
      if (reported === 'TRUE') continue;

      const [h, m] = kick.split(':').map(x => parseInt(x, 10) || 0);
      const dt = weekStart.plus({ days: i }).set({ hour: h, minute: m });
      if (now.diff(dt, 'minutes').minutes < 90) continue;

      let exactCount = 0, gdCount = 0, outcomeCount = 0;
      for (const [uid, ...picks] of players) {
        const pick = picks[i] || '';
        const actual = results[i] || '';
        if (!pick || !actual) continue;
        if (pick === actual) exactCount++;
        else {
          const [pH, pA] = pick.split('-').map(Number);
          const [aH, aA] = actual.split('-').map(Number);
          if ((pH - pA) === (aH - aA)) gdCount++;
          else if (Math.sign(pH - pA) === Math.sign(aH - aA)) outcomeCount++;
        }
      }

      for (const [uid, ...picks] of players) {
        const pick = picks[i] || '';
        const actual = results[i] || '';
        const pts = scorePick(pick, actual);
        const member = client.guilds.cache.first()?.members.cache.get(uid);
        if (!member) continue;
        const embed = new EmbedBuilder()
          .setTitle(`📊 Post-Match Report: ${match}`)
          .setColor('Purple')
          .addFields(
            { name: 'Your Pick', value: pick || '—', inline: true },
            { name: 'Actual Result', value: actual || '—', inline: true },
            { name: 'Points', value: String(pts), inline: true },
            { name: 'Exact (3pt)', value: `${exactCount} players`, inline: true },
            { name: 'Margin (2pt)', value: `${gdCount} players`, inline: true },
            { name: 'Outcome (1pt)', value: `${outcomeCount} players`, inline: true }
          );
        try { await member.send({ embeds: [embed] }); } catch {}
      }

      summary.push(`• **${match}** → ${exactCount} exact, ${gdCount} margin, ${outcomeCount} outcome`);
      try { await sheets.markFixtureReported(i); } catch {}
    }

    if (summary.length && channel) {
      await channel.send({
        embeds: [new EmbedBuilder().setTitle('📰 Post-Match Summary').setColor('Blue').setDescription(summary.join('\n'))]
      });
    }
  } catch (err) {
    await adminAlert(err);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// 5) Hourly upcoming reminders (6h window)
// ──────────────────────────────────────────────────────────────────────────────
async function sendUpcomingReminders() {
  log('↳ sendUpcomingReminders()');
  try {
    const [fixtures, players] = await Promise.all([sheets.getFixtures(), sheets.getPredictions()]);
    const now = DateTime.now().setZone('Europe/London');
    const weekStart = now.startOf('week');

    for (let i = 0; i < fixtures.length; i++) {
      const [ , match, kick ] = fixtures[i] || [];
      if (!kick) continue;
      const [h, m] = kick.split(':').map(x => parseInt(x, 10) || 0);
      const dt = weekStart.plus({ days: i }).set({ hour: h, minute: m });
      const hoursTo = dt.diff(now, 'hours').hours;

      if (hoursTo < 0) continue; // already kicked off
      if (hoursTo > 5 && hoursTo <= 6) {
        for (const [uid, ...picks] of players) {
          if (picks[i]) continue; // already predicted
          const member = client.guilds.cache.first()?.members.cache.get(uid);
          if (!member) continue;

          const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`predict_now_${i}`).setLabel('Predict Now').setStyle(ButtonStyle.Primary)
          );

          try {
            await member.send({ content: `⏰ **${match}** kicks off in 6 hours!`, components: [row] });
          } catch {}
        }
      }
    }
  } catch (err) {
    await adminAlert(err);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// 6) Slash command registration
// ──────────────────────────────────────────────────────────────────────────────
const isDev = process.env.NODE_ENV === 'development';
(async () => {
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  const cmds = [
    new SlashCommandBuilder().setName('fixtures').setDescription('Show this week’s fixtures'),
    new SlashCommandBuilder()
      .setName('predict').setDescription('Submit your prediction')
      .addStringOption(o => o.setName('day').setDescription('Day').setRequired(true).addChoices(
        { name: 'Monday', value: 'Monday' },
        { name: 'Tuesday', value: 'Tuesday' },
        { name: 'Wednesday', value: 'Wednesday' },
        { name: 'Thursday', value: 'Thursday' },
        { name: 'Friday', value: 'Friday' },
        { name: 'Saturday', value: 'Saturday' },
        { name: 'Sunday', value: 'Sunday' }
      ))
      .addStringOption(o => o.setName('score').setDescription('e.g. 2-1').setRequired(true)),
    new SlashCommandBuilder()
      .setName('finalscore').setDescription('Admin only: record actual result')
      .addStringOption(o => o.setName('day').setDescription('Day').setRequired(true).addChoices(
        { name: 'Monday', value: 'Monday' },
        { name: 'Tuesday', value: 'Tuesday' },
        { name: 'Wednesday', value: 'Wednesday' },
        { name: 'Thursday', value: 'Thursday' },
        { name: 'Friday', value: 'Friday' },
        { name: 'Saturday', value: 'Saturday' },
        { name: 'Sunday', value: 'Sunday' }
      ))
      .addStringOption(o => o.setName('score').setDescription('e.g. 3-1').setRequired(true)),
    new SlashCommandBuilder().setName('initfixtures').setDescription('Admin only: pull & post fixtures'),
    new SlashCommandBuilder().setName('standings').setDescription('Post weekly standings'),
    new SlashCommandBuilder()
      .setName('mystats').setDescription('Show your stats for week, month, or all-time')
      .addStringOption(o => o.setName('period').setDescription('Period').setRequired(true).addChoices(
        { name: 'Week', value: 'week' },
        { name: 'Month', value: 'month' },
        { name: 'All-Time', value: 'all' }
      )),
    new SlashCommandBuilder()
      .setName('playerstats').setDescription('Show another player’s stats')
      .addUserOption(u => u.setName('user').setDescription('Player').setRequired(true))
      .addStringOption(o => o.setName('period').setDescription('Period').setRequired(true).addChoices(
        { name: 'Week', value: 'week' },
        { name: 'Month', value: 'month' },
        { name: 'All-Time', value: 'all' }
      ))
  ];
  if (isDev) cmds.push(new SlashCommandBuilder().setName('testreports').setDescription('DEBUG: Run post-match reports'));
  try {
    await rest.put(
      Routes.applicationGuildCommands(process.env.DISCORD_CLIENT_ID, process.env.DISCORD_GUILD_ID),
      { body: cmds.map(c => c.toJSON()) }
    );
    log('Slash commands registered');
  } catch (err) { console.error('Cmd registration failed', err); }
})();

// ──────────────────────────────────────────────────────────────────────────────
// 7) Interaction handler (buttons, modals, slash)
// ──────────────────────────────────────────────────────────────────────────────
client.on('interactionCreate', async interaction => {
  try {
    // ───────── Buttons ─────────
    if (interaction.isButton()) {
      // DM-only button to open modal (fixes loop): predict_dm_modalbtn_{idx}_{channelId}_{messageId}
      if (interaction.customId.startsWith('predict_dm_modalbtn_')) {
        const parts = interaction.customId.split('_');
        const idx = Number(parts[3]);
        const channelId = parts[4] && parts[4] !== '0' ? parts[4] : '';
        const messageId = parts[5] && parts[5] !== '0' ? parts[5] : '';

        const modal = new ModalBuilder()
          .setCustomId(`predict_dm_modal_${idx}_${channelId}_${messageId}`)
          .setTitle('Enter prediction');
        const input = new TextInputBuilder()
          .setCustomId('score_input')
          .setLabel('Score (e.g. 2-1)')
          .setStyle(TextInputStyle.Short)
          .setRequired(true);
        modal.addComponents(new ActionRowBuilder().addComponents(input));
        await interaction.showModal(modal);
        return;
      }

      // In-channel Predict Now: predict_now_{idx}(_{channelId}_{messageId})?
      if (interaction.customId.startsWith('predict_now_')) {
        const parts = interaction.customId.split('_');
        const idx = Number(parts[2]);

        // If IDs are missing (e.g., DM reminder button), resolve from our map (hydrate if needed)
        let channelId = parts[3];
        let messageId = parts[4];
        if (!channelId || !messageId) {
          let mapping = fixtureMsgIndex.get(idx);
          if (!mapping) {
            await hydrateFixtureMapFromSheets();
            mapping = fixtureMsgIndex.get(idx);
          }
          if (mapping) { channelId = mapping.channelId; messageId = mapping.messageId; }
        }

        const modal = new ModalBuilder()
          .setCustomId(`predict_modal_${idx}_${channelId || ''}_${messageId || ''}`)
          .setTitle('Enter prediction');
        const input = new TextInputBuilder()
          .setCustomId('score_input')
          .setLabel('Score (e.g. 2-1)')
          .setStyle(TextInputStyle.Short)
          .setRequired(true);
        modal.addComponents(new ActionRowBuilder().addComponents(input));
        await interaction.showModal(modal);
        return;
      }

      // Predict in DM → ACK immediately, then DM (throttled)
      // predict_dm_{idx}_{channelId}_{messageId}
      if (interaction.customId.startsWith('predict_dm_')) {
        const parts = interaction.customId.split('_');
        const idx = Number(parts[2]);
        const channelId = parts[3] || interaction.channelId || '0';
        const messageId = parts[4] || interaction.message?.id || '0';

        const guardKey = `${interaction.user.id}:${idx}`;
        if (dmSendGuard.has(guardKey)) {
          await interaction.reply({ content: '📩 DM already sent — check your inbox.', ephemeral: true });
          return;
        }
        dmSendGuard.add(guardKey);
        setTimeout(() => dmSendGuard.delete(guardKey), 8000);

        await interaction.reply({ content: '✉️ Sending you a DM…', ephemeral: true });

        const fixtures = await sheets.getFixtures();
        const [, match, kick] = fixtures[idx] || [];
        const dmRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`predict_dm_modalbtn_${idx}_${channelId}_${messageId}`)
            .setLabel('Open Prediction Modal')
            .setStyle(ButtonStyle.Primary)
        );

        try {
          await interaction.user.send({
            content: `Enter prediction for **${match || `Fixture #${idx + 1}`}** (${kick || 'TBC'} UK).`,
            components: [dmRow]
          });
          await interaction.editReply('📩 Check your DMs!');
        } catch {
          await interaction.editReply('❌ Could not DM you. Please check your DM settings.');
        }
        return;
      }

      // Remind Me Later — acknowledge
      if (interaction.customId.startsWith('remind_later_')) {
        await interaction.reply({ content: '👍 I’ll DM you a reminder before kickoff!', ephemeral: true });
        return;
      }

      // Predict Week in DM — ACK immediately (defer), then DM the batch
      if (interaction.customId === 'predict_week_dm') {
        await interaction.deferReply({ ephemeral: true });

        try {
          const [fixtures, players] = await Promise.all([
            sheets.getFixtures(),
            sheets.getPredictions()
          ]);
          const userRow = players.find(r => r[0] === interaction.user.id) || [];
          const picks = userRow.slice(1);

          // Ensure we have mappings if possible (used to update embeds after DM modal submit)
          if (!fixtureMsgIndex.size) await hydrateFixtureMapFromSheets();

          const buttons = [];
          for (let i = 0; i < fixtures.length; i++) {
            if (picks[i]) continue; // already predicted
            const mapping = fixtureMsgIndex.get(i);
            const channelId = mapping?.channelId || '0';
            const messageId = mapping?.messageId || '0';
            const label = fixtures[i]?.[1] ? `#${i + 1} – ${fixtures[i][1]}` : `Predict #${i + 1}`;

            buttons.push(
              new ButtonBuilder()
                .setCustomId(`predict_dm_modalbtn_${i}_${channelId}_${messageId}`)
                .setLabel(label)
                .setStyle(ButtonStyle.Primary)
            );
          }

          if (!buttons.length) {
            await interaction.editReply('✅ You’ve already predicted all fixtures!');
            return;
          }

          const rows = _chunkButtons(buttons, 5);
          await interaction.user.send({
            content: 'Enter your outstanding predictions below:',
            components: rows
          });

          await interaction.editReply(`📩 Sent you ${buttons.length} fixtures in one DM.`);
        } catch (err) {
          await interaction.editReply('❌ Could not DM you. Please check your DM settings.');
          await adminAlert(err);
        }
        return;
      }
    }

    // ───────── Modals ─────────
    if (interaction.isModalSubmit()) {
      // In-channel modal: predict_modal_{idx}_{channelId?}_{messageId?}
      if (interaction.customId.startsWith('predict_modal_')) {
        const parts = interaction.customId.split('_');
        const idx = Number(parts[2]);
        const channelId = parts[3];
        const messageId = parts[4];
        const score = interaction.fields.getTextInputValue('score_input');

        await interaction.reply({ content: '💾 Saving…', ephemeral: true });
        await sheets.updatePrediction(interaction.user.id, idx, score);
        await interaction.editReply(`✅ Saved: **${score}**`);

        if (channelId && messageId) {
          await refreshFixturePredictionsField(idx, channelId, messageId);
        } else if (fixtureMsgIndex.has(idx)) {
          const map = fixtureMsgIndex.get(idx);
          await refreshFixturePredictionsField(idx, map.channelId, map.messageId);
        }
        return;
      }

      // DM modal: predict_dm_modal_{idx}_{channelId}_{messageId}
      if (interaction.customId.startsWith('predict_dm_modal_')) {
        const parts = interaction.customId.split('_');
        const idx = Number(parts[3]);
        const channelId = parts[4] && parts[4] !== '0' ? parts[4] : '';
        const messageId = parts[5] && parts[5] !== '0' ? parts[5] : '';
        const score = interaction.fields.getTextInputValue('score_input');

        await interaction.reply({ content: '💾 Saving…', ephemeral: true });
        await sheets.updatePrediction(interaction.user.id, idx, score);
        await interaction.editReply(`✅ Saved: **${score}**`);

        if (channelId && messageId) {
          await refreshFixturePredictionsField(idx, channelId, messageId);
        } else if (fixtureMsgIndex.has(idx)) {
          const map = fixtureMsgIndex.get(idx);
          await refreshFixturePredictionsField(idx, map.channelId, map.messageId);
        }
        return;
      }
    }

    // ───────── Slash Commands ─────────
    if (!interaction.isChatInputCommand()) return;
    const cmd = interaction.commandName;

    // /fixtures — post embeds + buttons in current channel (persist IDs)
    if (cmd === 'fixtures') {
      await interaction.deferReply({ ephemeral: true });

      const fx = await sheets.getFixtures();
      for (let i = 0; i < fx.length; i++) {
        const [day, match, kick, hfg = '—', afg = '—'] = fx[i] || [];
        const embed = new EmbedBuilder()
          .setTitle(`— ${day || `Day ${i + 1}`} —`)
          .addFields(
            { name: 'Kickoff (UK)', value: `${kick || 'TBC'} UK`, inline: true },
            { name: 'Fixture', value: match || 'TBC', inline: true },
            { name: 'Form', value: `${hfg} | ${afg}`, inline: true },
            { name: 'Predictions', value: '—' }
          )
          .setColor('Green');

        const sent = await interaction.channel.send({ embeds: [embed] });
        fixtureMsgIndex.set(i, { channelId: sent.channel.id, messageId: sent.id });

        const guild = interaction.guild || client.guilds.cache.first();
        if (guild) {
          await sheets.upsertMessageLink({
            guildId: guild.id,
            weekKey: weekKeyNow(),
            fixtureIndex: i,
            channelId: sent.channel.id,
            messageId: sent.id
          });
        }

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`predict_now_${i}_${sent.channel.id}_${sent.id}`).setLabel('Predict Now').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId(`predict_dm_${i}_${sent.channel.id}_${sent.id}`).setLabel('Predict in DM').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(`remind_later_${i}`).setLabel('Remind Me Later').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId('predict_week_dm').setLabel('Predict Week in DM').setStyle(ButtonStyle.Secondary)
        );
        await sent.edit({ components: [row] });
      }

      await interaction.editReply('✅ Fixtures posted above!');
      return;
    }

    // /predict (classic)
    if (cmd === 'predict') {
      await interaction.deferReply({ ephemeral: true });
      const day = interaction.options.getString('day');
      const score = interaction.options.getString('score');
      const idx = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'].indexOf(day);
      await sheets.updatePrediction(interaction.user.id, idx, score);
      await interaction.editReply(`✅ Saved: **${day}** – **${score}**`);

      const mapping = fixtureMsgIndex.get(idx);
      if (mapping) await refreshFixturePredictionsField(idx, mapping.channelId, mapping.messageId);
      return;
    }

    // /finalscore
    if (cmd === 'finalscore') {
      if (!interaction.member?.permissions?.has(PermissionsBitField.Flags.ManageMessages)) {
        await interaction.reply({ content: '⛔ No permission', ephemeral: true });
        return;
      }
      await interaction.deferReply({ ephemeral: true });
      const day = interaction.options.getString('day');
      const score = interaction.options.getString('score');
      const idx = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'].indexOf(day);
      await sheets.setFinalScore(idx, score);
      await interaction.editReply(`✅ Final score for **${day}** set to **${score}**`);
      sendStandingsToChannel().catch(adminAlert);
      return;
    }

    // /initfixtures — admin-only; post to #daily-predictions and persist IDs
    if (cmd === 'initfixtures') {
      if (!interaction.member?.permissions?.has(PermissionsBitField.Flags.ManageMessages)) {
        await interaction.reply({ content: '⛔ No permission', ephemeral: true });
        return;
      }

      await interaction.reply({ content: '🔨 Posting fixtures…', ephemeral: true });

      const ch = interaction.guild?.channels.cache.find(c => c.name === 'daily-predictions' && c.isTextBased());
      if (!ch) {
        await interaction.followUp({ content: '❌ Could not find #daily-predictions channel', ephemeral: true });
        return;
      }

      // Unpin old fixture embeds
      try {
        const pinned = await ch.messages.fetchPinned();
        for (const m of pinned.values()) if (m.embeds.length) await m.unpin();
      } catch {}

      const fixtures = await sheets.getFixtures();
      fixtureMsgIndex.clear();

      for (let i = 0; i < fixtures.length; i++) {
        const [day, match, kick, hfg = '—', afg = '—'] = fixtures[i] || [];
        const embed = new EmbedBuilder()
          .setTitle(`— ${day || `Day ${i + 1}`} —`)
          .setColor('Green')
          .addFields(
            { name: 'Kickoff (UK)', value: `${kick || 'TBC'} UK`, inline: true },
            { name: 'Fixture', value: match || 'TBC', inline: true },
            { name: 'Form', value: `${hfg} | ${afg}`, inline: true },
            { name: 'Predictions', value: '—' }
          );

        const sent = await ch.send({ embeds: [embed] });
        fixtureMsgIndex.set(i, { channelId: sent.channel.id, messageId: sent.id });

        await sheets.upsertMessageLink({
          guildId: interaction.guild.id,
          weekKey: weekKeyNow(),
          fixtureIndex: i,
          channelId: sent.channel.id,
          messageId: sent.id
        });

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`predict_now_${i}_${sent.channel.id}_${sent.id}`).setLabel('Predict Now').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId(`predict_dm_${i}_${sent.channel.id}_${sent.id}`).setLabel('Predict in DM').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(`remind_later_${i}`).setLabel('Remind Me Later').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId('predict_week_dm').setLabel('Predict Week in DM').setStyle(ButtonStyle.Secondary)
        );
        await sent.edit({ components: [row] });
      }

      await interaction.followUp({ content: '✅ Fixtures posted!', ephemeral: true });
      return;
    }

    // /standings
    if (cmd === 'standings') {
      const embed = await buildStandingsEmbed();
      await interaction.reply({ embeds: [embed] });
      return;
    }

    // /mystats
    if (cmd === 'mystats') {
      await interaction.deferReply({ ephemeral: true });
      const per = interaction.options.getString('period') || 'week';
      const st = await getStats(per, interaction.user.id);
      if (!st) { await interaction.editReply('No predictions found.'); return; }
      const oc = st.total - st.exact * 3 - st.gd * 2;
      const embed = new EmbedBuilder()
        .setTitle(`${interaction.user.username}’s ${formatPeriod(per)} Stats`)
        .addFields(
          { name: 'Total Points', value: `${st.total}` },
          { name: 'Exact Score (3pt)', value: `${st.exact}` },
          { name: 'Exact Margin (2pt)', value: `${st.gd}` },
          { name: 'Outcome (1pt)', value: `${Math.max(0, oc)}` }
        );
      await interaction.editReply({ embeds: [embed] });
      return;
    }

    // /playerstats
    if (cmd === 'playerstats') {
      await interaction.deferReply({ ephemeral: true });
      const user = interaction.options.getUser('user');
      const per = interaction.options.getString('period') || 'week';
      const st = await getStats(per, user.id);
      if (!st) { await interaction.editReply('No predictions for that user.'); return; }
      const oc = st.total - st.exact * 3 - st.gd * 2;
      const embed = new EmbedBuilder()
        .setTitle(`${user.username}’s ${formatPeriod(per)} Stats`)
        .addFields(
          { name: 'Total Points', value: `${st.total}` },
          { name: 'Exact Score (3pt)', value: `${st.exact}` },
          { name: 'Exact Margin (2pt)', value: `${st.gd}` },
          { name: 'Outcome (1pt)', value: `${Math.max(0, oc)}` }
        );
      await interaction.editReply({ embeds: [embed] });
      return;
    }

    // dev: /testreports
    if (interaction.isChatInputCommand() && interaction.commandName === 'testreports') {
      await interaction.deferReply({ ephemeral: true });
      await sendPostKickoffReports();
      await interaction.editReply('✅ Sent post-match reports (if any were due).');
      return;
    }
  } catch (err) {
    await adminAlert(err);
    if (!interaction.replied && !interaction.deferred && interaction.isChatInputCommand()) {
      try { await interaction.reply({ content: '❌ An error occurred', ephemeral: true }); } catch {}
    }
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// 8) Schedule cron jobs on ready + hydrate map from Sheets
// ──────────────────────────────────────────────────────────────────────────────
client.once('ready', async () => {
  log(`Logged in as ${client.user.tag}`);
  await hydrateFixtureMapFromSheets();
  cron.schedule('0 * * * *', () => sendUpcomingReminders().catch(adminAlert)); // hourly
  let flip = false;
  cron.schedule('* * * * *', () => { flip = !flip; if (flip) sendPostKickoffReports().catch(adminAlert); }); // ~every 2 min
});

// ──────────────────────────────────────────────────────────────────────────────
// 9) Login
// ──────────────────────────────────────────────────────────────────────────────
client.login(process.env.DISCORD_TOKEN);
