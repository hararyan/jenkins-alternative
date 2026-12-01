// Zip Deployer: upload a project zip, then run
//   npm install -> npm run <build script> -> firebase deploy --only hosting -m "<version>"
// Runs LOCALLY (bound to 127.0.0.1). Only upload projects you trust: npm scripts run on this machine.

const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const IS_WIN = process.platform === 'win32';
const WORK_ROOT = path.join(__dirname, 'workspaces');
const DATA_DIR = path.join(__dirname, 'data');
const VERSIONS_FILE = path.join(DATA_DIR, 'versions.json');

fs.mkdirSync(WORK_ROOT, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

const upload = multer({
  dest: path.join(os.tmpdir(), 'zip-deployer-uploads'),  // same as UPLOAD_DIR
  limits: { fileSize: 500 * 1024 * 1024 },
});

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

// ---------- jobs + SSE ----------
const jobs = new Map();

function newJob() {
  const id = crypto.randomBytes(6).toString('hex');
  const job = { id, events: [], clients: new Set(), done: false };
  jobs.set(id, job);
  return job;
}
function emit(job, ev) {
  job.events.push(ev);
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of job.clients) res.write(line);
  if (ev.type === 'done') {
    job.done = true;
    for (const res of job.clients) res.end();
    job.clients.clear();
  }
}
const log = (job, text, stream = 'out') => emit(job, { type: 'log', text, stream });
const step = (job, id, status) => emit(job, { type: 'step', id, status });

app.get('/api/jobs/:id/events', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  for (const ev of job.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  if (job.done) return res.end();
  job.clients.add(res);
  req.on('close', () => job.clients.delete(res));
});

// ---------- helpers ----------
const UPLOAD_DIR = path.join(os.tmpdir(), 'zip-deployer-uploads');
const rmrf = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
function dirSize(p) {
  let n = 0;
  try {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const f = path.join(p, e.name);
      try { n += e.isDirectory() ? dirSize(f) : fs.statSync(f).size; } catch {}
    }
  } catch {}
  return n;
}

function readVersions() {
  try { return JSON.parse(fs.readFileSync(VERSIONS_FILE, 'utf8')); } catch { return {}; }
}
function saveVersion(project, version) {
  const v = readVersions();
  v[project] = version;
  fs.writeFileSync(VERSIONS_FILE, JSON.stringify(v, null, 2));
}
app.get('/api/meta', (req, res) => {
  const last = readVersions()[req.query.project] || null;
  res.json({ lastVersion: last });
});

