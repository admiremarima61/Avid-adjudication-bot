export const publicCollections = new Set(['PUB', 'ARCH']);
const adminCollections = new Set(['TR', 'PUB', 'ARCH', 'JDS']);
const judgeCollections = new Set(['R', 'NXR', 'NXS', 'NXA', 'NXM', 'SPS', 'FEED']);
export const collections = new Set([
  ...adminCollections, ...judgeCollections,
  'P', 'SES', 'H', 'B', 'JDJ', 'JDP', 'JDA', 'JDPA', 'JDL', 'JDT', 'PX', 'ROOMS', 'STU',
]);

export function indexRecords(rows) {
  const index = new Map();
  for (const row of rows) {
    if (!index.has(row.collection)) index.set(row.collection, new Map());
    index.get(row.collection).set(row.key, row.value);
  }
  return (collection) => index.get(collection) ?? new Map();
}

function roomEntries(room, people) {
  return people.filter((person) => {
    if (room.type === 'Innovation Debate') return !!person.team && [room.gov, room.opp].includes(person.team);
    if (person.cat !== room.type || (room.lvl && person.lvl !== room.lvl)) return false;
    if (!room.teams?.length) return true;
    return room.teams.includes(room.type === 'Business Pitch' ? person.team : person.id);
  });
}

const list = (value) => Array.isArray(value) ? value : [];
const roomOf = (row) => row.value?.sid ?? row.key.split('|')[0];

export function roomAccess(actor, get) {
  const rooms = get('SES');
  const people = [...get('P').values()];
  const patron = actor.role === 'patron' ? get('JDP').get(actor.id) : null;
  const links = patron ? get('JDT').get(actor.id) : null;
  const schools = new Set([patron?.school, ...list(links?.schools)].filter(Boolean).map((s) => String(s).toLowerCase()));
  const teams = new Set(list(links?.teams));
  const ownedTeams = new Set(people.filter((p) => teams.has(p.team) || schools.has(String(p.school).toLowerCase())).map((p) => p.team).filter(Boolean));
  const visible = new Map();

  for (const [key, room] of rooms) {
    if (actor.role === 'judge' && !list(get('JDA').get(key)).includes(actor.id)) continue;
    const entries = roomEntries(room, people);
    if (patron && !list(get('JDPA').get(key)).includes(actor.id) && !entries.some((p) => ownedTeams.has(p.team))) continue;
    const scopedEntries = patron ? entries.filter((p) => ownedTeams.has(p.team)) : entries;
    visible.set(key, {
      people: new Set(scopedEntries.map((p) => p.id)),
      teams: new Set(scopedEntries.map((p) => p.team).filter(Boolean)),
    });
  }
  return visible;
}

export function readableRecords(rows, actor, get) {
  if (actor?.role === 'admin') return rows;
  if (!actor) return rows.filter((r) => publicCollections.has(r.collection));
  if (actor.role === 'chief') return rows.filter((r) => r.collection !== 'JDS');
  const access = roomAccess(actor, get);
  const permittedPeople = new Set([...access.values()].flatMap((r) => [...r.people]));
  const patron = actor.role === 'patron';
  const visibleBallots = new Set(rows.filter((r) => r.collection === 'NXR' && (patron ?
    access.get(roomOf(r))?.teams.has(r.value?.team) : access.has(roomOf(r)) && r.value?.judgeId === actor.id)));
  const feedback = new Set([...visibleBallots].map(({ value: v }) => [v.sid, v.spk, v.role].join('|')));

  return rows.flatMap((row) => {
    const { collection: c, key: k, value: v } = row;
    if (publicCollections.has(c) || c === 'TR') return [row];
    if (c === 'SES' && access.has(k)) {
      if (!patron) return [row];
      const { id, type, lvl, round, room, gov, opp, teams } = v;
      const allowed = access.get(k);
      return [{ ...row, value: { id, type, lvl, round, room,
        gov: allowed.teams.has(gov) ? gov : '', opp: allowed.teams.has(opp) ? opp : '',
        teams: list(teams).filter((t) => allowed.teams.has(t) || allowed.people.has(t)) } }];
    }
    if (c === 'P' && permittedPeople.has(k)) return [row];
    if (c === 'NXR') return visibleBallots.has(row) ? [row] : [];
    if (c === 'NXM' && (patron ? feedback.has(k) : access.has(roomOf(row)))) return [row];
    if (patron) {
      if (c === 'JDP' && k === actor.id) return [{ ...row, value: { id: v.id, name: v.name, school: v.school } }];
      if (c === 'JDT' && k === actor.id) return [row];
      if (c === 'JDPA' && access.has(k)) return [{ ...row, value: [actor.id] }];
      if (c === 'JDL' && k === k.split('|')[0] + '|' + actor.id && access.has(k.split('|')[0])) return [row];
    } else {
      if (c === 'JDJ' && [...access.keys()].some((room) => list(get('JDA').get(room)).includes(k))) return [{ ...row, value: { id: v.id, name: v.name, school: v.school } }];
      if (c === 'JDA' && access.has(k)) return [{ ...row, value: [actor.id] }];
      if (['R', 'NXS', 'NXA', 'SPS', 'FEED'].includes(c) && access.has(roomOf(row))) return [row];
    }
    return [];
  });
}

export function allowedChanges(changes, actor, get) {
  if (actor.role === 'admin') return changes;
  if (actor.role === 'chief') return changes.flatMap((row) => {
    if (adminCollections.has(row.collection)) return [];
    if (!['JDJ', 'JDP'].includes(row.collection) || row.value === null) return [row];
    const previous = get(row.collection).get(row.key);
    if (!previous) return [row];
    const { hash, salt, pin } = previous;
    return [{ ...row, value: { ...row.value, hash, salt, pin } }];
  });
  const access = roomAccess(actor, get);
  return changes.filter((row) => {
    const { collection: c, key: k, value: v } = row;
    const previous = get(c).get(k);
    if (actor.role === 'patron') {
      const sid = k.split('|')[0];
      return c === 'JDL' && k === sid + '|' + actor.id && access.has(sid);
    }
    if (!judgeCollections.has(c)) return false;
    const stored = v ?? previous;
    if (!stored && v === null && c !== 'NXS' && c !== 'NXA' && c !== 'NXM') return false;
    const sid = roomOf({ ...row, value: stored });
    const room = access.get(sid);
    if (!room) return false;
    if (c === 'NXR') {
      return stored?.judgeId === actor.id && (room.people.has(stored.spk) || room.teams.has(String(stored.spk).replace(/^T:/, ''))) &&
        k === [sid, stored.spk, stored.role, actor.id].join('|');
    }
    if (c === 'R') {
      return (room.people.has(stored?.id) || room.teams.has(String(stored?.id).replace(/^T:/, ''))) && k === [sid, stored.id].join('|');
    }
    return !['NXS', 'NXA', 'NXM'].includes(c) || k.startsWith(sid + '|');
  });
}
