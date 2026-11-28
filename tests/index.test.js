import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import path from 'node:path';
import os from 'node:os';
import {
  findConflicts,
  findNonConflicts,
  getFileHash,
  copyTo,
  copyConflicts,
  attemptDelete,
  clean,
  merge,
  loadDeletions,
  saveDeletions,
  mergeDeletionSets,
  loadCatalog,
  saveCatalog,
  DELETIONS_FILE,
  SYNC_CATALOG_FILE,
} from '../index.js';

let testDir, dirA, dirB;

/** Build a nested file fixture whose contents and timestamps remain under test ownership. */
function writeFile(dir, relPath, content = 'test content') {
  const fullPath = path.join(dir, relPath);
  fs.mkdirpSync(path.dirname(fullPath));
  fs.writeFileSync(fullPath, content);
  return fullPath;
}

/** Set deterministic modification times so conflict tests never depend on execution speed. */
function setMtime(filePath, date) {
  fs.utimesSync(filePath, date, date);
}

beforeEach(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'two-way-merge-test-'));
  dirA = path.join(testDir, 'a');
  dirB = path.join(testDir, 'b');
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
});

afterEach(() => {
  fs.removeSync(testDir);
});

// ─── mergeDeletionSets ────────────────────────────────────────────────────────

describe('mergeDeletionSets', () => {
  it('merges entries from all sets', () => {
    const result = mergeDeletionSets(
      new Set(['/file1.txt']),
      new Set(['/file2.txt']),
    );
    expect(result.has('/file1.txt')).toBe(true);
    expect(result.has('/file2.txt')).toBe(true);
  });

  it('deduplicates entries across sets', () => {
    const result = mergeDeletionSets(
      new Set(['/file1.txt']),
      new Set(['/file1.txt', '/file2.txt']),
    );
    expect(result.size).toBe(2);
  });

  it('handles empty sets', () => {
    expect(mergeDeletionSets(new Set(), new Set()).size).toBe(0);
  });

  it('handles a single set', () => {
    const result = mergeDeletionSets(new Set(['/a.txt', '/b.txt']));
    expect(result.size).toBe(2);
  });
});

// ─── loadDeletions / saveDeletions ───────────────────────────────────────────

describe('loadDeletions / saveDeletions', () => {
  it('returns empty set when manifest does not exist', () => {
    expect(loadDeletions(dirA).size).toBe(0);
  });

  it('saves and reloads deletions correctly', () => {
    const toSave = new Set(['/file1.txt', '/sub/file2.txt']);
    saveDeletions(dirA, toSave);
    const loaded = loadDeletions(dirA);
    expect(loaded.has('/file1.txt')).toBe(true);
    expect(loaded.has('/sub/file2.txt')).toBe(true);
    expect(loaded.size).toBe(2);
  });

  it('rejects malformed deletion JSON rather than forgetting tombstones', () => {
    fs.writeFileSync(path.join(dirA, DELETIONS_FILE), 'not json');
    expect(() => loadDeletions(dirA)).toThrow(/state JSON/);
  });

  it('rejects deletion state with a missing schema field', () => {
    fs.writeJsonSync(path.join(dirA, DELETIONS_FILE), { version: 1 });
    expect(() => loadDeletions(dirA)).toThrow(/state/);
  });
});

// ─── loadCatalog / saveCatalog ────────────────────────────────────────────────

describe('loadCatalog / saveCatalog', () => {
  it('returns empty set when catalog does not exist', () => {
    expect(loadCatalog(dirA).size).toBe(0);
  });

  it('saves and reloads catalog correctly', () => {
    const toSave = new Set(['/file1.txt', '/sub/file2.txt']);
    saveCatalog(dirA, toSave);
    const loaded = loadCatalog(dirA);
    expect(loaded.has('/file1.txt')).toBe(true);
    expect(loaded.has('/sub/file2.txt')).toBe(true);
    expect(loaded.size).toBe(2);
  });

  it('rejects malformed catalog JSON rather than losing deletion evidence', () => {
    fs.writeFileSync(path.join(dirA, SYNC_CATALOG_FILE), 'not json');
    expect(() => loadCatalog(dirA)).toThrow(/state JSON/);
  });

  it('rejects catalog state with a missing schema field', () => {
    fs.writeJsonSync(path.join(dirA, SYNC_CATALOG_FILE), { version: 1 });
    expect(() => loadCatalog(dirA)).toThrow(/state/);
  });
});

// ─── findConflicts ────────────────────────────────────────────────────────────

