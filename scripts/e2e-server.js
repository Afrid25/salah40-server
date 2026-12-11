// For browser tests only: a throwaway database, an Admin, and a pretend Google.
import { createServer } from 'node:http';
import '../test/fakeGoogle.js';
import { startWorld } from '../test/helpers.js';
import { createApp } from '../src/app.js';
import { Enrollment, User } from '../src/models/index.js';
import { setAdmin } from '../src/services/admins.js';
import { createChildLogin } from '../src/services/childLogins.js';

if (process.env.NODE_ENV === 'production') throw new Error('Never run this in production');

const APP_ORIGIN = process.env.APP_ORIGIN ?? 'http://localhost:3100';
const { config } = await startWorld({ APP_ORIGIN });
await setAdmin({ email: 'admin@example.com', name: 'Admin' });

/** Until the mentor's screen for it exists, POST /?username=…&password=… gives the newest child a login. */
async function giveLogin(params) {
  const enrollment = await Enrollment.findOne().sort({ _id: -1 });
  const mentor = await User.findById(enrollment.mentorId);
  return createChildLogin(mentor, enrollment.id, { username: params.get('username'), password: params.get('password'), consent: true }, config);
}

createApp({ config }).listen(4100, '127.0.0.1');
createServer(async (req, res) => {
  try {
    const result = req.method === 'POST' ? await giveLogin(new URL(req.url, 'http://localhost').searchParams) : {};
    res.setHeader('content-type', 'application/json').end(JSON.stringify(result));
  } catch (error) {
    res.writeHead(500).end(String(error));
  }
}).listen(4101, '127.0.0.1');
