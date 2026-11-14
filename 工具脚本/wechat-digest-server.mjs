#!/usr/bin/env node
/**
 * 微信消息接收端（零依赖）
 * 作用：给 PC 微信 hook 当 recv_url 的落点，把消息追加到 inbox.jsonl。
 * 不做判断、不调模型 —— 判断在 DSH 会话里做（12:00 / 20:00 读文件生成日报）。
 *
 * 启动：node server.mjs            (默认 127.0.0.1:3210)
 *       PORT=3211 node server.mjs
 *
 * 接口：
 *   POST /wx/recv     hook 回调落点（字段名宽容，整包都存）
 *   GET  /health      计数与最近一条
 *   GET  /dump?n=50   最近 n 条（排查用）
 */

import { createServer } from 'node:http';
import { appendFile, readFile, mkdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, 'data');
const INBOX = join(DATA, 'inbox.jsonl');
const SEEN = join(DATA, 'seen.txt');
const PORT = Number(process.env.PORT || 3210);
const HOST = process.env.HOST || '127.0.0.1';

/* ---------- 去重表（内存 + 落盘，重启不失忆） ---------- */
const seen = new Set();
let seenLoaded = false;
async function loadSeen() {
  if (seenLoaded) return;
  seenLoaded = true;
  try {
    const raw = await readFile(SEEN, 'utf8');
    for (const line of raw.split('\n')) if (line.trim()) seen.add(line.trim());
  } catch { /* 首次运行没有文件 */ }
}
async function remember(id) {
  if (seen.has(id)) return false;
  seen.add(id);
  await appendFile(SEEN, id + '\n', 'utf8');
  return true;
}

/* ---------- 字段宽容抽取 ---------- */
const pick = (o, keys) => {
  for (const k of keys) {
    const v = k.split('.').reduce((a, p) => (a == null ? a : a[p]), o);
    if (v != null && v !== '') return v;
  }
  return '';
};

function normalise(body) {
  // hook 可能把单条包在数组/对象里，也可能直接给字段
  const raw = Array.isArray(body) ? body[0] : (body?.data ?? body?.msg ?? body);
  const content = String(pick(raw, ['content', 'text', 'msg', 'body', 'Content', 'StrContent']) || '');
  const sender = String(pick(raw, ['sender', 'from', 'from_wxid', 'wxid', 'Sender', 'StrTalker']) || '');
  const room = String(pick(raw, ['room', 'chatroom', 'roomid', 'to', 'to_wxid', 'RoomId']) || '');
  const type = String(pick(raw, ['msgtype', 'type', 'msg_type', 'MsgType']) || '');
  const name = String(pick(raw, ['sender_name', 'nick_name', 'nickname', 'talker_name', 'from_name']) || '');
  const atMe = /@(?:所有人|我|all)/i.test(content) || raw?.at_me === true || raw?.atme === true;
  const atMention = /@[^\s]{1,20}/.test(content);
  const id = String(
    pick(raw, ['msgid', 'msg_id', 'MsgSvrID', 'id', 'seq']) ||
    createHash('sha1').update(`${sender}|${room}|${content}|${type}`).digest('hex').slice(0, 16),
  );
  return { id, at: new Date().toISOString(), type, sender, senderName: name, room, content, atMe, atMention, raw };
}

/* ---------- 落盘 ---------- */
async function ensure() {
  await mkdir(DATA, { recursive: true });
  await loadSeen();
}

let total = 0;
let last = null;

async function handleRecv(body) {
  const list = Array.isArray(body) ? body : [body];
  const saved = [];
  for (const item of list) {
    const msg = normalise(item);
    if (!msg.content && !msg.type) continue;          // 空包丢掉
    if (!(await remember(msg.id))) continue;          // 重复丢掉
    await appendFile(INBOX, JSON.stringify(msg) + '\n', 'utf8');
    total += 1;
    last = { at: msg.at, sender: msg.senderName || msg.sender, room: msg.room, preview: msg.content.slice(0, 60) };
    saved.push(msg.id);
  }
  return saved;
}

/* ---------- HTTP ---------- */
const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 4 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});

/** UTF-8 优先；出现替换字符就按 GBK 再解一次（部分 hook / 命令行会发 GBK）。 */
function decode(buf) {
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('gbk').decode(buf); } catch { return utf8; }
}

const json = (res, code, obj) => {
  const s = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(s) });
  res.end(s);
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'POST' && url.pathname === '/wx/recv') {
      const text = decode(await readBody(req));
      let body;
      try { body = JSON.parse(text); } catch { body = { content: text }; }
      const saved = await handleRecv(body);
      return json(res, 200, { ok: true, saved: saved.length, total });
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      let size = 0;
      try { size = (await stat(INBOX)).size; } catch { /* 还没写过 */ }
      return json(res, 200, { ok: true, total, inboxBytes: size, last, dedupKeys: seen.size });
    }

    if (req.method === 'GET' && url.pathname === '/dump') {
      const n = Math.min(500, Math.max(1, Number(url.searchParams.get('n') || 50)));
      let lines = [];
      try {
        const raw = await readFile(INBOX, 'utf8');
        lines = raw.trim().split('\n').filter(Boolean).slice(-n);
      } catch { /* 空 */ }
      return json(res, 200, { ok: true, n: lines.length, lines: lines.map((l) => JSON.parse(l)) });
    }

    json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    json(res, 500, { ok: false, error: String(e?.message || e) });
  }
});

await ensure();
server.listen(PORT, HOST, () => {
  console.log(`[wx-digest] listening http://${HOST}:${PORT}`);
  console.log(`[wx-digest] inbox  ${INBOX}`);
  console.log(`[wx-digest] recv_url 填： http://${HOST}:${PORT}/wx/recv`);
});
