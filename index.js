require('dotenv').config();
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
} = require('discord.js');
const fetch = (url, options) =>
  import('node-fetch').then(({ default: fetch }) => fetch(url, options));
const RSSParser = require('rss-parser');
const cron = require('node-cron');
const parser = new RSSParser();

// ---- ENV ----
const {
  DISCORD_TOKEN,
  DISCORD_CLIENT_ID,
  DISCORD_GUILD_ID,
  OPENAI_API_KEY,
  PREMARKET_CHANNEL_ID,
  POSTMARKET_CHANNEL_ID,
} = process.env;

if (
  !DISCORD_TOKEN ||
  !DISCORD_CLIENT_ID ||
  !DISCORD_GUILD_ID ||
  !OPENAI_API_KEY
) {
  console.error(
    'Missing env vars. Need DISCORD_TOKEN, DISCORD_CLIENT_ID, DISCORD_GUILD_ID, OPENAI_API_KEY.',
  );
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

// ---- SLASH COMMANDS ----
const commands = [
  new SlashCommandBuilder()
    .setName('today')
    .setDescription("Get today's India market brief (news + sentiment)."),
].map((cmd) => cmd.toJSON());

async function registerCommands() {
  try {
    const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
    console.log('Registering slash commands...');
    await rest.put(
      Routes.applicationGuildCommands(DISCORD_CLIENT_ID, DISCORD_GUILD_ID),
      { body: commands },
    );
    console.log('Slash commands registered.');
  } catch (err) {
    console.error('Error registering commands:', err);
  }
}

// ---- NEWS SOURCES ----
const NEWS_FEEDS = [
  'https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms',
  'https://www.moneycontrol.com/rss/MCtopnews.xml',
];

// ---- HELPERS ----
async function fetchNewsItems(limit = 30) {
  const allItems = [];
  for (const feedUrl of NEWS_FEEDS) {
    try {
      const feed = await parser.parseURL(feedUrl);
      if (feed.items && feed.items.length) {
        allItems.push(
          ...feed.items.map((item) => ({
            title: item.title || '',
            link: item.link || '',
            pubDate: item.pubDate ? new Date(item.pubDate) : new Date(),
          })),
        );
      }
    } catch (err) {
      console.error('Error fetching RSS:', feedUrl, err.message);
    }
  }

  allItems.sort((a, b) => b.pubDate - a.pubDate);
  return allItems.slice(0, limit);
}

async function callOpenAI(systemPrompt, userPrompt) {
  const url = 'https://api.openai.com/v1/chat/completions';

  const body = {
    model: 'gpt-4.1-mini',
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    max_tokens: 400,
    temperature: 0.3,
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`OpenAI error: ${res.status} ${text}`);
  }

  const data = await res.json();
  return data.choices[0]?.message?.content?.trim() || 'No summary.';
}

async function buildTodaySummary() {
  const items = await fetchNewsItems(40);
  if (!items.length) {
    return 'No recent headlines found.';
  }

  const headlines = items
    .slice(0, 15)
    .map((i, idx) => `${idx + 1}. ${i.title}`)
    .join('\n');

  const systemPrompt = `
You summarise Indian stock market news for retail traders.
Rules:
- 5–7 bullet points
- Max 20 words each
- Mention sector impact when obvious (IT, Banks, Auto, Metals, Pharma, etc.)
- Add an overall sentiment tag at end: [Positive] / [Negative] / [Neutral]
- No stock tips, no price targets, no guaranteed returns.
- Keep language simple and clean.
`.trim();

  const userPrompt = `
Use these headlines to create today's India market brief:

${headlines}
`.trim();

  return callOpenAI(systemPrompt, userPrompt);
}

// ---- SCHEDULED SENDERS ----
async function sendPreMarketBrief() {
  if (!PREMARKET_CHANNEL_ID) {
    console.warn('PREMARKET_CHANNEL_ID not set, skipping pre-market brief.');
    return;
  }
  try {
    const channel = await client.channels.fetch(PREMARKET_CHANNEL_ID);
    const summary = await buildTodaySummary();
    await channel.send(`**📈 Pre-Market Brief**\n\n${summary}`);
    console.log('Pre-market brief sent.');
  } catch (err) {
    console.error('Error sending pre-market brief:', err);
  }
}

async function sendPostMarketBrief() {
  if (!POSTMARKET_CHANNEL_ID) {
    console.warn('POSTMARKET_CHANNEL_ID not set, skipping post-market brief.');
    return;
  }
  try {
    const channel = await client.channels.fetch(POSTMARKET_CHANNEL_ID);
    const summary = await buildTodaySummary();
    await channel.send(`**📉 Post-Market Brief**\n\n${summary}`);
    console.log('Post-market brief sent.');
  } catch (err) {
    console.error('Error sending post-market brief:', err);
  }
}

// ---- INTERACTIONS (SLASH COMMANDS) ----
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName !== 'today') return;

  try {
    await interaction.deferReply();
    const summary = await buildTodaySummary();
    await interaction.editReply(`**📈 Today’s Market Brief**\n\n${summary}`);
  } catch (err) {
    console.error('Error in /today:', err);
    if (interaction.deferred) {
      await interaction.editReply(
        'Error while getting market brief. Try again later.',
      );
    } else {
      await interaction.reply({
        content: 'Error while getting market brief. Try again later.',
        ephemeral: true,
      });
    }
  }
});

// ---- STARTUP + CRON ----
client.once('ready', () => {
  console.log(`Logged in as ${client.user.tag}`);

  // 8:45 AM IST (Mon–Fri)
  cron.schedule(
  '45 8 * * 1-5',
  () => {
    console.log('Running pre-market cron job...');
    sendPreMarketBrief();
  },
  {
    timezone: 'Asia/Kolkata',
  }
);

cron.schedule(
  '45 15 * * 1-5',
  () => {
    console.log('Running post-market cron job...');
    sendPostMarketBrief();
  },
  {
    timezone: 'Asia/Kolkata',
  }
);

});

(async () => {
  await registerCommands();
  await client.login(DISCORD_TOKEN);
})();
