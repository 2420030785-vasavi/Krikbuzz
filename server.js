'use strict';

const config = require('./src/config');
const { createApp } = require('./src/app');
const llm = require('./src/llm');

const instance = createApp();

async function main() {
  const port = await instance.start(config.PORT);
  const driver = instance.db.getDriver();
  const aiProvider = llm.getProvider();

  console.log(`Krikbuzz Live listening on http://localhost:${port}`);
  console.log(`Database: ${driver === 'postgres' ? 'PostgreSQL (DATABASE_URL)' : `SQLite local fallback (${config.DB_FILE})`}`);
  console.log(`AI provider: ${aiProvider ? `${aiProvider.name} (${aiProvider.model})` : 'disabled (using grounded templates & deterministic guardrails)'}`);
  console.log(`WebSocket: ws://localhost:${port}/ws?matchId=${config.DEFAULT_MATCH_ID}&since=0`);
}

main().catch((err) => {
  console.error('Failed to start server:', err?.message || err);
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    console.log(`\nReceived ${sig}, shutting down gracefully...`);
    await instance.close();
    process.exit(0);
  });
}
