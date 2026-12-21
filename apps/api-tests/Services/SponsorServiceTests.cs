using Xunit;
using Microsoft.Extensions.Logging.Abstractions;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Sponsors;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.Services;

/// <summary>
/// Tests for SponsorService: event-ownership enforcement, sponsor CRUD + placement
/// round-trip, hole-challenge create/upsert-by-hole, challenge results, and donations.
/// </summary>
public class SponsorServiceTests
{
    /// <summary>Captures SponsorsChanged broadcasts so tests can assert the version bump fired.</summary>
    private sealed class CapturingRealTimeService : NullRealTimeService
    {
        public int Count { get; private set; }
        public int LastVersion { get; private set; }
        public override Task SendSponsorsChangedAsync(string eventCode, int version, CancellationToken ct = default)
        {
            Count++;
            LastVersion = version;
            return Task.CompletedTask;
        }
    }

    private sealed class Ctx
    {
        public ApplicationDbContext Db = null!;
        public SponsorService Svc = null!;
        public CapturingRealTimeService RealTime = null!;
        public Guid OrgId;
        public Guid EventId;
    }

    private static Ctx Build()
    {
        var db = InMemoryDbFactory.Create();
        var orgId = Guid.NewGuid();
        var eventId = Guid.NewGuid();
        db.Organizations.Add(new Organization { Id = orgId, Name = "Acme", Slug = "acme" });
        db.Events.Add(new Event
        {
            Id = eventId, OrgId = orgId, Name = "Gala", EventCode = "GALA0001",
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun,
            Holes = 18, Status = EventStatus.Registration, ConfigJson = "{}",
        });
        db.SaveChanges();
        var realTime = new CapturingRealTimeService();
        return new Ctx { Db = db, Svc = new SponsorService(db, new FakeFileStorage(), NullLogger<SponsorService>.Instance, realTime), RealTime = realTime, OrgId = orgId, EventId = eventId };
    }

    // ── Ownership ─────────────────────────────────────────────────────────────────

    [Fact]
    public async Task Create_for_event_owned_by_another_org_throws_NotFound()
    {
        var c = Build();
        await Assert.ThrowsAsync<NotFoundException>(() =>
            c.Svc.CreateSponsorAsync(Guid.NewGuid(), c.EventId, new CreateSponsorRequest { Name = "X", Tier = SponsorTier.Gold }));
    }

    // ── Sponsor CRUD ────────────────────────────────────────────────────────────

    [Fact]
    public async Task Create_then_get_round_trips_placements()
    {
        var c = Build();
        var created = await c.Svc.CreateSponsorAsync(c.OrgId, c.EventId, new CreateSponsorRequest
        {
            Name = "Big Co", Tier = SponsorTier.Title,
            Placements = new SponsorPlacementsDto { Leaderboard = true, HoleNumbers = new() { 7, 14 } },
        });

        Assert.Equal("Title", created.Tier);
        var all = await c.Svc.GetAllSponsorsAsync(c.OrgId, c.EventId);
        var fetched = Assert.Single(all);
        Assert.Equal("Big Co", fetched.Name);
        Assert.Equal(new[] { 7, 14 }, fetched.Placements.HoleNumbers!.ToArray());
        Assert.True(fetched.Placements.Leaderboard);
    }

    [Fact]
    public async Task Sponsor_mutations_bump_version_and_broadcast()
    {
        var c = Build();

        var created = await c.Svc.CreateSponsorAsync(c.OrgId, c.EventId,
            new CreateSponsorRequest { Name = "Big Co", Tier = SponsorTier.Title });

        // Create bumps 0 → 1 and broadcasts the new version.
        Assert.Equal(1, c.Db.Events.Single(e => e.Id == c.EventId).SponsorsVersion);
        Assert.Equal(1, c.RealTime.Count);
        Assert.Equal(1, c.RealTime.LastVersion);

        await c.Svc.UpdateSponsorAsync(c.OrgId, c.EventId, created.Id,
            new UpdateSponsorRequest { Name = "Renamed" });
        await c.Svc.DeleteSponsorAsync(c.OrgId, c.EventId, created.Id);

        // Update and delete each bump + broadcast again.
        Assert.Equal(3, c.Db.Events.Single(e => e.Id == c.EventId).SponsorsVersion);
        Assert.Equal(3, c.RealTime.Count);
        Assert.Equal(3, c.RealTime.LastVersion);
    }

