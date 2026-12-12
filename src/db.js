import mongoose from 'mongoose';
import './models/index.js';

// A dead connection must fail well inside the 30 seconds after which the proxy in front gives up.
// On Vercel many copies run at once and share the few hundred connections a free database allows.
const OPTIONS = {
  serverSelectionTimeoutMS: 8_000, socketTimeoutMS: 20_000, maxPoolSize: process.env.VERCEL ? 5 : 20,
  autoIndex: false, autoCreate: false, // buildIndexes does it, not every start
};

export const connect = (uri) => mongoose.connect(uri, OPTIONS);

/** Run by set-admin, the local server's start and the daily job; never by a visitor's request. Safe to repeat. */
export const buildIndexes = () => Promise.all(Object.values(mongoose.models).map((m) => m.createIndexes()));
