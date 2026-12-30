import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startEnv } from './helpers.mjs';

let env;
before(async () => { env = await startEnv(); });
after(async () => { await env.close(); });

const DAY = 24 * 60 * 60 * 1000;

// Seed the stored history as { file: [score, daysAgo] } and load a page.
async function open(file, seed) {
    await env.goto('index.html');
    await env.page.evaluate(([seed, DAY]) => {
        localStorage.clear();
        if (!seed) return;
        const h = {};
        Object.keys(seed).forEach(f => { h[f] = [seed[f][0], Date.now() - seed[f][1] * DAY]; });
        localStorage.setItem('localutil-history', JSON.stringify(h));
    }, [seed || null, DAY]);
    await env.goto(file);
}

const historyItems = () => env.page.$$eval('.nav-history .nav-item', els => els.map(e => e.getAttribute('href')));
const stored = () => env.page.evaluate(() => JSON.parse(localStorage.getItem('localutil-history') || '{}'));

test('no history group before any tool was opened', async () => {
    await open('index.html');
    assert.equal(await env.page.$('.nav-history'), null);
});

test('the history group sits above the categories once a tool was opened', async () => {
    await open('index.html');
    await env.goto('base64.html');
    await env.goto('index.html');
    assert.deepEqual(await historyItems(), ['base64.html']);
    assert.equal(await env.page.$eval('#tool-list .nav-group', e => e.getAttribute('data-group')), 'Visit history');
});

test('three most visited, then three latest others, without repeats', async () => {
    await open('index.html', {
        'json.html': [9, 20], 'jwt.html': [7, 21], 'hash.html': [5, 22],
        'base64.html': [1, 1], 'regex.html': [1, 2], 'cron.html': [1, 3], 'diff.html': [1, 4],
        'epoch.html': [2, 25],
    });
    assert.deepEqual(await historyItems(),
        ['json.html', 'jwt.html', 'hash.html', 'base64.html', 'regex.html', 'cron.html']);
});

test('old visits fade, so recent habits outrank a stale favourite', async () => {
    await open('index.html', { 'gpg.html': [10, 365], 'json.html': [3, 1], 'jwt.html': [2, 1], 'hash.html': [2, 2] });
    assert.deepEqual(await historyItems(), ['json.html', 'jwt.html', 'hash.html', 'gpg.html']);
});

test('the open tool is not listed as a recent visit, and is highlighted once', async () => {
    await open('cron.html', {
        'json.html': [9, 20], 'jwt.html': [7, 21], 'hash.html': [5, 22], 'base64.html': [1, 1],
    });
    assert.deepEqual(await historyItems(), ['json.html', 'jwt.html', 'hash.html', 'base64.html']);
    assert.equal(await env.page.$$eval('.nav-item.active', els => els.length), 1);
});

test('a most-visited tool keeps its row while it is open', async () => {
    await open('json.html', { 'json.html': [9, 20], 'jwt.html': [7, 21], 'hash.html': [5, 22] });
    assert.deepEqual(await historyItems(), ['json.html', 'jwt.html', 'hash.html']);
});

test('a reload is not counted as another visit', async () => {
    await open('index.html');
    await env.goto('base64.html');
    await env.page.reload({ waitUntil: 'networkidle' });
    await env.page.reload({ waitUntil: 'networkidle' });
    assert.equal((await stored())['base64.html'][0], 1);
    await env.goto('json.html');
    await env.goto('base64.html');
    assert.ok((await stored())['base64.html'][0] > 1.9);
});

test('searching hides the history group so each match shows once', async () => {
    await open('index.html', { 'base64.html': [3, 1] });
    await env.page.fill('#tool-search', 'base64');
    const visible = await env.page.$$eval('.nav-item', els =>
        els.filter(e => e.style.display !== 'none').map(e => e.textContent.trim()));
    assert.deepEqual(visible, ['Base64', 'Image to Base64']);
    await env.page.fill('#tool-search', '');
    assert.equal(await env.page.$eval('.nav-history', e => e.style.display), '');
    assert.deepEqual(await historyItems(), ['base64.html']);
});

test('unknown pages and broken data are dropped', async () => {
    await open('index.html', { 'gone.html': [4, 1], 'json.html': [2, 1] });
    assert.deepEqual(await historyItems(), ['json.html']);
    assert.deepEqual(Object.keys(await stored()), ['json.html']);
    await env.page.evaluate(() => localStorage.setItem('localutil-history', '{not json'));
    await env.goto('index.html');
    assert.equal(await env.page.$('.nav-history'), null);
});

test('the title is translated', async () => {
    await open('index.html', { 'json.html': [2, 1] });
    await env.page.evaluate(() => localStorage.setItem('localutil-lang', 'ko'));
    await env.goto('index.html');
    assert.equal(await env.page.textContent('.nav-history .nav-group-title'), '방문기록');
    await env.page.evaluate(() => localStorage.removeItem('localutil-lang'));
});

test('no page errors', () => {
    assert.deepEqual(env.errors, []);
});
