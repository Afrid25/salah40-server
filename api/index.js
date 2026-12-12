// The API on Vercel. Locally, src/server.js is used instead.
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connect } from '../src/db.js';

const config = loadConfig();

// One connection for as long as this copy lives, however many requests it answers.
let app;
const start = () => {
  app ??= connect(config.MONGODB_URI).then(() => createApp({ config })).catch((error) => {
    app = undefined; // so the next request tries again
    throw error;
  });
  return app;
};

export default async function handler(req, res) {
  let ready;
  try {
    ready = await start();
  } catch (error) {
    console.error(JSON.stringify({ level: 'error', event: 'database', name: error.name }));
    res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ success: false, data: null, error: { code: 'BUSY', details: null } }));
    return;
  }
  ready(req, res);
}