describe('findConflicts', () => {
  it('returns relative paths of files that exist in both dirs', () => {
    const dirs = { a: dirA, b: dirB };
    const dirFiles = {
      a: [path.join(dirA, '/shared.txt'), path.join(dirA, '/only-a.txt')],
      b: [path.join(dirB, '/shared.txt'), path.join(dirB, '/only-b.txt')],
    };
    const conflicts = findConflicts(dirs, dirFiles);
    expect(conflicts).toContain('/shared.txt');
    expect(conflicts).not.toContain('/only-a.txt');
    expect(conflicts).not.toContain('/only-b.txt');
  });

  it('returns empty array when no overlap', () => {
    const dirs = { a: dirA, b: dirB };
    const dirFiles = {
      a: [path.join(dirA, '/only-a.txt')],
      b: [path.join(dirB, '/only-b.txt')],
    };
    expect(findConflicts(dirs, dirFiles)).toHaveLength(0);
  });

  it('returns empty array when both dirs are empty', () => {
    expect(findConflicts({ a: dirA, b: dirB }, { a: [], b: [] })).toHaveLength(0);
  });
});

// ─── findNonConflicts ─────────────────────────────────────────────────────────

describe('findNonConflicts', () => {
  it('returns files whose relative paths are not in the conflicts list', () => {
    const conflicts = ['/shared.txt'];
    const dirFiles = [path.join(dirA, '/shared.txt'), path.join(dirA, '/unique.txt')];
    const result = findNonConflicts(dirFiles, dirA, conflicts);
    expect(result).not.toContain(path.join(dirA, '/shared.txt'));
    expect(result).toContain(path.join(dirA, '/unique.txt'));
  });

  it('returns all files when conflicts list is empty', () => {
    const dirFiles = [path.join(dirA, '/file.txt')];
    const result = findNonConflicts(dirFiles, dirA, []);
    expect(result).toHaveLength(1);
  });
});

// ─── getFileHash ──────────────────────────────────────────────────────────────

describe('getFileHash', () => {
  it('returns the same hash for identical content', () => {
    const a = writeFile(dirA, 'file.txt', 'hello world');
    const b = writeFile(dirB, 'file.txt', 'hello world');
    expect(getFileHash(a)).toBe(getFileHash(b));
  });

  it('returns different hashes for different content', () => {
    const a = writeFile(dirA, 'file.txt', 'hello');
    const b = writeFile(dirB, 'file.txt', 'world');
    expect(getFileHash(a)).not.toBe(getFileHash(b));
  });
});

// ─── copyTo ───────────────────────────────────────────────────────────────────

