using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Emails;
using GolfFundraiserPro.Api.Features.League;
using GolfFundraiserPro.Api.Features.Notifications;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.LeagueEngines;

/// <summary>
/// The parts of a league round around the scoring (TG8, TT9): absences and
/// substitutes, head-to-head records, the printed sheets, and the emails sent
/// when pairings lock and when a round closes.
/// </summary>
public class LeagueRoundExtrasTests
{
    static LeagueRoundExtrasTests() =>
        QuestPDF.Settings.License = QuestPDF.Infrastructure.LicenseType.Community;

    private sealed class Season
    {
        public required ApplicationDbContext Db;
        public required LeagueService Svc;
        public FakeSendGrid Wire = new();
        public Guid Org = Guid.NewGuid(), League = Guid.NewGuid(), Id = Guid.NewGuid();

        public Guid Member(string first, string last = "Golfer", double hcp = 10, Guid? flight = null)
        {
            var m = new LeagueMember
            {
                Id = Guid.NewGuid(), SeasonId = Id, FirstName = first, LastName = last, FlightId = flight,
                Email = $"{first}.{last}@example.com".ToLowerInvariant(), HandicapIndex = hcp, Status = MemberStatus.Active,
            };
            Db.LeagueMembers.Add(m);
            Db.SaveChanges();
            return m.Id;
        }

        public Guid Round(RoundStatus status = RoundStatus.Scheduled, int day = 1)
        {
            var r = new LeagueRound { Id = Guid.NewGuid(), SeasonId = Id, RoundDate = new DateOnly(2027, 5, day), Status = status };
            Db.LeagueRounds.Add(r);
            Db.SaveChanges();
            return r.Id;
        }

        /// <summary>A closed round with one group; each golfer's net score by hole, 0 = not played.</summary>
        public Guid Played(int day, params (Guid Member, int[] Net)[] cards)
        {
            var round = Round(RoundStatus.Closed, day);
            Db.LeaguePairings.Add(new LeaguePairing { Id = Guid.NewGuid(), RoundId = round, GroupNumber = 1,
                MemberIdsJson = System.Text.Json.JsonSerializer.Serialize(cards.Select(c => c.Member)) });
            foreach (var (member, net) in cards)
                for (var i = 0; i < net.Length; i++)
                    if (net[i] > 0)
                        Db.LeagueScores.Add(new LeagueScore { Id = Guid.NewGuid(), RoundId = round, MemberId = member,
                            HoleNumber = (short)(i + 1), GrossScore = (short)net[i], NetScore = (short)net[i] });
            Db.SaveChanges();
            return round;
        }

        public Task<RoundAbsenceResponse> Absent(Guid round, Guid member) =>
            Svc.ReportAbsenceAsync(Org, League, Id, round, new ReportAbsenceRequest { MemberId = member }, default);

        public Task<LeagueMemberResponse> Sub(Guid round, Guid absent, string name = "Sam", double hcp = 12) =>
            Svc.AddSubstituteAsync(Org, League, Id, round, new AddSubstituteRequest
            {
                AbsentMemberId = absent, FirstName = name, LastName = "Sub",
                Email = $"{name}.sub@example.com".ToLowerInvariant(), HandicapIndex = hcp,
            }, default);

        public Task<List<PairingGroupResponse>> Pair(Guid round, int size = 2) =>
            Svc.GeneratePairingsAsync(Org, League, Id, round, size, default);

        public void Template(EmailTriggerType trigger, string subject, string body, bool active = true)
        {
            Db.EmailTemplates.Add(new EmailTemplate { Id = Guid.NewGuid(), OrgId = Org, TriggerType = trigger, Subject = subject, Message = body, IsActive = active });
            Db.SaveChanges();
        }

        public async Task<IReadOnlyList<FakeSendGrid.Mail>> Mails(int count)
        {
            // Sent after the request has ended, on another thread.
            for (var i = 0; i < 100 && Wire.Mails.Count < count; i++) await Task.Delay(50);
            return Wire.Mails.OrderBy(m => m.To, StringComparer.Ordinal).ToList();
        }
    }

