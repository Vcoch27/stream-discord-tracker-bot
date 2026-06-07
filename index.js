require('dotenv').config();

const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  ChannelType,
} = require('discord.js');

const Database = require('better-sqlite3');
const db = new Database('stream_tracker.db');
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  guild_id TEXT PRIMARY KEY,
  voice_channel_id TEXT
);

CREATE TABLE IF NOT EXISTS stream_time (
  guild_id TEXT,
  user_id TEXT,
  total_seconds INTEGER DEFAULT 0,
  PRIMARY KEY (guild_id, user_id)
);

CREATE TABLE IF NOT EXISTS active_streams (
  guild_id TEXT,
  user_id TEXT,
  channel_id TEXT,
  started_at INTEGER,
  PRIMARY KEY (guild_id, user_id)
);
`);

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

const DEBUG = process.env.DEBUG_STREAM !== 'false';

function logDebug(message, data) {
  if (!DEBUG) return;

  if (data === undefined) {
    console.log(`[debug] ${message}`);
    return;
  }

  console.log(`[debug] ${message}`, data);
}

function getTrackedRoom(guildId) {
  return db.prepare('SELECT voice_channel_id FROM settings WHERE guild_id = ?').get(guildId)
    ?.voice_channel_id;
}

function getActiveStream(guildId, userId) {
  return db
    .prepare('SELECT * FROM active_streams WHERE guild_id = ? AND user_id = ?')
    .get(guildId, userId);
}

function startStream(guildId, userId, channelId) {
  const startedAt = Date.now();
  const exists = getActiveStream(guildId, userId);

  if (exists) {
    db.prepare(
      `
      UPDATE active_streams
      SET channel_id = ?, started_at = ?
      WHERE guild_id = ? AND user_id = ?
    `
    ).run(channelId, startedAt, guildId, userId);

    logDebug('SQL UPDATE active_streams because an existing active row was out of sync', {
      previous: exists,
      next: { guildId, userId, channelId, startedAt },
    });
    return true;
  }

  db.prepare(
    `
    INSERT INTO active_streams (guild_id, user_id, channel_id, started_at)
    VALUES (?, ?, ?, ?)
  `
  ).run(guildId, userId, channelId, startedAt);

  logDebug('SQL INSERT active_streams', { guildId, userId, channelId, startedAt });
  return true;
}

function stopStream(guildId, userId) {
  const active = getActiveStream(guildId, userId);

  if (!active) {
    logDebug('stopStream skipped because no active stream exists', { guildId, userId });
    return false;
  }

  const seconds = Math.max(0, Math.floor((Date.now() - active.started_at) / 1000));

  db.prepare(
    `
    INSERT INTO stream_time (guild_id, user_id, total_seconds)
    VALUES (?, ?, ?)
    ON CONFLICT(guild_id, user_id)
    DO UPDATE SET total_seconds = total_seconds + excluded.total_seconds
  `
  ).run(guildId, userId, seconds);

  db.prepare('DELETE FROM active_streams WHERE guild_id = ? AND user_id = ?').run(guildId, userId);

  logDebug('SQL UPSERT stream_time and DELETE active_streams', {
    guildId,
    userId,
    channelId: active.channel_id,
    startedAt: active.started_at,
    seconds,
  });

  return true;
}

function getElapsedActiveSeconds(active) {
  return Math.max(0, Math.floor((Date.now() - active.started_at) / 1000));
}

function getLeaderboardRows(guildId) {
  const totals = new Map();

  const storedRows = db
    .prepare(
      `
      SELECT user_id, total_seconds
      FROM stream_time
      WHERE guild_id = ?
    `
    )
    .all(guildId);

  for (const row of storedRows) {
    totals.set(row.user_id, {
      user_id: row.user_id,
      total_seconds: row.total_seconds,
      active_seconds: 0,
    });
  }

  const activeRows = db
    .prepare(
      `
      SELECT user_id, started_at
      FROM active_streams
      WHERE guild_id = ?
    `
    )
    .all(guildId);

  for (const active of activeRows) {
    const current = totals.get(active.user_id) || {
      user_id: active.user_id,
      total_seconds: 0,
      active_seconds: 0,
    };

    const activeSeconds = getElapsedActiveSeconds(active);
    current.total_seconds += activeSeconds;
    current.active_seconds += activeSeconds;
    totals.set(active.user_id, current);
  }

  return [...totals.values()]
    .sort((a, b) => b.total_seconds - a.total_seconds)
    .slice(0, 10);
}

function formatTime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;

  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

const commands = [
  new SlashCommandBuilder()
    .setName('setroom')
    .setDescription('Chon voice room de theo doi thoi gian stream')
    .addChannelOption((option) =>
      option.setName('room').setDescription('Voice channel can theo doi').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('leaderboard')
    .setDescription('Xem bang xep hang thoi gian stream'),

  new SlashCommandBuilder().setName('me').setDescription('Xem thoi gian stream cua ban'),

  new SlashCommandBuilder().setName('reset').setDescription('Reset toan bo bang xep hang'),
].map((command) => command.toJSON());

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(process.env.TOKEN);

  await rest.put(Routes.applicationGuildCommands(process.env.CLIENT_ID, process.env.GUILD_ID), {
    body: commands,
  });
}

client.once('ready', async () => {
  console.log(`Bot online: ${client.user.tag}`);
  console.log(
    `Intents loaded: Guilds=${GatewayIntentBits.Guilds}, GuildVoiceStates=${GatewayIntentBits.GuildVoiceStates}`
  );
  logDebug('Configured tracked rooms', db.prepare('SELECT * FROM settings').all());
  logDebug('Open active streams on startup', db.prepare('SELECT * FROM active_streams').all());

  await registerCommands();
  console.log('Slash commands registered.');
});

client.on('voiceStateUpdate', (oldState, newState) => {
  const guildId = newState.guild.id;
  const userId = newState.id;
  const userTag = newState.member?.user?.tag || oldState.member?.user?.tag || userId;

  const oldChannel = oldState.channelId;
  const newChannel = newState.channelId;

  // discord.js maps Discord's raw self_stream payload field to VoiceState.streaming.
  const wasStreaming = Boolean(oldState.streaming);
  const isStreaming = Boolean(newState.streaming);

  logDebug('voiceStateUpdate received', {
    guildId,
    userId,
    userTag,
    oldChannel,
    newChannel,
    oldStreaming: oldState.streaming,
    newStreaming: newState.streaming,
    oldSelfVideo: oldState.selfVideo,
    newSelfVideo: newState.selfVideo,
    oldSelfStream: oldState.self_stream,
    newSelfStream: newState.self_stream,
  });

  if (newState.member?.user?.bot) {
    logDebug('ignored bot voice state', { userId, userTag });
    return;
  }

  const trackedRoom = getTrackedRoom(guildId);
  if (!trackedRoom) {
    logDebug('ignored because no tracked room is configured for guild', { guildId });
    return;
  }

  const wasInTrackedRoom = oldChannel === trackedRoom;
  const isInTrackedRoom = newChannel === trackedRoom;
  const wasTrackedAndStreaming = wasInTrackedRoom && wasStreaming;
  const isTrackedAndStreaming = isInTrackedRoom && isStreaming;
  const activeStream = getActiveStream(guildId, userId);

  logDebug('voiceStateUpdate decision input', {
    trackedRoom,
    wasInTrackedRoom,
    isInTrackedRoom,
    wasTrackedAndStreaming,
    isTrackedAndStreaming,
    hasActiveStream: Boolean(activeStream),
    activeStream,
  });

  if (wasStreaming && !isStreaming) {
    logDebug('streaming flag changed from true to false', {
      userId,
      oldChannel,
      newChannel,
      trackedRoom,
      hasActiveStream: Boolean(activeStream),
    });
  }

  if (!wasTrackedAndStreaming && isTrackedAndStreaming) {
    const started = startStream(guildId, userId, newChannel);
    logDebug(started ? 'stream tracking started' : 'stream tracking was already active', {
      userId,
      channelId: newChannel,
    });
    return;
  }

  if ((wasTrackedAndStreaming || activeStream) && !isTrackedAndStreaming) {
    const stopped = stopStream(guildId, userId);
    logDebug(stopped ? 'stream tracking stopped' : 'stream tracking stop had no active row', {
      userId,
      oldChannel,
      newChannel,
      wasStreaming,
      isStreaming,
      reason: activeStream
        ? 'active stream exists but user is no longer streaming in tracked room'
        : 'voice state transitioned out of streaming in tracked room',
    });
    return;
  }

  logDebug('no stream tracking change needed', { userId });
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  const guildId = interaction.guild.id;

  if (interaction.commandName === 'setroom') {
    const room = interaction.options.getChannel('room');

    if (![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(room.type)) {
      await interaction.reply({ content: 'Vui long chon voice channel hoac stage channel.', ephemeral: true });
      return;
    }

    db.prepare(
      `
      INSERT INTO settings (guild_id, voice_channel_id)
      VALUES (?, ?)
      ON CONFLICT(guild_id)
      DO UPDATE SET voice_channel_id = excluded.voice_channel_id
    `
    ).run(guildId, room.id);

    logDebug('SQL UPSERT settings', { guildId, voiceChannelId: room.id, roomName: room.name });
    await interaction.reply(`Da set room theo doi: ${room}`);
  }

  if (interaction.commandName === 'leaderboard') {
    const rows = getLeaderboardRows(guildId);

    logDebug('SQL SELECT leaderboard', { guildId, rows });

    if (rows.length === 0) {
      await interaction.reply('Chua co du lieu stream nao.');
      return;
    }

    const text = rows
      .map((row, index) => {
        const activeLabel = row.active_seconds > 0 ? ' (dang stream)' : '';
        return `**${index + 1}.** <@${row.user_id}> - ${formatTime(row.total_seconds)}${activeLabel}`;
      })
      .join('\n');

    const embed = new EmbedBuilder()
      .setTitle('Bang xep hang thoi gian stream')
      .setDescription(text)
      .setColor(0x5865f2);

    await interaction.reply({ embeds: [embed] });
  }

  if (interaction.commandName === 'me') {
    const row = db
      .prepare(
        `
      SELECT total_seconds
      FROM stream_time
      WHERE guild_id = ? AND user_id = ?
    `
      )
      .get(guildId, interaction.user.id);

    const seconds = row?.total_seconds || 0;
    const active = getActiveStream(guildId, interaction.user.id);
    const activeSeconds = active ? getElapsedActiveSeconds(active) : 0;
    const totalSeconds = seconds + activeSeconds;
    logDebug('SQL SELECT me', {
      guildId,
      userId: interaction.user.id,
      row,
      active,
      activeSeconds,
      totalSeconds,
    });

    await interaction.reply(`Ban da stream tong cong: **${formatTime(totalSeconds)}**`);
  }

  if (interaction.commandName === 'reset') {
    db.prepare('DELETE FROM stream_time WHERE guild_id = ?').run(guildId);
    db.prepare('DELETE FROM active_streams WHERE guild_id = ?').run(guildId);
    logDebug('SQL DELETE reset', { guildId });

    await interaction.reply('Da reset bang xep hang.');
  }
});

client.login(process.env.TOKEN);
