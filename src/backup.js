import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import mongoose from 'mongoose';

const { MongoClient, BSON: { EJSON } } = mongoose.mongo;
const BATCH = 500;
const MANIFEST = 'manifest.json';
const FILE = (name) => `${name}.jsonl`;

/** The database a URI names. A URI without one is refused, so nothing lands in "test" by accident. */
export function databaseOf(uri) {
  const name = new URL(uri.replace(/^mongodb(\+srv)?:/, 'http:')).pathname.slice(1);
  if (!name) throw new Error('The connection string must name a database, e.g. …mongodb.net/salah40');
  return name;
}

const stamp = (date) => date.toISOString().slice(0, 16).replace(':', '-');

/**
 * Copies every collection, one document per line in canonical Extended JSON, so ids, dates and numbers
 * come back exactly. Only reads, from a secondary when there is one. Returns the folder and the counts.
 */
export async function backup({ uri, into, now = new Date() }) {
  const database = databaseOf(uri);
  const client = await MongoClient.connect(uri, { readPreference: 'secondaryPreferred', appName: 'salah40-backup' });
  try {
    const db = client.db(database);
    const folder = join(into, `${database}-${stamp(now)}`);
    await mkdir(folder, { recursive: true });
    const counts = {};
    const names = (await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.')).sort();
    for (const name of names) {
      const out = createWriteStream(join(folder, FILE(name)));
      let n = 0;
      for await (const doc of db.collection(name).find({}, { batchSize: 1000 })) {
        if (!out.write(`${EJSON.stringify(doc, { relaxed: false })}\n`)) await once(out, 'drain');
        n += 1;
      }
      out.end();
      await once(out, 'finish');
      counts[name] = n;
    }
    await writeFile(join(folder, MANIFEST), JSON.stringify({ database, takenAt: now.toISOString(), counts }, null, 2));
    return { folder, counts };
  } finally {
    await client.close();
  }
}

async function* lines(path) {
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) if (line) yield line;
}

/**
 * Puts a backup into the database the URI names. Refused unless `confirm` is that database's name, and
 * refused if it already holds data, unless `replace` is set: then each collection in the backup is
 * emptied first. Indexes are not copied; the caller builds them.
 */
export async function restore({ uri, from, confirm, replace = false }) {
  const database = databaseOf(uri);
  if (confirm !== database) throw new Error(`Refused: type the target database's name to confirm (--confirm ${database})`);
  const manifest = JSON.parse(await readFile(join(from, MANIFEST), 'utf8'));
  const files = new Set(await readdir(from));
  const missing = Object.keys(manifest.counts).filter((name) => !files.has(FILE(name)));
  if (missing.length) throw new Error(`Refused: the backup is incomplete (${missing.join(', ')})`);
  const client = await MongoClient.connect(uri, { appName: 'salah40-restore' });
  try {
    const db = client.db(database);
    const holding = [];
    for (const name of Object.keys(manifest.counts)) if (await db.collection(name).estimatedDocumentCount() > 0) holding.push(name);
    if (holding.length && !replace) throw new Error(`Refused: the target already holds data (${holding.join(', ')}). Add --replace to empty those collections first`);
    const counts = {};
    for (const name of Object.keys(manifest.counts)) {
      const collection = db.collection(name);
      if (replace) await collection.deleteMany({});
      let batch = [];
      let n = 0;
      const flush = async () => { if (batch.length) await collection.insertMany(batch, { ordered: false }); n += batch.length; batch = []; };
      for await (const line of lines(join(from, FILE(name)))) {
        batch.push(EJSON.parse(line, { relaxed: false }));
        if (batch.length === BATCH) await flush();
      }
      await flush();
      if (n !== manifest.counts[name]) throw new Error(`${name}: restored ${n} of ${manifest.counts[name]} documents`);
      counts[name] = n;
    }
    return { database, counts };
  } finally {
    await client.close();
  }
}
