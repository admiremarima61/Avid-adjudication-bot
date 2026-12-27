import { createHash, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { and, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { attempts, records, sessions, tournament } from '../../db/schema.js';
import { allowedChanges, collections, indexRecords, publicCollections, readableRecords } from '../../db/access.mjs';

const derive = promisify(pbkdf2);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(
  Buffer.from(hash(a), 'hex'), Buffer.from(hash(b), 'hex'),
);
const reply = (status, body) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const denial = () => reply(401, { error: 'Sign in again to access the shared tournament.' });
const adminDenial = () => reply(403, { error: 'This action needs the administrator.' });
const cookieName = 'avid_session';
const sessionAge = 12 * 60 * 60;
const getRoutes = new Set(['config', 'pull']);
const postRoutes = new Set(['login', 'logout', 'setup', 'push', 'replace', 'close']);

function setupKey() {
  return globalThis.Netlify?.env.get('ADMIN_SETUP_KEY');
}

async function getTournament(tx, write = false) {
  const result = tx.select().from(tournament).where(eq(tournament.id, 1));
  const [row] = await (write ? result.for('update') : result);
  return row ?? { adminHash: null, revision: 0, initialized: false, closed: false };
}

function memberCredentials(get, member) {
  if (member === 'chief') return get('JDS').get('_');
  if (member.startsWith('pt:')) return get('JDP').get(member.slice(3));
  return get('JDJ').get(member);
}

const credentialVersion = (person) => hash(JSON.stringify([person.hash, person.salt, person.pin]));

function cookieToken(request) {
  return request.headers.get('cookie')?.match(/(?:^|;\s*)avid_session=([\da-f]{64})(?:;|$)/)?.[1];
}

async function who(tx, request, state) {
  const key = request.headers.get('x-admin-key');
  if (key && equal(hash(key), state.adminHash)) return { role: 'admin', id: 'chief' };
  const token = cookieToken(request);
  if (!token) return null;
  const [session] = await tx.select().from(sessions).where(and(
    eq(sessions.tokenHash, hash(token)), gt(sessions.expiresAt, new Date()),
  ));
  if (!session) return null;
  const { member } = session;
  const role = member === 'chief' ? 'chief' : member.startsWith('pt:') ? 'patron' : 'judge';
  const id = role === 'patron' ? member.slice(3) : member;
  const collection = { chief: 'JDS', judge: 'JDJ', patron: 'JDP' }[role];
  const [row] = await tx.select().from(records).where(and(eq(records.collection, collection), eq(records.key, role === 'chief' ? '_' : id)));
  if (!row?.value || !equal(session.credential, credentialVersion(row.value))) return null;
  return { id, role, name: row.value.name ?? 'Chief Judge' };
}

function appendCookie(response, request, token, age) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  response.headers.append('Set-Cookie', cookieName + '=' + token + '; Path=/api; HttpOnly; SameSite=Strict; Max-Age=' + age + secure);
  return response;
}

async function logout(request) {
  const token = cookieToken(request);
  if (token) await db.delete(sessions).where(eq(sessions.tokenHash, hash(token)));
  return appendCookie(reply(200, { ok: true }), request, '', 0);
}

async function reserveAttempt(context, category) {
  const windowMs = 5 * 60 * 1000;
  const time = Math.floor(Date.now() / windowMs);
  const expiresAt = new Date((time + 1) * windowMs);
  const keys = [category + ':' + time, category + ':' + time + ':' + hash(context.ip || 'local')];
  const limit = new Error('Sign-in rate limit');
  try {
    await db.transaction(async (tx) => {
      await tx.delete(attempts).where(lt(attempts.expiresAt, new Date()));
      const counts = await tx.insert(attempts).values(keys.map((bucket) => ({ bucket, expiresAt, count: 1 })))
        .onConflictDoUpdate({ target: attempts.bucket, set: { count: sql`${attempts.count} + 1` } })
        .returning({ key: attempts.bucket, count: attempts.count });
      if (counts.some(({ key, count }) => count > (key === keys[0] ? 200 : 15))) throw limit;
    });
    return keys;
  } catch (error) {
    if (error === limit) return null;
    throw error;
  }
}

async function releaseAttempt(keys) {
  await db.update(attempts).set({ count: sql`greatest(${attempts.count} - 1, 0)` }).where(inArray(attempts.bucket, keys));
}

async function matchesPin(pin, person) {
  if (!person?.hash) return /^\d{4}$/.test(person?.pin) && equal(person.pin, pin);
  const salt = Buffer.from(person.salt || '', 'base64');
  if (salt.length !== 16) return false;
  return equal(person.hash, (await derive(pin, salt, 150000, 32, 'sha256')).toString('base64'));
}

const tooMany = () => reply(429, { error: 'Too many sign-in attempts. Try again in a few minutes.' });

async function login(request, context, body) {
  if (typeof body.pin !== 'string' || !/^\d{4}$/.test(body.pin)) return reply(400, { error: 'Enter your four-digit PIN.' });
  const attempt = await reserveAttempt(context, 'pin');
  if (!attempt) return tooMany();
  const get = indexRecords(await db.select().from(records).where(inArray(records.collection, ['JDS', 'JDJ', 'JDP'])));
  const candidates = [
    'chief', ...get('JDJ').keys(), ...[...get('JDP').keys()].map((id) => 'pt:' + id),
  ];
  let member;
  let person;
  for (const candidate of candidates) {
    const entry = memberCredentials(get, candidate);
    if (await matchesPin(body.pin, entry)) {
      member = candidate;
      person = entry;
      break;
    }
  }
  if (!member) return reply(401, { error: 'PIN not recognised. Check it with the Chief Judge.' });

  const token = randomBytes(32).toString('hex');
  const previous = cookieToken(request);
  const expiresAt = new Date(Date.now() + sessionAge * 1000);
  await db.transaction(async (tx) => {
    await tx.delete(sessions).where(lt(sessions.expiresAt, new Date()));
    if (previous) await tx.delete(sessions).where(eq(sessions.tokenHash, hash(previous)));
    await tx.insert(sessions).values({ tokenHash: hash(token), member, credential: credentialVersion(person), expiresAt });
  });
  await releaseAttempt(attempt);
  const role = member === 'chief' ? 'chief' : member.startsWith('pt:') ? 'patron' : 'judge';
  return appendCookie(reply(200, { member, role, name: person.name ?? 'Chief Judge' }), request, token, sessionAge);
}

async function setUp(context, body) {
  const secret = setupKey();
  if (!secret) return reply(503, { error: 'The administrator setup code has not been configured.' });
  if (typeof body.keyHash !== 'string' || !/^[a-f0-9]{64}$/.test(body.keyHash)) return reply(400, { error: 'Invalid administrator setup request.' });
  const attempt = await reserveAttempt(context, 'setup');
  if (!attempt) return tooMany();
  if (!equal(body.setupKey, secret)) return reply(403, { error: 'The setup code is not correct.' });
  await db.insert(tournament).values({ id: 1, adminHash: body.keyHash })
    .onConflictDoUpdate({ target: tournament.id, set: { adminHash: body.keyHash } });
  await releaseAttempt(attempt);
  return reply(200, { ok: true });
}

function parseChanges(body, replace) {
  if (!Array.isArray(body.changes) || body.changes.length > (replace ? 12000 : 500)) return null;
  const changes = new Map();
  for (const change of body.changes) {
    if (!collections.has(change?.c) || typeof change.k !== 'string' || !change.k || change.k.length > 1500 ||
        ['__proto__', 'prototype', 'constructor'].includes(change.k)) return null;
    if (change.del !== true && !Object.hasOwn(change, 'v')) return null;
    if (replace && change.del === true) return null;
    changes.set(JSON.stringify([change.c, change.k]), {
      collection: change.c, key: change.k, value: change.v ?? null, del: change.del === true,
    });
  }
  return [...changes.values()];
}

async function syncRead(request, action) {
  return db.transaction(async (tx) => {
    const state = await getTournament(tx);
    const actor = await who(tx, request, state);
    const member = actor ? (actor.role === 'patron' ? 'pt:' + actor.id : actor.id) : '';
    const status = { deployed: true, configured: true, initialized: state.initialized, closed: state.closed,
      adminSet: !!state.adminHash, setupAvailable: !!setupKey(), role: actor?.role ?? '', member, revision: state.revision };
    if (action === 'config') return reply(200, status);
    const url = new URL(request.url);
    if (url.searchParams.get('revision') === String(state.revision) && url.searchParams.get('role') === status.role &&
        url.searchParams.get('member') === member) return reply(200, { ...status, unchanged: true });
    const query = tx.select().from(records);
    const rows = await (actor ? query : query.where(inArray(records.collection, [...publicCollections])));
    const changes = readableRecords(rows, actor, indexRecords(rows)).map(({ collection, key, value }) => ({ c: collection, k: key, v: value }));
    return reply(200, { ...status, changes });
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

async function syncWrite(request, action, body) {
  const replace = action === 'replace';
  const changes = action === 'close' ? [] : parseChanges(body, replace);
  if (!changes || (action === 'close' && typeof body.closed !== 'boolean')) return reply(400, { error: 'Invalid tournament changes.' });
  return db.transaction(async (tx) => {
    const state = await getTournament(tx, true);
    const actor = await who(tx, request, state);
    if (!actor) return denial();
    if ((replace || action === 'close') && actor.role !== 'admin') return adminDenial();
    if (action === 'close') {
      await tx.update(tournament).set({ closed: body.closed, revision: state.revision + 1 }).where(eq(tournament.id, 1));
      return reply(200, { ok: true, closed: body.closed });
    }
    if (state.closed && actor.role !== 'admin') return reply(423, { error: 'The tournament has ended. Shared scoring is read only.' });
    if (replace && body.revision !== state.revision) return reply(409, { error: 'The shared tournament changed. Check the latest copy before replacing it.' });
    if (!replace && !state.initialized) return reply(409, { error: 'The administrator needs to upload the tournament first.' });
    const get = actor.role === 'admin' ? null : indexRecords(await tx.select().from(records));
    const permitted = allowedChanges(changes, actor, get);
    if (permitted.length !== changes.length) {
      const allowed = new Set(permitted.map(({ collection, key }) => JSON.stringify([collection, key])));
      const rejected = changes.filter(({ collection, key }) => !allowed.has(JSON.stringify([collection, key])))
        .map(({ collection, key }) => ({ c: collection, k: key }));
      return reply(403, { error: 'Your role cannot sync one or more of these changes.', rejected });
    }

    if (replace) await tx.delete(records);
    for (const { collection, key } of permitted.filter((change) => change.del)) {
      await tx.delete(records).where(and(eq(records.collection, collection), eq(records.key, key)));
    }
    const upserts = permitted.filter((change) => !change.del).map(({ collection, key, value }) => ({ collection, key, value }));
    for (let offset = 0; offset < upserts.length; offset += 250) {
      await tx.insert(records).values(upserts.slice(offset, offset + 250)).onConflictDoUpdate({
        target: [records.collection, records.key], set: { value: sql`excluded.value` },
      });
    }
    const lifecycle = upserts.find(({ collection, key }) => collection === 'TR' && key === '_');
    const closed = lifecycle || replace ? ['Concluded', 'Published'].includes(lifecycle?.value?.status) : state.closed;
    await tx.update(tournament).set({ revision: state.revision + 1, initialized: true, closed }).where(eq(tournament.id, 1));
    return reply(200, { ok: true, revision: state.revision + 1 });
  });
}

export default async (request, context) => {
  const action = new URL(request.url).pathname.split('/').filter(Boolean).pop();
  if (!getRoutes.has(action) && !postRoutes.has(action)) return reply(404, { error: 'Unknown tournament action.' });
  if (request.method !== (getRoutes.has(action) ? 'GET' : 'POST')) return reply(405, { error: 'Method not allowed.' });
  let body = {};
  if (postRoutes.has(action)) {
    const origin = request.headers.get('origin');
    if (origin && origin !== new URL(request.url).origin) return reply(403, { error: 'Open the tournament site to perform this action.' });
    if (!request.headers.get('content-type')?.startsWith('application/json')) return reply(415, { error: 'Expected JSON.' });
    try { body = await request.json(); } catch { return reply(400, { error: 'Invalid JSON.' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'Invalid request.' });
  }
  try {
    if (action === 'setup') return await setUp(context, body);
    if (action === 'login') return await login(request, context, body);
    if (action === 'logout') return await logout(request);
    if (getRoutes.has(action)) return await syncRead(request, action);
    return await syncWrite(request, action, body);
  } catch (error) {
    console.error('Tournament database request failed', action, error?.cause?.code ?? error?.code ?? error?.name);
    return reply(503, { deployed: true, configured: false, error: 'The shared database is temporarily unavailable.' });
  }
};

