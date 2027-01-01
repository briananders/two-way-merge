# two-way-merge

## Introduction

A CLI tool that performs a two-way sync between two directories, making both sides mirror each other. It is designed to be run repeatedly — as a cron job, for example — to keep two locations in sync.

**How syncing works:**

- A new file found on only one side is copied to the other. If both copies of `.two-way-merge-catalog.json` record a previous sync, removing one copy deletes the remaining file on the next run, even if that copy has been edited. This implicit deletion leaves no permanent marker. A later file at that path can sync again.
- Files that exist in both directories are compared by content hash. If the content differs, the file with the later modification time wins and overwrites the other.
- Files with identical content are left untouched.

**How deletion works:**

To delete a file from both directories, create an empty marker file with a `.delete` extension alongside the original file. On the next sync, both the original file and the marker are removed from both directories, and the deletion is recorded in a manifest (`.two-way-merge-deletions.json`).

Only sync trees you trust. Either side can request deletion. Keep a separate backup and give the process exclusive access to both directories. A nonempty marker, a directory in place of a file, a nested marker, or a marker targeting sync metadata stops the run. Resolve the named path and retry. No marker is needed for the one-time catalog deletion described above.

The manifest persists across syncs. If a cloud service or other process restores a deleted file, the manifest will cause it to be deleted again on the next sync run.

## Installation

```sh
npm install -g @briananders/two-way-merge
```

Requires Node.js `>=18.0.0`.

## Usage

### Syncing two directories

```sh
twowaymerge merge <dirA> <dirB>
```

**Example:**

```sh
twowaymerge merge ~/Google\ Drive/configs ~/configs
```

### Deleting a file from both directories

Create an empty file with a `.delete` extension next to the file you want removed:

```sh
touch ~/configs/obsolete-script.sh.delete
```

On the next sync, `obsolete-script.sh` and `obsolete-script.sh.delete` will be deleted from both directories. A deletion record is written to `.two-way-merge-deletions.json` in each directory, so the file will not reappear even if an external process (such as a cloud sync) restores it.

The `.delete` marker can be placed in either directory — it will be picked up from both sides.

### Deletion manifest

The file `.two-way-merge-deletions.json` is maintained automatically at the root of each synced directory. You do not need to edit it manually. It is excluded from the regular sync process and is instead merged (union) across both directories on every run.

### Running as a cron job

Use absolute paths to both the binary and the directories — the `PATH` environment variable is not available in cron.

```sh
# Example crontab entry (runs every 5 minutes)
*/5 * * * * /Users/yourname/.nvm/versions/node/v22.0.0/bin/node \
  /usr/local/lib/node_modules/@briananders/two-way-merge/index.js \
  merge \
  "/Users/yourname/Google Drive/configs" \
  "/Users/yourname/configs"
```

## Dev setup

```sh
git clone https://github.com/briananders/two-way-merge.git
cd two-way-merge
nvm use
npm ci
npm test
```

### Running locally without global install

```sh
node index.js merge <dirA> <dirB>
```

Versioning and automated deployment are documented in [DEPLOYMENT.md](DEPLOYMENT.md). Install the local commit hooks after cloning with `python3 scripts/version.py --install`. Tested main commits publish through `.github/workflows/publish.yml` once the documented account and runner prerequisites are configured.


The required local, CI and exact-revision publishing gate is `bash scripts/check.sh`. AGENTS.md requires regression-first TDD, descriptive function comments, simple domain names, preserved assertions, and current README.md and MEMORY.md. The source gate rejects uncommented named functions and requires both documents in a code-changing diff; it checks presence, not the truth of documentation or comment quality. Install tracked hooks in each clone with `python3 scripts/version.py --install`. Use `QUALITY_BASE=<base-commit> bash scripts/check.sh` to check documentation continuity for a revision range. Keep coverage floors intact and add meaningful failure and output assertions when changing behavior.

Use Node 26 for development, run `npm ci`, then `bash scripts/check.sh`. It runs release-policy tests, JavaScript syntax checks and Vitest tests with V8 coverage over index.js and src/**/*.js. Enforced floors are 95% statements, 90% branches, 100% functions and 98% lines. The CLI has a spawned-process contract test; V8 parent-process coverage does not attribute child-process CLI lines.


The Node quality gate runs `npm audit --audit-level=moderate` before product checks. Dependency updates must retain the behavioral and coverage gates; an audit outage or moderate-or-higher finding blocks publication.


Both roots must already exist and must be independent directories. Symbolic links inside either tree, unsafe state paths and malformed metadata stop the sync. If differing files have equal modification times, resolve the conflict explicitly before retrying; neither version is guessed as the winner. Files are discovered literally, including names containing glob characters. Use one spelling for each path across both trees, catalogs and markers. The preflight rejects names that coincide after NFC normalization and lowercasing, even on case-sensitive disks. For a case-only rename, sync through a distinct intermediate name. File and state replacements are atomic individually, but the entire sync is not a transaction. Keep backups and prevent overlapping sync runs or other writers while it operates.
