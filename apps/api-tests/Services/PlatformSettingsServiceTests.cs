using System.Reflection;
using System.Text.Json;
using Xunit;
using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.Logging.Abstractions;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Events;
using GolfFundraiserPro.Api.Features.Scores;
using GolfFundraiserPro.Api.Features.Settings;
using GolfFundraiserPro.Api.Features.SuperAdmin;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.Services;

/// <summary>
/// The Super Admin's defaults for new events and leagues (platform_settings),
/// and their use when an event is created.
/// </summary>
public class PlatformSettingsServiceTests
{
    private static (ApplicationDbContext db, PlatformSettingsService svc) Build()
    {
        var db = InMemoryDbFactory.Create();
        return (db, new PlatformSettingsService(db, NullLogger<PlatformSettingsService>.Instance));
    }

    private static PlatformDefaultsDto Sample() => new()
    {
        Event = new EventDefaultsDto
        {
            Format = EventFormat.BestBall, StartType = EventStartType.TeeTimes, Holes = 9,
            Config = new EventConfigDto
            {
                EntryFeeCents = 7500, MaxHoleScore = MaxHoleScore.DoublePar, BestBallRule = BestBallRule.Two,
                FreeAgentEnabled = true, MaxTeams = 36, TeeIntervalMinutes = 10,
                ThemeOverride = new ThemeOverrideDto { Primary = "#112233" },
            },
        },
        League = new LeagueDefaultsDto
        {
            Format = LeagueFormat.Stroke, HandicapSystem = HandicapSystem.USGA, HandicapCap = 24.5,
            MaxFlights = 3, DuesCents = 12000,
        },
    };

    [Fact]
    public async Task Built_in_defaults_until_the_Super_Admin_saves_some()
    {
        var (_, svc) = Build();
        var d = await svc.GetDefaultsAsync(default);

        Assert.Equal((EventFormat.Scramble, EventStartType.Shotgun, (short)18), (d.Event.Format, d.Event.StartType, d.Event.Holes));
        Assert.Null(d.Event.Config.EntryFeeCents);
        Assert.Equal((LeagueFormat.Stableford, HandicapSystem.Club, 36.0, (short)1, 0),
            (d.League.Format, d.League.HandicapSystem, d.League.HandicapCap, d.League.MaxFlights, d.League.DuesCents));
    }

    [Fact]
    public async Task Saved_defaults_round_trip_without_a_theme_and_record_who_saved_them()
    {
        var (db, svc) = Build();
        await svc.SaveDefaultsAsync(Sample(), "admin-1", default);
        // A second save updates the one row.
        var again = Sample();
        again.League.DuesCents = 15000;
        await svc.SaveDefaultsAsync(again, "admin-2", default);

        var d = await svc.GetDefaultsAsync(default);
        Assert.Equal((EventFormat.BestBall, EventStartType.TeeTimes, (short)9), (d.Event.Format, d.Event.StartType, d.Event.Holes));
        Assert.Equal(7500, d.Event.Config.EntryFeeCents);
        Assert.Equal(MaxHoleScore.DoublePar, d.Event.Config.MaxHoleScore);
        Assert.Equal(BestBallRule.Two, d.Event.Config.BestBallRule);
        Assert.Null(d.Event.Config.ThemeOverride);
        Assert.Equal((LeagueFormat.Stroke, HandicapSystem.USGA, 24.5, (short)3, 15000),
            (d.League.Format, d.League.HandicapSystem, d.League.HandicapCap, d.League.MaxFlights, d.League.DuesCents));

        var row = Assert.Single(db.PlatformSettings);
        Assert.Equal("admin-2", row.UpdatedByUserId);
        Assert.Contains("\"format\":\"BestBall\"", row.ValueJson);   // enums stored by name
    }

    [Fact]
    public async Task An_unreadable_saved_value_falls_back_to_the_built_in_defaults()
    {
        var (db, svc) = Build();
        db.PlatformSettings.Add(new PlatformSetting { Key = PlatformSettingsService.DefaultsKey, ValueJson = "{not json" });
        await db.SaveChangesAsync();

        Assert.Equal(EventFormat.Scramble, (await svc.GetDefaultsAsync(default)).Event.Format);
    }

    // ── use on create ───────────────────────────────────────────────────────

    private static async Task<(ApplicationDbContext db, EventService events, Guid orgId)> BuildEvents(PlatformDefaultsDto? saved)
    {
        var (db, settings) = Build();
        var orgId = Guid.NewGuid();
        db.Organizations.Add(new Organization { Id = orgId, Name = "Acme", Slug = "acme" });
        await db.SaveChangesAsync();
        if (saved is not null) await settings.SaveDefaultsAsync(saved, "admin-1", default);
        var events = new EventService(db, NullLogger<EventService>.Instance,
            new TestDataService(db, NullLogger<TestDataService>.Instance), platformSettings: settings);
        return (db, events, orgId);
    }

    private static JsonElement StoredConfig(ApplicationDbContext db, Guid eventId) =>
        JsonDocument.Parse(db.Events.Single(e => e.Id == eventId).ConfigJson).RootElement.Clone();

    [Fact]
    public async Task A_new_event_gets_the_default_config_under_its_own_and_its_own_keys_win()
    {
        var (db, events, orgId) = await BuildEvents(Sample());

        var created = await events.CreateAsync(orgId, new CreateEventRequest
        {
            Name = "Spring Scramble", Format = EventFormat.Scramble, StartType = EventStartType.Shotgun, Holes = 18,
            Config = new EventConfigDto { EntryFeeCents = 2000, MaxTeams = 18 },
        });

        var cfg = StoredConfig(db, created.Id);
        Assert.Equal(2000, cfg.GetProperty("entryFeeCents").GetInt32());        // request wins
        Assert.Equal(18,   cfg.GetProperty("maxTeams").GetInt32());             // request wins
        Assert.Equal("DoublePar", cfg.GetProperty("maxHoleScore").GetString()); // from the defaults
        Assert.Equal(10,   cfg.GetProperty("teeIntervalMinutes").GetInt32());   // from the defaults
        Assert.True(cfg.GetProperty("freeAgentEnabled").GetBoolean());          // from the defaults
        Assert.False(cfg.TryGetProperty("themeOverride", out _));
    }

    [Fact]
    public async Task With_no_saved_defaults_a_new_event_stores_only_what_it_sent()
    {
        var (db, events, orgId) = await BuildEvents(saved: null);

        var bare = await events.CreateAsync(orgId, new CreateEventRequest
        {
            Name = "Bare", Format = EventFormat.Stroke, StartType = EventStartType.TeeTimes, Holes = 9,
        });
        var paid = await events.CreateAsync(orgId, new CreateEventRequest
        {
            Name = "Paid", Format = EventFormat.Stroke, StartType = EventStartType.TeeTimes, Holes = 9,
            Config = new EventConfigDto { EntryFeeCents = 5000 },
        });

        Assert.Equal("{}", db.Events.Single(e => e.Id == bare.Id).ConfigJson);
        Assert.Equal("{\"entryFeeCents\":5000}", db.Events.Single(e => e.Id == paid.Id).ConfigJson);
    }

    [Fact]
    public void Settings_endpoints_are_Super_Admin_only_and_the_form_read_is_for_organizers()
    {
        Assert.Contains("SuperAdmin", typeof(SuperAdminController).GetCustomAttributes<AuthorizeAttribute>().Select(a => a.Roles));
        Assert.Contains("EventStaff", typeof(DefaultsController).GetCustomAttributes<AuthorizeAttribute>().Select(a => a.Policy));
    }
}