    private static Season Build(LeagueFormat format = LeagueFormat.Stableford)
    {
        var name = Guid.NewGuid().ToString();
        var db = InMemoryDbFactory.Create(name);
        var wire = new FakeSendGrid();
        var services = new ServiceCollection()
            .AddScoped(_ => InMemoryDbFactory.Create(name))
            .AddScoped<EmailService>(sp => wire.Service(sp.GetRequiredService<ApplicationDbContext>()))
            .AddScoped(_ => new PushNotificationService(new NoPhones(), NullLogger<PushNotificationService>.Instance))
            .BuildServiceProvider();
        var s = new Season
        {
            Db = db, Wire = wire,
            Svc = new LeagueService(db, new HandicapEngine(db, NullLogger<HandicapEngine>.Instance), new StandingsCalculator(db),
                new SkinsCalculator(db), new PairingEngine(db), services.GetRequiredService<IServiceScopeFactory>(),
                NullLogger<LeagueService>.Instance),
        };
        db.Organizations.Add(new Organization { Id = s.Org, Name = "Club", Slug = "club" });
        db.Leagues.Add(new GolfFundraiserPro.Api.Domain.Entities.League { Id = s.League, OrgId = s.Org, Name = "L", Format = format, HandicapCap = 36 });
        db.Seasons.Add(new GolfFundraiserPro.Api.Domain.Entities.Season { Id = s.Id, LeagueId = s.League, Name = "Spring" });
        db.SaveChanges();
        return s;
    }

