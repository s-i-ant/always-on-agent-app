import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

import {
  HOST,
  PORT,
  WORKSPACE_DIR,
  SESSION_DIR,
  CONFIG_ERRORS,
  TLS_CERT,
  TLS_KEY,
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODES,
  EFFORT_LEVELS,
  SSE_HEARTBEAT_MS,
  UPLOAD_SUBDIR,
  GENERATED_PREFIX,
  MAX_UPLOAD_BYTES,
  MAX_ZIP_BYTES,
  MAX_ZIP_ENTRIES,
} from './config.js';
import {
  provider, startupErrors, authenticate, refusal, crossSiteRefusal, deviceOf, handleAuthRoute,
  tlsConfigured,
} from './lib/auth/index.js';
import {
  sendJson, sendError, readJsonBody, readRawBody, openSseStream, writeSseComment, writeSseEvent,
} from './lib/http.js';
import { listDir, statFile, statDir, saveUpload, contentTypeFor } from './lib/files.js';
import { collectEntries, writeZip, ZipLimitError } from './lib/zip.js';
import { listAgents } from './lib/agents.js';
import { resolveDefaults } from './lib/defaults.js';
import {
  startRun, getRun, subscribe, stopRun, stopAll, activeRuns, steerRun, updateSession,
  decidePermission, stopBackgroundTask, pendingInbox,
} from './lib/runs.js';
import {
  listSessions, getSession, setSessionName, setSessionMeta, usageStats, isValidId, warmSessions,
  reorderProject, allSessionMeta,
} from './lib/sessions.js';
import { projectSettings, setupProjects } from './lib/settings.js';
import {
  listProjects, getProject, setMapping, listProjectFolders, createProjectFolder,
  renameProject, relinkProject, setProjectArea, removeProject, setProjectStatus,
} from './lib/projects.js';
import { runDoctor } from './lib/doctor.js';
import {
  getTodos, putTodos, transferTodos, setTodoLocation, Conflict, stepsFor,
  decideAction, noteAction, openDecisions,
} from './lib/todos.js';
import { getUiState, updateUiState, bumpRev, onSyncEvent } from './lib/uistate.js';
import { listLiveSessions } from './lib/tasks.js';
import { listModels } from './lib/models.js';
import {
  publicKey, addSubscription, removeSubscription, subscriptionCount, sendPush,
  getPrefs, setPrefs, listDevices, keepOnly,
} from './lib/push.js';
import { forkSession } from '@anthropic-ai/claude-agent-sdk';


/*
 * Deliberately asks for the *reasoning*, not just the state. A handover that
 * lists what was done but not why invites the next session to undo decisions
 * that were made for good reasons.
 */
const HANDOVER_PROMPT = `Write a handover for a fresh conversation that will continue this work. Address it to that next session, not to me.

Cover, in this order, using headings:
- **Goal** — what we are ultimately trying to achieve.
- **Where things stand** — what is done and working, what is in progress.
- **Decisions and why** — choices already made that should not be relitigated, with the reasoning.
- **Next** — the immediate next step.
- **Watch out for** — traps, constraints, and anything that has already gone wrong once.
- **Files** — paths that matter, with one line each on what they are for.

Be specific: name files, commands and figures rather than describing them. Omit anything the next session does not need.

Only state what this conversation established. Do not infer files, decisions or next steps from the working directory or from what a project like this usually involves — a guess presented as fact is worse than an omission here, because the next session cannot tell the difference. If a section has nothing real in it, say so in one line and move on.

Output only the handover — no preamble, no offer to help.`;

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  // Browsers tolerate octet-stream for @font-face, but the correct type is
  // what lets the cache and CORS layers treat it as a font.
  '.woff2': 'font/woff2',
};

/*
 * v99: versioned shell assets. Every module and the stylesheet are referenced
 * as `/x.js?v=<stamp>`, where the stamp is the file's mtime and size, so a
 * changed file is a new URL. The service worker keeps those cache-first (the
 * launch never waits on the network for them), and an edit in place —
 * production is served from disk — still reaches every device on its next
 * launch, with no build step and no restart.
 *
 * index.html carries an import map (unversioned specifier → versioned URL)
 * so `import './md.js'` inside app.js picks up the version too, plus
 * modulepreload links so the whole module graph downloads in parallel
 * instead of one import at a time.
 */
