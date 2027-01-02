/**
 * The two journeys everything else exists for (TG4), through the real screens
 * of all three apps: an organizer sets up and runs an event in admin, and a
 * golfer signs up on the website, joins in the scorer app and scores a hole
 * with no connection. One event, so each side sees what the other did.
 */
module.exports = ({ phase, pass, fail, dim, api, watchedPage, sees, press, WEB, E2E_PARS }) =>
  async function journeys(ctx, browser) {
    phase('Main journeys in the browser (TG4)');
    const ADMIN = 'http://localhost:8081';
    const SCORER = 'http://localhost:8200';
    const name = `E2E Journey ${ctx.stamp}`;
    const email = `e2e.journey.${ctx.stamp}@example.com`;
    const goto = ({ page }, url) => page.goto(url, { waitUntil: 'networkidle2', timeout: 90_000 });
    // Inside admin every step waits for what the page loads, so don't wait twice.
    const open = path => desk.page.goto(`${ADMIN}/events/${path}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    const field = label => `input[aria-label="${label}"]`;
    const type = async (tab, selector, text, what) => {
      await tab.page.waitForSelector(selector, { visible: true, timeout: 20_000 })
        .catch(() => fail(what, `no ${selector} on ${tab.page.url()}\n${tab.trace()}`));
      await tab.page.type(selector, text);
    };

    // Four people looking at once, so four windows: a tab behind another is
    // hidden, and the apps go quiet while nobody is looking.
    const desk   = await watchedPage(browser, { type: 'window' });
    const golfer = await watchedPage(browser, { type: 'window' });
    const phone  = await watchedPage(browser, { type: 'window' });
    const board  = await watchedPage(browser, { type: 'window' });
    await desk.page.setViewport({ width: 1280, height: 1000 });
    for (const t of [desk, phone]) {
      await t.page.evaluateOnNewDocument(() => { if (!sessionStorage.getItem('gfp-e2e-cleared')) {
        localStorage.clear(); sessionStorage.setItem('gfp-e2e-cleared', '1'); } });
    }

    // ── the organizer creates the event ──────────────────────────────────────
    await goto(desk, `${ADMIN}/login`);
    await type(desk, 'input[placeholder="organizer@email.com"]', ctx.orgEmail, 'organizer signs in');
    await type(desk, 'input[placeholder="••••••••"]', ctx.orgPassword, 'organizer signs in');
    await press(desk, 'Sign in');
    await press(desk, '+ New Event');
    await type(desk, field('Event name'), name, 'new event form');
    await press(desk, 'Scramble');
    await press(desk, 'Shotgun Start');
    const day = new Date(Date.now() + 2 * 864e5);
    const two = n => String(n).padStart(2, '0');
    const [date, time] = await desk.page.$$('input[type="date"], input[type="time"]');
    // A native picker takes its parts in the browser's own order; set the value
    // the way choosing one does.
    for (const [input, value] of [[date, `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`], [time, '09:00']]) {
      await input.evaluate((el, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);
    }
    await press(desk, 'Create Event');
    await sees(desk, 'Event Setup', 'event created');
    const eventId = new URL(desk.page.url()).pathname.split('/')[2];
    await press(desk, 'Attach Course');
    for (const [label, value] of [['Course Name', 'Journey Links'], ['Address', '1 Fairway'], ['City', 'Austin'], ['State', 'TX'], ['Zip', '78701']]) {
      await type(desk, field(label), value, 'course form');
    }
    await press(desk, 'Attach');
    await sees(desk, 'Journey Links', 'course attached');
    await press(desk, /^Open Registration/);
    await sees(desk, 'Event Status', 'registration opened');
    const { eventCode: code } = await api('GET', `/events/${eventId}`, { token: ctx.token });
    pass('organizer creates an event, adds its course and opens registration', dim(code));

    // ── a golfer signs a team up on the website ──────────────────────────────
    await goto(golfer, `${WEB}/e/${ctx.orgSlug}/${code}`);
    await press(golfer, 'Register a Team');
    await type(golfer, 'input[placeholder="The Eagles"]', 'Journey Team', 'team form');
    await type(golfer, 'input[placeholder="First name *"]', 'Gale', 'team form');
    await type(golfer, 'input[placeholder="Last name *"]', 'Force', 'team form');
    await type(golfer, 'input[placeholder="Email *"]', email, 'team form');
    await type(golfer, 'input[placeholder="Phone *"]', '5125550142', 'team form');
    await press(golfer, 'Register Team');
    await sees(golfer, 'Registered!', 'golfer registers on the website');
    await sees(golfer, 'Invite your teammates', 'captain gets an invite link');
    pass('golfer registers a team on the website', dim('with an invite link for teammates'));

    // ── check-in at the desk ─────────────────────────────────────────────────
    await open(eventId);
    await press(desk, 'Go Active (Day of Event)');
    await sees(desk, 'Open Scoring', 'event goes active');
    await open(`${eventId}/registration`);
    await sees(desk, 'Journey Team', 'the website team is on the desk\'s list');
    await press(desk, 'Check in Gale Force');
    await press(desk, 'Check In Anyway');
    await desk.page.waitForFunction(() => !document.querySelector('[aria-label="Check in Gale Force"]'), { timeout: 20_000 })
      .catch(() => fail('golfer checked in', desk.trace()));
    await open(eventId);
    await press(desk, 'Open Scoring');
    await sees(desk, 'Mark Complete', 'scoring opens');
    pass('organizer goes active, checks the golfer in and opens scoring');

    // ── the golfer joins and scores with no connection ───────────────────────
    // The live scores page keeps connections open, so it never goes idle.
    await board.page.goto(`${WEB}/e/${ctx.orgSlug}/${code}/scores`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await sees(board, 'Journey Team', 'the team is on the public leaderboard');
    await goto(phone, `${SCORER}/join`);
    await press(phone, `Select ${name}`);
    await type(phone, field('Your Email'), email, 'join form');
    await press(phone, 'Join event');
    await type(phone, field('Verification Code'), '999999', 'emailed code');
    await press(phone, 'Verify code and join event');
    await sees(phone, 'Pre-Flight Check', 'pre-flight check after joining');
    await press(phone, 'Start round');
    await sees(phone, 'Gale', 'scorecard opens');
    pass('golfer joins with the emailed code, passes pre-flight and reaches the scorecard');

    await phone.page.setOfflineMode(true);
    // Hole 1: one over par, as one drive, the rest on the way, and two putts.
    const shots = [['drive', 1], ['approach', E2E_PARS[0] - 2], ['putt', 2]];
    for (const [shot, n] of shots) for (let i = 0; i < n; i++) await press(phone, `Increase Gale's ${shot}`);
    await press(phone, 'Complete hole');
    await phone.page.waitForSelector('[aria-label="Edit score for hole 1"]', { timeout: 20_000 })
      .catch(() => fail('hole saved with no connection', phone.trace()));
    const scores = async () => JSON.stringify(await api('GET', `/pub/events/${code}/leaderboard`));
    const row = async () => (JSON.parse(await scores()).standings ?? []).find(s => s.teamName === 'Journey Team');
    if ((await row())?.holesComplete) fail('no connection', `the hole reached the server anyway: ${await scores()}`);
    pass('hole 1 scored and saved with no connection');

    await phone.page.setOfflineMode(false);
    const back = Date.now();
    await board.page.waitForFunction(n => [...document.querySelectorAll('tr')].some(r => r.textContent.includes(n)
        && [...r.querySelectorAll('td')].some(td => td.textContent.trim() === '+1')), { timeout: 90_000, polling: 250 }, 'Journey Team')
      .catch(async () => fail('the hole reaches the leaderboard', `${await scores()}\n${phone.trace()}\n${board.trace()}`));
    const ms = Date.now() - back;
    if (ms > 20_000) fail('the hole goes out when the connection returns', `it took ${Math.round(ms / 1000)} s`);
    pass('back online, the hole reaches the public leaderboard', dim(`${(ms / 1000).toFixed(1)} s · +1`));

    // ── paying at the auction desk ───────────────────────────────────────────
    const lot = await api('POST', `/events/${eventId}/auction/items`, { token: ctx.token, body: {
      title: 'Journey Putter', description: 'Lot', auctionType: 'Live', startingBidCents: 1000, bidIncrementCents: 100 } });
    const [team] = await api('GET', `/events/${eventId}/teams`, { token: ctx.token });
    await api('POST', `/auction/items/${lot.id}/award`, { token: ctx.token, body: { playerId: team.players[0].id, amountCents: 4200 } });
    await open(`${eventId}/checkout`);
    await press(desk, /^Gale Force/);
    await press(desk, 'Record cash');
    await sees(desk, 'Take $42', 'the desk confirms the amount');
    await press(desk, 'Record Cash');
    await sees(desk, 'Paid in full.', 'auction payment taken');
    const cart = await api('GET', `/events/${eventId}/auction/checkout/${team.players[0].id}`, { token: ctx.token });
    if (cart.outstandingCents !== 0 || cart.lines[0].settlementMethod !== 'Cash') fail('auction payment saved', JSON.stringify(cart));
    pass('desk takes an auction payment in cash', dim('$42.00'));

    // ── the wording of the league emails ─────────────────────────────────────
    await desk.page.goto(`${ADMIN}/leagues`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await press(desk, 'League Emails');
    await press(desk, 'Round results');
    const inPreview = text => desk.page.waitForFunction(t => document.querySelector('iframe[title="Email preview"]')?.srcdoc.includes(t),
      { timeout: 20_000 }, text).catch(() => fail('league email preview', `no "${text}"\n${desk.trace()}`));
    await inPreview('Hi Alex');
    await type(desk, 'textarea[aria-label="Message"]', ' Cheers ', 'league email editor');
    await press(desk, 'Add First name');                          // goes in where the typing stopped
    await inPreview('Cheers Alex');
    await press(desk, 'Save');
    await sees(desk, 'Saved.', 'league email saved');
    await desk.page.reload({ waitUntil: 'domcontentloaded' });
    await press(desk, 'Round results');
    await inPreview('Cheers Alex');
    pass('organizer changes a league email and sees it as it arrives');

    // ── turning a phone keeps what is half typed (D26) ───────────────────────
    await type(desk, 'textarea[aria-label="Message"]', 'Half typed ', 'league email editor');
    for (const width of [390, 1280]) {
      await desk.page.setViewport({ width, height: 1000 });
      await desk.page.waitForFunction(w => innerWidth === w, { timeout: 10_000 }, width);
      await new Promise(r => setTimeout(r, 500));                  // time for a wrong frame to rebuild the page
      const text = await desk.page.evaluate(() => document.querySelector('textarea[aria-label="Message"]')?.value ?? '(no message field)');
      if (!text.includes('Half typed ')) fail('a half-filled form survives a change of width', `at ${width}px: ${text.slice(0, 80)}`);
    }
    pass('a half-filled form survives turning a phone', dim('1280 → 390 → 1280 px'));

    // The phone logs the requests it made with no connection, and the 404 its
    // pre-flight network check asks for (an event code nobody has).
    const offline = /status of 404|ERR_INTERNET_DISCONNECTED|hubs\/tournament|negotiat|WebSocket|Connection disconnected|Failed to fetch/i;
    const errors = [...desk.errors, ...golfer.errors, ...board.errors, ...phone.errors.filter(e => !offline.test(e))];
    if (errors.length) fail('main journeys', errors.join('\n'));
    for (const t of [desk, golfer, phone, board]) await t.page.close();
  };
