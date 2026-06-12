#!/usr/bin/env node
import { Wallet } from 'ethers';
import { readFileSync, appendFileSync, existsSync, writeFileSync } from 'fs';
import https from 'https';

const WALLETS_FILE = '/Users/yuka/.hermes/keys/evm-secondary-wallets.txt';
const RESULTS_FILE = '/Users/yuka/projects/bai-farmer/results.jsonl';
const DELAY_MS = 3000;
const BASE = 'chat.b.ai';

// Load wallets
const content = readFileSync(WALLETS_FILE, 'utf8');
const wallets = content.trim().split('\n').slice(1).map(line => {
  const [address, privateKey] = line.split(' | ').map(s => s.trim());
  return { address, privateKey };
});

function req(path, opts = {}) {
  return new Promise((resolve, reject) => {
    const r = https.request({
      hostname: BASE, port: 443, path, method: opts.method || 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', ...opts.headers }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on('error', reject);
    r.setTimeout(15000, () => { r.destroy(); reject(new Error('timeout')); });
    if (opts.body) r.write(opts.body);
    r.end();
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function loginWallet(address, pk) {
  // 1. CSRF
  const csrfRes = await req('/api/auth/csrf');
  const csrfToken = JSON.parse(csrfRes.body).csrfToken;
  const csrfCookies = (csrfRes.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');

  // 2. Sign SIWE
  const wallet = new Wallet(pk);
  const nonce = `BAI_${Date.now()}_${Math.random().toString(36).slice(2,10)}`;
  const exp = new Date(Date.now() + 3600000).toISOString();
  const msg = `Welcome to BAI !\nhttps://chat.b.ai wants you to sign in with your account:\n${address}\n\nChain ID: 0x1\nExpiration Time: ${exp}\nNonce: ${nonce}`;
  const sig = await wallet.signMessage(msg);

  // 3. Submit
  const body = `csrfToken=${encodeURIComponent(csrfToken)}&message=${encodeURIComponent(msg)}&signature=${encodeURIComponent(sig)}&address=${encodeURIComponent(address)}&chain=eth&providerType=metamask`;
  const loginRes = await req('/api/auth/callback/metamask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': csrfCookies, 'Content-Length': String(Buffer.byteLength(body)) },
    body
  });

  // 4. Parse result
  const sessionCookie = (loginRes.headers['set-cookie'] || []).find(c => c.includes('session-token'));
  if (!sessionCookie) {
    const error = loginRes.headers.location?.match(/error=(\w+)/)?.[1] || 'no_session';
    return { status: 'fail', error, httpStatus: loginRes.status };
  }

  const token = sessionCookie.split('session-token=')[1]?.split(';')[0];
  const cookies = `__Secure-authjs.session-token=${token}`;

  // 5. Verify
  const sessRes = await req('/api/auth/session', { headers: { Cookie: cookies } });
  const sess = JSON.parse(sessRes.body);

  // 6. Points
  let points = null;
  try {
    const pRes = await req(`/trpc/lambda/usage.points?batch=1&input=${encodeURIComponent(JSON.stringify({"0":{"json":null}}))}`, { headers: { Cookie: cookies } });
    points = JSON.parse(pRes.body)[0]?.result?.data?.json;
  } catch {}

  return {
    status: 'ok',
    userId: sess.user?.id,
    userName: sess.user?.name,
    points: points?.points_balance ?? 0,
    expiring: points?.points_expiring ?? 0
  };
}

// Main
console.log('=== BAI Wallet Farmer v1 ===');
console.log(`${wallets.length} wallets | ${new Date().toISOString()}\n`);

if (existsSync(RESULTS_FILE)) writeFileSync(RESULTS_FILE + '.bak', readFileSync(RESULTS_FILE));
writeFileSync(RESULTS_FILE, '');

let ok = 0, fail = 0;

for (let i = 0; i < wallets.length; i++) {
  const { address, privateKey } = wallets[i];
  const idx = String(i + 1).padStart(3, '0');
  process.stdout.write(`[${idx}/100] ${address.slice(0,10)}... `);

  try {
    const result = await loginWallet(address, privateKey);
    const line = { i: i + 1, address, ...result, ts: new Date().toISOString() };
    appendFileSync(RESULTS_FILE, JSON.stringify(line) + '\n');

    if (result.status === 'ok') {
      console.log(`✅ ${result.userName} | pts:${result.points}`);
      ok++;
    } else {
      console.log(`❌ ${result.error}`);
      fail++;
    }
  } catch (err) {
    const line = { i: i + 1, address, status: 'exception', error: err.message, ts: new Date().toISOString() };
    appendFileSync(RESULTS_FILE, JSON.stringify(line) + '\n');
    console.log(`💥 ${err.message}`);
    fail++;
  }

  if (i < wallets.length - 1) await sleep(DELAY_MS);
}

console.log(`\n=== DONE ===`);
console.log(`✅ ${ok} success | ❌ ${fail} failed | Total: ${wallets.length}`);
