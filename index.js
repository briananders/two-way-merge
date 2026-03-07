#! /usr/bin/env node

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'fs-extra';
import { globSync } from 'glob';
import { program } from 'commander';

const { error, log } = console;

export const DELETIONS_FILE = '.two-way-merge-deletions.json';
export const SYNC_CATALOG_FILE = '.two-way-merge-catalog.json';

export function loadDeletions(dir) {
  const deletionsPath = path.join(dir, DELETIONS_FILE);
  if (!fs.existsSync(deletionsPath)) return new Set();
  try {
    const data = fs.readJsonSync(deletionsPath);
    return new Set(Array.isArray(data.deletions) ? data.deletions : []);
  } catch {
    return new Set();
  }
}

export function saveDeletions(dir, deletions) {
  const deletionsPath = path.join(dir, DELETIONS_FILE);
  fs.writeJsonSync(deletionsPath, {
    version: 1,
    deletions: [...deletions].sort(),
  }, { spaces: 2 });
}

export function loadCatalog(dir) {
  const catalogPath = path.join(dir, SYNC_CATALOG_FILE);
  if (!fs.existsSync(catalogPath)) return new Set();
  try {
    const data = fs.readJsonSync(catalogPath);
    return new Set(Array.isArray(data.synced) ? data.synced : []);
  } catch {
    return new Set();
  }
}

export function saveCatalog(dir, catalog) {
  const catalogPath = path.join(dir, SYNC_CATALOG_FILE);
  fs.writeJsonSync(catalogPath, {
    version: 1,
    synced: [...catalog].sort(),
  }, { spaces: 2 });
}

export function mergeDeletionSets(...sets) {
  const merged = new Set();
  for (const set of sets) {
    for (const item of set) {
      merged.add(item);
    }
  }
  return merged;
}

export function findConflicts(dirs, dirFiles) {
  const shortFilesA = dirFiles.a.map(f => f.substring(dirs.a.length));
  const shortFilesBSet = new Set(dirFiles.b.map(f => f.substring(dirs.b.length)));
  return shortFilesA.filter(f => shortFilesBSet.has(f));
}

export function findNonConflicts(dirFiles, prefix, conflicts) {
  const conflictSet = new Set(conflicts);
  return dirFiles.filter(fileName => !conflictSet.has(fileName.substring(prefix.length)));
}

export function getFileHash(fileName) {
  const fileBuffer = fs.readFileSync(fileName);
  return createHash('sha256').update(fileBuffer).digest('hex');
}

export function copyTo(filesList, source, destination, deletions = new Set()) {
  for (const fileName of filesList) {
    if (fs.lstatSync(fileName).isDirectory()) continue;

    const shortPath = fileName.substring(source.length);

    // If the file is in the deletions manifest, remove it from source and skip
    if (deletions.has(shortPath)) {
      fs.removeSync(fileName);
      continue;
    }

    const destinationPath = path.normalize(destination + shortPath);
    const sourceStats = fs.statSync(fileName);
    fs.mkdirpSync(path.normalize(destination + path.dirname(shortPath)));
    fs.copyFileSync(fileName, destinationPath);
    try {
      // Preserve atime and mtime (btime cannot be set cross-platform)
      fs.utimesSync(destinationPath, sourceStats.atimeMs / 1000, sourceStats.mtimeMs / 1000);
    } catch (e) {
      error('Failed to set file times:', e.message);
    }
  }
}

export function copyConflicts(conflictList, dirs, deletions = new Set()) {
  for (const shortName of conflictList) {
    const fileA = path.normalize(dirs.a + shortName);
    const fileB = path.normalize(dirs.b + shortName);

    // If both copies exist but are marked deleted, remove from both dirs
    if (deletions.has(shortName)) {
      for (const f of [fileA, fileB]) {
        if (fs.existsSync(f)) fs.removeSync(f);
      }
      continue;
    }

    if (!fs.lstatSync(fileA).isDirectory() && getFileHash(fileA) === getFileHash(fileB)) {
      continue;
    }

    const aDate = new Date(fs.statSync(fileA).mtime);
    const bDate = new Date(fs.statSync(fileB).mtime);

    if (aDate > bDate) {
      copyTo([fileA], dirs.a, dirs.b);
    } else if (aDate < bDate) {
      copyTo([fileB], dirs.b, dirs.a);
    }
  }
}

export function attemptDelete(dirs, deleteFileName) {
  const fileName = deleteFileName.replace(/\.delete$/, '');

  const filesToRemove = [
    path.join(dirs.a, fileName),
    path.join(dirs.b, fileName),
    path.join(dirs.a, deleteFileName),
    path.join(dirs.b, deleteFileName),
  ];

  for (const file of filesToRemove) {
    if (fs.existsSync(file)) {
      fs.removeSync(file);
      log(`deleted ${file}`);
    }
  }

  return fileName;
}

