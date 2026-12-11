// For browser tests only: a throwaway database, an Admin, and a pretend Google.
import '../test/fakeGoogle.js';
import { startWorld } from '../test/helpers.js';
import { createApp } from '../src/app.js';
import { setAdmin } from '../src/services/admins.js';

if (process.env.NODE_ENV === 'production') throw new Error('Never run this in production');

const { config } = await startWorld({ APP_ORIGIN: process.env.APP_ORIGIN ?? 'http://localhost:3100' });
await setAdmin({ email: 'admin@example.com', name: 'Admin' });
createApp({ config }).listen(4100, '127.0.0.1');
