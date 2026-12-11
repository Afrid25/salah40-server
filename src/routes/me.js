import { Router } from 'express';
import { User } from '../models/index.js';
import { body, signedIn } from '../middleware/index.js';
import { ok } from './http.js';
import { schemas } from './schemas.js';

const view = ({ id, name, role, language }) => ({ id, name, role, language });

export function meRoutes() {
  const r = Router();
  r.get('/', (req, res) => ok(res, req.user ? view(req.user) : null));
  r.patch('/language', signedIn, body(schemas.language), async (req, res) => {
    await User.updateOne({ _id: req.user._id }, req.body);
    ok(res);
  });
  return r;
}
