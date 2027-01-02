/**
 * Access rules (TG2): who the running API lets do what.
 *
 * Every endpoint comes from apps/api-tests/Fixtures/endpoint-access.txt, which
 * a unit test keeps equal to the code, so a new endpoint is swept here without
 * anyone remembering to add it. Two organizations, A with one of everything
 * and B with its own, then:
 *   1. signed out            → 401 on everything that isn't public
 *   2. the wrong role        → 403
 *   3. B using A's ids       → 403 or 404, with the ids in the address,
 *      behind B's own event or league, and in the request body
 *   4. a golfer's own routes → refused with another golfer's session
 *
 * An answer of 400 proves nothing (the request never reached the check), so it
 * fails too: give the endpoint a body in `bodies` that would work for A.
 */
const fs = require('node:fs');
const path = require('node:path');

const TABLE = path.resolve(__dirname, '../../apps/api-tests/Fixtures/endpoint-access.txt');
const NOWHERE = '00000000-0000-4000-8000-000000000000';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function endpoints() {
  return fs.readFileSync(TABLE, 'utf8').split(/\r?\n/)
    .filter(l => l && !l.startsWith('#'))
    .map(l => { const [access, method, route] = l.split(/ +/); return { access, method, route, name: `${method} ${route.replace('/api/v1', '').replace(/:\w+/g, '')}` }; });
}
const paramsOf = route => [...route.matchAll(/\{(\w+)(?::\w+)?\}/g)].map(m => m[1]);
const fill = (route, ids) => route.replace('/api/v1', '').replace(/\{(\w+)(?::\w+)?\}/g, (_, k) => ids[k] ?? NOWHERE);

