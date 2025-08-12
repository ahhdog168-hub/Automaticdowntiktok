require('dotenv').config();
const express = require('express');
const puppeteer = require('puppeteer');
const fs = require('fs-extra');
const path = require('path');
const axios = require('axios');
const PQueue = require('p-queue').default;
const { v4: uuidv4 } = require('uuid');

const PORT = process.env.PORT || 3000;
const DOWNLOAD_DIR = path.resolve(process.cwd(), 'downloads');

fs.ensureDirSync(DOWNLOAD_DIR);

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let lastJob = { status: 'idle', progress: 0, total: 0, details: [] };

/**
 * Helper to download a URL to file
 */
async function downloadToFile(url, filepath) {
  const writer = fs.createWriteStream(filepath);
  const response = await axios({
    url,
    method: 'GET',
    responseType: 'stream',
    headers: {
      // some video hosts require a user-agent/referrer
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      Referer: 'https://www.tiktok.com/'
    },
    timeout: 120000
  });
  return new Promise((resolve, reject) => {
    response.data.pipe(writer);
    let error = null;
    writer.on('error', err => {
      error = err;
      writer.close();
      reject(err);
    });
    writer.on('close', () => {
      if (!error) resolve();
    });
  });
}

/**
 * Scrape video pages from a TikTok username
 * - username: string (without @), e.g. "charlidamelio"
 * - maxVideos: number (how many latest to fetch)
 * - login: {username,password} or null
 */
async function scrapeTikTokVideos(username, maxVideos = 10, login = null) {
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  const page = await browser.newPage();

  // some minimal anti-bot headers
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36');

  // Optional login flow (if provided). This script attempts a simple login if credentials are given.
  if (login && login.username && login.password) {
    try {
      await page.goto('https://www.tiktok.com/login', { waitUntil: 'networkidle2', timeout: 60000 });
      // TikTok login UI often requires selecting a login method — attempt email/username form
      await page.waitForTimeout(2000);
      // Attempt to find username/password fields
      await page.type('input[name="username"]', login.username, {delay: 50}).catch(()=>{});
      await page.type('input[name="password"]', login.password, {delay: 50}).catch(()=>{});
      // try to click login/submit button
      const [loginBtn] = await page.$x("//button[contains(., 'Log in') or contains(., 'Log In') or contains(., 'Sign in')]");
      if (loginBtn) {
        await loginBtn.click();
        await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(()=>{});
      }
      // wait a bit for session cookies
      await page.waitForTimeout(3000);
    } catch (err) {
      console.warn('Login attempt failed or not required:', err.message);
    }
  }

  // Go to user profile page
  const profileUrl = `https://www.tiktok.com/@${username}`;
  await page.goto(profileUrl, { waitUntil: 'networkidle2', timeout: 60000 });

  // Ensure we load some posts by scrolling
  const videoPageUrls = new Set();
  let previousHeight = 0;
  try {
    while (videoPageUrls.size < maxVideos) {
      // gather links to video pages
      const anchors = await page.$$eval('a', as => as.map(a => a.href).filter(Boolean));
      anchors.forEach(href => {
        // video links usually contain /video/
        if (href.includes('/video/')) videoPageUrls.add(href.split('?')[0]);
      });

      // scroll down to load more
      const currentHeight = await page.evaluate('document.body.scrollHeight');
      if (currentHeight === previousHeight) break;
      previousHeight = currentHeight;
      await page.evaluate('window.scrollTo(0, document.body.scrollHeight)');
      await page.waitForTimeout(1500);
    }
  } catch (err) {
    console.warn('Scrolling/gathering failed:', err.message);
  }

  const videoPages = Array.from(videoPageUrls).slice(0, maxVideos);

  // For each video page, extract the <video> src (direct mp4) if present
  const videos = [];
  for (const vp of videoPages) {
    try {
      const vpage = await browser.newPage();
      await vpage.setUserAgent(await page.evaluate(() => navigator.userAgent));
      await vpage.goto(vp, { waitUntil: 'networkidle2', timeout: 60000 });

      // Wait a bit to ensure video loads
      await vpage.waitForTimeout(1000);

      // Many TikTok pages include a video tag or a JSON within page that includes progressive play URL.
      const videoSrc = await vpage.$$eval('video', vids => {
        if (!vids || vids.length === 0) return null;
        // prefer the one with src
        for (const v of vids) {
          if (v.src) return v.src;
          // sometimes <source> elements exist
          const s = v.querySelector('source');
          if (s && s.src) return s.src;
        }
        return null;
      });

      // fallback: try to find JSON LD or window.__INIT_PROPS__
      let found = videoSrc;
      if (!found) {
        const pageContent = await vpage.content();
        // try to find https://.../obj/video/... pattern
        const re = /(https?:\/\/v[0-9a-zA-Z\-.\/]*?\.tiktokcdn\.com\/[^"'\\\s]+)/g;
        const m = [...pageContent.matchAll(re)];
        if (m && m.length) found = m[0][1];
      }

      if (found) {
        videos.push({ page: vp, src: found });
      } else {
        console.warn('No direct video src found for', vp);
      }
      await vpage.close();
    } catch (err) {
      console.warn('Error visiting video page', vp, err.message);
    }
  }

  await browser.close();
  return videos;
}

/**
 * Main route to start a download job
 * POST /api/download
 * JSON body:
 * {
 *   "username": "target_username",
 *   "max": 10,
 *   "login": { "username": "...", "password": "..." }   // optional
 * }
 */
app.post('/api/download', async (req, res) => {
  const { username, max = 10, login = null } = req.body;
  if (!username) return res.status(400).json({ error: 'username required (without @)' });

  lastJob = { status: 'running', progress: 0, total: 0, details: [] };

  // run job in background (non-blocking response)
  (async () => {
    try {
      const videos = await scrapeTikTokVideos(username, Number(max) || 10, login);
      lastJob.total = videos.length;
      if (videos.length === 0) {
        lastJob.status = 'finished';
        lastJob.details.push({ note: 'no videos found' });
        return;
      }

      const queue = new PQueue({ concurrency: 3 });
      let done = 0;
      for (const v of videos) {
        queue.add(async () => {
          try {
            const ext = '.mp4';
            const fname = `${username}_${uuidv4()}${ext}`;
            const filepath = path.join(DOWNLOAD_DIR, fname);
            await downloadToFile(v.src, filepath);
            lastJob.details.push({ page: v.page, src: v.src, file: fname, ok: true });
          } catch (err) {
            lastJob.details.push({ page: v.page, src: v.src, ok: false, err: err.message });
          } finally {
            done++;
            lastJob.progress = done;
          }
        });
      }
      await queue.onIdle();
      lastJob.status = 'finished';
    } catch (err) {
      lastJob.status = 'error';
      lastJob.details.push({ error: err.message });
    }
  })();

  res.json({ job: 'started' });
});

app.get('/api/status', (req, res) => {
  res.json(lastJob);
});

app.get('/api/files', async (req, res) => {
  const files = await fs.readdir(DOWNLOAD_DIR);
  const mapped = files.map(f => ({
    name: f,
    url: `/downloads/${encodeURIComponent(f)}`
  }));
  res.json(mapped);
});

app.use('/downloads', express.static(DOWNLOAD_DIR));

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
