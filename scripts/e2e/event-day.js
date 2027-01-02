/**
 * Event-day flows that had no test of either kind (TG3): what the organizer and
 * the desk do while the event runs. Each flow reads the result back the way the
 * next person would see it, on real Postgres.
 */
module.exports = ({ phase, pass, fail, dim, http, api, API, setupScoringEvent, sleep, E2E_PARS }) => {
  const inMinutes = n => new Date(Date.now() + n * 6e4).toISOString();
  const person = (first, last, tag) => ({ firstName: first, lastName: last, email: `e2e.day.${tag}@example.com`.toLowerCase(), handicapIndex: 12 });

  async function openEvent(ctx, name, startType, config = {}) {
    const ev = await api('POST', '/events', { token: ctx.token, body: {
      name: `E2E ${name} ${ctx.stamp}`, format: 'Scramble', startType, holes: 18,
      startAt: new Date(Date.now() + 3 * 864e5).toISOString(), config: { maxTeams: 20, freeAgentEnabled: true, ...config } } });
    await api('PATCH', `/events/${ev.id}`, { token: ctx.token, body: { status: 'Registration' } });
    return ev;
  }
  const register = (ev, teamName, players, maxPlayers = 4) =>
    api('POST', `/events/${ev.id}/register/team`, { golfer: true, body: { teamName, maxPlayers, players } });

  // ── teams: start holes, tee times, edits, free agents ──────────────────────
  async function teams(ctx) {
    const { token, stamp } = ctx;
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    const shotgun = await openEvent(ctx, 'Shotgun', 'Shotgun');
    const S = `/events/${shotgun.id}`;
    const regs = [];
    for (const n of ['Aces', 'Birdies', 'Chips']) regs.push(await register(shotgun, n, [person(n, 'One', `${n}.${stamp}`)]));
    const ids = regs.map(r => r.team.id);
    await api('POST', `${S}/shotgun-assignments`, { token, body: { assignments: ids.map((teamId, i) => ({ teamId, startingHole: [7, 1, 18][i] })) } });
    const holes = async () => { const t = await api('GET', `${S}/teams`, { token }); return ids.map(id => t.find(x => x.id === id).startingHole); };
    if (!same(await holes(), [7, 1, 18])) fail('shotgun holes', JSON.stringify(await holes()));
    await api('POST', `${S}/shotgun-assignments`, { token, expect: [400], body: { assignments: [{ teamId: ids[0], startingHole: 4 }, { teamId: ids[1], startingHole: 4 }] } });
    await api('POST', `${S}/tee-times`, { token, expect: [400], body: { assignments: [{ teamId: ids[0], teeTime: inMinutes(5000) }] } });
    if (!same(await holes(), [7, 1, 18])) fail('a refused assignment changes nothing', JSON.stringify(await holes()));
    pass('shotgun holes assigned; a shared hole or a tee time is refused', dim('7 · 1 · 18'));

    const timed = await openEvent(ctx, 'Tee Times', 'TeeTimes');
    const first = await register(timed, 'Early', [person('Early', 'Bird', `early.${stamp}`)]);
    const second = await register(timed, 'Late', [person('Late', 'Bird', `late.${stamp}`)]);
    const at = [new Date(Date.now() + 3 * 864e5 + 36e5), new Date(Date.now() + 3 * 864e5 + 42e5)].map(d => d.toISOString());
    await api('POST', `/events/${timed.id}/tee-times`, { token, body: { assignments: [
      { teamId: first.team.id, teeTime: at[0] }, { teamId: second.team.id, teeTime: at[1] }] } });
    const board = await api('GET', `/events/${timed.id}/teams`, { token });
    const got = [first, second].map(r => Date.parse(board.find(t => t.id === r.team.id).teeTime));
    if (got.some((t, i) => Math.abs(t - Date.parse(at[i])) > 1)) fail('tee times', JSON.stringify({ at, got }));
    await api('POST', `/events/${timed.id}/shotgun-assignments`, { token, expect: [400], body: { assignments: [{ teamId: first.team.id, startingHole: 1 }] } });
    pass('tee times assigned; starting holes are refused there');

    // Course: the address changes, the holes and pars the scores use don't.
    await api('POST', `${S}/course`, { token, body: { name: 'Old Name', address: '1 Fairway', city: 'Austin', state: 'TX', zip: '78701',
      holes: E2E_PARS.map((par, i) => ({ holeNumber: i + 1, par, handicapIndex: i + 1, yardageWhite: 400 })) } });
    await api('PATCH', `${S}/course`, { token, body: { name: 'New Name', address: '2 Green', city: 'Waco', state: 'TX', zip: '76701' } });
    const { course } = await api('GET', S, { token });
    if (course.name !== 'New Name' || course.city !== 'Waco' || !same(course.holes.map(h => h.par), E2E_PARS)) {
      fail('course edit', JSON.stringify(course).slice(0, 300));
    }
    pass('course renamed; its 18 pars stay');

    // Team edit, fee, and a new invite link that retires the old one.
    const T = `${S}/teams/${ids[0]}`;
    const renamed = await api('PATCH', T, { token, body: { name: 'Eagles' } });
    if (renamed.name !== 'Eagles') fail('team rename', JSON.stringify(renamed));
    const oldToken = new URL(regs[0].inviteUrl).searchParams.get('token');
    const fresh = await api('POST', `${T}/invite/regenerate`, { token });
    await api('POST', `${S}/register/join`, { golfer: true, expect: [400], body: { inviteToken: oldToken, player: person('Old', 'Link', `old.${stamp}`) } });
    await api('POST', `${S}/register/join`, { golfer: true, body: { inviteToken: fresh.inviteToken, player: person('New', 'Link', `new.${stamp}`) } });
    await api('DELETE', T, { token, expect: [400] });
    const mate = (await api('GET', T, { token })).players.find(p => p.firstName === 'New');
    await api('DELETE', `${S}/players/${mate.id}`, { token });
    const left = (await api('GET', T, { token })).players.length;
    if (left !== 1) fail('golfer removed', `${left} left, expected 1`);
    pass('team renamed; a new invite link replaces the old; a team with golfers can\'t be deleted');

    // Free agents: one placed by hand, the rest paired up.
    for (const [i, skillLevel] of ['Beginner', 'Advanced', 'Advanced', 'Beginner', 'Intermediate'].entries()) {
      await api('POST', `${S}/register/free-agent`, { golfer: true, body: { player: person(`Solo${i}`, 'Agent', `solo${i}.${stamp}`), skillLevel } });
    }
    const pool = await api('GET', `${S}/free-agents`, { token });
    if (pool.length !== 5) fail('free agent board', JSON.stringify(pool).slice(0, 300));
    const placed = await api('POST', `${S}/free-agents/assign`, { token, body: { playerId: pool[0].id, teamId: ids[2] } });
    if (!placed.players.some(p => p.id === pool[0].id)) fail('free agent assigned', JSON.stringify(placed.players));
    await api('POST', `${S}/free-agents/assign`, { token, expect: [404], body: { playerId: pool[0].id, teamId: ids[1] } });
    const paired = await api('POST', `${S}/free-agents/auto-pair`, { token, body: { playersPerTeam: 4, fillExistingTeams: false, teamNamePrefix: 'Solo' } });
    if (paired.agentsAssigned !== 4 || paired.teamsCreated !== 1 || (await api('GET', `${S}/free-agents`, { token })).length !== 0) {
      fail('auto-pair', JSON.stringify(paired).slice(0, 300));
    }
    pass('free agents: one placed by hand, four paired into a team', dim('nobody left over'));
  }

  // ── challenges ─────────────────────────────────────────────────────────────
  async function challenges(ctx) {
    const { token } = ctx;
    const e = await setupScoringEvent(ctx, 'Scramble', ['Cleo Near', 'Dan Far']);
    const E = `/events/${e.eventId}`;
    // A lot left to its timer here, where nobody taps End auction. Checked last.
    await api('POST', `${E}/players/${e.playerIds[0]}/check-in`, { token, body: {} });
    const ticking = await api('POST', `${E}/auction/items`, { token, body: {
      title: 'Ticking', description: 'Lot', auctionType: 'Silent', startingBidCents: 1000, bidIncrementCents: 100, closesAt: inMinutes(60) } });
    await api('POST', `/auction/items/${ticking.id}/bid`, { body: { playerId: e.playerIds[0], sessionToken: e.sessionToken, amountCents: 1000 } });
    // Set after the bid: one in the last minutes would extend the timer.
    await api('PATCH', `${E}/auction/items/${ticking.id}`, { token, body: { closesAt: inMinutes(0.05) } });
    const sponsor = await api('POST', `${E}/sponsors`, { token, body: { name: 'Pin Co', tier: 'Gold' } });
    const ch = await api('POST', `${E}/challenges`, { token, body: { holeNumber: 3, challengeType: 'ClosestToPin', description: 'Nearest', sponsorId: sponsor.id } });
    const C = `${E}/challenges/${ch.id}`;
    await api('PATCH', C, { token, body: { prizeDescription: 'A putter' } });
    for (const [playerId, resultValue] of [[e.playerIds[0], 4.5], [e.playerIds[1], 9]]) {
      await api('POST', `${C}/results`, { token, body: { teamId: e.teamId, playerId, resultValue } });
    }
    const results = await api('GET', `${C}/results`, { token });
    if (results.length !== 2) fail('challenge results', JSON.stringify(results));
    const named = async () => (await api('GET', `${E}/challenges`, { token })).find(c => c.id === ch.id);
    await api('PUT', `${C}/winner`, { token, body: { teamId: e.teamId, playerId: e.playerIds[1], resultValue: 9 } });
    await api('PUT', `${C}/winner`, { token, body: { teamId: e.teamId, playerId: e.playerIds[0], resultValue: 4.5 } });
    const won = await named();
    if (won.winner?.playerName !== 'Cleo Near' || won.prizeDescription !== 'A putter' || won.sponsorName !== 'Pin Co') {
      fail('challenge winner', JSON.stringify(won));
    }
    const pub = await api('GET', `/pub/events/${e.code}/challenges`);
    if (!JSON.stringify(pub).includes('Nearest')) fail('golfers see the challenge', JSON.stringify(pub).slice(0, 300));
    await api('DELETE', `${C}/winner`, { token });
    if ((await named()).winner) fail('winner cleared', JSON.stringify((await named()).winner));
    pass('challenge: results, a corrected winner, then cleared', dim('one winner at a time'));

    return async () => {
      // The job looks about every 15 s, later just after a start.
      const until = Date.now() + 60_000;
      const status = async () => (await api('GET', `${E}/auction/items`, { token }))[0].status;
      while (await status() === 'Open' && Date.now() < until) await sleep(1000);
      const { lines } = await api('GET', `${E}/auction/checkout/${e.playerIds[0]}`, { token });
      if (await status() !== 'Closed' || lines.length !== 1) fail('timed lot closes with one winner', JSON.stringify({ status: await status(), lines }));
      pass('a timed lot closes on its own with its winner');
    };
  }

  // ── the auction, from the stage to the desk ────────────────────────────────
  async function auction(ctx) {
    const { token } = ctx;
    const e = await setupScoringEvent(ctx, 'Scramble', ['Ivy Bidder', 'Jon Bidder']);
    const E = `/events/${e.eventId}`;
    const [ivy, jon] = e.playerIds;
    for (const id of [ivy, jon]) await api('POST', `${E}/players/${id}/check-in`, { token, body: {} });
    const mine = { playerId: ivy, sessionToken: e.sessionToken };
    const rival = { playerId: jon, sessionToken: (await api('POST', `/events/${e.code}/join`, { body: {
      email: e.emails[1], deviceId: 'e2e-rival', verificationCode: '999999' } })).sessionToken };
    const lot = (title, auctionType, extra = {}) => api('POST', `${E}/auction/items`, { token, body: {
      title, description: 'Lot', auctionType, startingBidCents: 1000, bidIncrementCents: 100, ...extra } });
    const bid = (item, amountCents) => api('POST', `/auction/items/${item.id}/bid`, { body: { ...mine, amountCents } });

    // On stage. Display order is left at the form's default, the same for every lot.
    const stage = [];
    for (const t of ['Stage One', 'Stage Two', 'Stage Three']) stage.push(await lot(t, 'Live'));
    const session = p => api('POST', `${E}/auction/sessions/${p}`, { token });
    await session('start');
    const order = [];
    for (let i = 0; i < 4; i++) order.push((await session('next-item')).currentItemId);
    const title = id => stage.find(s => s.id === id)?.title ?? id;
    if (order.join() !== [...stage.map(s => s.id), null].join()) {
      fail('next lot walks every live lot', `got ${order.map(title).join(' → ')}`);
    }
    pass('next lot walks every live lot, in order', dim('1 → 2 → 3 → none left'));

    await session('next-item');
    await api('POST', `${E}/auction/sessions/called-amount`, { token, body: { amountCents: 7500 } });
    const hands = await Promise.all(Array.from({ length: 20 }, () =>
      http(`${API}${E}/auction/sessions/raise-hand`, { method: 'POST' })));
    const live = await api('GET', `${E}/auction/sessions/active`);
    if (live.currentCalledAmountCents !== 7500 || live.currentItemId !== stage[0].id) fail('the room sees the call', JSON.stringify(live));
    if (live.currentBidderCount !== 20) {
      fail('raised hands are all counted', `${live.currentBidderCount} of 20, replies ${hands.map(h => h.status).join()}`);
    }
    pass('the room sees the called amount; 20 hands at once count as 20', dim('$75.00'));

    // Two staff tap Award together.
    const award = (item, playerId, amountCents) => http(`${API}/auction/items/${item.id}/award`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ playerId, amountCents }) });
    for (const item of stage.slice(0, 2)) {
      const taps = (await Promise.all([award(item, jon, 7500), award(item, ivy, 7500), award(item, jon, 7500)])).map(r => r.status).sort();
      if (taps.filter(s => s < 300).length !== 1) fail('one award per lot', `${item.title}: ${taps.join()}`);
    }
    await session('end');
    if (await api('GET', `${E}/auction/sessions/active`)) fail('live auction ends', 'a session is still active');
    pass('two staff award the same lot at once: one winner', dim('then the session ends'));

    // End the auction, twice at once, with lots still open.
    const open = [];
    for (let i = 0; i < 4; i++) { const l = await lot(`Silent ${i}`, 'Silent', { closesAt: inMinutes(60) }); await bid(l, 2000); open.push(l); }
    await lot('Nobody Bid', 'Silent', { closesAt: inMinutes(60) });
    const late = [];
    for (let i = 0; i < 4; i++) { const l = await lot(`Last Second ${i}`, 'Silent', { closesAt: inMinutes(60) }); await bid(l, 2000); late.push(l); }
    const preview = await api('GET', `${E}/auction/end/preview`, { token });
    const [one, two, ...bids] = await Promise.all([
      ...[1, 2].map(() => api('POST', `${E}/auction/end`, { token })),
      ...late.map(l => http(`${API}/auction/items/${l.id}/bid`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...rival, amountCents: 5000 }) })),
    ]);
    if (one.lotsSold + two.lotsSold !== preview.lotsSold) fail('each tap reports only the lots it closed', `${one.lotsSold} + ${two.lotsSold}, expected ${preview.lotsSold}`);
    const cart = id => api('GET', `${E}/auction/checkout/${id}`, { token });
    const jonsLines = new Set((await cart(jon)).lines.map(l => l.winnerId));
    const lines = (await cart(ivy)).lines.concat((await cart(jon)).lines);
    const sold = lines.filter(l => open.some(o => o.id === l.auctionItemId));
    if (sold.length !== open.length) fail('ending twice sells each lot once', `${sold.length} lines for ${open.length} lots`);
    late.forEach((l, i) => {
      const won = lines.filter(x => x.auctionItemId === l.id);
      const jons = won.some(w => jonsLines.has(w.winnerId));
      if (won.length !== 1 || (bids[i].status < 300) !== jons) fail('a last-second bid wins or is refused', `bid ${bids[i].status}, ${won.length} winner(s), his: ${jons}`);
    });
    if (preview.lotsSold !== open.length + late.length || !preview.liveLotsAwaitingAward.some(l => l.title === 'Stage Three')) {
      fail('end preview', JSON.stringify(preview));
    }
    const statuses = await api('GET', `${E}/auction/items`, { token });
    if (statuses.find(i => i.title === 'Nobody Bid').status !== 'Unsold') fail('a lot with no bids is unsold', JSON.stringify(statuses.find(i => i.title === 'Nobody Bid')));
    pass('End auction tapped twice at once: each lot sold once', dim(`last-second bids: ${bids.filter(b => b.status < 300).length} won, ${bids.filter(b => b.status >= 300).length} refused`));

    // The desk. Jon pays by check and takes his lots; Ivy's card can't be charged.
    const settle = (id, body) => api('POST', `${E}/auction/checkout/${id}/settle`, { token, body });
    const owed = (await cart(jon)).outstandingCents;
    const paid = owed ? await settle(jon, { method: 'Check', checkNumber: '1042', markPickedUp: true }) : null;
    const again = owed ? await settle(jon, { method: 'Cash' }) : null;
    if (owed && (paid.settledCents !== owed || paid.cart.outstandingCents !== 0 || again.settled !== 0 ||
        !again.cart.lines.every(l => l.settlementMethod === 'Check' && l.checkNumber === '1042' && l.pickedUpAt))) {
      fail('desk takes a check', JSON.stringify({ owed, paid, again }).slice(0, 500));
    }
    const before = await cart(ivy);
    const card = await settle(ivy, { method: 'Card' });
    const failed = async () => (await api('GET', `${E}/auction/failed-charges`, { token })).map(f => f.winnerId).sort();
    const want = before.lines.map(l => l.winnerId).sort();
    if (card.failed !== want.length || (await failed()).join() !== want.join()) {
      fail('a card that can\'t be charged is listed as failed', JSON.stringify({ card: card.failed, want: want.length, listed: (await failed()).length }));
    }
    pass('desk: a check settles once; a card that fails is listed', dim(`${want.length} failed charges`));

    const [retry, waive, ...rest] = want;
    await api('POST', `/auction/winners/${retry}/recharge`, { token, expect: [400] });
    if (!(await failed()).includes(retry)) fail('a failed retry stays on the list', 'it disappeared, so nobody would chase it');
    await api('POST', `/auction/winners/${waive}/waive`, { token });
    await api('POST', `/auction/winners/${waive}/waive`, { token, expect: [400] });
    if ((await failed()).includes(waive)) fail('a waived charge leaves the list', 'still listed');
    const cash = await settle(ivy, { method: 'Cash' });
    if (cash.settled !== rest.length + 1 || cash.cart.outstandingCents !== 0 || (await failed()).length !== 0) {
      fail('cash settles the rest', JSON.stringify(cash).slice(0, 400));
    }
    const golferView = await api('GET', `/players/${ivy}/auction/checkout?sessionToken=${encodeURIComponent(e.sessionToken)}`);
    if (golferView.outstandingCents !== 0) fail('golfer sees it settled', JSON.stringify(golferView).slice(0, 300));
    const handed = before.lines[0].winnerId;
    await api('POST', `/auction/winners/${handed}/pickup`, { token });
    if (!(await cart(ivy)).lines.find(l => l.winnerId === handed).pickedUpAt) fail('pickup', 'not recorded');
    const desk = await api('GET', `${E}/auction/checkout`, { token });
    if (desk.some(r => r.outstandingCents !== 0)) fail('desk is clear', JSON.stringify(desk));
    pass('retry keeps a failed charge listed; waive, cash and pickup clear the desk');
  }

  return async function phaseEventDay(ctx) {
    phase('Event-day flows (TG3)');
    // Access tokens last 15 minutes; the tournament phase's may be stale by now.
    const { accessToken } = await api('POST', '/auth/login', { body: { email: ctx.orgEmail, password: ctx.orgPassword } });
    const own = { ...ctx, token: accessToken };
    await teams(own);
    const timedLot = await challenges(own);
    await auction(own);
    await timedLot();
  };
};
