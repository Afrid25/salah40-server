// npm run backup / restore: a round trip keeps every id, date and number, and restoring is hard to do by mistake.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import mongoose from 'mongoose';
import { backup, databaseOf, restore } from '../src/backup.js';
import { AuditLog, Enrollment, PrayerRecord } from '../src/models/index.js';
import { entry, makeCycle, makeParticipant, makeUser, startWorld } from './helpers.js';

let w; let dir; let source; let target; let saved;
before(async () => {
  w = await startWorld();
  const mentor = await makeUser(w.url, 'MENTOR');
  const child = await makeParticipant(w.url, mentor, await makeCycle());
  await mentor.api.post(`/enrollments/${child.enrollment.id}/attendance`, entry());
  dir = await mkdtemp(join(tmpdir(), 'salah40-backup-'));
  source = w.config.MONGODB_URI;
  target = source.replace('/salah40', '/salah40restored');
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
  await w.stop();
});

describe('backup and restore', () => {
  test('a connection string must name its database', () => {
    assert.equal(databaseOf('mongodb+srv://u:p@cluster0.example.net/salah40?retryWrites=true'), 'salah40');
    assert.throws(() => databaseOf('mongodb+srv://u:p@cluster0.example.net/?retryWrites=true'), /must name a database/);
  });

  test('backup writes every collection and a manifest, and changes nothing', async () => {
    const before = await AuditLog.countDocuments();
    saved = await backup({ uri: source, into: dir, now: new Date('2027-01-02T03:04:00Z') });
    assert.match(saved.folder, /salah40-2027-01-02T03-04$/);
    assert.equal(saved.counts.prayerrecords, 1);
    assert.equal(saved.counts.enrollments, 1);
    assert.ok((await readdir(saved.folder)).includes('manifest.json'));
    assert.equal(await AuditLog.countDocuments(), before);
  });

  test('restoring is refused without the database name, or over existing data', async () => {
    await assert.rejects(restore({ uri: target, from: saved.folder }), /Refused: type the target database's name/);
    await assert.rejects(restore({ uri: target, from: saved.folder, confirm: 'salah40' }), /Refused: type/);
    await assert.rejects(restore({ uri: source, from: saved.folder, confirm: 'salah40' }), /Refused: the target already holds data/);
  });

  test('a restored copy is identical, ids, dates and all', async () => {
    const { counts } = await restore({ uri: target, from: saved.folder, confirm: 'salah40restored' });
    assert.deepEqual(counts, saved.counts);
    const copy = mongoose.connection.client.db('salah40restored');
    const original = await PrayerRecord.findOne().lean();
    const restored = await copy.collection('prayerrecords').findOne({ _id: original._id });
    assert.deepEqual(restored, original);
    assert.ok(restored.createdAt instanceof Date);
    const enrollment = await Enrollment.findOne().lean();
    assert.deepEqual(await copy.collection('enrollments').findOne({ _id: enrollment._id }), enrollment);
  });

  test('--replace empties the backup\'s collections first; an incomplete backup is refused', async () => {
    const { counts } = await restore({ uri: target, from: saved.folder, confirm: 'salah40restored', replace: true });
    assert.deepEqual(counts, saved.counts);
    await unlink(join(saved.folder, 'enrollments.jsonl'));
    await assert.rejects(restore({ uri: target, from: saved.folder, confirm: 'salah40restored', replace: true }), /incomplete \(enrollments\)/);
  });
});
