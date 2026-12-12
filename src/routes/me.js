import { Router } from 'express';
import { User } from '../models/index.js';
import { allow, body, signedIn } from '../middleware/index.js';
import { changePassword } from '../services/passwords.js';
import { ok } from './http.js';
import { schemas } from './schemas.js';

/** Their own details, so the name here is the real one. */
const view = ({ id, name, role, language, username, email }) => ({ id, name, role, language, ...(role === 'PARTICIPANT' ? { username } : { email }) });

export function meRoutes() {
  const r = Router();
  r.get('/', (req, res) => ok(res, req.user ? view(req.user) : null));
  r.patch('/language', signedIn, body(schemas.language), async (req, res) => {
    await User.updateOne({ _id: req.user._id }, req.body);
    ok(res);
  });
  r.post('/password', signedIn, allow('ADMIN', 'MENTOR'), body(schemas.changePassword), async (req, res) => {
    await changePassword(req.user, req.sessionId, req.body);
    ok(res);
  });
  return r;
}