function quote(a) {
  return IS_WIN && /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

function run(job, cmd, args, { cwd, env, onData } = {}) {
  return new Promise((resolve) => {
    log(job, `\n$ ${[cmd, ...args].join(' ')}\n`, 'cmd');
    let child;
    try {
      child = spawn(IS_WIN ? quote(cmd) : cmd, IS_WIN ? args.map(quote) : args, {
        cwd,
        env: { ...process.env, ...env, FORCE_COLOR: '0', CI: process.env.CI || '1' },
        shell: IS_WIN,
      });
    } catch (e) {
      log(job, `Failed to start: ${e.message}\n`, 'err');
      return resolve(1);
    }
    child.stdout.on('data', (d) => { onData && onData(d.toString()); log(job, d.toString()); });
    child.stderr.on('data', (d) => { onData && onData(d.toString()); log(job, d.toString(), 'err'); });
    child.on('error', (e) => { log(job, `Failed to start: ${e.message}\n`, 'err'); resolve(1); });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

function firebaseCmd() {
  const r = spawnSync(IS_WIN ? 'firebase.cmd' : 'firebase', ['--version'], { shell: IS_WIN });
  if (r.status === 0) return { cmd: 'firebase', pre: [] };
  return { cmd: IS_WIN ? 'npx.cmd' : 'npx', pre: ['--yes', 'firebase-tools'] };
}

const SKIP = /(^|\/)(node_modules|__MACOSX|\.git|dist)(\/|$)/;

function extractZip(zipPath, dest) {
  const zip = new AdmZip(zipPath);
  const base = path.resolve(dest) + path.sep;
  let count = 0;
  for (const entry of zip.getEntries()) {
    const name = entry.entryName.replace(/\\/g, '/');
    if (SKIP.test(name)) continue;
    const target = path.resolve(dest, name);
    if (!target.startsWith(base)) throw new Error(`Blocked unsafe path in zip: ${name}`);
    if (entry.isDirectory) { fs.mkdirSync(target, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.getData());
    count++;
  }
  return count;
}

function findProjectRoot(dir, depth = 0) {
  if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  if (depth >= 2) return null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      const found = findProjectRoot(path.join(dir, e.name), depth + 1);
      if (found) return found;
    }
  }
  return null;
}

// ---------- validation ----------
const RE = {
  project: /^[a-z0-9][a-z0-9\-_.]{2,60}$/i,
  script: /^[\w:.\-]{1,60}$/,
  version: /^[\w.\-+ ]{1,80}$/,
  dir: /^[\w.\-\/]{1,60}$/,
};

// ---------- deploy ----------
const deployFields = upload.fields([{ name: 'zip', maxCount: 1 }, { name: 'serviceAccount', maxCount: 1 }]);

app.post('/api/deploy', deployFields, (req, res) => {
  const b = req.body;
  const zipFile = req.files?.zip?.[0];
  const saFile = req.files?.serviceAccount?.[0];
  const cleanupUploads = () => [zipFile, saFile].forEach((f) => { try { f && rmrf(f.path); } catch {} });

  const project = (b.project || '').trim();
  const script = (b.script || 'build:stage').trim();
  const version = (b.version || '').trim();
  const publicDir = (b.publicDir || 'dist').trim();
  const token = (b.token || '').trim();

  const err =
    !zipFile ? 'Please upload a .zip file.' :
    !RE.project.test(project) ? 'Invalid Firebase project ID.' :
    !RE.script.test(script) ? 'Invalid build script name.' :
    !RE.version.test(version) ? 'Invalid version.' :
    !RE.dir.test(publicDir) || publicDir.includes('..') ? 'Invalid public directory.' : null;
  if (err) { cleanupUploads(); return res.status(400).json({ error: err }); }

  const job = newJob();
  res.json({ jobId: job.id });

  runDeploy(job, { zipFile, saFile, project, script, version, publicDir, token, skipInstall: b.skipInstall === 'true' })
    .catch((e) => { log(job, `\nUnexpected error: ${e.message}\n`, 'err'); emit(job, { type: 'done', ok: false }); })
    .finally(cleanupUploads);
});

async function runDeploy(job, o) {
  const dir = path.join(WORK_ROOT, job.id);
  fs.mkdirSync(dir, { recursive: true });
  const env = {};
  let saPath;
  const fail = (stepId, msg) => {
    if (stepId) step(job, stepId, 'error');
    if (msg) log(job, `\n${msg}\n`, 'err');
    emit(job, { type: 'done', ok: false });
  };

  // 1. extract
  step(job, 'extract', 'running');
  let root;
  try {
    const n = extractZip(o.zipFile.path, dir);
    root = findProjectRoot(dir);
    if (!root) return fail('extract', 'No package.json found in the zip (looked 2 levels deep).');
    log(job, `Extracted ${n} files. Project root: ${path.relative(dir, root) || '.'}\n`);
  } catch (e) {
    return fail('extract', `Could not extract zip: ${e.message}`);
  }
  step(job, 'extract', 'done');

  // auth
  if (o.token) env.FIREBASE_TOKEN = o.token;
  if (o.saFile) {
    saPath = path.join(dir, '.sa.json');
    fs.copyFileSync(o.saFile.path, saPath);
    env.GOOGLE_APPLICATION_CREDENTIALS = saPath;
  }

  // 2. npm install
  const npm = IS_WIN ? 'npm.cmd' : 'npm';
  if (o.skipInstall) {
    step(job, 'install', 'skipped');
  } else {
    step(job, 'install', 'running');
    if (await run(job, npm, ['install'], { cwd: root })) return fail('install', 'npm install failed.');
    step(job, 'install', 'done');
  }

  // 3. build
  step(job, 'build', 'running');
  if (await run(job, npm, ['run', o.script], { cwd: root })) return fail('build', `npm run ${o.script} failed.`);
  const outDir = path.join(root, o.publicDir);
  if (!fs.existsSync(outDir)) return fail('build', `Build finished but "${o.publicDir}/" does not exist.`);
  step(job, 'build', 'done');

  // 4. firebase config (replaces the interactive `firebase init hosting`)
  step(job, 'config', 'running');
  const fbJson = path.join(root, 'firebase.json');
  if (!fs.existsSync(fbJson)) {
    fs.writeFileSync(fbJson, JSON.stringify({
      hosting: {
        public: o.publicDir,
        ignore: ['firebase.json', '**/.*', '**/node_modules/**'],
        rewrites: [{ source: '**', destination: '/index.html' }],
      },
    }, null, 2));
    log(job, `Created firebase.json (public: ${o.publicDir}, SPA rewrite: yes)\n`);
  } else {
    log(job, 'Using firebase.json from the zip.\n');
  }
  const rc = path.join(root, '.firebaserc');
  if (!fs.existsSync(rc)) {
    fs.writeFileSync(rc, JSON.stringify({ projects: { default: o.project } }, null, 2));
    log(job, `Created .firebaserc (default → ${o.project})\n`);
  }
  step(job, 'config', 'done');

  // 5. deploy
  step(job, 'deploy', 'running');
  const fb = firebaseCmd();
  const msg = o.version;
  const args = [...fb.pre, 'deploy', '--only', 'hosting', '--project', o.project, '-m', msg, '--non-interactive'];
  let captured = '';
  const code = await run(job, fb.cmd, args, { cwd: root, env, onData: (t) => { captured += t; } });

  if (saPath) fs.rmSync(saPath, { force: true });
  if (code) {
    const hint = /login|credential|auth|token/i.test(captured)
      ? '\nLooks like an auth problem. Click "Firebase login" above (or supply a CI token / service account) and retry.'
      : '';
    return fail('deploy', `firebase deploy failed.${hint}`);
  }
  step(job, 'deploy', 'done');

  const url = (captured.match(/Hosting URL:\s*(https?:\/\/\S+)/) || [])[1];
  saveVersion(o.project, o.version);
  try { rmrf(dir); } catch {}
  emit(job, { type: 'done', ok: true, url, version: o.version });
}

// ---------- delete everything ----------
app.post('/api/clean', (req, res) => {
  if ([...jobs.values()].some((j) => !j.done)) {
    return res.status(409).json({ error: 'A job is still running. Wait for it to finish.' });
  }
  const bytes = dirSize(WORK_ROOT) + dirSize(UPLOAD_DIR);
  try {
    rmrf(WORK_ROOT); fs.mkdirSync(WORK_ROOT, { recursive: true });
    rmrf(UPLOAD_DIR);
    rmrf(VERSIONS_FILE);
    jobs.clear();
    res.json({ ok: true, freedMB: +(bytes / 1048576).toFixed(1) });
  } catch (e) {
    res.status(500).json({ error: `Could not delete everything: ${e.message}` });
  }
});

// ---------- firebase login helper (opens a browser on THIS machine) ----------
app.post('/api/login', express.json(), (req, res) => {
  const job = newJob();
  res.json({ jobId: job.id });
  const fb = firebaseCmd();
  run(job, fb.cmd, [...fb.pre, 'login', '--reauth'])
    .then((code) => {
      log(job, code ? '\nLogin failed.\n' : '\nLogin complete.\n', code ? 'err' : 'out');
      emit(job, { type: 'done', ok: !code, login: true });
    });
});

app.listen(PORT, HOST, () => console.log(`Zip Deployer running at http://${HOST}:${PORT}`));