    [Fact]
    public async Task GetAll_orders_by_tier_then_name()
    {
        var c = Build();
        await c.Svc.CreateSponsorAsync(c.OrgId, c.EventId, new CreateSponsorRequest { Name = "Zeta", Tier = SponsorTier.Title });
        await c.Svc.CreateSponsorAsync(c.OrgId, c.EventId, new CreateSponsorRequest { Name = "Alpha", Tier = SponsorTier.Bronze });
        await c.Svc.CreateSponsorAsync(c.OrgId, c.EventId, new CreateSponsorRequest { Name = "Beta", Tier = SponsorTier.Title });

        var all = await c.Svc.GetAllSponsorsAsync(c.OrgId, c.EventId);
        // Title(0) before Bronze(4); within Title, Beta before Zeta.
        Assert.Equal(new[] { "Beta", "Zeta", "Alpha" }, all.Select(s => s.Name).ToArray());
    }

    [Fact]
    public async Task Update_changes_only_provided_fields()
    {
        var c = Build();
        var created = await c.Svc.CreateSponsorAsync(c.OrgId, c.EventId, new CreateSponsorRequest { Name = "Orig", Tier = SponsorTier.Silver, Tagline = "keep" });

        var updated = await c.Svc.UpdateSponsorAsync(c.OrgId, c.EventId, created.Id, new UpdateSponsorRequest { Name = "Renamed" });

        Assert.Equal("Renamed", updated.Name);
        Assert.Equal("keep", updated.Tagline); // untouched
    }

    [Fact]
    public async Task Delete_removes_the_sponsor()
    {
        var c = Build();
        var created = await c.Svc.CreateSponsorAsync(c.OrgId, c.EventId, new CreateSponsorRequest { Name = "Gone", Tier = SponsorTier.Bronze });
        await c.Svc.DeleteSponsorAsync(c.OrgId, c.EventId, created.Id);
        Assert.Empty(await c.Svc.GetAllSponsorsAsync(c.OrgId, c.EventId));
    }

    [Fact]
    public async Task Update_unknown_sponsor_throws_NotFound()
    {
        var c = Build();
        await Assert.ThrowsAsync<NotFoundException>(() =>
            c.Svc.UpdateSponsorAsync(c.OrgId, c.EventId, Guid.NewGuid(), new UpdateSponsorRequest { Name = "x" }));
    }

    // ── Challenges ────────────────────────────────────────────────────────────────

    [Fact]
    public async Task CreateChallenge_with_unknown_sponsor_throws_NotFound()
    {
        var c = Build();
        await Assert.ThrowsAsync<NotFoundException>(() =>
            c.Svc.CreateChallengeAsync(c.OrgId, c.EventId, new CreateChallengeRequest
            {
                ChallengeType = ChallengeType.ClosestToPin, Description = "CTP", HoleNumber = 3,
                SponsorId = Guid.NewGuid(),
            }));
    }

    [Fact]
    public async Task CreateChallenge_succeeds()
    {
        var c = Build();
        var res = await c.Svc.CreateChallengeAsync(c.OrgId, c.EventId, new CreateChallengeRequest
        {
            ChallengeType = ChallengeType.LongestDrive, Description = "LD", HoleNumber = 5,
        });
        Assert.Equal("LongestDrive", res.ChallengeType);
        Assert.Equal((short)5, res.HoleNumber);
    }

    [Fact]
    public async Task Challenge_mutations_bump_version_and_broadcast()
    {
        // A phone already in the event only learns of a challenge change through
        // the SponsorsVersion signal; before this, every challenge edit was silent
        // and the golfer kept the old type/text until they rejoined.
        var c = Build();
        int Version() => c.Db.Events.Single(e => e.Id == c.EventId).SponsorsVersion;

        var created = await c.Svc.CreateChallengeAsync(c.OrgId, c.EventId, new CreateChallengeRequest
        {
            ChallengeType = ChallengeType.LongestDrive, Description = "LD", HoleNumber = 5,
        });
        Assert.Equal(1, Version());

        await c.Svc.UpdateChallengeAsync(c.OrgId, c.EventId, created.Id,
            new UpdateChallengeRequest { Description = "Longest drive in the fairway" });
        Assert.Equal(2, Version());

        await c.Svc.DeleteChallengeAsync(c.OrgId, c.EventId, created.Id);
        Assert.Equal(3, Version());

        // Upsert-by-hole: the insert path and the update path both bump.
        await c.Svc.UpsertChallengeByHoleAsync(c.OrgId, c.EventId, 7,
            new UpsertChallengeByHoleRequest { Description = "CTP" });
        await c.Svc.UpsertChallengeByHoleAsync(c.OrgId, c.EventId, 7,
            new UpsertChallengeByHoleRequest { Description = "Putting", ChallengeType = ChallengeType.Putting });
        Assert.Equal(5, Version());

        await c.Svc.DeleteChallengeByHoleAsync(c.OrgId, c.EventId, 7);
        Assert.Equal(6, Version());

        Assert.Equal(6, c.RealTime.Count);
        Assert.Equal(6, c.RealTime.LastVersion);
    }

