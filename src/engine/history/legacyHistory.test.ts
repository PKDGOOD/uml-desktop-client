import { expect, it } from 'vitest';
import { VersionManager } from '../versionManager';
import { localVersionStorage } from '../localVersionStorage';
import { createProject } from '../projectFactory';
import { readProjectFile } from '../../parser/project/projectFileIO';
import { HistoryStore } from './historyStore';
import { memoryHistoryBackend } from './historyBackend';
import { importLegacyHistory, legacyHistoryLocation } from './legacyHistory';
import { fakeStorage } from './testStorage';

it('copies pre-A08 local snapshots into the project history once and leaves the originals untouched', async () => {
  const storage = fakeStorage();
  const project = createProject('Legacy project');
  const legacy = new VersionManager(localVersionStorage(storage as unknown as Storage));
  const location = legacyHistoryLocation(project.metadata);
  await legacy.createSnapshot(location, project, 'Old snapshot');
  const before = new Map(storage.values);

  const store = new HistoryStore(memoryHistoryBackend());
  expect(await importLegacyHistory(store, 'project-1', project.metadata, storage)).toEqual({ imported: 1, unreadable: [] });
  expect(await importLegacyHistory(store, 'project-1', project.metadata, storage)).toEqual({ imported: 0, unreadable: [] });
  expect(storage.values).toEqual(before);

  const [record] = (await store.list('project-1')).records;
  expect(record).toMatchObject({ kind: 'manual', description: 'Old snapshot', projectName: 'Legacy project' });
  const opened = readProjectFile(await store.read('project-1', record.id), { createId: () => 'migrated' });
  expect(opened.success && opened.data.project.metadata.name).toBe('Legacy project');
});

it('leaves an unreadable legacy snapshot in place and retries it later without duplicating the rest', async () => {
  const storage = fakeStorage();
  const project = createProject('Partly broken');
  const legacy = new VersionManager(localVersionStorage(storage as unknown as Storage));
  const location = legacyHistoryLocation(project.metadata);
  await legacy.createSnapshot(location, project, 'Readable');
  const broken = await legacy.createSnapshot(location, project, 'Missing data');
  const dataKey = `uml-studio:versions:${location}/.versions/${broken.id}/project.uml.json`;
  const saved = storage.values.get(dataKey)!;
  storage.values.delete(dataKey);

  const store = new HistoryStore(memoryHistoryBackend());
  expect(await importLegacyHistory(store, 'p', project.metadata, storage)).toEqual({ imported: 1, unreadable: ['Missing data'] });
  storage.values.set(dataKey, saved);
  expect(await importLegacyHistory(store, 'p', project.metadata, storage)).toEqual({ imported: 1, unreadable: [] });
  expect((await store.list('p')).records.map((record) => record.description).sort()).toEqual(['Missing data', 'Readable']);
});

it('copies once when two imports of the same project overlap', async () => {
  const storage = fakeStorage();
  const project = createProject('Overlap');
  const legacy = new VersionManager(localVersionStorage(storage as unknown as Storage));
  await legacy.createSnapshot(legacyHistoryLocation(project.metadata), project, 'Only one');
  const store = new HistoryStore(memoryHistoryBackend());
  const [first, second] = await Promise.all([
    importLegacyHistory(store, 'p', project.metadata, storage),
    importLegacyHistory(store, 'p', project.metadata, storage),
  ]);
  expect(first.imported + second.imported).toBe(1);
  expect((await store.list('p')).records).toHaveLength(1);
});
