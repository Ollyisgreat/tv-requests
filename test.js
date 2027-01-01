// Runs the page in Chromium against a pretend Sonarr and Radarr. No real server is touched.
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert');
const SHOTS = process.env.SHOTS;

const season = (n, monitored, files, total) => ({ seasonNumber: n, monitored, ...(total != null && { statistics: { episodeFileCount: files, totalEpisodeCount: total } }) });
const series = [{ id: 5, tvdbId: 50, title: 'Vera', year: 2011, monitored: true, qualityProfileId: 4, languageProfileId: 2, path: '/data/TV/Vera', added: '2026-12-01T00:00:00Z',
  statistics: { episodeFileCount: 4, episodeCount: 4 }, seasons: [season(0, false, 0, 1), season(1, true, 4, 4), season(2, false, 0, 4), season(3, false, 0, 4)] }];
const movies = [{ id: 9, tmdbId: 90, title: 'Paddington', year: 2014, monitored: true, hasFile: true, qualityProfileId: 6, path: '/data/Films/Paddington', added: '2026-12-05T00:00:00Z' }];
const sent = [], ntfy = [], queue = { sonarr: [], radarr: [] };
let radarrDown = false;

function reply(app, p, method, body, query) {
  if (method !== 'GET') sent.push({ app, p, method, body, query });
  if (p === 'qualityprofile') return [{ id: 1, name: 'Any' }, { id: app === 'sonarr' ? 4 : 6, name: 'HD-1080p' }];
  if (p === 'rootfolder') return app === 'sonarr' ? [{ path: '/data/Other/' }, { path: '/data/TV/' }] : [{ path: '/data/Films/' }];
  if (p === 'languageprofile') return [{ id: 2, name: 'English' }];
  if (p === 'series/lookup') return [{ tvdbId: 50, title: 'Vera', year: 2011, overview: '<b>DCI</b> Stanhope investigates.', seasons: [season(1), season(2), season(3)] },
    { tvdbId: 51, title: 'Vera & Friends', year: 2020, seasons: [season(0), season(1), season(2)] }, { tvdbId: 52, title: 'Vera Mini', year: 2021, seasons: [season(1)] }];
  if (p === 'movie/lookup') return [{ id: 9, tmdbId: 90, title: 'Paddington', year: 2014 }, { tmdbId: 91, title: 'Vera Drake', year: 2004, titleSlug: '91' }];
  if (p === 'series' || p === 'movie') return method === 'GET' ? (p === 'series' ? series : movies) : { ...body, id: 77 };
  if (p === 'series/5') return method === 'GET' ? series[0] : body;
  if (p === 'queue') return { records: queue[app] };
  if (p === 'command') return {};
  if (p === 'movie/9') return movies[0];
  if (p === 'moviefile') return [{ id: 31 }];
  if (p === 'episodefile') return [{ id: 41, seasonNumber: 1 }, { id: 42, seasonNumber: 2 }];
  if (method === 'DELETE') return {};
  throw new Error('unexpected ' + p);
}