const VERSIONED_DIRS = ['', 'vendor'];
const UNVERSIONED = new Set(['sw.js', 'vendor/mermaid.min.js']);   // the worker itself; 5.5 MB loaded on demand by <script>

async function assetVersions() {
  const out = {};
  for (const dir of VERSIONED_DIRS) {
    let files = [];
    try { files = await fs.readdir(path.join(PUBLIC_DIR, dir)); } catch { continue; }
    for (const f of files) {
      const rel = dir ? `${dir}/${f}` : f;
      if (!/\.(js|css)$/.test(f) || UNVERSIONED.has(rel)) continue;
      const st = await fs.stat(path.join(PUBLIC_DIR, rel));
      out[`/${rel}`] = assetStamp(st);
    }
  }
  return out;
}

function assetStamp(st) {
  return `${Math.round(st.mtimeMs).toString(36)}${st.size.toString(36)}`;
}

/** index.html with versioned asset URLs, an import map and modulepreload links. */
async function shellIndex(raw) {
  const v = await assetVersions();
  const url = (p) => (v[p] ? `${p}?v=${v[p]}` : p);
  const imports = Object.fromEntries(Object.keys(v).filter((p) => p.endsWith('.js')).map((p) => [p, url(p)]));
  const preload = Object.keys(imports).filter((p) => p !== '/app.js')
    .map((p) => `<link rel="modulepreload" href="${url(p)}">`).join('\n');
  // The import map must come before any module load starts, preloads included.
  const head = `<script type="importmap">${JSON.stringify({ imports })}</script>\n${preload}\n`;
  const html = raw
    .replace('<link rel="stylesheet" href="/app.css">', `<link rel="stylesheet" href="${url('/app.css')}">`)
    .replace('<script type="module" src="/app.js"></script>', `<script type="module" src="${url('/app.js')}"></script>`)
    .replace('</head>', `${head}</head>`);
  return { html: Buffer.from(html), stamp: createHash('sha1').update(JSON.stringify(v)).digest('base64url').slice(0, 16) };
}

async function serveStatic(req, res, urlPath, version = null) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const target = path.join(PUBLIC_DIR, rel);

  // Refuse anything that escapes the public directory.
  if (!target.startsWith(PUBLIC_DIR + path.sep) && target !== path.join(PUBLIC_DIR, 'index.html')) {
    return sendError(res, 403, 'Forbidden');
  }

  let stat;
  try {
    stat = await fs.stat(target);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    return sendError(res, 404, 'Not found');
  }

  const ext = path.extname(target).toLowerCase();
  // The service worker must never be served stale, or the app can pin itself
  // to an old shell. Other assets are revalidated cheaply.
  const isServiceWorker = rel === 'sw.js';
  /*
   * v72: a validator, so "revalidate" is a 304 instead of the whole file. The
   * shell stays network-first (sw.js), so a deploy still shows on the first
   * launch; it just no longer costs ~390 KB to learn nothing changed.
   */
  const isIndex = rel === 'index.html';
  let shell = null;
  if (isIndex) {
    try {
      shell = await shellIndex(await fs.readFile(target, 'utf8'));
    } catch {
      return sendError(res, 404, 'Not found');
    }
  }
  const etag = `W/"${Math.round(stat.mtimeMs).toString(36)}-${stat.size.toString(36)}${shell ? `-${shell.stamp}` : ''}"`;
  // v99: the URL names this exact file version, so it can be kept forever. A
  // stale page asking for an older version gets today's file, uncacheable.
  const current = version !== null && version === assetStamp(stat);
  const headers = {
    'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control': current ? 'public, max-age=31536000, immutable'
      : isServiceWorker || isIndex ? 'no-cache' : 'no-cache, must-revalidate',
    // Never framed: an identity proxy authenticates framed requests too, so a
    // hostile page could otherwise overlay the app and steer taps.
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ETag: etag,
    Vary: 'Accept-Encoding',
  };
  if (current) headers['X-Asset-Version'] = version;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }

  let body;
  try {
    body = shell ? shell.html : await fs.readFile(target);
  } catch {
    return sendError(res, 404, 'Not found');
  }
  if (COMPRESSIBLE.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '') && body.length > 1024) {
    const key = `${target}:${etag}`;
    let gz = gzipCache.get(key);
    if (!gz) {
      gz = gzipSync(body);
      gzipCache.set(key, gz);
      if (gzipCache.size > 64) gzipCache.delete(gzipCache.keys().next().value);
    }
    body = gz;
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(body);
}

