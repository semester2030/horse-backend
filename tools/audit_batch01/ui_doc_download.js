'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  let seq = 0;
  const pending = new Map();
  const events = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else if (message.method) events.push(message);
  });
  function send(method, params = {}) {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve) => pending.set(id, resolve));
  }
  return { ws, send, events };
}

async function evaluate(send, expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  return result.result && result.result.result && result.result.result.value;
}

async function runUiDocDownload({ baseUrl, email, password, userId, expectedSha }) {
  if (!fs.existsSync(CHROME)) {
    return { chrome: false, blocked: true, reason: 'chrome-missing' };
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-ui-'));
  const debugPort = 9300 + Math.floor(Math.random() * 500);
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    `${baseUrl}/console/login`,
  ], { stdio: 'ignore' });
  try {
    let page = null;
    for (let i = 0; i < 40; i += 1) {
      try {
        const list = await getJson(`http://127.0.0.1:${debugPort}/json/list`);
        page = list.find((item) => item.type === 'page' && String(item.url).includes('/console/'));
        if (page && page.webSocketDebuggerUrl) break;
      } catch (_) {
        page = null;
      }
      await sleep(250);
    }
    if (!page) return { chrome: true, blocked: true, reason: 'page-target-missing' };
    const { ws, send, events } = await connect(page.webSocketDebuggerUrl);
    await send('Network.enable');
    await send('Page.enable');
    await send('Page.navigate', { url: `${baseUrl}/console/login` });
    let probe = {};
    for (let i = 0; i < 40; i += 1) {
      probe = await evaluate(send, `(() => ({
        href: location.href,
        emails: document.querySelectorAll('input[type=email]').length,
        passwords: document.querySelectorAll('input[type=password]').length,
        text: (document.body && document.body.innerText || '').slice(0, 240)
      }))()`) || {};
      if (probe.emails) break;
      await sleep(250);
    }
    let loggedIn = false;
    if (probe.emails && probe.passwords) {
      loggedIn = await evaluate(send, `(() => {
        const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        const email = document.querySelector('input[type=email]');
        const password = document.querySelector('input[type=password]');
        if (!email || !password) return false;
        set.call(email, ${JSON.stringify(email)});
        email.dispatchEvent(new Event('input', { bubbles: true }));
        set.call(password, ${JSON.stringify(password)});
        password.dispatchEvent(new Event('input', { bubbles: true }));
        const button = document.querySelector('button[type=submit]');
        if (!button) return false;
        button.click();
        return true;
      })()`) === true;
    }
    await sleep(1000);
    await send('Page.navigate', { url: `${baseUrl}/console/users/${userId}` });
    let button = false;
    for (let i = 0; i < 20; i += 1) {
      button = await evaluate(send, `Boolean(document.querySelector('[data-testid="open-document"]'))`);
      if (button) break;
      await sleep(250);
    }
    const before = events.length;
    await evaluate(send, `(() => {
      const orig = window.fetch.bind(window);
      window.__doc = null;
      window.fetch = async (...args) => {
        const res = await orig(...args);
        const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
        if (url.includes('/documents/')) {
          const raw = new Uint8Array(await res.clone().arrayBuffer());
          const digest = await crypto.subtle.digest('SHA-256', raw);
          window.__doc = {
            bytes: raw.length,
            sha: [...new Uint8Array(digest)].map((item) => item.toString(16).padStart(2, '0')).join(''),
          };
        }
        return res;
      };
      return true;
    })()`);
    await evaluate(send, `document.querySelector('[data-testid="open-document"]').click()`);
    await sleep(1000);
    const calls = events.slice(before).filter((event) => event.method === 'Network.requestWillBeSent');
    const docCall = calls.map((event) => event.params).find((params) => String(params.request.url).includes('/documents/'));
    const url = docCall ? docCall.request.url : '';
    const header = docCall ? (docCall.request.headers.Authorization || docCall.request.headers.authorization || '') : '';
    const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
    const queryHasCredential = /(^|&)(t|token|access_token)=/.test(query);
    const responses = events.filter((event) => event.method === 'Network.responseReceived')
      .map((event) => event.params)
      .filter((params) => String(params.response.url).includes('/documents/'));
    const status = responses.length ? responses[responses.length - 1].response.status : 0;
    const doc = await evaluate(send, `window.__doc`);
    const contentBytes = doc && doc.bytes ? doc.bytes : 0;
    const contentMatch = Boolean(expectedSha && doc && doc.sha === expectedSha);
    await evaluate(send, `localStorage.setItem('admin_token', 'invalid-session')`);
    await evaluate(send, `document.querySelector('[data-testid="open-document"]').click()`);
    await sleep(800);
    const afterInvalid = await evaluate(send, `location.pathname`);
    const queryRejected = await evaluate(send, `fetch('/admin/v2/users/${userId}/documents/missing?t=rejected', { headers: {} }).then((res) => res.status)`);
    ws.close();
    return {
      chrome: true,
      blocked: false,
      loggedIn: loggedIn === true,
      button,
      downloaded: status === 200 && header.startsWith('Bearer ') && !queryHasCredential,
      contentMatch,
      contentBytes,
      queryHasCredential,
      invalidSessionLeftUserPage: afterInvalid === '/console/login',
      queryStatus: queryRejected,
      status,
    };
  } finally {
    chrome.kill('SIGTERM');
  }
}

module.exports = { runUiDocDownload };
