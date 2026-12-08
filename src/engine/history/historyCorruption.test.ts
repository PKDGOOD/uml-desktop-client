import { describe, expect, it } from 'vitest';
import { HistoryCorruptError, HistoryStore } from './historyStore';
import { memoryHistoryBackend } from './historyBackend';

function clock() {
  let time = Date.UTC(2026, 11, 1);
  return () => new Date(time += 1000);
}

async function seeded() {
  const backend = memoryHistoryBackend();
  const store = new HistoryStore(backend, { now: clock() });
  const a = await store.put('p', { kind: 'manual', description: 'A', projectName: 'P', content: '{"a":1}' });
  const b = await store.put('p', { kind: 'pre-delete', description: 'B', projectName: 'P', content: '{"b":2}' });
  return { backend, store, a, b };
}

describe('corrupt history (A08.03)', () => {
  it('sets a damaged index aside, rebuilds it from the records and reports it, so history is not shown as empty', async () => {
    const { backend, store, a, b } = await seeded();
    backend.entries.set('p/index.json', '{"format": "uml-studio-history-index", "records": [');
    const listing = await store.list('p');
    expect(listing.records.map((record) => record.id)).toEqual([b.id, a.id]);
    expect(listing.problems).toEqual([{ entry: 'index.json', reason: 'the index is not valid JSON', quarantinedAs: expect.stringMatching(/^quarantine\/\d+-index\.json$/) }]);
    // The original bytes are kept for inspection.
    expect(backend.entries.get(`p/${listing.problems[0].quarantinedAs}`)).toBe('{"format": "uml-studio-history-index", "records": [');
    expect(await store.read('p', a.id)).toBe('{"a":1}');
    // Later listings still show that something was set aside.
    const again = await store.list('p');
    expect(again.problems).toEqual([]);
    expect(again.quarantined).toHaveLength(1);
  });

  it('tells a damaged history apart from an empty one even when no record survives', async () => {
    const backend = memoryHistoryBackend();
    const store = new HistoryStore(backend, { now: clock() });
    backend.entries.set('p/index.json', 'not json');
    const listing = await store.list('p');
    expect(listing.records).toEqual([]);
    expect(listing.problems).toHaveLength(1);
    expect((await store.list('p')).quarantined).toHaveLength(1);
    const empty = await store.list('q');
    expect(empty).toMatchObject({ records: [], problems: [], quarantined: [] });
  });

  it.each([
    ['wrong format', JSON.stringify({ format: 'other', version: 1, projectId: 'p', records: [] }), 'the index has an unknown format'],
    ['newer version', JSON.stringify({ format: 'uml-studio-history-index', version: 2, projectId: 'p', records: [] }), 'the index has unsupported version 2'],
    ['other project', JSON.stringify({ format: 'uml-studio-history-index', version: 1, projectId: 'x', records: [] }), 'the index belongs to another project'],
    ['malformed record', JSON.stringify({ format: 'uml-studio-history-index', version: 1, projectId: 'p', records: [{ id: '../x' }] }), 'the index lists a malformed record'],
  ])('refuses an index with %s', async (_name, text, reason) => {
    const { backend, store, a, b } = await seeded();
    backend.entries.set('p/index.json', text);
    const listing = await store.list('p');
    expect(listing.problems[0].reason).toBe(reason);
    expect(listing.records.map((record) => record.id)).toEqual([b.id, a.id]);
  });

  it('refuses to restore a record whose content no longer matches its checksum, and sets it aside', async () => {
    const { backend, store, a, b } = await seeded();
    const original = backend.entries.get(`p/${a.id}.json`)!;
    backend.entries.set(`p/${a.id}.json`, original.replace('{"a":1}', '{"a":9}'));
    const error = await store.read('p', a.id).catch((caught) => caught);
    expect(error).toBeInstanceOf(HistoryCorruptError);
    expect((error as HistoryCorruptError).reason).toBe('the content does not match its checksum');
    expect(backend.entries.get(`p/${(error as HistoryCorruptError).quarantinedAs}`)).toBe(original.replace('{"a":1}', '{"a":9}'));
    const listing = await store.list('p');
    expect(listing.records.map((record) => record.id)).toEqual([b.id]);
    expect(listing.quarantined).toHaveLength(1);
    expect(await store.read('p', b.id)).toBe('{"b":2}');
  });

  it('sets aside a record the index does not name when its header is damaged, and keeps a valid one', async () => {
    const { backend, store, a } = await seeded();
    backend.entries.set('p/r-stray.json', 'garbage without header');
    // A record written before an interrupted index update.
    const orphanStore = new HistoryStore(memoryHistoryBackend(), { now: clock() });
    const orphan = await orphanStore.put('p', { kind: 'manual', projectName: 'P', content: '{"o":1}' });
    backend.entries.set(`p/${orphan.id}.json`, (orphanStore.backend as ReturnType<typeof memoryHistoryBackend>).entries.get(`p/${orphan.id}.json`)!);

    const listing = await store.list('p');
    expect(listing.records.map((record) => record.id)).toContain(orphan.id);
    expect(listing.records.map((record) => record.id)).toContain(a.id);
    expect(listing.problems).toEqual([{ entry: 'r-stray.json', reason: 'the record has no header', quarantinedAs: expect.stringMatching(/quarantine\/\d+-r-stray\.json/) }]);
    expect(await store.read('p', orphan.id)).toBe('{"o":1}');
  });

  it('drops an index entry whose data is gone and keeps a note of it', async () => {
    const { backend, store, a, b } = await seeded();
    backend.entries.delete(`p/${a.id}.json`);
    const listing = await store.list('p');
    expect(listing.records.map((record) => record.id)).toEqual([b.id]);
    expect(listing.problems).toEqual([{ entry: `${a.id}.json`, reason: 'its data is missing', quarantinedAs: expect.stringContaining(`${a.id}.missing.json`) }]);
    expect(JSON.parse(backend.entries.get(`p/${listing.problems[0].quarantinedAs}`)!).missing.description).toBe('A');
  });

  it('never prunes from a project whose index is damaged', async () => {
    const backend = memoryHistoryBackend();
    const tick = clock();
    const roomy = new HistoryStore(backend, { now: tick });
    await roomy.put('damaged', { kind: 'pre-delete', projectName: 'D', content: 'd'.repeat(800) });
    backend.entries.set('damaged/index.json', '{');
    const used = (await roomy.usage()).totalBytes;
    const tight = new HistoryStore(backend, { now: tick, retention: { totalBytes: used + 500 } });
    await expect(tight.put('other', { kind: 'manual', projectName: 'O', content: 'o'.repeat(800) })).rejects.toThrow(/History storage is full/);
    expect(backend.entries.get('damaged/index.json')).toBe('{');
  });
});