// Text assets worth compressing; fonts and PNGs are compressed already.
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg']);
const gzipCache = new Map();   // compressed once per file version
const SYNC_HEARTBEAT_MS = 25_000;

/**
 * Structured AskUserQuestion answers from the phone: question text → choice
 * ("a, b" for multi-select, as the SDK expects). Anything malformed is dropped;
 * the session matches the keys against the questions actually asked.
 */
const MAX_ANSWER_ENTRIES = 4;
const MAX_ANSWER_CHARS = 1000;

function cleanAnswers(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw).slice(0, MAX_ANSWER_ENTRIES)) {
    if (typeof v === 'string' && v.trim()) out[k.slice(0, MAX_ANSWER_CHARS)] = v.slice(0, MAX_ANSWER_CHARS);
  }
  return Object.keys(out).length ? out : null;
}

async function handleApi(req, res, url) {
  const route = url.pathname;

  const crossSite = crossSiteRefusal(req);
  if (crossSite) return sendError(res, 403, crossSite);

  if (await handleAuthRoute(req, res, route)) return undefined;

  const identity = await authenticate(req);
  if (!identity) return sendError(res, 401, await refusal(req));


  if (route === '/api/status' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      identity,
      authProvider: provider.name,
      workspaceDir: WORKSPACE_DIR,
      sessionDir: SESSION_DIR,
      defaultPermissionMode: DEFAULT_PERMISSION_MODE,
      permissionModes: PERMISSION_MODES,
      uploadDir: UPLOAD_SUBDIR,
      generatedPrefix: GENERATED_PREFIX,
      projects: projectSettings(),
      maxUploadBytes: MAX_UPLOAD_BYTES,
      activeRuns: activeRuns(),
      canSteer: true,
      uptimeSeconds: Math.round(process.uptime()),
      effortLevels: EFFORT_LEVELS,
      defaults: await resolveDefaults(),
      assetBuild: await newestAssetStamp(),
    });
  }

  if (route === '/api/sessions' && req.method === 'GET') {
    return sendJson(res, 200, { sessions: await listSessions() });
  }

  const renameRoute = route.match(/^\/api\/sessions\/([^/]+)\/name$/);
  if (renameRoute && req.method === 'POST') {
    const body = await readJsonBody(req);
    const saved = await setSessionName(decodeURIComponent(renameRoute[1]), body.name);
    return sendJson(res, 200, { name: saved?.name ?? null });
  }

  /*
   * The human's task list for a chat. Not Claude's own task tracking, which
   * comes back read-only as `claudePlan`. See lib/todos.js.
   */
  const todosRoute = route.match(/^\/api\/sessions\/([^/]+)\/todos$/);
  if (todosRoute && req.method === 'GET') {
    const out = await getTodos(decodeURIComponent(todosRoute[1]));
    return out ? sendJson(res, 200, out) : sendError(res, 400, 'Bad session id');
  }
  if (todosRoute && req.method === 'PUT') {
    const body = await readJsonBody(req);
    try {
      const out = await putTodos(decodeURIComponent(todosRoute[1]), body);
      return out ? sendJson(res, 200, out) : sendError(res, 400, 'Bad request');
    } catch (err) {
      if (err instanceof Conflict) return sendError(res, 409, err.message);
      throw err;
    }
  }
  const todoLocRoute = route.match(/^\/api\/sessions\/([^/]+)\/todos\/location$/);
  if (todoLocRoute && req.method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const out = await setTodoLocation(decodeURIComponent(todoLocRoute[1]), body.folder ?? null);
      return out ? sendJson(res, 200, out) : sendError(res, 400, 'Bad session id');
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }
  /*
   * v98: the user's side of Decisions and Heads-up — one action on one item, by
   * list id, under the list's lock, so it can't clash with Claude's edits.
   */
  const listItemRoute = route.match(/^\/api\/lists\/([^/]+)\/(decisions|notes)\/([a-z0-9]{3,12})$/);
  if (listItemRoute && req.method === 'POST') {
    const body = await readJsonBody(req);
    const lid = decodeURIComponent(listItemRoute[1]);
    const act = listItemRoute[2] === 'decisions' ? decideAction : noteAction;
    const out = await act(lid, listItemRoute[3], body);
    return out ? sendJson(res, 200, out) : sendError(res, 404, 'No such item, or nothing to change.');
  }

  if (route === '/api/todos/transfer' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const out = await transferTodos(body);
    return out ? sendJson(res, 200, out) : sendError(res, 400, 'Bad transfer request');
  }

  const metaRoute = route.match(/^\/api\/sessions\/([^/]+)\/meta$/);
  if (metaRoute && req.method === 'POST') {
    const body = await readJsonBody(req);
    const saved = await setSessionMeta(decodeURIComponent(metaRoute[1]), body);
    return sendJson(res, 200, { meta: saved });
  }

  /*
   * Tabs and preferences shared by every device, plus the change counter
   * clients poll. See lib/uistate.js.
   */
  if (route === '/api/ui-state' && req.method === 'GET') {
    return sendJson(res, 200, await getUiState());
  }
  if (route === '/api/ui-state' && req.method === 'PUT') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, await updateUiState(body));
  }

  /*
   * Projects (v70): chains of chats keyed by a folder in the projects folder.
   * See lib/projects.js. Membership itself is chat metadata (POST .../meta).
   * Off until switched on in Settings, which creates the folders
   * (lib/settings.js).
   */
  if (route === '/api/projects/setup' && req.method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const projects = setupProjects({
        enabled: body.enabled === true,
        dir: typeof body.dir === 'string' ? body.dir : undefined,
        archiveDir: typeof body.archiveDir === 'string' ? body.archiveDir : undefined,
      });
      bumpRev();
      return sendJson(res, 200, { projects });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }
  if (route === '/api/projects' && req.method === 'GET') {
    return sendJson(res, 200, await listProjects());
  }
  if (route === '/api/projects/mappings' && req.method === 'POST') {
    const body = await readJsonBody(req);
    try {
      return sendJson(res, 200, { mappings: await setMapping(body.folder, body.project ?? null) });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }
  /*
   * v92: managing projects. The live folder list behind "+ New", Link and
   * Merge; creating a folder; rename, link, merge, archive and remove. Each
   * refusal is a 400 with a sentence the app shows as it is.
   */
  if (route === '/api/projects/folders' && req.method === 'GET') {
    try {
      return sendJson(res, 200, await listProjectFolders());
    } catch (err) {
      return sendError(res, 400, err.message);   // Projects is switched off
    }
  }
  if (route === '/api/projects' && req.method === 'POST') {
    const body = await readJsonBody(req);
    try {
      return sendJson(res, 200, await createProjectFolder(body.name, body.domain));
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }
  const manageRoute = route.match(/^\/api\/projects\/([^/]+)\/(rename|link|merge|area|remove|status)$/);
  if (manageRoute && req.method === 'POST') {
    const id = decodeURIComponent(manageRoute[1]);
    const body = await readJsonBody(req);
    try {
      const op = manageRoute[2];
      const out = op === 'rename' ? await renameProject(id, { name: body.name, folder: body.folder })
        : op === 'link' ? await relinkProject(id, body.to)
          : op === 'merge' ? await relinkProject(id, body.to, { merge: true })
            : op === 'area' ? await setProjectArea(id, body.area)
              : op === 'status' ? await setProjectStatus(id, { state: body.state ?? null, note: body.note })
                : await removeProject(id);
      return sendJson(res, 200, out);
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /*
   * Continue a project in a new chat: the handover run from the latest (or
   * given) chat, plus what the new chat needs to join as the next part. The
   * new chat records `project` / `prevSession` itself once it has an id
   * (public/app.js rekey), because only then does it exist.
   */
  // Reorder a project's chain (v72): `order` lists its parts, Part 1 first.
  const orderRoute = route.match(/^\/api\/projects\/([^/]+)\/order$/);
  if (orderRoute && req.method === 'POST') {
    const body = await readJsonBody(req);
    const changes = await reorderProject(decodeURIComponent(orderRoute[1]), body.order);
    return changes ? sendJson(res, 200, { changes }) : sendError(res, 400, 'Bad order.');
  }

  const continueRoute = route.match(/^\/api\/projects\/([^/]+)\/continue$/);
  if (continueRoute && req.method === 'POST') {
    const body = await readJsonBody(req);
    const project = await getProject(decodeURIComponent(continueRoute[1]));
    if (!project) return sendError(res, 404, 'No such project.');
    const from = isValidId(body.fromSession) ? body.fromSession : project.latest?.id ?? null;
    let run = null;
    if (body.handover !== false && from) {
      run = startRun({ message: HANDOVER_PROMPT, sessionId: from, permissionMode: 'plan' }).summary();
    }
    return sendJson(res, 202, {
      runId: run?.runId ?? null, fromSession: from, project: project.id, nextPart: project.nextPart,
      header: project.header,
    });
  }

  // v74: everything waiting on an answer, across all live chats (the Inbox).
  /*
   * v99: one stream per open app. Says only that something changed ("rev": shared
   * state; "turn": a chat's turn ended or now waits) — the app then pulls as it
   * always has. A 25 s comment keeps proxies from closing an idle stream.
   */
  if (route === '/api/sync-events' && req.method === 'GET') {
    openSseStream(res);
    let seq = 0;
    const off = onSyncEvent((type, data) => writeSseEvent(res, { seq: ++seq, type, data }));
    const beat = setInterval(() => writeSseComment(res, 'ping'), SYNC_HEARTBEAT_MS);
    req.on('close', () => { off(); clearInterval(beat); });
    return;
  }

  if (route === '/api/inbox' && req.method === 'GET') {
    // v98: plus open decisions across every Steps list.
    return sendJson(res, 200, { items: pendingInbox(), decisions: await openDecisions(await allSessionMeta()) });
  }

  if (route === '/api/agents' && req.method === 'GET') {
    return sendJson(res, 200, { agents: await listAgents() });
  }

  if (route === '/api/usage' && req.method === 'GET') {
    return sendJson(res, 200, await usageStats());
  }

  if (route === '/api/doctor' && req.method === 'GET') {
    return sendJson(res, 200, await runDoctor());
  }

  /*
   * Discovered, not hardcoded — `?refresh=1` re-reads after a CLI update.
   * Slow on a cold cache (it starts Claude Code), so the client asks once.
   */
  if (route === '/api/models' && req.method === 'GET') {
    const force = url.searchParams.get('refresh') === '1';
    return sendJson(res, 200, { models: await listModels({ force }) });
  }

  if (route === '/api/tasks' && req.method === 'GET') {
    return sendJson(res, 200, await listLiveSessions());
  }

  if (route === '/api/tasks/stop' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    const taskId = typeof body.taskId === 'string' ? body.taskId : '';
    const stopped = await stopBackgroundTask(sessionId, taskId);
    if (!stopped) return sendError(res, 404, 'No such background task on this chat.');
    return sendJson(res, 200, { stopped: true });
  }

  /*
   * Web Push. The public VAPID key is needed by the client before it can
   * subscribe, so it is served rather than baked into the bundle — regenerated
   * keys would otherwise leave a stale copy in the service worker cache.
   */
  if (route === '/api/push/key' && req.method === 'GET') {
    return sendJson(res, 200, { key: await publicKey(), devices: await subscriptionCount() });
  }

  if (route === '/api/push/subscribe' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const ok = await addSubscription(body.subscription, await deviceOf(req, body.deviceId));
    return sendJson(res, ok ? 200 : 400, { subscribed: ok });
  }

  if (route === '/api/push/unsubscribe' && req.method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, { removed: await removeSubscription(body.endpoint) });
  }

  /*
   * Ask the conversation to summarise itself for a successor.
   *
   * Run inside the existing session on purpose — only that session holds the
   * context worth carrying. The result goes to the composer of a new chat
   * rather than being sent automatically: a handover is exactly where a quiet
   * omission does damage, so it gets read before it is committed.
   */
  if (route === '/api/chat/handover' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    if (!sessionId) return sendError(res, 400, 'A "sessionId" is required.');

    const run = startRun({
      message: HANDOVER_PROMPT,
      sessionId,
      permissionMode: 'plan',   // summarising must not edit anything
    });
    return sendJson(res, 202, run.summary());
  }

  /*
   * Write a handover into the workspace.
   *
   * Lands in the upload directory with the configured generated-file prefix,
   * so AI-written files are easy to tell apart and review before they are
   * filed anywhere permanent.
   */
  if (route === '/api/chat/handover/save' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return sendError(res, 400, 'Nothing to save.');

    const stamp = new Date().toISOString().slice(0, 10);
    const slug = String(body.title ?? 'chat')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'chat';
    const rel = path.join(UPLOAD_SUBDIR, `${GENERATED_PREFIX}handover--${slug}--${stamp}.md`);
    const target = path.join(WORKSPACE_DIR, rel);
    if (!target.startsWith(path.join(WORKSPACE_DIR, UPLOAD_SUBDIR) + path.sep)) {
      return sendError(res, 400, 'Refusing to write outside the inbox.');
    }

    const header = `# Handover — ${body.title ?? 'chat'}\n\n`
      + `Session \`${body.sessionId ?? 'unknown'}\` · saved ${new Date().toISOString()}\n\n---\n\n`;
    try {
      await fs.writeFile(target, header + text + '\n');
      return sendJson(res, 200, { path: rel });
    } catch (err) {
      return sendError(res, 500, `Could not save: ${err.message}`);
    }
  }

  if (route === '/api/push/devices' && req.method === 'GET') {
    return sendJson(res, 200, { devices: await listDevices() });
  }

  if (route === '/api/push/keep-only' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (!body.endpoint) return sendError(res, 400, 'An "endpoint" is required.');
    return sendJson(res, 200, { removed: await keepOnly(body.endpoint) });
  }

  if (route === '/api/push/prefs' && req.method === 'GET') {
    return sendJson(res, 200, await getPrefs());
  }

  if (route === '/api/push/prefs' && req.method === 'POST') {
    return sendJson(res, 200, await setPrefs(await readJsonBody(req)));
  }

  if (route === '/api/push/test' && req.method === 'POST') {
    // Carries a timestamp so a stale notification is distinguishable from a
    // fresh one, and says what real notifications look like.
    const now = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const result = await sendPush({
      title: 'AAA — test',
      body: `Sent ${now}. Real ones are titled with the chat name and show the reply.`,
      tag: 'test',
    });
    return sendJson(res, 200, result);
  }

  /*
   * Branch a conversation. The SDK copies the transcript to a new session id,
   * so the original is untouched and both remain resumable.
   */
  if (route === '/api/sessions/fork' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const id = typeof body.sessionId === 'string' ? body.sessionId : '';
    if (!id) return sendError(res, 400, 'A "sessionId" is required.');
    try {
      const forked = await forkSession(id, { dir: WORKSPACE_DIR });
      // v76: a branch shares its parent's Steps (lib/todos.js listIdFor).
      const newId = forked?.sessionId ?? forked?.session_id ?? forked?.id;
      if (isValidId(newId)) {
        const lid = await stepsFor(id);
        if (lid !== newId) await setSessionMeta(newId, { steps: lid }).catch(() => {});
      }
      return sendJson(res, 200, forked);
    } catch (err) {
      return sendError(res, 400, `Could not fork: ${err.message}`);
    }
  }

  if (route.startsWith('/api/sessions/') && req.method === 'GET') {
    const id = decodeURIComponent(route.slice('/api/sessions/'.length));
    const session = await getSession(id);
    if (!session) return sendError(res, 404, 'Session not found');
    return sendJson(res, 200, session);
  }

  if (route === '/api/chat' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) return sendError(res, 400, 'A non-empty "message" is required.');

    const run = startRun({
      message,
      sessionId: typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : null,
      model: typeof body.model === 'string' && body.model ? body.model : null,
      permissionMode: typeof body.permissionMode === 'string'
        ? body.permissionMode
        : DEFAULT_PERMISSION_MODE,
      effort: typeof body.effort === 'string' && body.effort ? body.effort : null,
      agent: typeof body.agent === 'string' && body.agent ? body.agent : null,
    });

    return sendJson(res, 202, run.summary());
  }

  /*
   * Inject a message into a turn already in flight. Distinct from POST /api/chat
   * because it must not create a new turn — the conversation is mid-answer and
   * the point is to redirect it.
   */
  if (route === '/api/chat/steer' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) return sendError(res, 400, 'A non-empty "message" is required.');
    const run = await steerRun({
      sessionId: body.sessionId,
      message,
      interrupt: body.interrupt !== false,
    });
    if (!run) return sendError(res, 409, 'Nothing is running for that conversation.');
    return sendJson(res, 202, run.summary());
  }

  /*
   * Answer a permission prompt. Kept separate from the chat routes because it
   * resolves a promise the SDK is already blocked on — there is no turn to
   * start, only a decision to deliver.
   */
  if (route === '/api/chat/permission' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const decision = ['allow', 'deny', 'always', 'answer'].includes(body.decision)
      ? body.decision
      : null;
    if (!decision) return sendError(res, 400, 'decision must be allow, deny, always or answer.');
    const ok = decidePermission({
      sessionId: body.sessionId,
      requestId: body.requestId,
      decision,
      answer: typeof body.answer === 'string' ? body.answer.slice(0, 2000) : '',
      answers: cleanAnswers(body.answers),
    });
    return sendJson(res, ok ? 200 : 409, { applied: ok });
  }

  // Model and permission mode can change without restarting the conversation.
  if (route === '/api/chat/settings' && req.method === 'POST') {
    const body = await readJsonBody(req);
    /*
     * Record the explicit choice FIRST and unconditionally — whether or not a
     * process is live to apply it to. This is what makes a setting stick: it is
     * read back on every open, ahead of the transcript's history.
     */
    if (typeof body.sessionId === 'string' && body.sessionId
        && body.chosen && typeof body.chosen === 'object') {
      await setSessionMeta(body.sessionId, { chosen: body.chosen });
    }

    const result = await updateSession(body.sessionId, {
      model: typeof body.model === 'string' ? body.model : undefined,
      permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined,
      effort: typeof body.effort === 'string' ? body.effort : undefined,
    });
    /*
     * Persist even when no process is live — a conversation whose session was
     * reaped still needs its settings recorded, or reopening it on another
     * device would fall back to that device's preferences.
     */
    if (!result.applied && typeof body.sessionId === 'string' && body.sessionId) {
      await setSessionMeta(body.sessionId, {
        ...(typeof body.model === 'string' ? { model: body.model } : {}),
        ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
        ...(typeof body.permissionMode === 'string'
          ? { permissionMode: body.permissionMode } : {}),
      });
      return sendJson(res, 200, { applied: false, recorded: true });
    }
    return sendJson(res, 200, result);
  }

  if (route === '/api/chat/stream' && req.method === 'GET') {
    const run = getRun(url.searchParams.get('id') ?? '');
    if (!run) return sendError(res, 404, 'Unknown or expired run.');

    // EventSource resends Last-Event-ID automatically on reconnect; the
    // explicit `since` param covers manual clients.
    const lastEventId = Number.parseInt(req.headers['last-event-id'] ?? '', 10);
    const sinceParam = Number.parseInt(url.searchParams.get('since') ?? '', 10);
    const since = Number.isFinite(lastEventId)
      ? lastEventId
      : Number.isFinite(sinceParam)
        ? sinceParam
        : 0;

    res.setTimeout(0);
    openSseStream(res);

    const heartbeat = setInterval(() => writeSseComment(res, 'ping'), SSE_HEARTBEAT_MS);
    heartbeat.unref?.();
    res.on('close', () => clearInterval(heartbeat));

    subscribe(run, res, since);
    return undefined;
  }

  if (route === '/api/files' && req.method === 'GET') {
    const listing = await listDir(url.searchParams.get('dir') ?? '');
    if (!listing) return sendError(res, 404, 'Directory not found');
    return sendJson(res, 200, listing);
  }

  if (route === '/api/files/download' && req.method === 'GET') {
    const file = await statFile(url.searchParams.get('path') ?? '');
    if (!file) return sendError(res, 404, 'File not found');
    // RFC 5987 encoding so names with spaces or non-ASCII survive the header.
    res.writeHead(200, {
      'Content-Type': contentTypeFor(file.name),
      'Content-Length': file.size,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'Cache-Control': 'no-store',
    });
    createReadStream(file.abs).pipe(res);
    return undefined;
  }

  if (route === '/api/files/zip' && req.method === 'GET') {
    const dir = await statDir(url.searchParams.get('dir') ?? '');
    if (!dir) return sendError(res, 404, 'Folder not found');
    // Walk first, so an oversized folder gets a clean error rather than a
    // download that dies partway through.
    let listing;
    try {
      listing = await collectEntries(dir.abs, { maxBytes: MAX_ZIP_BYTES, maxEntries: MAX_ZIP_ENTRIES });
    } catch (err) {
      if (err instanceof ZipLimitError) return sendError(res, 413, err.message);
      throw err;
    }
    // No Content-Length: the archive is deflated as it streams.
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${dir.name}.zip`)}`,
      'Cache-Control': 'no-store',
    });
    try {
      await writeZip(listing.entries, res);
      res.end();
    } catch (err) {
      // Headers are gone; destroying the socket is the only way to tell the
      // client the archive is incomplete rather than let it save a broken zip.
      console.warn(`[zip] ${dir.name}: ${err?.message ?? err}`);
      res.destroy();
    }
    return undefined;
  }

  if (route === '/api/upload' && req.method === 'POST') {
    const body = await readRawBody(req, MAX_UPLOAD_BYTES);
    if (!body.length) return sendError(res, 400, 'Empty upload');
    // Header values are ASCII-only, so the client percent-encodes the name.
    let name = req.headers['x-filename'] ?? 'upload';
    try { name = decodeURIComponent(name); } catch { /* keep raw if malformed */ }
    const saved = await saveUpload(name, body);
    return sendJson(res, 201, saved);
  }

  if (route === '/api/chat/stop' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const run = getRun(typeof body.runId === 'string' ? body.runId : '');
    if (!run) return sendError(res, 404, 'Unknown or expired run.');
    const stopped = stopRun(run);
    return sendJson(res, 200, { stopped, run: run.summary() });
  }

  return sendError(res, 404, 'Not found');
}