    private sealed class NoPhones : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => throw new InvalidOperationException("No golfer here has a phone.");
    }

    // ── absences and substitutes ──────────────────────────────────────────────

    [Fact]
    public async Task A_substitute_is_paired_in_the_absent_members_place_that_round_only()
    {
        var s = Build();
        var a = new Flight { Id = Guid.NewGuid(), SeasonId = s.Id, Name = "A" };
        var b = new Flight { Id = Guid.NewGuid(), SeasonId = s.Id, Name = "B" };
        s.Db.Flights.AddRange(a, b);
        var (ann, abe) = (s.Member("Ann", hcp: 4, flight: a.Id), s.Member("Abe", hcp: 6, flight: a.Id));
        var (bea, bob) = (s.Member("Bea", hcp: 20, flight: b.Id), s.Member("Bob", hcp: 22, flight: b.Id));
        var (round, next) = (s.Round(day: 1), s.Round(day: 8));

        await s.Absent(round, abe);
        Assert.Equal([ann, bea, bob], (await s.Pair(round)).SelectMany(g => g.MemberIds));

        var sub = await s.Sub(round, abe, hcp: 30);                   // a higher handicap than all of flight B
        Assert.Equal("Sub", sub.Status);
        Assert.Equal([[ann, sub.Id], [bea, bob]], (await s.Pair(round)).Select(g => g.MemberIds));
        Assert.Equal([[ann, abe], [bea, bob]], (await s.Pair(next)).Select(g => g.MemberIds));

        var absence = Assert.Single(await s.Svc.GetRoundAbsencesAsync(s.Org, s.League, s.Id, round, default));
        Assert.Equal((abe, "Abe Golfer", sub.Id, "Sam Sub"),
            (absence.MemberId, absence.MemberName, absence.SubMemberId, absence.SubMemberName));
    }

    [Fact]
    public async Task A_substitute_needs_an_absence_and_one_absence_takes_one_substitute()
    {
        var s = Build();
        var (ann, round) = (s.Member("Ann"), s.Round());
        await Assert.ThrowsAsync<NotFoundException>(() => s.Sub(round, ann));

        await s.Absent(round, ann);
        var first = await s.Sub(round, ann);
        // A second press used to leave the first as a stray member nobody plays for.
        await Assert.ThrowsAsync<ValidationException>(() => s.Sub(round, ann, "Sid"));
        Assert.Equal(first.Id, Assert.Single(s.Db.LeagueMembers, m => m.Status == MemberStatus.Sub).Id);
        Assert.Equal(first.Id, Assert.Single(s.Db.RoundAbsences).SubMemberId);
    }

    [Fact]
    public async Task An_absence_is_for_a_member_of_this_season_and_an_owned_round()
    {
        var (s, other) = (Build(), Build());
        var (ann, round) = (s.Member("Ann"), s.Round());
        await Assert.ThrowsAsync<NotFoundException>(() => s.Absent(round, Guid.NewGuid()));
        s.Org = other.Org;
        await Assert.ThrowsAsync<NotFoundException>(() => s.Absent(round, ann));
        await Assert.ThrowsAsync<NotFoundException>(() => s.Sub(round, ann));
        await Assert.ThrowsAsync<NotFoundException>(() => s.Svc.GetRoundAbsencesAsync(s.Org, s.League, s.Id, round, default));
        Assert.Empty(s.Db.RoundAbsences);
    }

    // ── head-to-head ──────────────────────────────────────────────────────────

    [Fact]
    public async Task Head_to_head_counts_closed_rounds_played_in_the_same_group()
    {
        var s = Build();
        var (ann, abe, bea) = (s.Member("Ann"), s.Member("Abe"), s.Member("Bea"));
        s.Played(1, (ann, [4, 4, 4]), (abe, [5, 4, 4]), (bea, [3, 4, 4]));
        s.Played(8, (ann, [4, 4, 4]), (abe, [4, 5, 3]));
        s.Played(15, (ann, [3, 3, 3]), (abe, [4, 4, 4]));
        s.Db.LeagueRounds.Find(s.Played(22, (ann, [9, 9, 9]), (abe, [1, 1, 1])))!.Status = RoundStatus.Scoring;
        s.Db.SaveChanges();

        var rows = await s.Svc.GetHeadToHeadAsync(s.Id, ann, default);

        Assert.Equal([("Abe Golfer", 2, 0, 1), ("Bea Golfer", 0, 1, 0)],
            rows.Select(r => (r.OpponentName, r.Wins, r.Losses, r.Ties)));
        Assert.Equal((0, 2, 1), (await s.Svc.GetHeadToHeadAsync(s.Id, abe, default))
            .Where(r => r.OpponentId == ann).Select(r => (r.Wins, r.Losses, r.Ties)).Single());
        Assert.Empty(await s.Svc.GetHeadToHeadAsync(s.Id, Guid.NewGuid(), default));
    }

    [Fact]
    public async Task Leaving_after_two_holes_does_not_win_the_round()
    {
        var s = Build();
        var (ann, abe, bea) = (s.Member("Ann"), s.Member("Abe"), s.Member("Bea"));
        s.Played(1, (ann, [4, 4, 4, 4]), (abe, [5, 5, 0, 0]), (bea, [0, 0, 0, 0]));

        var row = Assert.Single(await s.Svc.GetHeadToHeadAsync(s.Id, ann, default));   // Bea has no card
        Assert.Equal((abe, 1, 0), (row.OpponentId, row.Wins, row.Losses));
    }

    [Fact]
    public async Task In_match_play_the_record_is_by_holes_won_like_the_standings()
    {
        var s = Build(LeagueFormat.Match);
        var (ann, abe) = (s.Member("Ann"), s.Member("Abe"));
        s.Played(1, (ann, [3, 3, 9]), (abe, [4, 4, 4]));              // two holes to one, but more strokes
        await new StandingsCalculator(s.Db).RecalculateAsync(s.Id, default);

        var row = Assert.Single(await s.Svc.GetHeadToHeadAsync(s.Id, ann, default));
        var table = s.Db.Standings.Single(x => x.MemberId == ann);
        Assert.Equal((1, 0, 0), (row.Wins, row.Losses, row.Ties));
        Assert.Equal((1, 0, 0), (table.MatchWins, table.MatchLosses, table.MatchHalves));
    }

    [Fact]
    public async Task A_match_against_a_substitute_counts_for_nobody()
    {
        var s = Build(LeagueFormat.Match);
        var (ann, abe, bea) = (s.Member("Ann"), s.Member("Abe"), s.Member("Bea"));
        var round = s.Round();
        await s.Absent(round, abe);
        var sub = (await s.Sub(round, abe)).Id;
        s.Played(8, (ann, [3, 3, 3]), (sub, [4, 4, 4]), (bea, [5, 5, 5]));
        await new StandingsCalculator(s.Db).RecalculateAsync(s.Id, default);

        Assert.Equal([bea], (await s.Svc.GetHeadToHeadAsync(s.Id, ann, default)).Select(r => r.OpponentId));
        Assert.Equal(1, s.Db.Standings.Single(x => x.MemberId == ann).MatchWins);
        Assert.DoesNotContain(s.Db.Standings, x => x.MemberId == sub);
    }

    // ── printed sheets ────────────────────────────────────────────────────────

    private static int Pages(byte[] pdf)
    {
        Assert.Equal("%PDF-", Encoding.ASCII.GetString(pdf, 0, 5));
        return Regex.Count(Encoding.Latin1.GetString(pdf), @"/Type\s*/Page\b(?!s)");
    }

    [Fact]
    public async Task The_tee_sheet_prints_when_empty_when_long_and_with_the_longest_names()
    {
        var s = Build();
        var round = s.Round();
        Task<byte[]> Sheet() => s.Svc.GetPairingsPdfBytesAsync(s.Org, s.League, s.Id, round, default);
        Assert.Equal(1, Pages(await Sheet()));

        var ids = Enumerable.Range(0, 72).Select(i => s.Member(i == 0 ? new string('W', 100) : $"P{i}", new string('M', i == 0 ? 100 : 5))).ToList();
        ids.Add(Guid.NewGuid());                                       // a member deleted since
        s.Db.LeaguePairings.AddRange(ids.Chunk(4).Select((g, i) => new LeaguePairing
        {
            Id = Guid.NewGuid(), RoundId = round, GroupNumber = (short)(i + 1), StartingHole = i % 2 == 0 ? (short)1 : null,
            TeeTime = i % 2 == 0 ? new TimeOnly(13, 5) : null, MemberIdsJson = System.Text.Json.JsonSerializer.Serialize(g),
        }));
        s.Db.SaveChanges();
        Assert.InRange(Pages(await Sheet()), 2, 4);

        s.Org = Guid.NewGuid();
        await Assert.ThrowsAsync<NotFoundException>(Sheet);
    }

    [Theory]
    [InlineData(LeagueFormat.Stableford)]
    [InlineData(LeagueFormat.Stroke)]
    public async Task The_standings_print_when_empty_when_long_and_with_wide_numbers(LeagueFormat format)
    {
        var s = Build(format);
        Task<byte[]> Sheet() => s.Svc.GetStandingsPdfBytesAsync(s.Org, s.League, s.Id, default);
        Assert.Equal(1, Pages(await Sheet()));

        for (var i = 1; i <= 120; i++)
            s.Db.Standings.Add(new Standing { Id = Guid.NewGuid(), SeasonId = s.Id, Rank = (short)i, RoundsPlayed = 100,
                MemberId = s.Member(i == 1 ? new string('W', 100) : $"P{i}", hcp: -10.5), TotalPoints = -123456, NetStrokes = 123456 });
        s.Db.SaveChanges();
        Assert.InRange(Pages(await Sheet()), 3, 6);

        s.Org = Guid.NewGuid();
        await Assert.ThrowsAsync<NotFoundException>(Sheet);
    }

    // ── emails ────────────────────────────────────────────────────────────────

    [Fact]
    public async Task Locked_pairings_email_each_golfer_their_group_from_the_pairings_template()
    {
        var s = Build();
        s.Template(EmailTriggerType.RoundResult, "Your score", "Gross {{GROSS_SCORE}}");
        s.Template(EmailTriggerType.PairingsReady, "Round {{ROUND_NUMBER}}", "{{TEE_TIME}} {{STARTING_HOLE}} with {{GROUP_MATES}}");
        s.Round(RoundStatus.Closed, 1);
        var round = s.Round(day: 8);
        var (one, two, solo) = (s.Member("Chris", "Ames"), s.Member("Chris", "Birch"), s.Member("Dee"));

        await s.Svc.SavePairingsAsync(s.Org, s.League, s.Id, round, new SavePairingsRequest
        {
            Lock = true,
            Groups = [new() { MemberIds = [one, two], TeeTime = new TimeOnly(13, 5), StartingHole = 10 }, new() { MemberIds = [solo] }],
        }, default);

        Assert.Equal(
            [("chris.ames@example.com", "Round 2", "1:05 PM Hole 10 with Chris"),
             ("chris.birch@example.com", "Round 2", "1:05 PM Hole 10 with Chris"),
             ("dee.golfer@example.com", "Round 2", "TBD TBD with no one else yet")],
            (await s.Mails(3)).Select(m => (m.To, m.Subject, m.Text!)));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_league_that_wrote_no_templates_gets_the_built_in_wording_unless_it_is_switched_off(bool resultsOff)
    {
        var s = Build();
        if (resultsOff) s.Template(EmailTriggerType.RoundResult, "x", "x", active: false);
        var round = s.Round();
        var ann = s.Member("Ann", hcp: 0);

        await s.Svc.SavePairingsAsync(s.Org, s.League, s.Id, round, new SavePairingsRequest { Lock = true, Groups = [new() { MemberIds = [ann] }] }, default);
        Assert.Equal("Round 1 pairings: L", Assert.Single(await s.Mails(1)).Subject);

        await s.Svc.OpenScoringAsync(s.Org, s.League, s.Id, round, default);
        for (short h = 1; h <= 18; h++)
            await s.Svc.SubmitScoreAsync(s.Org, s.League, s.Id, round, new SubmitLeagueScoreRequest { MemberId = ann, HoleNumber = h, GrossScore = 5 }, default);
        await s.Svc.CloseRoundAsync(s.Org, s.League, s.Id, round, 0, default);

        // Results go out before handicaps, so once the handicap email is here so is any result.
        var subjects = (await s.Mails(resultsOff ? 2 : 3)).Select(m => m.Subject).ToList();
        Assert.Contains(subjects, x => x.StartsWith("Your L handicap is now "));
        Assert.Equal(!resultsOff, subjects.Contains("Your L round on May 1, 2027"));
        Assert.DoesNotContain("{{", string.Concat(s.Wire.Mails.Select(m => m.Subject + m.Html)));
    }

    [Fact]
    public async Task One_address_SendGrid_refuses_does_not_cost_the_others_their_results()
    {
        var s = Build();
        s.Template(EmailTriggerType.RoundResult, "{{ROUND_DATE}}", "{{GROSS_SCORE}}/{{NET_SCORE}}/{{STABLEFORD}}");
        s.Template(EmailTriggerType.HandicapUpdate, "Handicap", "{{OLD_HANDICAP}} to {{NEW_HANDICAP}}");
        var round = s.Round(RoundStatus.Scoring);
        var golfers = new[] { s.Member("Ann", hcp: 0), s.Member("Abe", hcp: 0), s.Member("Bea", hcp: 0) };
        foreach (var g in golfers)
            for (short h = 1; h <= 18; h++)
                await s.Svc.SubmitScoreAsync(s.Org, s.League, s.Id, round, new SubmitLeagueScoreRequest { MemberId = g, HoleNumber = h, GrossScore = 5 }, default);
        s.Wire.Refuses.Add("ann.golfer@example.com");

        await s.Svc.CloseRoundAsync(s.Org, s.League, s.Id, round, 0, default);

        var mails = await s.Mails(4);
        Assert.Equal(["abe.golfer@example.com", "abe.golfer@example.com", "bea.golfer@example.com", "bea.golfer@example.com"], mails.Select(m => m.To));
        Assert.Equal(2, mails.Count(m => (m.Subject, m.Text) == ("May 1, 2027", "90/90/18")));
        Assert.Equal(2, mails.Count(m => m.Subject == "Handicap" && m.Text!.StartsWith("0.0 to ")));
    }
}