(async () => {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2' };
  // Each file's address changes with its content, so a browser never uses an old copy.
  for (const f of ['style.css', 'app.js']) {
    const v = require('crypto').createHash('sha256').update(fs.readFileSync(path.join(__dirname, f))).digest('hex').slice(0, 8);
    assert.ok(fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').includes(`"${f}?v=${v}"`), `index.html should say ${f}?v=${v}`);
  }
  const server = http.createServer((q, s) => {
    const f = path.join(__dirname, path.basename(new URL(q.url, 'http://x').pathname) || 'index.html');
    if (!fs.existsSync(f)) { s.writeHead(404).end(); return; }
    s.writeHead(200, { 'Content-Type': types[path.extname(f)] }).end(fs.readFileSync(f));
  }).listen(0);
  const home = `http://localhost:${server.address().port}/`;
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'x-api-key,content-type', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE' };
  await context.route(/^https:/, (route) => {
    const q = route.request(), u = new URL(q.url());
    if (u.host === 'ntfy.sh') { ntfy.push(q.postDataJSON()); return route.fulfill({ headers: cors, json: {} }); }
    if (u.host !== 'box.test') return route.abort();
    if (q.method() === 'OPTIONS') return route.fulfill({ status: 200, headers: cors });
    if (radarrDown && u.pathname.startsWith('/radarr/')) return route.abort();
    if (u.pathname === '/sonarr/') return route.fulfill({ body: 'login' });
    const [, app, p] = u.pathname.match(/^\/(sonarr|radarr)\/api\/v3\/(.+)$/);
    if (q.headers()['x-api-key'] !== app + '-key') return route.fulfill({ status: 401, headers: app === 'sonarr' ? {} : cors, // as Sonarr 3 does
      json: { error: 'Unauthorized' } });
    return route.fulfill({ headers: cors, json: reply(app, p, q.method(), q.postDataJSON(), u.search) });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (/Content Security/.test(m.text())) errors.push(m.text()); });
  const shot = async (n) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, n + '.png') }); };
  const button = (name) => page.getByRole('button', { name, exact: true });

  // Setup: a wrong key is explained, then the right ones connect.
  await page.goto(home);
  await page.getByLabel('Server address').fill('https://box.test/sonarr/');
  await page.getByLabel('Sonarr API key').fill('wrong');
  await page.getByLabel('Radarr API key').fill('radarr-key');
  await button('Connect').click();
  await page.getByText('Sonarr: the server answered but refused.').waitFor();
  await page.getByLabel('Sonarr API key').fill('sonarr-key');
  await button('Connect').click();
  await page.getByText('Connected.').waitFor();
  assert.equal(await page.getByLabel('TV quality').inputValue(), '4'); // most used in the library
  assert.equal(await page.getByLabel('TV folder').inputValue(), '/data/TV/');
  await button('Make a topic').click();
  const topic = await page.getByLabel('ntfy topic').inputValue();
  assert.match(topic, /^tv-[0-9a-f]{20}$/);
  await page.getByLabel('Name').fill('Mum');
  await button('Make the link').click();
  await button('Copy link').click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  await shot('setup');

  // The link alone sets up a fresh device, and the address keeps it.
  await page.evaluate(() => localStorage.clear());
  await page.goto('about:blank');
  await page.goto(link);
  await page.getByText('What would you like to watch, Mum?').waitFor();
  await page.getByText('Recently added').waitFor();
  assert.deepEqual(await page.locator('h3').allTextContents(), ['Paddington', 'Vera']);
  assert.ok(await page.evaluate(async () => (await document.fonts.load('700 20px Archivo')).length > 0));
  await shot('home');
  await page.goto('about:blank');
  await page.goto(home);
  await page.getByText('Recently added').waitFor();
  assert.equal(page.url(), link);

  // Search, with text from the server shown as text rather than HTML.
  await page.getByRole('searchbox').fill('vera');
  await button('Search').click();
  await page.getByText('<b>DCI</b>').waitFor();
  assert.equal(await page.locator('h3').first().textContent(), 'Vera');
  assert.equal(await page.getByRole('button', { name: 'Add Paddington' }).count(), 0);
  await shot('search');

  // New show, latest season only.
  await button('Add Vera & Friends').click();
  await shot('choose');
  await button('Cancel').click();
  assert.equal(sent.length, 0);
  await button('Add Vera & Friends').click();
  await button('Just the latest (season 2)').click();
  await page.getByText('Vera & Friends has been added').waitFor();
  let b = sent.pop();
  assert.deepEqual([b.p, b.method, b.body.qualityProfileId, b.body.languageProfileId, b.body.rootFolderPath], ['series', 'POST', 4, 2, '/data/TV/']);
  assert.deepEqual(b.body.seasons.map((s) => s.monitored), [false, false, true]);
  assert.equal(b.body.addOptions.searchForMissingEpisodes, true);
  assert.equal(await button('Add Vera & Friends').count(), 0);

  // A one-season show needs no question.
  await button('Add Vera Mini').click();
  await page.getByText('Vera Mini has been added').waitFor();
  assert.deepEqual(sent.pop().body.seasons, [{ seasonNumber: 1, monitored: true }]);

  // More seasons of a show already there; existing ones stay on.
  await button('Get more seasons of Vera').click();
  await button('All the rest (2 seasons)').click();
  await page.getByText('Vera has been added').waitFor();
  assert.deepEqual(sent.map((x) => x.method + ' ' + x.p), ['PUT series/5', 'POST command', 'POST command']);
  assert.deepEqual(sent[0].body.seasons.map((s) => s.monitored), [false, true, true, true]);
  sent.length = 0;

  // Film.
  await button('Films').click();
  await button('Add Vera Drake').click();
  await page.getByText('Vera Drake has been added').waitFor();
  b = sent.pop();
  assert.deepEqual([b.p, b.body.tmdbId, b.body.qualityProfileId, b.body.rootFolderPath, b.body.addOptions.searchForMovie], ['movie', 91, 6, '/data/Films/', true]);

  assert.deepEqual(ntfy.map((n) => n.message), ['Mum asked for Vera & Friends, season 2', 'Mum asked for Vera Mini, season 1', 'Mum asked for Vera, 2 seasons', 'Mum asked for Vera Drake (2004)']);
  assert.ok(ntfy.every((n) => n.topic === topic));

  // Mum can't see delete. A link with the box ticked can.
  assert.equal(await page.getByRole('button', { name: /^Delete/ }).count(), 0);
  sent.length = 0;
  const cfg = JSON.parse(Buffer.from(new URL(link).hash.slice(1), 'base64url'));
  assert.equal(cfg.admin, undefined);
  const mine = await context.newPage();
  mine.setDefaultTimeout(5000);
  mine.on('pageerror', (e) => errors.push(e.message));
  await mine.goto(home + '#' + Buffer.from(JSON.stringify({ ...cfg, who: 'Olly', admin: true })).toString('base64url'));
  const press = (name) => mine.getByRole('button', { name, exact: true }).click();
  const calls = () => sent.splice(0).map((x) => `${x.method} ${x.p}${x.query}`);
  await press('Delete Vera');
  if (SHOTS) await mine.screenshot({ path: path.join(SHOTS, 'delete.png') });
  await press('Just the files');
  await mine.getByText('4 episode files of Vera will be deleted').waitFor();
  await press('Cancel');
  assert.deepEqual(calls(), []);
  await press('Delete Vera');
  await press('Just the files');
  await press('Yes, delete');
  await mine.getByText('The files of Vera have been deleted').waitFor();
  assert.ok(sent[0].body.monitored === false && sent[0].body.seasons.every((s) => !s.monitored));
  assert.deepEqual(sent[1].body, { episodeFileIds: [41, 42] });
  assert.deepEqual(calls(), ['PUT series/5', 'DELETE episodefile/bulk']);
  await press('Delete Paddington');
  await press('Just the files');
  await press('Yes, delete');
  await mine.getByText('The files of Paddington have been deleted').waitFor();
  assert.deepEqual(calls(), ['PUT movie/9', 'DELETE moviefile/31']);
  await press('Delete Paddington');
  await press('Files and remove from Radarr');
  await press('Yes, delete');
  await mine.getByText('Paddington has been removed').waitFor();
  assert.deepEqual(calls(), ['DELETE movie/9?deleteFiles=true&addImportExclusion=false']);
  await press('Delete Vera');
  await press('Remove from Sonarr, keep files');
  await press('Yes, remove it');
  await mine.getByText('Vera has been removed').waitFor();
  assert.deepEqual(calls(), ['DELETE series/5?deleteFiles=false&addImportListExclusion=false']);
  // Two seasons on disk: delete one, leave the other on.
  const vera = series[0], keep = structuredClone(vera);
  Object.assign(vera.statistics, { episodeFileCount: 8, episodeCount: 8, sizeOnDisk: 9.4e9 });
  vera.seasons[2] = season(2, true, 4, 4);
  await mine.reload();
  await press('See all 2');
  assert.ok(mine.url().includes('?library#'));
  await mine.getByText('2 titles, 9.4 GB').waitFor();
  assert.deepEqual(await mine.locator('h3').allTextContents(), ['Paddington', 'Vera']);
  await mine.getByLabel('Order').selectOption('size');
  assert.deepEqual(await mine.locator('h3').allTextContents(), ['Vera', 'Paddington']);
  await press('Delete Vera');
  await press('Just one season');
  await press('Season 2 (4 episodes)');
  await mine.getByText('Season 2 of Vera (4 episodes) will be deleted').waitFor();
  await press('Yes, delete');
  await mine.getByText('Season 2 of Vera has been deleted').waitFor();
  assert.ok(sent[0].body.monitored);
  assert.deepEqual(sent[0].body.seasons.map((s) => s.monitored), [false, true, false, false]);
  assert.deepEqual(sent[1].body, { episodeFileIds: [42] });
  assert.deepEqual(calls(), ['PUT series/5', 'DELETE episodefile/bulk']);
  await press('Films');
  assert.deepEqual(await mine.locator('h3').allTextContents(), ['Paddington']);
  await press('All');
  await mine.getByLabel('Find in library').fill('ver');
  assert.deepEqual(await mine.locator('h3').allTextContents(), ['Vera']);
  await mine.goBack();
  await mine.getByText('Recently added').waitFor();
  series[0] = keep;
  await mine.close();
  // Mum can see the library, without sizes or delete.
  const mums = await context.newPage();
  await mums.goto(home + '?library' + new URL(link).hash);
  await mums.getByText('2 titles').waitFor();
  assert.equal(await mums.getByRole('button', { name: /^Delete/ }).count(), 0);
  await mums.close();

  // Download bars: one episode, a season pack (one row for each episode) and a film.
  const ep = (id, downloadId, s, e, left, more) => ({ id, seriesId: 5, downloadId, size: 1000, sizeleft: left, status: 'downloading', trackedDownloadState: 'downloading', timeleft: '00:12:30', episode: { seasonNumber: s, episodeNumber: e, title: 'Hidden Depths' }, ...more });
  queue.sonarr = [ep(1, 'A', 2, 3, 580), ep(2, 'B', 3, 1, 1000, { status: 'queued' }), ep(3, 'B', 3, 2, 1000, { status: 'queued' })];
  queue.radarr = [{ id: 4, movieId: 9, downloadId: 'C', size: 1000, sizeleft: 0, status: 'completed', trackedDownloadState: 'importPending' }];
  const dl = await context.newPage();
  dl.setDefaultTimeout(5000);
  dl.on('pageerror', (e) => errors.push(e.message));
  await dl.clock.install();
  await dl.goto(link);
  await dl.getByText('Downloading now').waitFor();
  assert.deepEqual(await dl.locator('.download').allInnerTexts().then((x) => x.map((s) => s.replace(/\s*\n\s*/g, ' / '))), [
    'Season 2, episode 3: Hidden Depths / 42%, about 13 min left', 'Season 3, 2 episodes / Waiting to start', 'Downloaded, getting it ready']);
  const bar = dl.getByRole('progressbar').first();
  assert.equal(await bar.getAttribute('aria-valuenow'), '42');
  queue.sonarr[0].sizeleft = 100;
  await dl.clock.fastForward(21000);
  await dl.getByText('90%, about').waitFor();
  queue.sonarr = []; queue.radarr = [];
  await dl.clock.fastForward(21000);
  await dl.getByText('Downloading now').waitFor({ state: 'detached' });
  assert.equal(await dl.locator('.download').count(), 0);
  await dl.close();

  // A link in the first format ever sent out. Never edit it: links like it must work for good.
  const first = await context.newPage();
  await first.goto(home + '#eyJ1cmwiOiJodHRwczovL2JveC50ZXN0Iiwic29uYXJyIjp7ImtleSI6InNvbmFyci1rZXkiLCJxdWFsaXR5IjoxLCJmb2xkZXIiOiIvZGF0YS9UViIsImxhbmd1YWdlIjoxfSwicmFkYXJyIjp7ImtleSI6InJhZGFyci1rZXkiLCJxdWFsaXR5IjoxLCJmb2xkZXIiOiIvZGF0YS9GaWxtcyJ9LCJudGZ5IjoidHYtMCIsIndobyI6Ik11bSJ9');
  await first.getByText('What would you like to watch, Mum?').waitFor();
  await first.getByText('Recently added').waitFor();
  assert.equal(await first.getByRole('button', { name: /^Delete/ }).count(), 0);
  await first.close();

  // One service being down doesn't hide the other's results.
  radarrDown = true;
  await button('All').click();
  await button('Search').click();
  await page.getByText('Film search: Couldn').waitFor();
  assert.ok(await page.locator('h3').count() >= 3);

  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  await browser.close(); server.close();
  console.log('All checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