/**
 * Newest mtime across the client assets, so Settings can show whether the
 * loaded client matches what the server is serving. A stale service worker
 * cache has more than once looked like a feature that "didn't work".
 */
async function newestAssetStamp() {
  try {
    const files = await fs.readdir(PUBLIC_DIR);
    let newest = 0;
    for (const f of files) {
      if (!/\.(js|css|html)$/.test(f)) continue;
      const stat = await fs.stat(path.join(PUBLIC_DIR, f));
      if (stat.mtimeMs > newest) newest = stat.mtimeMs;
    }
    return newest ? new Date(newest).toISOString().slice(0, 16).replace('T', ' ') : null;
  } catch {
    return null;
  }
}

/*
 * Refuse to start on a configuration that is incomplete or unsafe, listing
 * every problem at once. A half-configured server that runs is worse than one
 * that doesn't: this one hands out a shell.
 */
const problems = [...CONFIG_ERRORS, ...startupErrors()];
if (problems.length) {
  console.error('[aaa] not starting — fix the following (see docs/configuration.md):');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

const handler = async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  } catch {
    return sendError(res, 400, 'Bad request');
  }

  try {
    if (url.pathname.startsWith('/api/')) {
      return await handleApi(req, res, url);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendError(res, 405, 'Method not allowed');
    }
    return await serveStatic(req, res, url.pathname, url.searchParams.get('v'));
  } catch (err) {
    if (res.headersSent) {
      res.end();
      return undefined;
    }
    return sendError(res, err.status ?? 500, err.message ?? 'Internal error');
  }
};

const server = tlsConfigured
  ? https.createServer({ cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) }, handler)
  : http.createServer(handler);

// Node defaults to a 5 minute request timeout, which would sever a long
// response mid-stream. Streaming lifetime is governed by the child process.
server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 72_000;

function shutdown(signal) {
  console.log(`[aaa] ${signal} received, shutting down`);
  stopAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, HOST, () => {
  console.log(`[aaa] listening on ${tlsConfigured ? 'https' : 'http'}://${HOST}:${PORT}`);
  console.log(`[aaa] workspace: ${WORKSPACE_DIR}`);
  console.log(`[aaa] sessions: ${SESSION_DIR}`);
  console.log(`[aaa] access provider: ${provider.name}`);
  // In the background: requests are served meanwhile, and share its parses.
  warmSessions()
    .then(({ n, ms }) => console.log(`[aaa] chat list warmed: ${n} chats in ${ms} ms`))
    .catch((err) => console.warn(`[aaa] chat list warm-up failed: ${err?.message ?? err}`));
});