describe('copyTo', () => {
  it('copies a file to the destination directory', () => {
    const src = writeFile(dirA, 'file.txt', 'content');
    copyTo([src], dirA, dirB);
    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(dirB, 'file.txt'), 'utf8')).toBe('content');
  });

  it('skips directory entries', () => {
    fs.mkdirSync(path.join(dirA, 'subdir'));
    copyTo([path.join(dirA, 'subdir')], dirA, dirB);
    expect(fs.existsSync(path.join(dirB, 'subdir'))).toBe(false);
  });

  it('creates nested destination directories as needed', () => {
    const src = writeFile(dirA, 'sub/nested/file.txt', 'nested');
    copyTo([src], dirA, dirB);
    expect(fs.existsSync(path.join(dirB, 'sub', 'nested', 'file.txt'))).toBe(true);
  });

  it('deletes source and skips copy when file is in deletions set', () => {
    const src = writeFile(dirA, 'file.txt', 'content');
    copyTo([src], dirA, dirB, new Set(['/file.txt']));
    expect(fs.existsSync(src)).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(false);
  });

  it('copies files not in the deletions set', () => {
    const src = writeFile(dirA, 'keep.txt', 'keep');
    writeFile(dirA, 'delete.txt', 'delete');
    copyTo(
      [src, path.join(dirA, 'delete.txt')],
      dirA,
      dirB,
      new Set(['/delete.txt']),
    );
    expect(fs.existsSync(path.join(dirB, 'keep.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dirB, 'delete.txt'))).toBe(false);
  });
});

// ─── copyConflicts ────────────────────────────────────────────────────────────

describe('copyConflicts', () => {
  it('copies the newer file into the directory with the older file', () => {
    const fileA = writeFile(dirA, 'file.txt', 'old content');
    const fileB = writeFile(dirB, 'file.txt', 'new content');
    setMtime(fileA, new Date('2020-01-01'));
    setMtime(fileB, new Date('2021-01-01'));

    copyConflicts(['/file.txt'], { a: dirA, b: dirB });

    expect(fs.readFileSync(path.join(dirA, 'file.txt'), 'utf8')).toBe('new content');
  });

  it('copies A→B when A is newer', () => {
    const fileA = writeFile(dirA, 'file.txt', 'new content');
    const fileB = writeFile(dirB, 'file.txt', 'old content');
    setMtime(fileA, new Date('2021-01-01'));
    setMtime(fileB, new Date('2020-01-01'));

    copyConflicts(['/file.txt'], { a: dirA, b: dirB });

    expect(fs.readFileSync(path.join(dirB, 'file.txt'), 'utf8')).toBe('new content');
  });

  it('does nothing when both files have identical content (same hash)', () => {
    const fileA = writeFile(dirA, 'file.txt', 'same');
    const fileB = writeFile(dirB, 'file.txt', 'same');
    // B is newer but content matches — no copy should happen
    setMtime(fileA, new Date('2020-01-01'));
    setMtime(fileB, new Date('2021-01-01'));

    copyConflicts(['/file.txt'], { a: dirA, b: dirB });

    // A still has original content (was not overwritten)
    expect(fs.readFileSync(path.join(dirA, 'file.txt'), 'utf8')).toBe('same');
  });

  it('removes a conflict file from both dirs when it is in the deletions set', () => {
    writeFile(dirA, 'file.txt', 'content');
    writeFile(dirB, 'file.txt', 'content');

    copyConflicts(['/file.txt'], { a: dirA, b: dirB }, new Set(['/file.txt']));

    expect(fs.existsSync(path.join(dirA, 'file.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(false);
  });
});

// ─── attemptDelete ────────────────────────────────────────────────────────────

describe('attemptDelete', () => {
  it('removes the real file and the .delete marker from both dirs', () => {
    writeFile(dirA, 'file.txt', 'content');
    writeFile(dirB, 'file.txt', 'content');
    writeFile(dirA, 'file.txt.delete', '');

    attemptDelete({ a: dirA, b: dirB }, '/file.txt.delete');

    expect(fs.existsSync(path.join(dirA, 'file.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirA, 'file.txt.delete'))).toBe(false);
  });

  it('returns the relative path of the deleted file (without .delete)', () => {
    const result = attemptDelete({ a: dirA, b: dirB }, '/file.txt.delete');
    expect(result).toBe('/file.txt');
  });

  it('does not throw when the files do not exist', () => {
    expect(() =>
      attemptDelete({ a: dirA, b: dirB }, '/nonexistent.txt.delete'),
    ).not.toThrow();
  });

  it('handles nested .delete markers', () => {
    writeFile(dirA, 'sub/deep/file.txt', 'content');
    writeFile(dirA, 'sub/deep/file.txt.delete', '');

    const result = attemptDelete({ a: dirA, b: dirB }, '/sub/deep/file.txt.delete');

    expect(result).toBe('/sub/deep/file.txt');
    expect(fs.existsSync(path.join(dirA, 'sub', 'deep', 'file.txt'))).toBe(false);
  });
});

// ─── clean ────────────────────────────────────────────────────────────────────

describe('clean', () => {
  it('deletes the real file and .delete marker, then records in the manifest', () => {
    writeFile(dirA, 'file.txt', 'content');
    writeFile(dirB, 'file.txt', 'content');
    writeFile(dirA, 'file.txt.delete', '');

    clean(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, 'file.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirA, 'file.txt.delete'))).toBe(false);

    const deletions = loadDeletions(dirA);
    expect(deletions.has('/file.txt')).toBe(true);
  });

  it('writes the deletions manifest to both dirs', () => {
    writeFile(dirA, 'file.txt.delete', '');

    clean(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, DELETIONS_FILE))).toBe(true);
    expect(fs.existsSync(path.join(dirB, DELETIONS_FILE))).toBe(true);
  });

  it('merges pre-existing manifest entries with new deletions', () => {
    saveDeletions(dirA, new Set(['/old-file.txt']));
    writeFile(dirA, 'new-file.txt.delete', '');

    clean(dirA, dirB);

    const deletions = loadDeletions(dirA);
    expect(deletions.has('/old-file.txt')).toBe(true);
    expect(deletions.has('/new-file.txt')).toBe(true);
  });

  it('does nothing when no .delete files are present', () => {
    writeFile(dirA, 'file.txt', 'content');

    clean(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, DELETIONS_FILE))).toBe(false);
    expect(fs.existsSync(path.join(dirA, 'file.txt'))).toBe(true);
  });

  it('processes .delete files found only in dirB', () => {
    writeFile(dirA, 'file.txt', 'content');
    writeFile(dirB, 'file.txt.delete', '');

    clean(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, 'file.txt'))).toBe(false);
    const deletions = loadDeletions(dirB);
    expect(deletions.has('/file.txt')).toBe(true);
  });
});

// ─── merge ────────────────────────────────────────────────────────────────────

describe('merge', () => {
  it('copies files that only exist in A into B', () => {
    writeFile(dirA, 'only-in-a.txt', 'from A');

    merge(dirA, dirB);

    expect(fs.existsSync(path.join(dirB, 'only-in-a.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(dirB, 'only-in-a.txt'), 'utf8')).toBe('from A');
  });

  it('copies files that only exist in B into A', () => {
    writeFile(dirB, 'only-in-b.txt', 'from B');

    merge(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, 'only-in-b.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(dirA, 'only-in-b.txt'), 'utf8')).toBe('from B');
  });

  it('resolves conflicts by copying the newer file to both dirs', () => {
    const fileA = writeFile(dirA, 'conflict.txt', 'old content');
    const fileB = writeFile(dirB, 'conflict.txt', 'new content');
    setMtime(fileA, new Date('2020-01-01'));
    setMtime(fileB, new Date('2021-01-01'));

    merge(dirA, dirB);

    expect(fs.readFileSync(path.join(dirA, 'conflict.txt'), 'utf8')).toBe('new content');
    expect(fs.readFileSync(path.join(dirB, 'conflict.txt'), 'utf8')).toBe('new content');
  });

  it('syncs nested directory structures', () => {
    writeFile(dirA, 'sub/nested/file.txt', 'nested content');

    merge(dirA, dirB);

    expect(fs.existsSync(path.join(dirB, 'sub', 'nested', 'file.txt'))).toBe(true);
  });

  it('does not copy .delete-marked files to the other dir (non-conflict)', () => {
    writeFile(dirA, 'gone.txt', 'content');
    writeFile(dirA, 'gone.txt.delete', '');

    merge(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, 'gone.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'gone.txt'))).toBe(false);
  });

  it('does not copy the deletions manifest itself as a regular file', () => {
    writeFile(dirA, 'file.txt', 'content');
    writeFile(dirA, 'file.txt.delete', '');
    merge(dirA, dirB);  // creates manifest in both dirs

    // Second merge: manifest exists in both dirs — it must not be treated as a regular conflict
    merge(dirA, dirB);

    // The manifest should still exist (not deleted) and should not be duplicated/corrupted
    expect(fs.existsSync(path.join(dirA, DELETIONS_FILE))).toBe(true);
    expect(fs.existsSync(path.join(dirB, DELETIONS_FILE))).toBe(true);
  });

  // ── Deletion tracking: the key feature ──────────────────────────────────────

  it('prevents a deleted file (non-conflict) from reappearing via fresh sync', () => {
    // Setup: both dirs have the file
    writeFile(dirA, 'file.txt', 'content');
    writeFile(dirB, 'file.txt', 'content');

    // Mark for deletion and sync
    writeFile(dirA, 'file.txt.delete', '');
    merge(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, 'file.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(false);

    // Simulate fresh cloud sync re-adding the file to dirA only
    writeFile(dirA, 'file.txt', 'reappeared');

    merge(dirA, dirB);

    // Deletion manifest must prevent the file from surviving in either dir
    expect(fs.existsSync(path.join(dirA, 'file.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(false);
  });

  it('prevents a deleted file (conflict) from reappearing in both dirs', () => {
    writeFile(dirA, 'file.txt', 'content');
    writeFile(dirB, 'file.txt', 'content');

    writeFile(dirA, 'file.txt.delete', '');
    merge(dirA, dirB);

    // File reappears in BOTH dirs (e.g., two different cloud caches restore it)
    writeFile(dirA, 'file.txt', 'reappeared in A');
    writeFile(dirB, 'file.txt', 'reappeared in B');

    merge(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, 'file.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(false);
  });

  it('persists the deletions manifest across multiple merge runs', () => {
    writeFile(dirA, 'file.txt', 'content');
    writeFile(dirA, 'file.txt.delete', '');
    merge(dirA, dirB);

    // Run several more merges — the manifest must survive and stay active
    merge(dirA, dirB);
    merge(dirA, dirB);

    const deletions = loadDeletions(dirA);
    expect(deletions.has('/file.txt')).toBe(true);
  });

  it('does not create a manifest when no files have been deleted', () => {
    writeFile(dirA, 'file.txt', 'content');

    merge(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, DELETIONS_FILE))).toBe(false);
    expect(fs.existsSync(path.join(dirB, DELETIONS_FILE))).toBe(false);
  });

  it('syncs the manifest from A to B when B does not have it yet', () => {
    // Delete a file using only dirA's manifest, then merge into a fresh dirB
    saveDeletions(dirA, new Set(['/secret.txt']));
    writeFile(dirB, 'secret.txt', 'should be deleted');

    merge(dirA, dirB);

    // The manifest must have been used to delete the file from dirB
    expect(fs.existsSync(path.join(dirB, 'secret.txt'))).toBe(false);
    // And the manifest must now exist in dirB too
    expect(loadDeletions(dirB).has('/secret.txt')).toBe(true);
  });

  // ── Sync catalog: implicit deletion detection ────────────────────────────────

  it('adds synced files to the catalog in both dirs after merge', () => {
    writeFile(dirA, 'file.txt', 'content');

    merge(dirA, dirB);

    expect(loadCatalog(dirA).has('/file.txt')).toBe(true);
    expect(loadCatalog(dirB).has('/file.txt')).toBe(true);
  });

  it('does not include the catalog file itself as a catalogued file', () => {
    writeFile(dirA, 'file.txt', 'content');
    merge(dirA, dirB);

    const catalog = loadCatalog(dirA);
    expect(catalog.has(`/${SYNC_CATALOG_FILE}`)).toBe(false);
  });

  it('deletes file from A when deleted from B after a sync', () => {
    writeFile(dirA, 'file.txt', 'content');
    merge(dirA, dirB);  // file now in both dirs and catalogued

    fs.removeSync(path.join(dirB, 'file.txt'));

    merge(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, 'file.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(false);
  });

  it('deletes file from B when deleted from A after a sync', () => {
    writeFile(dirA, 'file.txt', 'content');
    merge(dirA, dirB);

    fs.removeSync(path.join(dirA, 'file.txt'));

    merge(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, 'file.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(false);
  });

  it('removes the file from the catalog after implicit deletion', () => {
    writeFile(dirA, 'file.txt', 'content');
    merge(dirA, dirB);

    fs.removeSync(path.join(dirA, 'file.txt'));
    merge(dirA, dirB);

    expect(loadCatalog(dirA).has('/file.txt')).toBe(false);
    expect(loadCatalog(dirB).has('/file.txt')).toBe(false);
  });

  it('allows a new file with the same name to sync after an implicit deletion', () => {
    writeFile(dirA, 'file.txt', 'original');
    merge(dirA, dirB);

    // Delete from A → next merge removes from B and drops from catalog
    fs.removeSync(path.join(dirA, 'file.txt'));
    merge(dirA, dirB);

    expect(fs.existsSync(path.join(dirA, 'file.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(false);

    // Re-create a file with the same name in A — should sync to B as a new file
    writeFile(dirA, 'file.txt', 'new content');
    merge(dirA, dirB);

    expect(fs.existsSync(path.join(dirB, 'file.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(dirB, 'file.txt'), 'utf8')).toBe('new content');
    expect(loadCatalog(dirA).has('/file.txt')).toBe(true);
  });

  it('handles a file deleted from both dirs gracefully', () => {
    writeFile(dirA, 'file.txt', 'content');
    merge(dirA, dirB);

    fs.removeSync(path.join(dirA, 'file.txt'));
    fs.removeSync(path.join(dirB, 'file.txt'));

    expect(() => merge(dirA, dirB)).not.toThrow();
    expect(loadCatalog(dirA).has('/file.txt')).toBe(false);
  });

  it('does not delete a new file that was never catalogued', () => {
    // File only in A — has never been synced, so catalog has no entry for it
    writeFile(dirA, 'new-file.txt', 'content');

    merge(dirA, dirB);

    // Should be synced to B, not deleted
    expect(fs.existsSync(path.join(dirB, 'new-file.txt'))).toBe(true);
  });

  it('does not propagate deletion when one dir has no catalog (fresh dir)', () => {
    // Simulate: A has a catalog entry for file.txt but B is completely fresh
    saveCatalog(dirA, new Set(['/file.txt']));
    // dirB has no catalog and no file — B's catalog is empty so intersection is empty
    writeFile(dirA, 'other.txt', 'keep this');

    merge(dirA, dirB);

    // other.txt should sync normally; no spurious deletions
    expect(fs.existsSync(path.join(dirB, 'other.txt'))).toBe(true);
  });
});