    [Fact]
    public async Task Challenge_winner_changes_do_not_bump_version()
    {
        // The public challenge payload carries no winners (AW1 announces them via
        // /awards once Completed), so a winner change would only send every phone
        // a refetch that returns the same list.
        var c = Build();
        var (challengeId, teamA, _, _, _) = await SeedWinnerAsync(c);
        var before = c.RealTime.Count;

        await c.Svc.SetWinnerAsync(c.OrgId, c.EventId, challengeId,
            new SetChallengeWinnerRequest { TeamId = teamA });
        await c.Svc.ClearWinnerAsync(c.OrgId, c.EventId, challengeId);

        Assert.Equal(before, c.RealTime.Count);
    }

    /// <summary>Serves one fixed body for any request, recording the URLs asked for.</summary>
    private sealed class StubHttpFactory(string body, string contentType) : IHttpClientFactory
    {
        public List<string> Requested { get; } = [];
        public HttpClient CreateClient(string name) => new(new Handler(this));
        private sealed class Handler(StubHttpFactory owner) : HttpMessageHandler
        {
            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
            {
                owner.Requested.Add(req.RequestUri!.ToString());
                var content = new StringContent(owner.body);
                content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue(owner.contentType);
                return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.OK) { Content = content });
            }
        }
        private readonly string body = body;
        private readonly string contentType = contentType;
    }

    [Fact]
    public async Task UpsertChallengeByHole_converts_a_typed_external_logo_to_a_stored_png()
    {
        // The typed logo now reaches the phone (public challenges endpoint), and
        // React Native cannot draw SVG — so it is pulled in and converted, like a
        // pasted sponsor logo.
        var c = Build();
        var http    = new StubHttpFactory(
            "<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><rect width='10' height='10' fill='red'/></svg>",
            "image/svg+xml");
        var storage = new FakeFileStorage();
        var svc = new SponsorService(c.Db, storage, NullLogger<SponsorService>.Instance, c.RealTime,
            new GolfFundraiserPro.Api.Common.Images.RemoteLogoFetcher(
                http, storage, NullLogger<GolfFundraiserPro.Api.Common.Images.RemoteLogoFetcher>.Instance));

        var saved = await svc.UpsertChallengeByHoleAsync(c.OrgId, c.EventId, 4,
            new UpsertChallengeByHoleRequest
            {
                Description = "CTP", SponsorName = "Typed Co", SponsorLogoUrl = "https://logos.example.com/typed.svg",
            });

        Assert.Equal(["https://logos.example.com/typed.svg"], http.Requested);
        Assert.StartsWith("/uploads/sponsor-logos/challenge-", saved.SponsorLogoUrl);
        Assert.EndsWith(".png", saved.SponsorLogoUrl);

        // Saving again with our own URL does not fetch anything.
        await svc.UpsertChallengeByHoleAsync(c.OrgId, c.EventId, 4,
            new UpsertChallengeByHoleRequest { Description = "CTP", SponsorLogoUrl = saved.SponsorLogoUrl });
        Assert.Single(http.Requested);
    }

    [Fact]
    public async Task UpsertChallengeByHole_is_idempotent_per_hole()
    {
        var c = Build();
        await c.Svc.UpsertChallengeByHoleAsync(c.OrgId, c.EventId, 7,
            new UpsertChallengeByHoleRequest { Description = "First" });
        var second = await c.Svc.UpsertChallengeByHoleAsync(c.OrgId, c.EventId, 7,
            new UpsertChallengeByHoleRequest { Description = "Updated" });

        Assert.Equal("Updated", second.Description);
        var all = await c.Svc.GetAllChallengesAsync(c.OrgId, c.EventId);
        Assert.Single(all); // updated, not duplicated
    }

    [Fact]
    public async Task UpsertChallengeByHole_saves_the_picked_type()
    {
        // The admin form's type used to be dropped: every challenge became
        // ClosestToPin, so a Longest Drive showed as Closest to the Pin.
        var c = Build();
        var created = await c.Svc.UpsertChallengeByHoleAsync(c.OrgId, c.EventId, 3,
            new UpsertChallengeByHoleRequest { Description = "Longest Drive", ChallengeType = ChallengeType.LongestDrive });
        Assert.Equal("LongestDrive", created.ChallengeType);

        var changed = await c.Svc.UpsertChallengeByHoleAsync(c.OrgId, c.EventId, 3,
            new UpsertChallengeByHoleRequest { Description = "Straightest drive", ChallengeType = ChallengeType.StraightestDrive });
        Assert.Equal("StraightestDrive", changed.ChallengeType);
    }

    [Fact]
    public async Task UpsertChallengeByHole_without_a_type_defaults_new_and_keeps_existing()
    {
        var c = Build();
        var created = await c.Svc.UpsertChallengeByHoleAsync(c.OrgId, c.EventId, 4,
            new UpsertChallengeByHoleRequest { Description = "CTP" });
        Assert.Equal("ClosestToPin", created.ChallengeType);

        await c.Svc.UpsertChallengeByHoleAsync(c.OrgId, c.EventId, 5,
            new UpsertChallengeByHoleRequest { Description = "Putting", ChallengeType = ChallengeType.Putting });
        var kept = await c.Svc.UpsertChallengeByHoleAsync(c.OrgId, c.EventId, 5,
            new UpsertChallengeByHoleRequest { Description = "Putting contest" });
        Assert.Equal("Putting", kept.ChallengeType);
        Assert.Equal("Putting contest", kept.Description);
    }

    [Fact]
    public async Task RecordResult_for_team_not_in_event_throws_NotFound()
    {
        var c = Build();
        var challenge = await c.Svc.CreateChallengeAsync(c.OrgId, c.EventId, new CreateChallengeRequest
        {
            ChallengeType = ChallengeType.ClosestToPin, Description = "CTP", HoleNumber = 3,
        });
        await Assert.ThrowsAsync<NotFoundException>(() =>
            c.Svc.RecordResultAsync(c.OrgId, c.EventId, challenge.Id,
                new RecordChallengeResultRequest { TeamId = Guid.NewGuid(), ResultValue = 12.5f }));
    }

    // ── Challenge winners ────────────────────────────────────────────────────────

    private static async Task<(Guid ChallengeId, Guid TeamA, Guid AnnOnA, Guid TeamB, Guid BobOnB)> SeedWinnerAsync(Ctx c)
    {
        var challenge = await c.Svc.CreateChallengeAsync(c.OrgId, c.EventId, new CreateChallengeRequest
        {
            ChallengeType = ChallengeType.ClosestToPin, Description = "CTP", HoleNumber = 3,
        });
        Guid teamA = Guid.NewGuid(), teamB = Guid.NewGuid(), ann = Guid.NewGuid(), bob = Guid.NewGuid();
        c.Db.Teams.Add(new Team { Id = teamA, EventId = c.EventId, Name = "Aces", MaxPlayers = 4 });
        c.Db.Teams.Add(new Team { Id = teamB, EventId = c.EventId, Name = "Birdies", MaxPlayers = 4 });
        c.Db.Players.Add(new Player { Id = ann, EventId = c.EventId, TeamId = teamA, FirstName = "Ann", LastName = "Lee", Email = "ann@example.com" });
        c.Db.Players.Add(new Player { Id = bob, EventId = c.EventId, TeamId = teamB, FirstName = "Bob", LastName = "Ray", Email = "bob@example.com" });
        c.Db.SaveChanges();
        return (challenge.Id, teamA, ann, teamB, bob);
    }

    [Fact]
    public async Task SetWinner_records_and_lists_the_winner_with_player_name()
    {
        var c = Build();
        var s = await SeedWinnerAsync(c);

        var res = await c.Svc.SetWinnerAsync(c.OrgId, c.EventId, s.ChallengeId, new SetChallengeWinnerRequest
        {
            TeamId = s.TeamA, PlayerId = s.AnnOnA, ResultValue = 4.5f, ResultNotes = "  4 ft 6 in  ",
        });

        Assert.NotNull(res.Winner);
        Assert.Equal("Ann Lee", res.Winner!.PlayerName);
        Assert.Equal("Aces", res.Winner.TeamName);
        Assert.Equal("4 ft 6 in", res.Winner.ResultNotes);
        Assert.True(res.Winner.IsWinner);

        var listed = (await c.Svc.GetAllChallengesAsync(c.OrgId, c.EventId)).Single();
        Assert.Equal("Ann Lee", listed.Winner!.PlayerName);
    }

    [Fact]
    public async Task SetWinner_again_replaces_the_winner_and_keeps_other_results()
    {
        var c = Build();
        var s = await SeedWinnerAsync(c);
        await c.Svc.RecordResultAsync(c.OrgId, c.EventId, s.ChallengeId,
            new RecordChallengeResultRequest { TeamId = s.TeamB, ResultValue = 9f });

        await c.Svc.SetWinnerAsync(c.OrgId, c.EventId, s.ChallengeId,
            new SetChallengeWinnerRequest { TeamId = s.TeamA, PlayerId = s.AnnOnA });
        var res = await c.Svc.SetWinnerAsync(c.OrgId, c.EventId, s.ChallengeId,
            new SetChallengeWinnerRequest { TeamId = s.TeamB, PlayerId = s.BobOnB });

        Assert.Equal(s.BobOnB, res.Winner!.PlayerId);
        Assert.Equal(1, c.Db.ChallengeResults.Count(r => r.ChallengeId == s.ChallengeId && r.IsWinner));
        Assert.Equal(2, res.Results.Count); // the plain entry + the one winner row
    }

    [Fact]
    public async Task SetWinner_rejects_a_golfer_not_on_the_team()
    {
        var c = Build();
        var s = await SeedWinnerAsync(c);

        await Assert.ThrowsAsync<ValidationException>(() =>
            c.Svc.SetWinnerAsync(c.OrgId, c.EventId, s.ChallengeId,
                new SetChallengeWinnerRequest { TeamId = s.TeamA, PlayerId = s.BobOnB }));
        await Assert.ThrowsAsync<ValidationException>(() =>
            c.Svc.RecordResultAsync(c.OrgId, c.EventId, s.ChallengeId,
                new RecordChallengeResultRequest { TeamId = s.TeamA, PlayerId = s.BobOnB }));
        Assert.Empty(c.Db.ChallengeResults);
    }

    [Fact]
    public async Task ClearWinner_removes_only_the_winner()
    {
        var c = Build();
        var s = await SeedWinnerAsync(c);
        await c.Svc.RecordResultAsync(c.OrgId, c.EventId, s.ChallengeId,
            new RecordChallengeResultRequest { TeamId = s.TeamB, ResultValue = 9f });
        await c.Svc.SetWinnerAsync(c.OrgId, c.EventId, s.ChallengeId,
            new SetChallengeWinnerRequest { TeamId = s.TeamA });

        var res = await c.Svc.ClearWinnerAsync(c.OrgId, c.EventId, s.ChallengeId);

        Assert.Null(res.Winner);
        Assert.Single(res.Results);
    }

    [Fact]
    public void Winner_endpoints_are_EventStaff()
    {
        foreach (var name in new[] { nameof(SponsorController.SetWinner), nameof(SponsorController.ClearWinner) })
        {
            var policy = typeof(SponsorController).GetMethod(name)!
                .GetCustomAttributes(typeof(Microsoft.AspNetCore.Authorization.AuthorizeAttribute), false)
                .Cast<Microsoft.AspNetCore.Authorization.AuthorizeAttribute>()
                .Single().Policy;
            Assert.Equal("EventStaff", policy);
        }
    }

    // ── Donations ─────────────────────────────────────────────────────────────────

    [Fact]
    public async Task RecordDonation_lowercases_email_and_lists()
    {
        var c = Build();
        var res = await c.Svc.RecordDonationAsync(c.OrgId, c.EventId, new RecordDonationRequest
        {
            DonorName = "Pat Donor", DonorEmail = "PAT@Example.COM", AmountCents = 5000,
        });
        Assert.Equal("pat@example.com", res.DonorEmail);

        var all = await c.Svc.GetAllDonationsAsync(c.OrgId, c.EventId);
        Assert.Single(all);
    }
}