export function clean(dirA, dirB) {
  const dirs = {
    a: path.resolve(dirA),
    b: path.resolve(dirB),
  };

  // Bug fix: collect all .delete filenames relative to their resolved dir roots
  const deleteFileNames = new Set([
    ...globSync(`${dirs.a}/**/*.delete`, { dot: true }).map(f => f.substring(dirs.a.length)),
    ...globSync(`${dirs.b}/**/*.delete`, { dot: true }).map(f => f.substring(dirs.b.length)),
  ]);

  if (deleteFileNames.size === 0) return;

  const deletions = mergeDeletionSets(loadDeletions(dirs.a), loadDeletions(dirs.b));

  for (const deleteFileName of deleteFileNames) {
    // Bug fix: pass resolved dirs object instead of raw unresolved strings
    const deletedFile = attemptDelete(dirs, deleteFileName);
    deletions.add(deletedFile);
  }

  saveDeletions(dirs.a, deletions);
  saveDeletions(dirs.b, deletions);
}

export function merge(dirA, dirB) {
  log(`syncing ${dirA} <-> ${dirB}`);

  clean(dirA, dirB);

  const dirs = {
    a: path.resolve(dirA),
    b: path.resolve(dirB),
  };

  const deletionsPathA = path.join(dirs.a, DELETIONS_FILE);
  const deletionsPathB = path.join(dirs.b, DELETIONS_FILE);
  const catalogPathA = path.join(dirs.a, SYNC_CATALOG_FILE);
  const catalogPathB = path.join(dirs.b, SYNC_CATALOG_FILE);

  // Load the merged deletions manifest from both dirs
  const deletions = mergeDeletionSets(loadDeletions(dirs.a), loadDeletions(dirs.b));

  // Detect implicit deletions: use the intersection of both catalogs so that a
  // fresh or replaced directory (no catalog) doesn't trigger false deletions.
  const catalogA = loadCatalog(dirs.a);
  const catalogB = loadCatalog(dirs.b);
  const sharedCatalog = new Set([...catalogA].filter(f => catalogB.has(f)));

  for (const shortPath of sharedCatalog) {
    const fileA = path.join(dirs.a, shortPath);
    const fileB = path.join(dirs.b, shortPath);
    const inA = fs.existsSync(fileA);
    const inB = fs.existsSync(fileB);

    if (inA && inB) continue; // still present in both — no deletion to propagate

    if (inA) {
      fs.removeSync(fileA);
      log(`deleted ${fileA} (removed from synced pair)`);
    } else if (inB) {
      fs.removeSync(fileB);
      log(`deleted ${fileB} (removed from synced pair)`);
    }
    // File removed from catalog by not carrying it into the rebuilt catalog below
  }

  // Exclude manifest files from normal sync — they're managed separately
  const dirFiles = {
    a: globSync(`${dirs.a}/**/*`, { dot: true }).filter(f => f !== deletionsPathA && f !== catalogPathA),
    b: globSync(`${dirs.b}/**/*`, { dot: true }).filter(f => f !== deletionsPathB && f !== catalogPathB),
  };

  const conflicts = findConflicts(dirs, dirFiles);
  const nonConflictsA = findNonConflicts(dirFiles.a, dirs.a, conflicts);
  const nonConflictsB = findNonConflicts(dirFiles.b, dirs.b, conflicts);

  copyTo(nonConflictsA, dirs.a, dirs.b, deletions);
  copyTo(nonConflictsB, dirs.b, dirs.a, deletions);
  copyConflicts(conflicts, dirs, deletions);

  // Sync the deletions manifest to both dirs so it persists across fresh syncs
  if (deletions.size > 0) {
    saveDeletions(dirs.a, deletions);
    saveDeletions(dirs.b, deletions);
  }

  // Rebuild catalog from all files now present in both dirs.
  // Re-scanning after sync ensures the catalog reflects actual post-sync state.
  const filesA = new Set(
    globSync(`${dirs.a}/**/*`, { dot: true })
      .filter(f => f !== deletionsPathA && f !== catalogPathA && !fs.lstatSync(f).isDirectory())
      .map(f => f.substring(dirs.a.length))
  );
  const filesB = new Set(
    globSync(`${dirs.b}/**/*`, { dot: true })
      .filter(f => f !== deletionsPathB && f !== catalogPathB && !fs.lstatSync(f).isDirectory())
      .map(f => f.substring(dirs.b.length))
  );

  const newCatalog = new Set();
  for (const shortPath of filesA) {
    if (filesB.has(shortPath)) newCatalog.add(shortPath);
  }

  saveCatalog(dirs.a, newCatalog);
  saveCatalog(dirs.b, newCatalog);

  log('Done');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  program
    .command('merge <dirA> <dirB>')
    .description('Syncs two directories to have the same contents')
    .action(merge);

  program.parse();
}
