// ─────────────────────────────────────────────────────────────────────────────
// scripts/e2e/back-office.js — the quieter flows, on the real API (TG8)
//
//   • a league round with an absence: the substitute is paired, scored, and kept
//     out of the season; both sheets print
//   • the wording of the league emails: built in, edited, previewed, switched off
//   • a paid setup request, from the organizer asking to the Super Admin handing
//     over the event
//   • a logo address that points back inside our own network is never fetched
// ─────────────────────────────────────────────────────────────────────────────

const nodeHttp = require('http');

module.exports = ({ phase, pass, fail, dim, http, api, API, superAdmin }) => {
  const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

  async function league(ctx) {
    const { token } = ctx;
    const L = `/leagues/${(await api('POST', '/leagues', { token, body: {
      name: `E2E Match ${ctx.stamp}`, format: 'Match', handicapSystem: 'Club', handicapCap: 36 } })).id}/seasons`;
    const S = `${L}/${(await api('POST', L, { token, body: { name: 'Match', totalRounds: 3, startDate: day(0), endDate: day(30) } })).id}`;
    const ids = {};
    for (const [name, handicapIndex] of [['Ann', 0], ['Abe', 0], ['Bea', 0]]) {
      ids[name] = (await api('POST', `${S}/members`, { token, body: { firstName: name, lastName: 'Match',
        email: `e2e.match.${name.toLowerCase()}.${ctx.stamp}@example.com`, handicapIndex } })).id;
    }
    const R = `${S}/rounds/${(await api('POST', `${S}/rounds`, { token, body: { roundDate: day(0) } })).id}`;
    const sub = { absentMemberId: ids.Abe, firstName: 'Sam', lastName: 'Stand-in', email: `e2e.match.sam.${ctx.stamp}@example.com`, handicapIndex: 0 };

    await api('POST', `${R}/substitutes`, { token, expect: [404], body: sub });
    await api('POST', `${R}/absence`, { token, body: { memberId: ids.Abe } });
    await api('POST', `${R}/absence`, { token, expect: [400], body: { memberId: ids.Abe } });
    ids.Sam = (await api('POST', `${R}/substitutes`, { token, body: sub })).id;
    await api('POST', `${R}/substitutes`, { token, expect: [400], body: sub });
    const [absence] = await api('GET', `${R}/absences`, { token });
    const groups = await api('POST', `${R}/generate-pairings?maxPerGroup=4`, { token });
    const paired = groups.flatMap(g => g.memberIds).sort();
    if (absence.subMemberId !== ids.Sam || paired.join() !== [ids.Ann, ids.Bea, ids.Sam].sort().join()) {
      fail('a substitute takes the absent member\'s place', JSON.stringify({ absence, groups: groups.map(g => g.memberNames) }));
    }
    await api('PATCH', `${R}/pairings`, { token, body: { lock: true, groups: [{ memberIds: paired, teeTime: '13:05:00', startingHole: 10 }] } });
    pass('an absent member\'s substitute is paired; one per absence');

    // Ann wins two holes to one and loses on strokes; the substitute beats everyone.
    await api('POST', `${R}/open-scoring`, { token });
    const cards = { Ann: [3, 3, 9], Bea: [4, 4, 4], Sam: [2, 2, 2] };
    for (const [name, card] of Object.entries(cards)) {
      for (const [i, grossScore] of card.entries()) await api('POST', `${R}/scores`, { token, body: { memberId: ids[name], holeNumber: i + 1, grossScore } });
    }
    await api('POST', `${R}/close?skinsPotCentsPerHolePerPlayer=0`, { token });
    const table = (await api('GET', `${S}/standings`, { token })).map(r => `${r.memberName} ${r.matchWins}-${r.matchLosses}-${r.matchHalves}`).sort();
    const h2h = (await api('GET', `${S}/members/${ids.Ann}/head-to-head`)).map(r => `${r.opponentName} ${r.wins}-${r.losses}-${r.ties}`);
    if (table.join() !== 'Abe Match 0-0-0,Ann Match 1-0-0,Bea Match 0-1-0' || h2h.join() !== 'Bea Match 1-0-0') {
      fail('the record is by holes won and leaves the substitute out', JSON.stringify({ table, h2h }));
    }
    for (const sheet of [`${R}/pairings/pdf`, `${S}/standings/pdf`]) {
      const res = await fetch(API + sheet, { headers: { Authorization: `Bearer ${token}` } });
      const pdf = Buffer.from(await res.arrayBuffer());
      if (res.status !== 200 || pdf.subarray(0, 5).toString() !== '%PDF-') fail('sheet prints', `${sheet} → ${res.status} ${pdf.subarray(0, 120)}`);
    }
    pass('standings and head-to-head agree; both sheets print', dim('Ann 1-0-0 · the substitute counts for nobody'));
  }

  async function emails(ctx) {
    const { token } = ctx;
    const T = '/email-templates';
    const load = async () => (await api('GET', T, { token }));
    const first = await load();
    if (first.canSend || first.templates.length !== 3 || first.templates.some(t => !t.isActive || t.message !== t.defaultMessage)) {
      fail('a new organization starts with the built-in emails', JSON.stringify(first).slice(0, 400));
    }
    const draft = { subject: 'Round {{ROUND_NUMBER}} is set', message: 'Hi {{FIRST_NAME}} <b>\n\nBring cash.' };
    const shown = await api('POST', `${T}/PairingsReady/preview`, { token, body: draft });
    if (shown.subject !== 'Round 3 is set' || !shown.html.includes('Hi Alex &lt;b&gt;</p>')) fail('preview', JSON.stringify(shown));
    await api('PUT', `${T}/PairingsReady`, { token, expect: [400], body: { ...draft, subject: '{{FRIST_NAME}}' } });
    await api('PUT', `${T}/PairingsReady`, { token, expect: [400], body: { ...draft, message: '' } });
    await api('PUT', `${T}/Reminder`, { token, expect: [404], body: draft });                  // its wording is fixed
    // Both at once: one template, whichever way it goes.
    await Promise.all([1, 2].map(() => api('PUT', `${T}/PairingsReady`, { token, expect: [200, 409], body: draft })));
    await api('PUT', `${T}/PairingsReady`, { token, body: { ...draft, isActive: false } });
    const saved = (await load()).templates.find(t => t.triggerType === 'PairingsReady');
    if (saved.message !== draft.message || saved.isActive) fail('the wording is saved', JSON.stringify(saved));
    const test = await api('POST', `${T}/PairingsReady/test`, { token, body: { ...draft, toEmail: 'e2e@example.com' } });
    if (test.success || !/isn't switched on/.test(test.message)) fail('a test with no email provider says so', JSON.stringify(test));
    pass('league emails: built-in wording, edited, previewed and switched off', dim('3 emails'));
  }

  async function setup(ctx) {
    const { token } = ctx;
    const boss = (await api('POST', '/auth/login', { body: superAdmin })).accessToken;
    const ask = { kind: 'Event', contactPhone: '828-555-0100', event: { eventName: 'Built For Us', expectedTeams: 20 } };
    const A = '/super-admin/setup-requests';

    await api('POST', '/setup-requests', { token, expect: [400], body: ask });       // not offered yet
    await api('PUT', '/super-admin/settings/setup-service', { token: boss, body: { event: { enabled: true, priceCents: 25000 }, league: { enabled: false } } });
    const offer = await api('GET', '/setup-requests/offer', { token });
    if (offer.event?.priceCents !== 25000 || offer.league) fail('the offer', JSON.stringify(offer));
    const made = (await api('POST', '/setup-requests', { token, body: ask })).request;
    const mine = async () => (await api('GET', `/setup-requests/${made.id}`, { token }));
    if (made.status !== 'AwaitingPayment' || made.priceCents !== 25000) fail('asking', JSON.stringify(made));

    await api('POST', `${A}/${made.id}/start`, { token: boss, expect: [400] });      // not paid
    await api('POST', `${A}/${made.id}/mark-paid`, { token: boss, body: { via: 'Offline', note: 'Check 1042' } });
    await api('POST', `${A}/${made.id}/mark-paid`, { token: boss, expect: [400], body: { via: 'Offline' } });
    await api('POST', `/setup-requests/${made.id}/cancel`, { token, expect: [400] }); // paid: ours to cancel
    await api('POST', `${A}/${made.id}/start`, { token: boss });
    await api('POST', `${A}/${made.id}/complete`, { token: boss, expect: [400], body: { eventId: '00000000-0000-4000-8000-000000000000' } });
    await api('POST', `${A}/${made.id}/complete`, { token: boss, body: { eventId: ctx.eventId, message: 'Have fun' } });
    const done = await mine();
    if (done.status !== 'Completed' || JSON.stringify(done).includes('1042')) {
      fail('handed over, without our own notes', JSON.stringify(done));
    }
    await api('PUT', '/super-admin/settings/setup-service', { token: boss, body: { event: { enabled: false, priceCents: 25000 }, league: { enabled: false } } });
    pass('a setup request goes asked → paid by check → started → handed over', dim('$250.00 · each step once, in order'));
  }

  async function insideLogo(ctx) {
    // A page on this computer, where a real server keeps its secrets.
    let hits = 0;
    const inside = nodeHttp.createServer((_, res) => { hits++; res.writeHead(200, { 'Content-Type': 'image/png' }); res.end('x'); });
    await new Promise(r => inside.listen(0, '127.0.0.1', r));
    try {
      const { port } = inside.address();
      for (const host of ['127.0.0.1', 'localhost', '2130706433', '[::ffff:127.0.0.1]']) {
        const res = await http(`${API}/events/${ctx.eventId}/sponsors`, { method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.token}` },
          body: JSON.stringify({ name: `Inside ${host}`, tier: 'Bronze', logoUrl: `http://${host}:${port}/logo.png` }) });
        // Saved with the address as typed, or refused; never fetched, never an error of ours.
        if (res.status >= 500 || hits) fail('a logo address inside our network', `${host} → ${res.status}, fetched ${hits} time(s)`);
        if (res.json?.id) await api('DELETE', `/events/${ctx.eventId}/sponsors/${res.json.id}`, { token: ctx.token });
      }
      await fetch(`http://127.0.0.1:${port}/`);                                      // it does answer
      if (hits !== 1) fail('the page inside is really there', `${hits} hits`);
    } finally { inside.close(); }
    pass('a logo address pointing inside our network is never fetched', dim('4 spellings'));
  }

  return async function phaseBackOffice(ctx) {
    phase('Back office (TG8)');
    const { accessToken } = await api('POST', '/auth/login', { body: { email: ctx.orgEmail, password: ctx.orgPassword } });
    const own = { ...ctx, token: accessToken };
    await league(own);
    await emails(own);
    await setup(own);
    await insideLogo(own);
  };
};
