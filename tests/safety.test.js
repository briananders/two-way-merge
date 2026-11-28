import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { attemptDelete, copyTo, copyConflicts, loadCatalog, loadDeletions, merge, saveCatalog, saveDeletions, DELETIONS_FILE, SYNC_CATALOG_FILE } from '../index.js';

let fixtureRoot;
let sourceDirectory;
let destinationDirectory;

/** Create two independent roots and an outside sentinel for filesystem safety contracts. */
beforeEach(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-safety-'));
  sourceDirectory = path.join(fixtureRoot, 'source');
  destinationDirectory = path.join(fixtureRoot, 'destination');
  fs.ensureDirSync(sourceDirectory);
  fs.ensureDirSync(destinationDirectory);
  fs.writeFileSync(path.join(fixtureRoot, 'outside.txt'), 'preserve outside');
});

/** Remove only the temporary fixture after each contract test. */
afterEach(() => fs.removeSync(fixtureRoot));

describe('filesystem boundaries', () => {
  it.each(['../outside.txt', '/../outside.txt', '//outside.txt', '/nested/../../outside.txt', '/C:\\outside.txt', '/', '/bad\0name'])('rejects unsafe persisted paths: %s', (unsafePath) => {
    fs.writeJsonSync(path.join(sourceDirectory, DELETIONS_FILE), { version: 1, deletions: [unsafePath] });
    expect(() => merge(sourceDirectory, destinationDirectory)).toThrow();
    expect(fs.readFileSync(path.join(fixtureRoot, 'outside.txt'), 'utf8')).toBe('preserve outside');
  });

  it.each([DELETIONS_FILE, SYNC_CATALOG_FILE])('refuses corrupted state before copying or deleting files: %s', (stateFile) => {
    fs.writeFileSync(path.join(sourceDirectory, stateFile), 'broken JSON');
    fs.writeFileSync(path.join(sourceDirectory, 'new.txt'), 'new');
    expect(() => merge(sourceDirectory, destinationDirectory)).toThrow(/state|manifest|catalog|JSON/i);
    expect(fs.existsSync(path.join(destinationDirectory, 'new.txt'))).toBe(false);
  });

  it('rejects equal and nested roots before changing contents', () => {
    const nested = path.join(sourceDirectory, 'nested');
    fs.ensureDirSync(nested);
    expect(() => merge(sourceDirectory, sourceDirectory)).toThrow(/distinct|overlap|nested/i);
    expect(() => merge(sourceDirectory, nested)).toThrow(/distinct|overlap|nested/i);
    expect(() => merge(nested, sourceDirectory)).toThrow(/distinct|overlap|nested/i);
  });

  it('rejects symlink entries without copying outside data', () => {
    fs.symlinkSync(path.join(fixtureRoot, 'outside.txt'), path.join(sourceDirectory, 'linked.txt'));
    expect(() => merge(sourceDirectory, destinationDirectory)).toThrow(/symbolic|symlink/i);
    expect(fs.existsSync(path.join(destinationDirectory, 'linked.txt'))).toBe(false);
  });

  it('rejects a symlinked destination parent', () => {
    const outside = path.join(fixtureRoot, 'outside');
    fs.ensureDirSync(outside);
    fs.ensureDirSync(path.join(sourceDirectory, 'nested'));
    const input = path.join(sourceDirectory, 'nested', 'file.txt');
    fs.writeFileSync(input, 'must stay inside');
    fs.symlinkSync(outside, path.join(destinationDirectory, 'nested'));
    expect(() => copyTo([input], sourceDirectory, destinationDirectory)).toThrow(/symbolic|symlink/i);
    expect(fs.existsSync(path.join(outside, 'file.txt'))).toBe(false);
  });

  it('rejects copy sources outside the declared root', () => {
    expect(() => copyTo([path.join(fixtureRoot, 'outside.txt')], sourceDirectory, destinationDirectory)).toThrow(/outside|root|path/i);
  });

  it('rejects deletion markers without the delete suffix', () => {
    fs.writeFileSync(path.join(sourceDirectory, 'keep.txt'), 'keep');
    expect(() => attemptDelete({ a: sourceDirectory, b: destinationDirectory }, '/keep.txt')).toThrow(/delete|marker/i);
    expect(fs.readFileSync(path.join(sourceDirectory, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('reports ambiguous equal-timestamp conflicts without choosing a loser', () => {
    const fileA = path.join(sourceDirectory, 'conflict.txt');
    const fileB = path.join(destinationDirectory, 'conflict.txt');
    fs.writeFileSync(fileA, 'first');
    fs.writeFileSync(fileB, 'second');
    fs.utimesSync(fileA, 100, 100);
    fs.utimesSync(fileB, 100, 100);
    expect(() => copyConflicts(['/conflict.txt'], { a: sourceDirectory, b: destinationDirectory })).toThrow(/conflict|timestamp/i);
    expect(fs.readFileSync(fileA, 'utf8')).toBe('first');
    expect(fs.readFileSync(fileB, 'utf8')).toBe('second');
  });

  it('treats glob metacharacters in directory names literally', () => {
    const literalRoot = path.join(fixtureRoot, 'assets[mobile]');
    fs.ensureDirSync(literalRoot);
    fs.writeFileSync(path.join(literalRoot, 'image.txt'), 'literal');
    merge(literalRoot, destinationDirectory);
    expect(fs.readFileSync(path.join(destinationDirectory, 'image.txt'), 'utf8')).toBe('literal');
  });
});

describe('state input and output contracts', () => {
  it.each([null, [], { version: 99, deletions: [] }, { version: 1, deletions: [42] }])('rejects invalid deletion manifests: %j', (state) => {
    fs.writeJsonSync(path.join(sourceDirectory, DELETIONS_FILE), state);
    expect(() => loadDeletions(sourceDirectory)).toThrow();
  });

  it('writes canonical sorted state and leaves no temporary metadata', () => {
    saveDeletions(sourceDirectory, new Set(['/z.txt', '/a.txt']));
    saveCatalog(sourceDirectory, new Set(['/z.txt', '/a.txt']));
    expect([...loadDeletions(sourceDirectory)]).toEqual(['/a.txt', '/z.txt']);
    expect([...loadCatalog(sourceDirectory)]).toEqual(['/a.txt', '/z.txt']);
    expect(fs.readdirSync(sourceDirectory).sort()).toEqual([SYNC_CATALOG_FILE, DELETIONS_FILE].sort());
  });

  it('rejects invalid state before replacing a valid manifest', () => {
    saveCatalog(sourceDirectory, new Set(['/keep.txt']));
    expect(() => saveCatalog(sourceDirectory, new Set(['/../outside.txt']))).toThrow();
    expect([...loadCatalog(sourceDirectory)]).toEqual(['/keep.txt']);
  });
});

describe('atomic file and direct helper contracts', () => {
  it('does not leave a partial file when metadata preservation fails', async () => {
    const { vi } = await import('vitest');
    const source = path.join(sourceDirectory, 'new.txt');
    fs.writeFileSync(source, 'new content');
    fs.writeFileSync(path.join(destinationDirectory, 'new.txt'), 'old content');
    const timestamps = vi.spyOn(fs, 'utimesSync').mockImplementation(() => { throw new Error('timestamps rejected'); });
    try {
      expect(() => copyTo([source], sourceDirectory, destinationDirectory)).toThrow(/timestamps rejected/);
    } finally {
      timestamps.mockRestore();
    }
    expect(fs.readFileSync(path.join(destinationDirectory, 'new.txt'), 'utf8')).toBe('old content');
    expect(fs.readdirSync(destinationDirectory)).toEqual(['new.txt']);
  });

  it('preflights every conflict before replacing any conflicting file', () => {
    for (const name of ['first.txt', 'later.txt']) {
      fs.writeFileSync(path.join(sourceDirectory, name), 'first');
      fs.writeFileSync(path.join(destinationDirectory, name), 'second');
      fs.utimesSync(path.join(sourceDirectory, name), 100, 100);
      fs.utimesSync(path.join(destinationDirectory, name), 100, 100);
    }
    fs.utimesSync(path.join(sourceDirectory, 'first.txt'), 200, 200);
    expect(() => copyConflicts(['/first.txt', '/later.txt'], { a: sourceDirectory, b: destinationDirectory })).toThrow(/conflict/);
    expect(fs.readFileSync(path.join(destinationDirectory, 'first.txt'), 'utf8')).toBe('second');
  });

  it('rejects nonexistent and non-directory roots', () => {
    expect(() => loadCatalog('')).toThrow();
    expect(() => loadCatalog(path.join(fixtureRoot, 'outside.txt'))).toThrow(/directory/i);
    expect(() => merge(path.join(fixtureRoot, 'missing'), destinationDirectory)).toThrow();
  });

  it('rejects invalid collection types and self-referential metadata', () => {
    expect(() => saveCatalog(sourceDirectory, ['/bad.txt'])).toThrow(/Set/);
    fs.writeJsonSync(path.join(sourceDirectory, SYNC_CATALOG_FILE), { version: 1, synced: ['/' + DELETIONS_FILE] });
    expect(() => loadCatalog(sourceDirectory)).toThrow(/metadata/);
    expect(() => saveDeletions(sourceDirectory, new Set(['/' + SYNC_CATALOG_FILE]))).toThrow(/metadata/);
  });

  it('runs the packaged command-line entry point against literal paths', async () => {
    const { spawnSync } = await import('node:child_process');
    fs.writeFileSync(path.join(sourceDirectory, 'cli.txt'), 'from CLI');
    const result = spawnSync(process.execPath, ['index.js', 'merge', sourceDirectory, destinationDirectory], { cwd: process.cwd(), encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(destinationDirectory, 'cli.txt'), 'utf8')).toBe('from CLI');
  });
});
