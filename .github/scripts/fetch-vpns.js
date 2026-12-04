const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const https = require('https');

const API_URL = 'http://www.vpngate.net/api/iphone/';
const REPO = process.env.GITHUB_REPOSITORY || 'OWNER/REPO';
const BRANCH = process.env.GITHUB_REF_NAME || 'main';

const TCP_TIMEOUT = 6000;   // ms to wait for a TCP connect
const CONCURRENCY = 15;     // parallel TCP checks

const ROOT = path.join(__dirname, '..', '..');
const OVPN_DIR = path.join(ROOT, 'ovpn');
const JSON_FILE = path.join(ROOT, 'servers.json');

function get(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'VPNGate-Fetcher/1.0' } }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
  });
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Extract all `remote host port` directives from an OVPN config. */
function extractRemotes(config) {
  const remotes = [];
  for (const line of config.split('\n')) {
    const m = line.match(/^\s*remote\s+(\S+)\s+(\S+)/);
    if (m) {
      remotes.push({ host: m[1], port: parseInt(m[2], 10) });
    }
  }
  return remotes;
}

/** Quick structural sanity check for an OVPN file. */
function isValidOvpn(config) {
  return /^\s*remote\s+/m.test(config);
}

/** Test if host:port accepts a TCP connection. */
function testTcp(host, port, timeout = TCP_TIMEOUT) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      try { socket.destroy(); } catch (_) {}
      resolve(false);
    }, timeout);

    socket.once('connect', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { socket.destroy(); } catch (_) {}
        resolve(true);
      }
    });
    socket.once('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(false);
      }
    });
    socket.once('close', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(false);
      }
    });

    socket.connect(port, host);
  });
}

/** Run async tasks with limited concurrency. */
async function pLimit(tasks, limit) {
  const results = new Array(tasks.length);
  let i = 0;
  const workers = [];
  for (let w = 0; w < limit; w++) {
    workers.push((async () => {
      while (i < tasks.length) {
        const idx = i++;
        results[idx] = await tasks[idx]();
      }
    })());
  }
  await Promise.all(workers);
  return results;
}

async function main() {
  console.log('Fetching VPNGate server list...');
  const csv = await get(API_URL);

  const lines = csv.split('\n');
  const candidates = []; // servers with valid OVPN structure

  // Rebuild ovpn folder from scratch so removed servers don't leave stale files.
  fs.mkdirSync(OVPN_DIR, { recursive: true });
  for (const file of fs.readdirSync(OVPN_DIR).filter((f) => f.endsWith('.ovpn'))) {
    fs.unlinkSync(path.join(OVPN_DIR, file));
  }

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('*') || line.startsWith('#') || line.startsWith('$$')) {
      continue;
    }

    const parts = line.split(',');
    if (parts.length < 15) continue;

    // The OpenVPN config (Base64) is always the LAST field.
    const configB64 = parts[parts.length - 1].trim();
    if (!configB64) continue;

    let config;
    try {
      config = Buffer.from(configB64, 'base64').toString('utf-8');
    } catch (err) {
      continue;
    }

    if (!isValidOvpn(config)) continue;

    const hostname = parts[0].trim().replace(/^#/, '');
    const ip = parts[1].trim();

    candidates.push({ hostname, ip, config, parts });
  }

  console.log(`Found ${candidates.length} structurally valid configs. Testing TCP reachability...`);

  const tcpTests = candidates.map((c) => {
    const remotes = extractRemotes(c.config);
    // Try each remote until one responds; the first reachable endpoint wins.
    return async () => {
      for (const r of remotes) {
        if (await testTcp(r.host, r.port)) return true;
      }
      return false;
    };
  });

  const reachable = await pLimit(tcpTests, CONCURRENCY);

  const servers = [];
  for (let i = 0; i < candidates.length; i++) {
    if (!reachable[i]) continue;

    const c = candidates[i];
    const countryCode = (c.parts[7] || 'XX').trim().toUpperCase() || 'XX';
    const safeHost = (c.hostname || c.ip || 'server').replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileName = `${countryCode}_${safeHost}_${c.ip.replace(/[^a-zA-Z0-9_-]/g, '_') || 'unknown'}.ovpn`;
    const filePath = path.join(OVPN_DIR, fileName);
    fs.writeFileSync(filePath, c.config);

    const ovpnRawUrl = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/ovpn/${encodeURIComponent(fileName)}`;

    servers.push({
      hostname: c.hostname,
      ip: c.ip,
      score: toNumber(c.parts[2]),
      ping: toNumber(c.parts[3]),
      speed: toNumber(c.parts[4]),
      country: c.parts[5].trim(),
      longitude: toNumber(c.parts[6]),
      country_code: c.parts[7].trim(),
      uptime: c.parts[8].trim(),
      total_users: toNumber(c.parts[9]),
      total_traffic: toNumber(c.parts[10]),
      log_type: c.parts[11].trim(),
      operator: c.parts[12].trim(),
      message: c.parts.slice(13, -1).join(',').trim(),
      ovpn_file: fileName,
      ovpn_raw_url: ovpnRawUrl,
      fetched_at: new Date().toISOString()
    });
  }

  // Best servers first.
  servers.sort((a, b) => (b.score || 0) - (a.score || 0));

  const output = {
    generated_at: new Date().toISOString(),
    source: API_URL,
    count: servers.length,
    servers
  };

  fs.writeFileSync(JSON_FILE, JSON.stringify(output, null, 2));

  console.log(`Done. ${servers.length} working servers saved.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
