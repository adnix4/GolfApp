/**
 * Simultaneous requests (TG1).
 *
 * "Look, then save" passes every one-at-a-time test and still breaks when two
 * requests arrive together: each looks before the other has saved. Only real
 * Postgres shows it, and only if the requests really overlap, so each check
 * below fires them in one Promise.all. Without the fix (Data/WriteTurn.cs and
 * the unique indexes) every one of them fails.
 */
module.exports = ({ phase, pass, fail, dim, http, api, API, setupScoringEvent, syncAs }) =>
  async function phaseSimultaneous(ctx) {
    phase('Simultaneous requests (TG1)');

    // A field of golfers, each on their own connection: one address per
    // request, or the per-address registration limit answers first.
    let caller = 0;
    const send = (method, path, body, token) => http(API + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': `10.20.${Math.floor(++caller / 250)}.${(caller % 250) + 1}`,
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify(body),
    });
    const counts = replies => JSON.stringify(replies.reduce((n, r) => ({ ...n, [r.status]: (n[r.status] ?? 0) + 1 }), {}));
    const golfer = (tag, i) => ({ firstName: 'Race', lastName: `G${i}`, email: `e2e.race.${tag}.${i}.${ctx.stamp}@example.com` });

    // ── one hole, two phones ────────────────────────────────────────────────
    // Hole by hole, so every hole is a fresh chance to store it twice. The
    // phones agree except on hole 18, which must come out as one conflict.
    const e = await setupScoringEvent(ctx, 'Scramble', ['Ann Race', 'Bob Race']);
    const phone = (device, hole, gross) => send('POST', '/sync/scores', {
      eventId: e.eventId, teamId: e.teamId, sessionToken: e.sessionToken, deviceId: device,
      scores: [{ holeNumber: hole, grossScore: gross, putts: 2, clientTimestampMs: Date.now() }],
    });
    for (let hole = 1; hole <= 18; hole++) {
      const replies = await Promise.all([phone('race-a', hole, 4), phone('race-b', hole, hole === 18 ? 5 : 4)]);
      if (replies.some(r => r.status !== 200)) fail('two phones sync one hole', `hole ${hole}: ${counts(replies)}`);
      const conflicts = replies.reduce((n, r) => n + r.json.conflicts, 0);
      if (conflicts !== (hole === 18 ? 1 : 0)) fail('two phones sync one hole', `hole ${hole}: ${conflicts} conflicts`);
    }
    const rows = (await api('GET', `/events/${e.eventId}/scores`, { token: ctx.token })).map(s => s.holeNumber);
    if (rows.length !== 18 || new Set(rows).size !== 18) fail('each hole stored once', `holes ${rows.join()}`);
    await syncAs({ ...e, deviceId: 'race-b' }, [{ holeNumber: 1, grossScore: 4 }]);
    const card = await api('GET', `/events/${e.eventId}/teams/${e.teamId}/scorecard`, { token: ctx.token });
    if (card.holesComplete !== 18) fail('staff scorecard after the race', JSON.stringify(card).slice(0, 300));
    const row = (await api('GET', `/pub/events/${e.code}/leaderboard`)).standings[0];
    if (row.holesComplete !== 17 || row.grossTotal !== 68) fail('leaderboard after the race', JSON.stringify(row));
    pass('two phones sync every hole at once: each stored once', dim('17 agreed · 1 conflict · team can still sync'));

    // The desk types a hole while the phone syncs it.
    const desk = await setupScoringEvent(ctx, 'Scramble', ['Cat Race', 'Dan Race']);
    for (let hole = 1; hole <= 6; hole++) {
      const replies = await Promise.all([
        send('POST', `/events/${desk.eventId}/scores`,
          { teamId: desk.teamId, holeNumber: hole, grossScore: 4, putts: 2, deviceId: 'race-desk' }, ctx.token),
        syncAs(desk, [{ holeNumber: hole, grossScore: 4 }]).then(() => ({ status: 200 })),
      ]);
      if (replies.some(r => r.status >= 300)) fail('desk and phone enter one hole', `hole ${hole}: ${counts(replies)}`);
    }
    const typed = await api('GET', `/events/${desk.eventId}/scores`, { token: ctx.token });
    if (typed.length !== 6) fail('desk and phone enter one hole', `${typed.length} rows for 6 holes`);
    pass('desk and phone enter the same holes at once', dim('6 holes · 6 rows'));

    // ── the last spot on a team, the last team in an event ──────────────────
    const newEvent = async (label, maxTeams) => {
      const ev = await api('POST', '/events', { token: ctx.token, body: {
        name: `E2E ${label} ${ctx.stamp}`, format: 'Scramble', startType: 'Shotgun', holes: 18,
        startAt: new Date(Date.now() + 3 * 864e5).toISOString(), config: { maxTeams, freeAgentEnabled: true },
      }});
      await api('PATCH', `/events/${ev.id}`, { token: ctx.token, body: { status: 'Registration' } });
      return ev;
    };
    const ROUNDS = 3;   // one try in five got lucky before the fix

    const crowd = await newEvent('Last Spot', 10);
    for (let round = 0; round < ROUNDS; round++) {
      const reg = await send('POST', `/events/${crowd.id}/register/team`, {
        teamName: `Crew ${round}`, maxPlayers: 4, players: [0, 1, 2].map(i => golfer(`crew${round}`, i)) });
      const inviteToken = new URL(reg.json.inviteUrl).searchParams.get('token');
      const teamId = reg.json.team.id;
      // Invite links and the desk fill the same spot. (A free agent the desk
      // assigns does too, so one waits in the pool for each round.)
      const agent = await send('POST', `/events/${crowd.id}/register/free-agent`, { player: golfer(`agent${round}`, 0) });
      if (agent.status >= 300) fail('free agent registers', `${agent.status} ${agent.text.slice(0, 300)}`);
      const replies = await Promise.all([
        ...[0, 1, 2, 3, 4, 5].map(i =>
          send('POST', `/events/${crowd.id}/register/join`, { inviteToken, player: golfer(`late${round}`, i) })),
        send('POST', `/events/${crowd.id}/players`, { ...golfer(`desk${round}`, 0), teamId }, ctx.token),
        send('POST', `/events/${crowd.id}/free-agents/assign`, { playerId: agent.json.player.id, teamId }, ctx.token),
      ]);
      const added = replies.filter(r => r.status < 300).length;
      const refused = replies.filter(r => r.status === 400).length;
      const { players } = await api('GET', `/events/${crowd.id}/teams/${teamId}`, { token: ctx.token });
      if (players.length !== 4 || added !== 1 || refused !== replies.length - 1) {
        fail('one golfer gets the last spot', `round ${round}: ${players.length} on a team of 4, replies ${counts(replies)}`);
      }
    }
    pass('8 golfers, one spot left: one gets it', dim(`${ROUNDS} rounds · the rest told the team is full`));

    for (let round = 0; round < ROUNDS; round++) {
      const ev = await newEvent(`Full Field ${round}`, 2);
      const replies = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map(i =>
        send('POST', `/events/${ev.id}/register/team`, { teamName: `Team ${i}`, maxPlayers: 4, players: [golfer(`field${round}`, i)] })));
      const teams = await api('GET', `/events/${ev.id}/teams`, { token: ctx.token });
      if (teams.length !== 2 || replies.filter(r => r.status === 400).length !== 6) {
        fail('the event team limit holds', `round ${round}: ${teams.length} teams with a limit of 2, replies ${counts(replies)}`);
      }
    }
    pass('8 teams, 2 places: 2 get in', dim(`${ROUNDS} rounds`));
  };