module.exports = ({ phase, pass, fail, dim, http, api, API, setupScoringEvent }) => {
  const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const soon = () => new Date(Date.now() + 36e5).toISOString();

  /** An organization with one of everything an address can name. */
  async function build(label, token, orgId, stamp) {
    const ids = { orgId, holeNumber: 1, triggerType: 'JoinWelcome' };
    const e = await setupScoringEvent({ token }, 'Scramble', [`${label} One`, `${label} Two`]);
    Object.assign(ids, { eventId: e.eventId, teamId: e.teamId, playerId: e.playerIds[0] });
    const E = `/events/${e.eventId}`;
    const post = (p, body) => api('POST', p, { token, body });
    for (const playerId of e.playerIds) await post(`${E}/players/${playerId}/check-in`, {});
    ids.courseId = (await api('GET', E, { token })).course.id;
    ids.scoreId = (await post(`${E}/scores`, { teamId: e.teamId, holeNumber: 1, grossScore: 4, putts: 2, deviceId: 'desk' })).id;
    ids.sponsorId = (await post(`${E}/sponsors`, { name: `${label} Sponsor`, tier: 'Gold' })).id;
    ids.challengeId = (await post(`${E}/challenges`, { holeNumber: 3, challengeType: 'ClosestToPin', description: 'Pin' })).id;
    ids.donationId = (await post(`${E}/donations`, { donorName: 'Don', donorEmail: 'don@example.com', amountCents: 500 })).id;
    const lot = extra => post(`${E}/auction/items`, { title: `${label} lot`, description: 'd', auctionType: 'Silent',
      startingBidCents: 1000, bidIncrementCents: 100, closesAt: soon(), ...extra });
    ids.itemId = (await lot()).id;
    const sold = await lot({ buyNowPriceCents: 9000 });
    await api('POST', `/auction/items/${sold.id}/buy-now`, { body: { playerId: ids.playerId, amountCents: 9000, sessionToken: e.sessionToken } });
    ids.winnerId = (await api('GET', `${E}/auction/checkout/${ids.playerId}`, { token })).lines[0].winnerId;
    ids.agentId = (await api('GET', `${E}/players`, { token })).find(p => p.id === e.playerIds[1]).id;

    ids.leagueId = (await post('/leagues', { name: `${label} League ${stamp}`, format: 'Stableford', handicapSystem: 'Club', handicapCap: 36 })).id;
    const L = `/leagues/${ids.leagueId}/seasons`;
    ids.seasonId = (await post(L, { name: 'S', totalRounds: 4, startDate: day(0), endDate: day(30) })).id;
    const S = `${L}/${ids.seasonId}`;
    ids.memberId = (await post(`${S}/members`, { firstName: label, lastName: 'Member', email: `e2e.acc.${label}.${stamp}@example.com`, handicapIndex: 3 })).id;
    ids.roundId = (await post(`${S}/rounds`, { roundDate: day(0) })).id;
    await api('PATCH', `${S}/rounds/${ids.roundId}/pairings`, { token, body: { lock: true,
      groups: [{ memberIds: [ids.memberId], teeTime: '08:00:00', startingHole: 1 }] } });
    await post(`${S}/rounds/${ids.roundId}/open-scoring`);
    ids.flightId = (await post(`${S}/flights`, { name: 'F', minHandicap: 0, maxHandicap: 36 })).id;

    const invite = role => post('/orgs/me/invites', { email: `e2e.acc.${label}.${role}.${Math.random().toString(36).slice(2)}@example.com`.toLowerCase(), role });
    ids.inviteId = (await invite('EventStaff')).invite.id;
    const staff = await api('POST', '/auth/invites/accept', { body: {
      token: new URL((await invite('EventStaff')).inviteUrl).searchParams.get('token'), displayName: `${label} Staff`, password: 'Staff1pass' } });
    ids.userId = staff.user.id;
    // For what this event can't do: remove a golfer (scoring is open) and set tee times.
    ids.openEventId = (await post('/events', { name: `${label} open`, format: 'Scramble', startType: 'TeeTimes', holes: 18, startAt: soon() })).id;
    return { ids, event: e, token, staffToken: staff.accessToken };
  }

  /** Request bodies that would work for the organization `ids` belongs to. */
  const bodies = (ids, code) => ({
    'POST /events/{eventId}/scores': { teamId: ids.teamId, holeNumber: 2, grossScore: 4, putts: 2, deviceId: 'x' },
    'POST /events/{eventId}/scores/qr-collect': { payload: Buffer.from(JSON.stringify({ v: 1, ec: code, tid: ids.teamId, did: 'x', scores: [{ h: 5, g: 9 }] })).toString('base64') },
    'PATCH /events/{eventId}/scores/{scoreId}': { grossScore: 9 },
    'POST /events/{eventId}/scores/{scoreId}/resolve': { acceptedScore: 9 },
    'POST /events/{eventId}/teams/{teamId}/holes/{holeNumber}/complete': { complete: true },
    'POST /events/{eventId}/teams/{teamId}/fee-paid': { paid: true },
    'PATCH /events/{eventId}/teams/{teamId}': { name: 'Taken' },
    'POST /events/{eventId}/players': { firstName: 'X', lastName: 'Y', email: 'x.y@example.com', teamId: ids.teamId },
    'PATCH /events/{eventId}/players/{playerId}': { firstName: 'Taken', teamId: ids.teamId },
    'POST /events/{eventId}/players/{playerId}/fee-paid': { paid: true },
    'POST /events/{eventId}/players/{playerId}/payment-method/confirm': { setupIntentId: 'seti_x' },
    'POST /events/{eventId}/free-agents/assign': { playerId: ids.agentId, teamId: ids.teamId },
    'POST /events/{eventId}/free-agents/auto-pair': { playersPerTeam: 4, fillExistingTeams: false, teamNamePrefix: 'T' },
    'POST /events/{eventId}/qr/check-in-lookup': { token: 'x' },
    'POST /events/{eventId}/auction/items': { title: 'x', description: 'd', auctionType: 'Silent', startingBidCents: 100, bidIncrementCents: 100, closesAt: soon() },
    'PATCH /events/{eventId}/auction/items/{itemId}': { title: 'Taken' },
    'POST /auction/items/{itemId}/award': { playerId: ids.playerId, amountCents: 2000 },
    'POST /events/{eventId}/auction/sessions/called-amount': { amountCents: 2000 },
    'POST /events/{eventId}/auction/checkout/{playerId}/settle': { method: 'Cash' },
    'POST /events/{eventId}/challenges': { holeNumber: 4, challengeType: 'LongestDrive', description: 'x', sponsorId: ids.sponsorId },
    'PATCH /events/{eventId}/challenges/{challengeId}': { description: 'Taken', sponsorId: ids.sponsorId },
    'PUT /events/{eventId}/challenges/{holeNumber}': { holeNumber: 1, challengeType: 'LongestDrive', description: 'x' },
    'POST /events/{eventId}/challenges/{challengeId}/results': { teamId: ids.teamId, playerId: ids.playerId, resultValue: 3 },
    'PUT /events/{eventId}/challenges/{challengeId}/winner': { teamId: ids.teamId, playerId: ids.playerId },
    'POST /events/{eventId}/donations': { donorName: 'x', donorEmail: 'x@example.com', amountCents: 100 },
    'PATCH /events/{eventId}/donations/{donationId}': { donorName: 'Taken', donorEmail: 'x@example.com', amountCents: 100 },
    'POST /events/{eventId}/sponsors': { name: 'x', tier: 'Gold' },
    'PATCH /events/{eventId}/sponsors/{sponsorId}': { name: 'Taken', tier: 'Gold' },
    'POST /events/{eventId}/email-builder/send': { toAddress: 'x@example.com', subject: 's', html: '<p>x</p>' },
    'POST /events/{eventId}/email-builder/export': { html: '<p>x</p>' },
    'PATCH /events/{id}': { name: 'Taken' },
    'PUT /events/{id}/awards': { enabled: [] },
    'PATCH /events/{id}/branding': {},
    'POST /events/{id}/branding/extract': { websiteUrl: 'https://example.com' },
    'PATCH /events/{id}/course': { name: 'Taken', address: '1', city: 'A', state: 'TX', zip: '78701' },
    'POST /events/{id}/course': { name: 'x', address: '1', city: 'A', state: 'TX', zip: '78701', holes: Array.from({ length: 18 }, (_, i) => ({ holeNumber: i + 1, par: 4, handicapIndex: i + 1, yardageWhite: 400 })) },
    'POST /events/{id}/shotgun-assignments': { assignments: [{ teamId: ids.teamId, startingHole: 7 }] },
    'POST /events/{id}/tee-times': { assignments: [{ teamId: ids.teamId, teeTime: soon() }] },
    'PATCH /events/{id}/test-mode': { enabled: true },
    'PATCH /leagues/{leagueId}': { name: 'Taken' },
    'POST /leagues/{leagueId}/seasons': { name: 'x', totalRounds: 4, startDate: day(0), endDate: day(9) },
    'PATCH /leagues/{leagueId}/seasons/{seasonId}/sync-handicap': { enabled: true },
    'POST /leagues/{leagueId}/seasons/{seasonId}/flights': { name: 'x', minHandicap: 0, maxHandicap: 9 },
    'POST /leagues/{leagueId}/seasons/{seasonId}/members': { firstName: 'x', lastName: 'y', email: 'xy@example.com', handicapIndex: 3, flightId: ids.flightId, playerId: ids.playerId },
    'PATCH /leagues/{leagueId}/seasons/{seasonId}/members/{memberId}': { firstName: 'Taken', flightId: ids.flightId },
    'PATCH /leagues/{leagueId}/seasons/{seasonId}/members/{memberId}/handicap': { newIndex: 9, reason: 'x' },
    'POST /leagues/{leagueId}/seasons/{seasonId}/rounds': { roundDate: day(1), courseId: ids.courseId },
    'PATCH /leagues/{leagueId}/seasons/{seasonId}/rounds/{roundId}/pairings': { lock: false, groups: [{ memberIds: [ids.memberId], teeTime: '08:00:00', startingHole: 1 }] },
    'POST /leagues/{leagueId}/seasons/{seasonId}/rounds/{roundId}/absence': { memberId: ids.memberId },
    'POST /leagues/{leagueId}/seasons/{seasonId}/rounds/{roundId}/substitutes': { absentMemberId: ids.memberId, firstName: 'S', lastName: 'U', email: 'su@example.com', handicapIndex: 5 },
    'POST /leagues/{leagueId}/seasons/{seasonId}/rounds/{roundId}/scores': { memberId: ids.memberId, holeNumber: 1, grossScore: 4 },
    'POST /setup-requests/{id}/cancel': { reason: 'x' },
    'POST /setup-requests/{id}/confirm-payment': { paymentIntentId: 'pi_x' },
  });
  const UPLOADS = new Set(['POST /events/{eventId}/auction/items/{itemId}/photos',
    'POST /events/{eventId}/sponsors/{sponsorId}/logo', 'POST /events/{id}/branding/logo', 'POST /orgs/me/logo']);

  return async function phaseAccess(ctx) {
    phase('Access rules (TG2)');
    const all = endpoints();

    let caller = 0;
    const call = (ep, ids, token, body) => {
      const headers = { 'X-Forwarded-For': `10.30.${Math.floor(++caller / 250)}.${(caller % 250) + 1}`,
        ...(token ? { Authorization: 'Bearer ' + token } : {}) };
      let payload;
      if (UPLOADS.has(ep.name)) {
        payload = new FormData();
        payload.append('file', new Blob([PNG], { type: 'image/png' }), 'x.png');
      } else if (ep.method !== 'GET' && ep.method !== 'DELETE') {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body ?? {});
      }
      return http(API + fill(ep.route, ids), { method: ep.method, headers, body: payload });
    };
    /** Runs the calls a few at a time; returns a line per answer `ok` rejects. */
    const sweep = async (calls, ok) => {
      const wrong = [];
      for (let i = 0; i < calls.length; i += 10) {
        await Promise.all(calls.slice(i, i + 10).map(async ({ ep, ids, token, body, note = '' }) => {
          const r = await call(ep, ids, token, body);
          if (!ok(r)) wrong.push(`${r.status} ${ep.name}${note} ${r.text.slice(0, 130)}`);
        }));
      }
      return wrong;
    };
    const check = (name, wrong, detail) => {
      if (wrong.length) fail(name, `${wrong.length} wrong:\n${wrong.join('\n')}`);
      pass(name, dim(detail));
    };

    const register = async label => {
      const slug = `e2e-acc-${label}-${ctx.stamp}`.toLowerCase();
      const r = await api('POST', '/auth/register', { body: { email: `${slug}@example.com`, password: 'E2eVerify!2026#pw',
        displayName: label, orgName: slug, orgSlug: slug, is501c3: true } });
      return build(label, r.accessToken, r.org.id, ctx.stamp);
    };
    const A = await register('Alpha');
    const B = await register('Bravo');
    pass('two organizations with one of everything');

    // 1. Signed out.
    const guarded = all.filter(ep => ep.access !== 'Public');
    check('signed out: every non-public endpoint refuses',
      await sweep(guarded.map(ep => ({ ep, ids: A.ids })), r => r.status === 401), `${guarded.length} endpoints · 401`);

    // 2. The wrong role. A's own accounts on A's own event, so only the role is wrong.
    const above = { staff: ['OrgAdmin', 'SuperAdmin'], organizer: ['SuperAdmin'] };
    const roleCalls = [
      ...all.filter(ep => above.staff.includes(ep.access)).map(ep => ({ ep, ids: A.ids, token: A.staffToken, note: ' (staff)' })),
      ...all.filter(ep => above.organizer.includes(ep.access)).map(ep => ({ ep, ids: A.ids, token: A.token, note: ' (organizer)' })),
    ];
    check('wrong role: staff on organizer pages, organizers on Super Admin',
      await sweep(roleCalls, r => r.status === 403), `${roleCalls.length} calls · 403`);
    const reads = all.filter(ep => ep.access === 'EventStaff' && ep.method === 'GET');
    check('staff can still read what the desk needs',
      await sweep(reads.map(ep => ({ ep, ids: { ...A.ids, id: A.ids.eventId }, token: A.staffToken })), r => r.status === 200), `${reads.length} pages · 200`);

    // 3. Another organization. Each address is tried with A's ids throughout,
    //    then with B's own ids up to each point and A's after it: B's event
    //    with A's team is how a check on the event alone gets walked past.
    const named = all.filter(ep => ['EventStaff', 'OrgAdmin'].includes(ep.access) &&
      paramsOf(ep.route).some(p => !['holeNumber', 'triggerType'].includes(p)));
    const aBodies = bodies(A.ids, A.event.code);
    const mixes = [];
    for (const ep of named) {
      const params = paramsOf(ep.route).filter(p => p !== 'holeNumber');
      const isEvent = ep.route.startsWith('/api/v1/events/{id');
      const own = k => (ep.name === 'DELETE /events/{eventId}/players/{playerId}' && k === 'eventId' ? B.ids.openEventId
        : k === 'id' && isEvent ? B.ids.eventId : B.ids[k]);
      const theirs = k => (k === 'id' && isEvent ? A.ids.eventId : A.ids[k]);
      for (let mine = 0; mine < params.length; mine++) {
        const ids = { holeNumber: 1 };
        params.forEach((k, i) => { ids[k] = i < mine ? own(k) : theirs(k); });
        mixes.push({ ep, ids, token: B.token, body: aBodies[ep.name],
          note: mine ? ` with own ${params.slice(0, mine).join(' + ')}` : '' });
      }
    }
    check("another organization's ids in the address",
      await sweep(mixes, r => r.status === 403 || r.status === 404), `${named.length} endpoints, ${mixes.length} mixes · 403/404`);

    // B's own address and body, with one id at a time swapped for A's.
    const bodyCalls = [];
    for (const ep of named) {
      const text = JSON.stringify(aBodies[ep.name] ?? null);
      for (const key of Object.keys(A.ids)) {
        if (typeof A.ids[key] !== 'string' || A.ids[key].length !== 36 || !text.includes(A.ids[key])) continue;
        bodyCalls.push({ ep, token: B.token, note: ` with ${key} in the body`,
          ids: { ...B.ids, id: ep.route.endsWith('/tee-times') ? B.ids.openEventId : B.ids.eventId },
          body: bodies({ ...B.ids, [key]: A.ids[key] }, B.event.code)[ep.name] });
      }
    }
    check("another organization's ids in the body",
      // Two of them say 400 and name the id's owner as the reason.
      await sweep(bodyCalls, r => r.status === 404 || (r.status === 400 && /do not belong to this event|registered for this event/.test(r.text))),
      `${bodyCalls.length} ids refused`);

    // 4. Golfer routes are public to the framework; the session is the lock.
    const thief = { sessionToken: B.event.sessionToken };
    const victim = { playerId: A.ids.playerId };
    const golfer = [
      ['GET', `/players/${victim.playerId}/auction/checkout?sessionToken=${thief.sessionToken}`],
      ['GET', `/players/${victim.playerId}/bids?sessionToken=${thief.sessionToken}`],
      ['GET', `/players/${victim.playerId}/team-invite`],
      ['POST', `/players/${victim.playerId}/team-invite`, {}],
      ['PATCH', `/players/${victim.playerId}/self`, { ...thief, firstName: 'Taken' }],
      ['POST', `/players/${victim.playerId}/push-token`, { ...thief, token: 'ExponentPushToken[x]' }],
      ['POST', `/players/${victim.playerId}/auction/checkout/confirm`, thief],
      ['POST', `/auction/items/${A.ids.itemId}/bid`, { ...victim, ...thief, amountCents: 1000 }],
      ['POST', `/auction/items/${A.ids.itemId}/pledge`, { ...victim, ...thief, amountCents: 1000 }],
      ['POST', `/auction/items/${A.ids.itemId}/buy-now`, { ...victim, ...thief, amountCents: 1000 }],
      ['POST', '/payments/setup-intent', { ...victim, ...thief }],
      ['POST', '/payments/confirm-setup', { ...victim, ...thief, setupIntentId: 'seti_x' }],
      ['POST', '/sync/scores', { ...thief, eventId: A.ids.eventId, teamId: A.ids.teamId, deviceId: 'x',
        scores: [{ holeNumber: 9, grossScore: 1, putts: 0, clientTimestampMs: Date.now() }] }],
    ];
    const taken = [];
    for (const [method, p, body] of golfer) {
      const r = await http(API + p, { method, headers: { 'Content-Type': 'application/json', 'X-GFP-Session-Token': thief.sessionToken },
        body: body && JSON.stringify(body) });
      if (r.status !== 404) taken.push(`${r.status} ${method} ${p.split('?')[0]} ${r.text.slice(0, 130)}`);
    }
    check("another golfer's session", taken, `${golfer.length} routes · 404`);
  };
};
