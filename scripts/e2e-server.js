// For browser tests only: a throwaway database, one invited Admin, and readable email.
import { createServer } from 'node:http';
import { startWorld } from '../test/helpers.js';
import { createApp } from '../src/app.js';
import { inviteAdmin } from '../src/services/auth.js';

if (process.env.NODE_ENV === 'production') throw new Error('Never run this in production');

const APP_ORIGIN = process.env.APP_ORIGIN ?? 'http://localhost:3100';
const world = await startWorld({ APP_ORIGIN });
const { token } = await inviteAdmin({ email: 'admin@example.com', name: 'Admin' });
const mail = [{ to: 'admin@example.com', text: `${APP_ORIGIN}/accept-invite#${token}` }];

createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify(mail))).listen(4101, '127.0.0.1');
createApp({ config: world.config, mailer: { send: async (m) => { mail.push(m); } } }).listen(4100, '127.0.0.1');
