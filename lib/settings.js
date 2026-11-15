import fs from 'node:fs';
import path from 'node:path';

import {
  WORKSPACE_DIR, DATA_DIR, SETTINGS_FILE, PROJECTS_DIR_ENV, ARCHIVE_DIR_ENV, CONFIG_ERRORS,
} from '../config.js';

/*
 * Server-side settings changed from the app, kept in data/settings.json.
 *
 * Not part of ui-state: that file is a fixed allowlist of display preferences
 * replayed to every device, while these change what the server does and what
 * it creates on disk, so they get their own validated endpoint.
 *
 * Projects is the only one. Off until switched on; switching on creates the
 * projects folder and the archive folder in the workspace. Switching off only
 * hides the feature: folders and chat membership stay, so switching back on
 * restores everything. AAA_PROJECTS_DIR (and optionally AAA_ARCHIVE_DIR)
 * override the file and lock the switch on.
 */

export const DEFAULT_PROJECTS_DIR = 'projects';
export const DEFAULT_ARCHIVE_DIR = 'projects-archive';

/**
 * A folder name the app may create: one level under the workspace, no
 * separators, not hidden, not `.`/`..`. Returns an error message or null.
 */
export function folderNameError(name) {
  if (typeof name !== 'string' || !name.trim()) return 'Give the folder a name.';
  if (name !== name.trim()) return 'Folder names can\'t start or end with a space.';
  if (name.length > 80) return 'Keep folder names under 80 characters.';
  if (/[/\\\0]/.test(name)) return 'Use a folder directly inside the workspace, without slashes.';
  if (name.startsWith('.')) return 'Folder names can\'t start with a dot.';
  return null;
}

function readFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function fromEnv() {
  if (!PROJECTS_DIR_ENV) return null;
  const dir = PROJECTS_DIR_ENV;
  const archiveDir = ARCHIVE_DIR_ENV || `${dir}-archive`;
  for (const [key, v] of [['AAA_PROJECTS_DIR', dir], ['AAA_ARCHIVE_DIR', archiveDir]]) {
    const err = folderNameError(v);
    if (err) CONFIG_ERRORS.push(`${key}: ${err}`);
  }
  if (dir === archiveDir) CONFIG_ERRORS.push('AAA_ARCHIVE_DIR must differ from AAA_PROJECTS_DIR.');
  return { enabled: true, dir, archiveDir, locked: true };
}

const envProjects = fromEnv();
let fileProjects = null;

/** `{ enabled, dir, archiveDir, locked }`. Read on every call by lib/projects.js. */
export function projectSettings() {
  if (envProjects) return envProjects;
  if (!fileProjects) {
    const p = readFile().projects ?? {};
    fileProjects = {
      enabled: p.enabled === true,
      dir: folderNameError(p.dir) ? DEFAULT_PROJECTS_DIR : p.dir,
      archiveDir: folderNameError(p.archiveDir) ? DEFAULT_ARCHIVE_DIR : p.archiveDir,
      locked: false,
    };
  }
  return fileProjects;
}

/**
 * Switch Projects on or off. On: validates both names, creates both folders
 * (existing folders are fine; a file in the way is not), then saves.
 * Throws with a message fit to show the user.
 */
export function setupProjects({ enabled, dir, archiveDir } = {}) {
  if (envProjects) throw new Error('Projects is set by the server\'s configuration (AAA_PROJECTS_DIR).');
  const cur = projectSettings();
  const next = {
    enabled: enabled === true,
    dir: dir ?? cur.dir,
    archiveDir: archiveDir ?? cur.archiveDir,
    locked: false,
  };
  if (next.enabled) {
    for (const v of [next.dir, next.archiveDir]) {
      const err = folderNameError(v);
      if (err) throw new Error(err);
    }
    if (next.dir === next.archiveDir) throw new Error('The archive folder must differ from the projects folder.');
    for (const v of [next.dir, next.archiveDir]) {
      const abs = path.join(WORKSPACE_DIR, v);
      try {
        fs.mkdirSync(abs, { recursive: true });
      } catch (err) {
        throw new Error(err.code === 'EEXIST' || err.code === 'ENOTDIR'
          ? `${v} exists in the workspace but isn't a folder.`
          : `Couldn't create ${v}: ${err.message}`);
      }
      if (!fs.statSync(abs).isDirectory()) throw new Error(`${v} exists in the workspace but isn't a folder.`);
    }
  }
  const all = readFile();
  all.projects = { enabled: next.enabled, dir: next.dir, archiveDir: next.archiveDir };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(all, null, 2));
  fileProjects = next;
  return next;
}
