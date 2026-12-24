// ─────────────────────────────────────────────────────────────────────────────
// Features/Events/EventService.cs — Event Business Logic
// ─────────────────────────────────────────────────────────────────────────────
//
// KEY RESPONSIBILITIES:
//   • GenerateEventCode()    — unique 8-char alphanumeric, collision-safe
//   • CreateAsync()          — new event in Draft status
//   • GetAllAsync()          — list all events for an org
//   • GetByIdAsync()         — single event with course + counts
//   • UpdateAsync()          — partial update with status state machine
//   • AttachCourseAsync()    — create/replace course + holes
//   • AssignShotgunAsync()   — bulk assign starting holes to teams
//   • AssignTeeTimesAsync()  — bulk assign tee times to teams
//   • GetLeaderboardAsync()  — compute standings from scores
//   • GetFundraisingAsync()  — aggregate revenue totals
//   • GetPublicEventAsync()  — unauthenticated landing page data
//
// LEADERBOARD ALGORITHM (spec Phase 1 §6):
//   For each team:
//     1. Sum all gross_score values across their Score rows
//     2. Sum par for the corresponding hole numbers from the course
//     3. toPar = grossTotal - parTotal
//     4. Sort by toPar ascending (lowest = best)
//     5. Rank: ties share the same rank number
//
// EVENT CODE GENERATION:
//   8 chars from the set [A-Z0-9] = 36^8 = ~2.8 trillion combinations.
//   We check for uniqueness before returning.  Collision probability is
//   negligible until the system has ~100k events.
// ─────────────────────────────────────────────────────────────────────────────

using GolfFundraiserPro.Api.Common.Images;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using GolfFundraiserPro.Api.Common;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Events.Leaderboard;

namespace GolfFundraiserPro.Api.Features.Events;

public class EventService
{
    private readonly ApplicationDbContext _db;
    private readonly ILogger<EventService> _logger;

    // State machine and code format are now in EventStatusRules / EventCodeRules (pure, testable).

    private readonly TestDataService _testData;
    private readonly LeaderboardCache? _leaderboardCache;
    private readonly Payments.PaymentsService? _payments;

    public EventService(
        ApplicationDbContext db,
        ILogger<EventService> logger,
        TestDataService testData,
        LeaderboardCache? leaderboardCache = null,
        Payments.PaymentsService? payments = null,
        RemoteLogoFetcher? remoteLogos = null,
        RealTime.IRealTimeService? realTime = null,
        Settings.PlatformSettingsService? platformSettings = null)
    {
        _db               = db;
        _logger           = logger;
        _testData         = testData;
        _leaderboardCache = leaderboardCache;
        _payments         = payments;
        _remoteLogos      = remoteLogos;
        _realTime         = realTime;
        _platformSettings = platformSettings;
    }

    /// Optional like the others: without it a new event gets only the config
    /// its request sends (the behaviour before platform defaults existed).
    private readonly Settings.PlatformSettingsService? _platformSettings;

    /// Optional like the others above, so existing test constructions compile;
    /// without it a status or theme change is simply not pushed (devices still
    /// pick it up on their fallback poll).
    private readonly RealTime.IRealTimeService? _realTime;

    /// <summary>
    /// Pushes EventStatusChanged with the event's status and RESOLVED theme (its
    /// own override, else the org's) — the same pair the status endpoint serves,
    /// so a device can apply it without asking (problemList PF1).
    /// </summary>
    private async Task BroadcastStatusAsync(Event evt, Guid orgId, CancellationToken ct)
    {
        if (_realTime is null) return;
        // Read back rather than using evt.ThemeJson: the column is jsonb, so
        // Postgres re-serialises it (key order, spacing). Sending the stored text
        // keeps the push byte-identical to what the status endpoint returns —
        // the phone compares theme strings, and a mismatch would repaint once.
        var themeJson = await _db.Events.AsNoTracking()
            .Where(e => e.Id == evt.Id)
            .Select(e => e.ThemeJson ?? e.Organization.ThemeJson)
            .FirstOrDefaultAsync(ct);
        await _realTime.SendEventStatusChangedAsync(evt.EventCode, evt.Status.ToString(), themeJson, ct);
    }

    /// Optional so the existing test constructions keep compiling; when absent a
    /// pasted branding URL is simply stored as typed.
    private readonly RemoteLogoFetcher? _remoteLogos;

    // ── CREATE ────────────────────────────────────────────────────────────────

    /// <summary>
    /// Creates a new event in Draft status for the given org.
    /// Generates a unique 8-char event code.
    /// </summary>
    public async Task<EventResponse> CreateAsync(
        Guid orgId,
        CreateEventRequest request,
        CancellationToken ct = default)
    {
        // Verify the org exists — prevents creating events for phantom orgs
        var orgExists = await _db.Organizations.AnyAsync(o => o.Id == orgId, ct);
        if (!orgExists)
            throw new NotFoundException("Organization", orgId);

        var eventCode = await GenerateUniqueEventCodeAsync(ct);

        // The Super Admin's defaults for new events sit under the request's
        // own config: any key the request sends wins.
        var config = request.Config;
        if (_platformSettings is not null)
        {
            var defaults = (await _platformSettings.GetDefaultsAsync(ct)).Event.Config;
            defaults.ThemeOverride = null;
            if (request.Config is not null) MergeConfig(defaults, request.Config);
            config = defaults;
        }

        var evt = new Event
        {
            Id         = Guid.NewGuid(),
            OrgId      = orgId,
            Name       = request.Name,
            EventCode  = eventCode,
            Format     = request.Format,
            StartType  = request.StartType,
            Holes      = request.Holes,
            Status     = EventStatus.Draft,
            StartAt    = request.StartAt,
            ConfigJson = config is null
                ? "{}"
                : JsonSerializer.Serialize(config,
                    new JsonSerializerOptions { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull }),
        };

        _db.Events.Add(evt);
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Created event '{Name}' (code: {Code}) for org {OrgId}",
            evt.Name, evt.EventCode, orgId);

        return await GetByIdAsync(orgId, evt.Id, ct);
    }

    // ── LIST ──────────────────────────────────────────────────────────────────

    /// <summary>
    /// Returns all events for the given org, sorted by StartAt descending
    /// (most recent/upcoming first), with basic team counts.
    /// </summary>
    public async Task<List<EventSummaryResponse>> GetAllAsync(
        Guid orgId,
        CancellationToken ct = default)
    {
        var events = await _db.Events
            .Where(e => e.OrgId == orgId)
            .OrderByDescending(e => e.StartAt)
            .Select(e => new EventSummaryResponse
            {
                Id        = e.Id,
                Name      = e.Name,
                EventCode = e.EventCode,
                Format    = e.Format.ToString(),
                Status    = e.Status.ToString(),
                StartAt   = e.StartAt,
                TeamCount = e.Teams.Count,
            })
            .ToListAsync(ct);

        return events;
    }

    // ── GET BY ID ─────────────────────────────────────────────────────────────

    /// <summary>
    /// Returns full event detail including course and dashboard counts.
    /// Throws NotFoundException if the event doesn't belong to this org.
    /// </summary>
    public async Task<EventResponse> GetByIdAsync(
        Guid orgId,
        Guid eventId,
        CancellationToken ct = default)
    {
        // Teams/Players/Scores are deliberately NOT included: combined with
        // Course.Holes they turn into a single cartesian JOIN (EF multi-
        // collection include, no split query) whose row count is the product
        // of the collections. The dashboard only needs four counts — computed
        // DB-side by LoadCountsAsync instead.
        var evt = await _db.Events
            .AsNoTracking()
            .Include(e => e.Course)
                .ThenInclude(c => c!.Holes.OrderBy(h => h.HoleNumber))
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        var counts  = await LoadCountsAsync(eventId, ct);
        var summary = await _testData.GetSummaryAsync(orgId, eventId, ct);

        return MapToEventResponse(evt, counts, summary);
    }

    // ── UPDATE ────────────────────────────────────────────────────────────────

    /// <summary>
    /// Partial update — only non-null fields are applied.
    /// Status transitions are validated against the state machine.
    /// Config is deep-merged (only provided keys overwrite existing values).
    /// </summary>
    public async Task<EventResponse> UpdateAsync(
        Guid orgId,
        Guid eventId,
        UpdateEventRequest request,
        CancellationToken ct = default)
    {
        // Course.Holes is needed for the response; team/player/score counts
        // are computed DB-side after the save (avoids the cartesian include).
        var evt = await _db.Events
            .Include(e => e.Course)
                .ThenInclude(c => c!.Holes)
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        // ── APPLY SCALAR FIELDS ───────────────────────────────────────────
        if (request.Name     is not null) evt.Name      = request.Name;
        if (request.Format is not null && request.Format.Value != evt.Format)
        {
            // Stored team rows were computed under the old format's rules (U8,
            // FormatScoring) — a Best Ball row holds the lowest golfer, a
            // Scramble row a sum. Switching underneath them mixes the two.
            if (await _db.Scores.AnyAsync(s => s.EventId == eventId, ct))
                throw new ValidationException(
                    "The scoring format can't be changed once scores have been entered.");
            evt.Format = request.Format.Value;
        }
        if (request.StartType is not null) evt.StartType = request.StartType.Value;
        if (request.Holes    is not null) evt.Holes     = request.Holes.Value;
        if (request.StartAt  is not null) evt.StartAt   = request.StartAt;

        // ── STATUS TRANSITION ─────────────────────────────────────────────
        var statusChanged = request.Status is not null && request.Status != evt.Status;
        if (statusChanged)
        {
            ValidateStatusTransition(evt.Status, request.Status.Value, evt);

            // Draft → Registration: auto-clear test registration + scoring data.
            // (Counts are queried fresh after SaveChanges, so no collection
            // reload is needed here.)
            if (request.Status.Value == EventStatus.Registration)
            {
                await _testData.ClearRegistrationAndScoringAsync(orgId, eventId, ct);
            }

            // → Active on a shotgun event: make sure every team has a starting
            // hole (U5). Without this a shotgun could go Active with all teams
            // null, and the mobile scorecard would start every one of them on
            // hole 1 — the opposite of a shotgun. Teams already assigned on the
            // admin shotgun screen are left exactly as they are.
            if (request.Status.Value == EventStatus.Active)
            {
                await AssignMissingStartingHolesAsync(eventId, evt, ct);
            }

            evt.Status = request.Status.Value;
            _logger.LogInformation(
                "Event {Id} transitioned to {Status}", eventId, request.Status);
        }

        // ── CONFIG DEEP MERGE ─────────────────────────────────────────────
        if (request.Config is not null)
        {
            // Read existing config, merge new values, write back
            var existing = DeserializeConfig(evt.ConfigJson);

            // The scoring options are part of the format (U8, ScoringRules):
            // stored team rows were computed under them, so they lock together.
            var rulesChange =
                (request.Config.MaxHoleScore is { } cap
                    && cap != (existing.MaxHoleScore ?? Features.Scores.MaxHoleScore.None)) ||
                (request.Config.BestBallRule is { } balls
                    && balls != (existing.BestBallRule ?? Features.Scores.BestBallRule.One));
            if (rulesChange && await _db.Scores.AnyAsync(s => s.EventId == eventId, ct))
                throw new ValidationException(
                    "The scoring options can't be changed once scores have been entered.");

            MergeConfig(existing, request.Config);
            evt.ConfigJson = JsonSerializer.Serialize(existing);
        }

        await _db.SaveChangesAsync(ct);
        // After the save, so a device that refetches on the signal reads the new row.
        if (statusChanged) await BroadcastStatusAsync(evt, orgId, ct);
        var counts        = await LoadCountsAsync(eventId, ct);
        var updateSummary = await _testData.GetSummaryAsync(orgId, eventId, ct);
        return MapToEventResponse(evt, counts, updateSummary);
    }

    // ── ATTACH COURSE ─────────────────────────────────────────────────────────

    /// <summary>
    /// Creates or replaces the course attached to an event.
    /// If a course already exists on the event, it is replaced.
    /// Hole count must match event.Holes (9 or 18).
    /// </summary>
    public async Task<EventResponse> AttachCourseAsync(
        Guid orgId,
        Guid eventId,
        AttachCourseRequest request,
        CancellationToken ct = default)
    {
        var evt = await _db.Events
            .Include(e => e.Course)
                .ThenInclude(c => c!.Holes)
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        // Validate hole count matches event configuration
        if (request.Holes is not null && request.Holes.Count != evt.Holes)
        {
            throw new ValidationException(
                $"This event has {evt.Holes} holes but {request.Holes.Count} " +
                $"hole definitions were provided. They must match.");
        }

        // Remove old course if present
        if (evt.CourseId.HasValue && evt.Course is not null)
        {
            _db.CourseHoles.RemoveRange(evt.Course.Holes);
            _db.Courses.Remove(evt.Course);
        }

        // Build the new course
        var course = new Course
        {
            Id      = Guid.NewGuid(),
            OrgId   = orgId,
            Name    = request.Name,
            Address = request.Address,
            City    = request.City,
            State   = request.State,
            Zip     = request.Zip,
        };

        // Build holes — use provided data or generate placeholder holes
        var holeCount = evt.Holes;
        var holes = Enumerable.Range(1, holeCount).Select(n =>
        {
            var provided = request.Holes?.FirstOrDefault(h => h.HoleNumber == n);
            return new CourseHole
            {
                Id            = Guid.NewGuid(),
                CourseId      = course.Id,
                HoleNumber    = (short)n,
                Par           = provided?.Par           ?? 4,
                HandicapIndex = provided?.HandicapIndex ?? (short)n,
                YardageWhite  = provided?.YardageWhite,
                YardageBlue   = provided?.YardageBlue,
                YardageRed    = provided?.YardageRed,
            };
        }).ToList();

        course.Holes = holes;
        _db.Courses.Add(course);

        evt.CourseId = course.Id;
        evt.Course   = course;

        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Attached course '{CourseName}' to event {EventId}",
            course.Name, eventId);

        // Include the real test-data summary: the admin publishes this response
        // as the event, and a zeroed summary would drop the test-mode bar's count.
        return MapToEventResponse(evt, await LoadCountsAsync(eventId, ct),
            await _testData.GetSummaryAsync(orgId, eventId, ct));
    }

    /// <summary>
    /// Updates the attached course's identity fields (name/address/city/state/zip)
    /// in place. Unlike AttachCourseAsync this never touches holes, so pars,
    /// handicap indexes, and yardages survive an address correction.
    /// </summary>
    public async Task<EventResponse> UpdateCourseAsync(
        Guid orgId,
        Guid eventId,
        UpdateCourseRequest request,
        CancellationToken ct = default)
    {
        var evt = await _db.Events
            .Include(e => e.Course)
                .ThenInclude(c => c!.Holes)
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct)
            ?? throw new NotFoundException("Event", eventId);

        if (evt.Course is null)
            throw new ValidationException("This event has no course attached yet. Attach a course first.");

        evt.Course.Name    = request.Name.Trim();
        evt.Course.Address = request.Address.Trim();
        evt.Course.City    = request.City.Trim();
        evt.Course.State   = request.State.Trim();
        evt.Course.Zip     = request.Zip.Trim();

        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Updated course '{CourseName}' on event {EventId}", evt.Course.Name, eventId);

        // Include the real test-data summary: the admin publishes this response
        // as the event, and a zeroed summary would drop the test-mode bar's count.
        return MapToEventResponse(evt, await LoadCountsAsync(eventId, ct),
            await _testData.GetSummaryAsync(orgId, eventId, ct));
    }

    /// <summary>
    /// Fills in starting holes for any team that lacks one, when a Shotgun event
    /// goes Active (U5).
    ///
    /// Shotgun only: on a tee-time event every team starts at hole 1 in turn, so
    /// a starting hole would be meaningless there. Teams are ordered by name for
    /// a stable, reproducible layout the organizer can read off the roster.
    /// </summary>
    private async Task AssignMissingStartingHolesAsync(
        Guid eventId, Event evt, CancellationToken ct)
    {
        if (evt.StartType != EventStartType.Shotgun) return;

        var teams = await _db.Teams
            .Where(t => t.EventId == eventId)
            .OrderBy(t => t.Name)
            .ToListAsync(ct);

        if (teams.Count == 0) return;

        var assignments = ShotgunAssignmentRules.AssignStartingHoles(
            teams.Select(t => (t.Id, t.StartingHole)).ToList(),
            evt.Holes);

        if (assignments.Count == 0) return;

        var byId = teams.ToDictionary(t => t.Id);
        foreach (var (teamId, hole) in assignments)
        {
            byId[teamId].StartingHole = hole;
        }

        _logger.LogInformation(
            "Assigned starting holes to {Count} team(s) on shotgun event {EventId} going Active " +
            "({Preassigned} already had one).",
            assignments.Count, eventId, teams.Count - assignments.Count);
    }

    // ── SHOTGUN ASSIGNMENTS ───────────────────────────────────────────────────

    /// <summary>
    /// Assigns starting holes to teams for a shotgun-start event.
    /// All provided team IDs must belong to this event.
    /// </summary>
    public async Task AssignShotgunAsync(
        Guid orgId,
        Guid eventId,
        ShotgunAssignmentsRequest request,
        CancellationToken ct = default)
    {
        var evt = await _db.Events
            .Include(e => e.Teams)
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        if (evt.StartType != EventStartType.Shotgun)
            throw new ValidationException(
                "Shotgun assignments can only be set on Shotgun-start events.");

        // Validate all team IDs belong to this event
        var eventTeamIds = evt.Teams.Select(t => t.Id).ToHashSet();
        var unknownTeams = request.Assignments
            .Where(a => !eventTeamIds.Contains(a.TeamId))
            .Select(a => a.TeamId)
            .ToList();

        if (unknownTeams.Any())
            throw new ValidationException(
                $"The following team IDs do not belong to this event: " +
                $"{string.Join(", ", unknownTeams)}");

        // Apply assignments
        var assignmentMap = request.Assignments.ToDictionary(a => a.TeamId, a => a.StartingHole);
        foreach (var team in evt.Teams.Where(t => assignmentMap.ContainsKey(t.Id)))
        {
            team.StartingHole = assignmentMap[team.Id];
            team.TeeTime      = null; // clear tee time if switching to shotgun
        }

        await _db.SaveChangesAsync(ct);
        _logger.LogInformation(
            "Applied {Count} shotgun assignments for event {EventId}",
            request.Assignments.Count, eventId);
    }

    // ── TEE TIMES ─────────────────────────────────────────────────────────────

    /// <summary>
    /// Assigns tee times to teams for a tee_times-start event.
    /// </summary>
    public async Task AssignTeeTimesAsync(
        Guid orgId,
        Guid eventId,
        TeeTimesRequest request,
        CancellationToken ct = default)
    {
        var evt = await _db.Events
            .Include(e => e.Teams)
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        if (evt.StartType != EventStartType.TeeTimes)
            throw new ValidationException(
                "Tee times can only be set on TeeTimes-start events.");

        var eventTeamIds = evt.Teams.Select(t => t.Id).ToHashSet();
        var unknownTeams = request.Assignments
            .Where(a => !eventTeamIds.Contains(a.TeamId))
            .Select(a => a.TeamId)
            .ToList();

        if (unknownTeams.Any())
            throw new ValidationException(
                $"The following team IDs do not belong to this event: " +
                $"{string.Join(", ", unknownTeams)}");

        var assignmentMap = request.Assignments.ToDictionary(a => a.TeamId, a => a.TeeTime);
        foreach (var team in evt.Teams.Where(t => assignmentMap.ContainsKey(t.Id)))
        {
            team.TeeTime      = assignmentMap[team.Id];
            team.StartingHole = null; // clear shotgun hole if switching to tee times
        }

        await _db.SaveChangesAsync(ct);
        _logger.LogInformation(
            "Applied {Count} tee time assignments for event {EventId}",
            request.Assignments.Count, eventId);
    }

    // ── LEADERBOARD ───────────────────────────────────────────────────────────

    /// <summary>
    /// Computes the leaderboard from raw score rows, respecting the event format.
    ///
    /// Stroke / Scramble / BestBall:  sort by ToPar ASC (lowest = best).
    /// Stableford:  sort by StablefordPoints DESC (highest = best).
    ///   Points per golfer per hole = max(0, par − strokes + 2), summed for the team (U8)
    ///   Double bogey or worse = 0 · Bogey = 1 · Par = 2 · Birdie = 3 · Eagle = 4 · Albatross = 5
    /// How each format turns golfers' strokes into a team row: FormatScoring.
    /// Stroke Play's per-golfer board is GetIndividualLeaderboardAsync.
    /// </summary>
    public async Task<List<LeaderboardEntryResponse>> GetLeaderboardAsync(
        Guid orgId,
        Guid eventId,
        CancellationToken ct = default)
    {
        var meta = await LeaderboardLoader.LoadEventAsync(_db, eventId, ct);
        if (meta is null || meta.OrgId != orgId)
            throw new NotFoundException("Event", eventId);

        var standings = await LeaderboardLoader.LoadStandingsAsync(_db, meta, ct);

        return standings.Select(s => new LeaderboardEntryResponse
        {
            Rank             = s.Rank,
            TeamId           = s.TeamId,
            TeamName         = s.TeamName,
            ToPar            = s.ToPar,
            GrossTotal       = s.GrossTotal,
            StablefordPoints = s.StablefordPoints,
            HolesComplete    = s.HolesComplete,
            IsComplete       = s.IsComplete,
            StartingHole     = s.StartingHole,
            TeeTime          = s.TeeTime,
            StrokesBack      = s.StrokesBack,
            BestHole         = s.BestHole,
            BestHoleScore    = s.BestHoleScore,
        }).ToList();
    }

    /// <summary>
    /// Per-golfer standings for a Stroke Play event (U8). Empty for every other
    /// format: they are team formats and have no individual board.
    /// </summary>
    public async Task<List<IndividualLeaderboardEntry>> GetIndividualLeaderboardAsync(
        Guid orgId,
        Guid eventId,
        CancellationToken ct = default)
    {
        var meta = await LeaderboardLoader.LoadEventAsync(_db, eventId, ct);
        if (meta is null || meta.OrgId != orgId)
            throw new NotFoundException("Event", eventId);

        var board = await LeaderboardLoader.LoadAsync(_db, meta, ct);
        return board.Individuals?.Select(IndividualLeaderboardEntry.From).ToList() ?? [];
    }

    // ── FUNDRAISING ───────────────────────────────────────────────────────────

    /// <summary>
    /// Aggregates all revenue streams for the fundraising thermometer.
    /// </summary>
    public async Task<FundraisingResponse> GetFundraisingAsync(
        Guid orgId,
        Guid eventId,
        CancellationToken ct = default)
    {
        // Teams->Players and Donations are sibling collections: in one query
        // the rows are teams x players x donations and the whole event row
        // (theme_json, config) repeats on each. Split, and don't track — this
        // is a read-only projection.
        var evt = await _db.Events
            .AsNoTracking()
            .AsSplitQuery()
            .Include(e => e.Teams).ThenInclude(t => t.Players)
            .Include(e => e.Donations)
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        // Entry fees are per golfer — sum what each player actually paid (free
        // agents included), so totals stay right even if the fee changes later.
        var allPlayers   = await _db.Players
            .Where(p => p.EventId == eventId)
            .Select(p => p.EntryFeePaidCents)
            .ToListAsync(ct);
        var entryTotal   = allPlayers.Sum();
        var playersPaid  = allPlayers.Count(c => c > 0);
        // Same derivation as TeamService.MapToTeamResponse — roster only. The
        // legacy teams.entry_fee_paid flag is not consulted; OR-ing it in here
        // counted teams as paid whose golfers had paid nothing, so this figure
        // contradicted the per-golfer one two lines up.
        var teamsPaid    = evt.Teams.Count(t =>
            t.Players.Count > 0 && t.Players.All(p => p.EntryFeePaidCents > 0));
        // Only money actually in hand: offline donations the organizer recorded,
        // plus online ones Stripe confirmed. Abandoned card payments are excluded.
        var collectedDonations = evt.Donations.Where(d => d.IsCollected).ToList();
        var donationTotal = collectedDonations.Sum(d => d.AmountCents);

        var sponsorTotal = await _db.Sponsors
            .Where(s => s.EventId == eventId)
            .SumAsync(s => (int)(s.DonationAmountCents ?? 0), ct);

        var challengeTotal = await _db.HoleChallenges
            .Where(c => c.EventId == eventId)
            .SumAsync(c => (int)(c.DonationAmountCents ?? 0), ct);

        var auction = await GetAuctionRevenueAsync(eventId, ct);

        return new FundraisingResponse
        {
            EntryFeesCents       = entryTotal,
            DonationsCents       = donationTotal,
            SponsorAmountCents   = sponsorTotal,
            ChallengeAmountCents = challengeTotal,
            AuctionCents         = auction.TotalCents,
            GrandTotalCents      = entryTotal + donationTotal + sponsorTotal
                                 + challengeTotal + auction.TotalCents,
            TeamsPaid            = teamsPaid,
            TeamsTotal           = evt.Teams.Count,
            PlayersPaid          = playersPaid,
            PlayersTotal         = allPlayers.Count,
            DonationCount        = collectedDonations.Count,
            AuctionItemsSold     = auction.ItemsSold,
            AuctionUncollectedCents = auction.UncollectedCents,
        };
    }

    /// <summary>
    /// What the auction has raised. Deliberately spans both halves of an item's
    /// life so the organizer's total climbs during bidding instead of sitting at
    /// zero until the close job runs:
    ///
    ///   • closed / awarded items → their AuctionWinner rows, which is the
    ///     amount actually owed (one row per pledger on a Fund-a-Need item, one
    ///     for the top bid on a competitive one). Waived charges are dropped —
    ///     an organizer waives precisely when the money is not coming.
    ///   • items still taking bids → what is committed right now: the leading
    ///     bid on a competitive item, every pledge on a Fund-a-Need one (they
    ///     stack rather than outbid each other, which is why this cannot just
    ///     read CurrentHighBidCents — that column is never written for
    ///     donation items).
    ///
    /// Cancelled items contribute nothing under either branch.
    /// </summary>
    private async Task<(int TotalCents, int ItemsSold, int UncollectedCents)>
        GetAuctionRevenueAsync(Guid eventId, CancellationToken ct)
    {
        var items = await _db.AuctionItems
            .AsNoTracking()
            .Where(i => i.EventId == eventId)
            .Select(i => new { i.Id, i.Status, i.AuctionType, i.CurrentHighBidCents })
            .ToListAsync(ct);

        if (items.Count == 0) return (0, 0, 0);

        var settledIds = items
            .Where(i => i.Status is AuctionItemStatus.Closed or AuctionItemStatus.Awarded)
            .Select(i => i.Id)
            .ToHashSet();

        var winners = await _db.AuctionWinners
            .AsNoTracking()
            .Where(w => settledIds.Contains(w.AuctionItemId)
                     && w.ChargeStatus != ChargeStatus.Waived)
            .Select(w => new { w.AuctionItemId, w.AmountCents, w.ChargeStatus })
            .ToListAsync(ct);

        var settledTotal = winners.Sum(w => w.AmountCents);
        var itemsSold    = winners.Select(w => w.AuctionItemId).Distinct().Count();
        var uncollected  = winners
            .Where(w => w.ChargeStatus is ChargeStatus.Pending or ChargeStatus.Failed)
            .Sum(w => w.AmountCents);

        var liveIds = items
            .Where(i => i.Status is AuctionItemStatus.Open or AuctionItemStatus.Extended)
            .Select(i => i.Id)
            .ToHashSet();

        var livePledges = await _db.Bids
            .AsNoTracking()
            .Where(b => liveIds.Contains(b.AuctionItemId))
            .Select(b => new { b.AuctionItemId, b.AmountCents })
            .ToListAsync(ct);

        var liveTotal = items
            .Where(i => liveIds.Contains(i.Id))
            .Sum(i => i.AuctionType is AuctionType.DonationSilent or AuctionType.DonationLive
                ? livePledges.Where(b => b.AuctionItemId == i.Id).Sum(b => b.AmountCents)
                : i.CurrentHighBidCents);

        return (settledTotal + liveTotal, itemsSold, uncollected);
    }

    // ── EVENT BRANDING ────────────────────────────────────────────────────────

    /// <summary>
    /// Updates per-event logo, colors, mission statement, and 501(c)(3) flag.
    /// Null fields in the request are left unchanged.
    /// Empty string for string fields clears the override (reverts to org default).
    /// </summary>
    public async Task<EventResponse> UpdateBrandingAsync(
        Guid orgId,
        Guid eventId,
        UpdateEventBrandingRequest request,
        CancellationToken ct = default)
    {
        // Branding only touches scalar columns; Course.Holes is loaded solely
        // for the response mapping. Counts come from LoadCountsAsync.
        var evt = await _db.Events
            .Include(e => e.Course).ThenInclude(c => c!.Holes)
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct)
            ?? throw new NotFoundException("Event", eventId);

        if (request.LogoUrl is not null)
        {
            evt.LogoUrl = string.IsNullOrWhiteSpace(request.LogoUrl) ? null : request.LogoUrl.Trim();

            // A pasted URL is the one ingestion path that never touched our
            // storage, so it could still hand the scorer an SVG or ICO it cannot
            // draw. Pull it in and convert; on any failure the typed URL stands.
            if (_remoteLogos is not null)
            {
                var rehosted = await _remoteLogos.TryRehostAsync(
                    evt.LogoUrl, "event-logos", $"{eventId}-{DateTime.UtcNow.Ticks}", ct);
                if (rehosted is not null) evt.LogoUrl = rehosted;
            }
        }

        var themeBefore = evt.ThemeJson;
        if (request.ThemeJson is not null)
        {
            if (string.IsNullOrWhiteSpace(request.ThemeJson))
            {
                evt.ThemeJson = null; // clear override → revert to org theme
            }
            else
            {
                // Same gate as the org theme save: WCAG contrast + light surface.
                ThemeValidation.Validate(request.ThemeJson);
                evt.ThemeJson = request.ThemeJson;
            }
        }

        if (request.MissionStatement is not null)
            evt.MissionStatement = string.IsNullOrWhiteSpace(request.MissionStatement)
                ? null : request.MissionStatement.Trim();

        if (request.Is501c3.HasValue)
            evt.Is501c3 = request.Is501c3.Value;

        await _db.SaveChangesAsync(ct);
        if (evt.ThemeJson != themeBefore) await BroadcastStatusAsync(evt, orgId, ct);
        // Include the real test-data summary: the admin publishes this response
        // as the event, and a zeroed summary would drop the test-mode bar's count.
        return MapToEventResponse(evt, await LoadCountsAsync(eventId, ct),
            await _testData.GetSummaryAsync(orgId, eventId, ct));
    }

    private static readonly long    MaxLogoBytes       = 2 * 1024 * 1024;

    /// <summary>
    /// Saves an uploaded logo for an event via IFileStorage.
    /// Returns the stored URL (/uploads/event-logos/… locally, absolute on blob storage).
    /// </summary>
    public async Task<string> UploadEventLogoAsync(
        Guid orgId, Guid eventId, IFormFile file,
        Common.Storage.IFileStorage storage, CancellationToken ct = default)
    {
        if (file.Length == 0)
            throw new ValidationException("Uploaded file is empty.");
        if (file.Length > MaxLogoBytes)
            throw new ValidationException("Logo must be 2 MB or smaller.");
        if (!ImageNormalizer.IsSupported(file.ContentType))
            throw new ValidationException("Logo must be PNG, JPEG, WebP, GIF, SVG, or ICO. PNG is recommended.");

        var evt = await _db.Events
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct)
            ?? throw new NotFoundException("Event", eventId);

        // Every stored logo is normalised to PNG: React Native's Image cannot
        // decode SVG or ICO, so those render as an empty frame on the scorer
        // while looking fine on web and admin. See Common/Images/ImageNormalizer.
        await using var source = file.OpenReadStream();
        await using var png    = await ImageNormalizer.ToPngAsync(source, file.ContentType, ct);
        // Versioned filename → unique URL per upload → immutable-cacheable.
        // The replaced file is deleted after the new one is saved and referenced.
        var filename = $"{eventId}-{DateTime.UtcNow.Ticks}{ImageNormalizer.PngExtension}";
        var url = await storage.SaveAsync(
            "event-logos", filename, png, ImageNormalizer.PngContentType, ct: ct);

        var previousUrl = evt.LogoUrl;
        evt.LogoUrl = url;
        await _db.SaveChangesAsync(ct);
        await storage.DeleteAsync(previousUrl, ct);
        return url;
    }

    // ── PUBLIC LANDING PAGE ───────────────────────────────────────────────────

    /// <summary>
    /// Returns public (unauthenticated) event data for the landing page.
    /// Looked up by eventCode (from QR), not by internal UUID.
    /// Only visible fields are returned — no financial details, no player emails.
    /// </summary>
    public async Task<PublicEventResponse> GetPublicEventAsync(
        string eventCode,
        CancellationToken ct = default)
    {
        // Hottest anonymous endpoint (every landing view + web SSR + mobile
        // polls). One untracked projection: the team count and donation sum
        // are computed by the database, and sponsors come back as narrow rows
        // instead of Include()-ing three collections (a cartesian JOIN).
        var evt = await _db.Events
            .AsNoTracking()
            .Where(e => e.EventCode == eventCode.ToUpperInvariant())
            .Select(e => new
            {
                e.Id, e.Name, e.EventCode, e.Format, e.Status, e.StartAt, e.ConfigJson,
                e.LogoUrl, e.ThemeJson, e.MissionStatement, e.Is501c3, e.SponsorsVersion,
                OrgName      = e.Organization.Name,
                OrgSlug      = e.Organization.Slug,
                OrgLogoUrl   = e.Organization.LogoUrl,
                OrgThemeJson = e.Organization.ThemeJson,
                OrgMission   = e.Organization.MissionStatement,
                OrgIs501c3   = e.Organization.Is501c3,
                Course       = e.Course == null ? null : new PublicCourseInfo
                {
                    Name  = e.Course.Name,
                    City  = e.Course.City,
                    State = e.Course.State,
                },
                TeamCount      = e.Teams.Count(),
                // Runs in the database, so the Donation.IsCollected predicate is
                // inlined here rather than referenced (it is [NotMapped]).
                DonationsCents = e.Donations
                    .Where(d => d.StripePaymentIntentId == null || d.PaidAt != null)
                    .Sum(d => (int?)d.AmountCents) ?? 0,
                Sponsors       = e.Sponsors
                    .Select(s => new { s.Name, s.LogoUrl, s.Tagline, s.Tier, s.PlacementsJson })
                    .ToList(),
            })
            .FirstOrDefaultAsync(ct);

        if (evt is null)
            throw new NotFoundException($"No event found with code '{eventCode}'.");

        // Only show events that are publicly visible
        if (evt.Status == EventStatus.Draft || evt.Status == EventStatus.Cancelled)
            throw new NotFoundException($"No event found with code '{eventCode}'.");

        var config   = DeserializeConfig(evt.ConfigJson);
        var maxTeams = config.MaxTeams;
        var rules    = Features.Scores.ScoringRules.For(evt.Format, evt.ConfigJson);

        // Landing-page sponsors: only those with landingPage placement.
        // (PlacementsJson is parsed in memory — not translatable to SQL.)
        var landingSponsors = evt.Sponsors
            .Where(s => IsLandingPageSponsor(s.PlacementsJson))
            .OrderBy(s => s.Tier)
            .Select(s => new PublicSponsorInfo
            {
                Name        = s.Name,
                LogoUrl     = s.LogoUrl,
                Tagline     = s.Tagline,
                Tier        = s.Tier.ToString(),
                HoleNumbers = ExtractHoleNumbers(s.PlacementsJson),
            })
            .ToList();

        return new PublicEventResponse
        {
            Id         = evt.Id,
            Name       = evt.Name,
            EventCode  = evt.EventCode,
            OrgName    = evt.OrgName,
            OrgSlug    = evt.OrgSlug,
            Format     = evt.Format.ToString(),
            Status     = evt.Status.ToString(),
            StartAt    = evt.StartAt,
            SpotsRemaining = maxTeams.HasValue ? Math.Max(0, maxTeams.Value - evt.TeamCount) : null,
            // Surface 0 / unset as null so clients render one "free" state.
            EntryFeeCents = config.EntryFeeCents is > 0 ? config.EntryFeeCents : null,
            Course      = evt.Course,
            Sponsors    = landingSponsors,
            Fundraising = new PublicFundraisingInfo
            {
                DonationsCents  = evt.DonationsCents,
                GrandTotalCents = evt.DonationsCents,
            },
            FreeAgentEnabled = config.FreeAgentEnabled ?? false,
            RegistrationOpen = EventStatusRules.RegistrationOpen(evt.Status, config.AllowWalkUps ?? false),
            // Resolved branding: event value wins, org value as fallback
            ResolvedLogoUrl   = evt.LogoUrl   ?? evt.OrgLogoUrl,
            ResolvedThemeJson = evt.ThemeJson  ?? evt.OrgThemeJson,
            MissionStatement  = evt.MissionStatement ?? evt.OrgMission,
            Is501c3           = evt.Is501c3 || evt.OrgIs501c3,
            SponsorsVersion   = evt.SponsorsVersion,
            MaxHoleScore      = rules.MaxHoleScore.ToString(),
            BestBallRule      = rules.BestBall.ToString(),
        };
    }

    /// <summary>
    /// Lightweight status/theme/sponsor-version read for mobile poll loops.
    /// One single-row untracked projection — devices poll this every 5–60 s,
    /// so it must never touch the landing page's collection loads.
    /// Deliberately visible for ALL statuses (incl. Draft test mode and
    /// Cancelled) so a device can follow the event lifecycle; it exposes no
    /// roster, sponsor, or financial data.
    /// </summary>
    public async Task<PublicEventStatusResponse> GetPublicEventStatusAsync(
        string eventCode,
        Guid? playerId = null,
        string? sessionToken = null,
        CancellationToken ct = default)
    {
        var row = await _db.Events
            .AsNoTracking()
            .Where(e => e.EventCode == eventCode.ToUpperInvariant())
            .Select(e => new
            {
                e.Id,
                e.Status,
                e.ThemeJson,
                OrgThemeJson = e.Organization.ThemeJson,
                e.SponsorsVersion,
                e.Format,
                e.ConfigJson,
            })
            .FirstOrDefaultAsync(ct)
            ?? throw new NotFoundException($"No event found with code '{eventCode}'.");

        var rules = Features.Scores.ScoringRules.For(row.Format, row.ConfigJson);
        return new PublicEventStatusResponse
        {
            Status            = row.Status.ToString(),
            ResolvedThemeJson = row.ThemeJson ?? row.OrgThemeJson,
            SponsorsVersion   = row.SponsorsVersion,
            MaxHoleScore      = rules.MaxHoleScore.ToString(),
            BestBallRule      = rules.BestBall.ToString(),
            Player            = await GetPollingPlayerStatusAsync(row.Id, playerId, sessionToken, ct),
        };
    }

    /// <summary>
    /// One extra indexed single-row read for callers that presented per-player
    /// session headers. Fail-closed like IsJoinedPlayerAsync: missing id/token,
    /// unknown player, player on another event, or token mismatch all yield null
    /// rather than an error, so the anonymous response shape is unchanged.
    /// </summary>
    private async Task<PublicPlayerStatus?> GetPollingPlayerStatusAsync(
        Guid eventId,
        Guid? playerId,
        string? sessionToken,
        CancellationToken ct)
    {
        if (playerId is null || string.IsNullOrEmpty(sessionToken)) return null;

        var player = await _db.Players
            .AsNoTracking()
            .Where(p => p.Id == playerId.Value && p.EventId == eventId)
            .Select(p => new { p.SessionToken, p.CheckInStatus, p.HasPaymentMethod })
            .FirstOrDefaultAsync(ct);

        if (player is null || !PlayerSessionAuth.Matches(player.SessionToken, sessionToken))
            return null;

        return new PublicPlayerStatus
        {
            IsCheckedIn      = player.CheckInStatus == CheckInStatus.CheckedIn,
            HasPaymentMethod = player.HasPaymentMethod,
        };
    }

    // ── PUBLIC LEADERBOARD ────────────────────────────────────────────────────

    /// <summary>
    /// Returns the public leaderboard looked up by event code.
    /// No auth required. Hidden fields (emails, financials) are excluded.
    /// 404 for Draft and Cancelled events.
    /// </summary>
    public async Task<PublicLeaderboardResponse> GetPublicLeaderboardAsync(
        string eventCode,
        CancellationToken ct = default)
    {
        // Spec §3 Phase 3: 2 s Redis read-through absorbs shotgun-burst load.
        // On a cache hit we skip DB entirely.
        if (_leaderboardCache is not null)
        {
            var cachedJson = await _leaderboardCache.GetPublicAsync(eventCode);
            if (cachedJson is not null)
            {
                var cached = JsonSerializer.Deserialize<PublicLeaderboardResponse>(cachedJson);
                if (cached is not null) return cached;
            }
        }

        var meta = await LeaderboardLoader.LoadEventByCodeAsync(_db, eventCode, ct);
        if (meta is null || meta.Status is EventStatus.Draft or EventStatus.Cancelled)
            throw new NotFoundException($"No event found with code '{eventCode}'.");

        var board     = await LeaderboardLoader.LoadAsync(_db, meta, ct);
        var standings = board.Standings;

        // Org branding fallback for resolved fields — single projected query, no joins.
        var org = await _db.Organizations
            .AsNoTracking()
            .Where(o => o.Id == meta.OrgId)
            .Select(o => new { o.Name, o.LogoUrl, o.ThemeJson })
            .FirstOrDefaultAsync(ct);

        var response = new PublicLeaderboardResponse
        {
            EventId   = meta.Id,
            EventName = meta.Name,
            Format    = meta.Format.ToString(),
            Status    = meta.Status.ToString(),
            Standings = standings.Select(s => new PublicLeaderboardEntry
            {
                Rank             = s.Rank,
                TeamId           = s.TeamId,
                TeamName         = s.TeamName,
                ToPar            = s.ToPar,
                GrossTotal       = s.GrossTotal,
                StablefordPoints = s.StablefordPoints,
                HolesComplete    = s.HolesComplete,
                IsComplete       = s.IsComplete,
                StrokesBack      = s.StrokesBack,
                BestHole         = s.BestHole,
                BestHoleScore    = s.BestHoleScore,
            }).ToList(),
            Individuals       = board.Individuals?.Select(IndividualLeaderboardEntry.From).ToList(),
            ResolvedLogoUrl   = meta.LogoUrl   ?? org?.LogoUrl,
            ResolvedThemeJson = meta.ThemeJson ?? org?.ThemeJson,
            OrgName           = org?.Name,
        };

        if (_leaderboardCache is not null)
        {
            var json = JsonSerializer.Serialize(response);
            await _leaderboardCache.SetPublicAsync(eventCode, json);
        }

        return response;
    }

    // ── PUBLIC CHALLENGES ─────────────────────────────────────────────────────

    /// <summary>
    /// The event's hole contests for a public view (no results — see below).
    /// No auth required. 404 for Cancelled events always. Draft (test-mode)
    /// events are hidden from the anonymous public but served to a caller who
    /// proves they joined with a per-player session token, the same gate as
    /// GetPublicSponsorsAsync — otherwise a phone in test mode never showed
    /// its hole challenges.
    /// </summary>
    public async Task<PublicChallengesResponse> GetPublicChallengesAsync(
        string eventCode,
        Guid? playerId = null,
        string? sessionToken = null,
        CancellationToken ct = default)
    {
        // No results here: recorded results and winners stay private until the
        // event is Completed, then GET /pub/events/{code}/awards announces the
        // winners only (AW1). Read-only, so not tracked.
        var evt = await _db.Events
            .AsNoTracking()
            .Include(e => e.HoleChallenges)
                .ThenInclude(c => c.Sponsor)
            .FirstOrDefaultAsync(e => e.EventCode == eventCode.ToUpperInvariant(), ct);

        if (evt is null || evt.Status is EventStatus.Cancelled)
            throw new NotFoundException($"No event found with code '{eventCode}'.");

        if (evt.Status is EventStatus.Draft &&
            !await IsJoinedPlayerAsync(evt.Id, playerId, sessionToken, ct))
            throw new NotFoundException($"No event found with code '{eventCode}'.");

        var challenges = evt.HoleChallenges
            .OrderBy(c => c.HoleNumber ?? 99)
            .Select(c => new PublicChallengeDto
            {
                Id               = c.Id,
                ChallengeType    = c.ChallengeType.ToString(),
                HoleNumber       = c.HoleNumber,
                Description      = c.Description,
                PrizeDescription = c.PrizeDescription,
                // A sponsor typed on the challenge wins over the linked row —
                // the admin view (SponsorService.MapToChallengeResponse) and the
                // awards announcement already read it that way.
                SponsorName      = c.SponsorName ?? c.Sponsor?.Name,
                SponsorLogoUrl   = c.SponsorLogoUrl ?? c.Sponsor?.LogoUrl,
            })
            .ToList();

        return new PublicChallengesResponse { Challenges = challenges };
    }

    // ── PUBLIC SPONSORS ───────────────────────────────────────────────────────

    /// <summary>
    /// Public sponsor list for the mobile scorer, keyed by event code. Mirrors
    /// the sponsor cache built at /join so a client can refetch after a
    /// SponsorsChanged signal and swap it in place. No auth required.
    /// 404 for Cancelled events always. Draft (test-mode) events are hidden
    /// from the anonymous public but ARE served to a caller who proves they
    /// already joined this event with a per-player session token — that's
    /// what lets an organizer previewing in test mode see live sponsor edits
    /// (problemList S4) without exposing unpublished events.
    /// </summary>
    public async Task<PublicSponsorsResponse> GetPublicSponsorsAsync(
        string eventCode,
        Guid? playerId = null,
        string? sessionToken = null,
        CancellationToken ct = default)
    {
        var evt = await _db.Events
            .Include(e => e.Sponsors)
            .FirstOrDefaultAsync(e => e.EventCode == eventCode.ToUpperInvariant(), ct);

        if (evt is null || evt.Status is EventStatus.Cancelled)
            throw new NotFoundException($"No event found with code '{eventCode}'.");

        if (evt.Status is EventStatus.Draft &&
            !await IsJoinedPlayerAsync(evt.Id, playerId, sessionToken, ct))
            throw new NotFoundException($"No event found with code '{eventCode}'.");

        var sponsors = evt.Sponsors
            .OrderBy(s => s.Tier)
            .ThenBy(s => s.Name)
            .Select(s => new PublicScorecardSponsorDto
            {
                Id          = s.Id,
                Name        = s.Name,
                LogoUrl     = s.LogoUrl,
                WebsiteUrl  = s.WebsiteUrl,
                Tagline     = s.Tagline,
                Tier        = s.Tier.ToString(),
                HoleNumbers = ExtractHoleNumbers(s.PlacementsJson),
            })
            .ToList();

        return new PublicSponsorsResponse
        {
            SponsorsVersion = evt.SponsorsVersion,
            Sponsors        = sponsors,
        };
    }

    /// <summary>
    /// True when the caller presented a valid per-player session token for a
    /// player registered on THIS event. Fail-closed: missing id/token, unknown
    /// player, player on another event, or token mismatch all return false.
    /// Mismatches surface as the same 404 the anonymous path gets — no
    /// existence leak for unpublished events.
    /// </summary>
    private async Task<bool> IsJoinedPlayerAsync(
        Guid eventId,
        Guid? playerId,
        string? sessionToken,
        CancellationToken ct)
    {
        if (playerId is null || string.IsNullOrEmpty(sessionToken)) return false;

        var stored = await _db.Players
            .AsNoTracking()
            .Where(p => p.Id == playerId.Value && p.EventId == eventId)
            .Select(p => p.SessionToken)
            .FirstOrDefaultAsync(ct);

        return PlayerSessionAuth.Matches(stored, sessionToken);
    }

    // ── PUBLIC FUNDRAISING ────────────────────────────────────────────────────

    /// <summary>
    /// Returns public fundraising totals (donations + entry fees).
    /// No auth required. No individual donor details included.
    /// 404 for Draft and Cancelled events.
    /// </summary>
    public async Task<PublicFundraisingInfo> GetPublicFundraisingAsync(
        string eventCode,
        CancellationToken ct = default)
    {
        var evt = await _db.Events
            .Include(e => e.Donations)
            .FirstOrDefaultAsync(e => e.EventCode == eventCode.ToUpperInvariant(), ct);

        if (evt is null || evt.Status is EventStatus.Draft or EventStatus.Cancelled)
            throw new NotFoundException($"No event found with code '{eventCode}'.");

        // Per-golfer entry fees: sum what each registered player actually paid.
        var entryTotal  = await _db.Players
            .Where(p => p.EventId == evt.Id)
            .SumAsync(p => p.EntryFeePaidCents, ct);
        var donTotal    = evt.Donations.Where(d => d.IsCollected).Sum(d => d.AmountCents);

        return new PublicFundraisingInfo
        {
            DonationsCents  = donTotal,
            GrandTotalCents = entryTotal + donTotal,
        };
    }

    // ── PUBLIC DONATE ─────────────────────────────────────────────────────────

    /// <summary>
    /// Resolves an event that is currently accepting donations.
    /// Draft and Cancelled events 404 — they are not public.
    /// </summary>
    private async Task<Domain.Entities.Event> LoadDonatableEventAsync(
        string eventCode, CancellationToken ct)
    {
        var evt = await _db.Events
            .FirstOrDefaultAsync(e => e.EventCode == eventCode.ToUpperInvariant(), ct);

        if (evt is null || evt.Status is EventStatus.Draft or EventStatus.Cancelled)
            throw new NotFoundException($"No event found with code '{eventCode}'.");

        return evt;
    }

    /// <summary>
    /// Starts an online (Stripe) donation: writes the donation row as PENDING and
    /// returns the PaymentIntent client secret for the browser to confirm.
    ///
    /// The row does not count toward fundraising totals until the payment
    /// succeeds — recorded by the Stripe webhook, or by the client calling
    /// /api/v1/payments/confirm-donation, whichever lands first.
    /// </summary>
    public async Task<PublicDonateIntentResponse> CreatePublicDonationIntentAsync(
        string eventCode,
        PublicDonateRequest request,
        CancellationToken ct = default)
    {
        if (_payments is null || !_payments.IsStripeConfigured)
            throw new ValidationException("Online donations are not available for this event.");

        var evt = await LoadDonatableEventAsync(eventCode, ct);

        var donation = new GolfFundraiserPro.Api.Domain.Entities.Donation
        {
            Id          = Guid.NewGuid(),
            EventId     = evt.Id,
            DonorName   = request.DonorName,
            DonorEmail  = request.DonorEmail,
            AmountCents = request.AmountCents,
            IsTest      = evt.IsTestMode,
            // PaidAt stays null until Stripe confirms.
        };

        // Reserve the intent first; the row is only written once Stripe has
        // accepted it, so a failure here leaves nothing behind to reconcile.
        var clientSecret = await _payments.CreateDonationPaymentIntentAsync(donation, evt.Name, ct);

        _db.Donations.Add(donation);
        await _db.SaveChangesAsync(ct);

        return new PublicDonateIntentResponse
        {
            DonationId   = donation.Id,
            AmountCents  = donation.AmountCents,
            ClientSecret = clientSecret,
        };
    }

    /// <summary>
    /// Records a public donation for an event (no Stripe — manual/pledge flow).
    /// Available for Registration, Active, Scoring, and Completed events.
    /// 404 for Draft and Cancelled events.
    /// </summary>
    public async Task<PublicDonateResponse> SubmitPublicDonationAsync(
        string eventCode,
        PublicDonateRequest request,
        CancellationToken ct = default)
    {
        var evt = await LoadDonatableEventAsync(eventCode, ct);

        var donation = new GolfFundraiserPro.Api.Domain.Entities.Donation
        {
            Id          = Guid.NewGuid(),
            EventId     = evt.Id,
            DonorName   = request.DonorName,
            DonorEmail  = request.DonorEmail,
            AmountCents = request.AmountCents,
            IsTest      = evt.IsTestMode,
        };

        _db.Donations.Add(donation);
        await _db.SaveChangesAsync(ct);

        return new PublicDonateResponse
        {
            Id          = donation.Id,
            AmountCents = donation.AmountCents,
            Message     = $"Thank you, {request.DonorName}! Your donation of {donation.AmountCents / 100m:C} has been recorded.",
        };
    }

    // ── PRIVATE HELPERS ───────────────────────────────────────────────────────

    /// <summary>
    /// Generates a unique 8-character alphanumeric event code.
    /// Retries up to 5 times on collision (astronomically rare in practice).
    /// </summary>
    private async Task<string> GenerateUniqueEventCodeAsync(CancellationToken ct)
    {
        for (int attempt = 0; attempt < 5; attempt++)
        {
            var code = GenerateEventCode();
            var exists = await _db.Events.AnyAsync(e => e.EventCode == code, ct);
            if (!exists) return code;
        }
        throw new InvalidOperationException(
            "Failed to generate a unique event code after 5 attempts.");
    }

    private static string GenerateEventCode() => EventCodeRules.Generate();

    /// <summary>
    /// Validates a status transition against the state machine.
    /// Also enforces prerequisite checks (e.g. must have a start time before
    /// transitioning to Registration).
    /// </summary>
    private static void ValidateStatusTransition(
        EventStatus current,
        EventStatus next,
        Event evt)
    {
        if (!EventStatusRules.CanTransition(current, next))
        {
            throw new ValidationException(
                $"Cannot transition event from '{current}' to '{next}'. " +
                $"Valid transitions from '{current}': " +
                $"{string.Join(", ", EventStatusRules.AllowedNext(current))}.");
        }

        // Prerequisite: must have a start time before opening registration
        if (next == EventStatus.Registration && !evt.StartAt.HasValue)
        {
            throw new ValidationException(
                "A StartAt date and time is required before opening registration.");
        }

        // Prerequisite: must have a course before going Active
        if (next == EventStatus.Active && !evt.CourseId.HasValue)
        {
            throw new ValidationException(
                "A course must be attached before the event can go Active.");
        }
    }

    /// <summary>
    /// Deserializes the events.config JSONB string into a typed EventConfigDto.
    /// Returns an empty config on null/invalid JSON.
    /// </summary>
    private static EventConfigDto DeserializeConfig(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return new EventConfigDto();
        try
        {
            return JsonSerializer.Deserialize<EventConfigDto>(json,
                new JsonSerializerOptions { PropertyNameCaseInsensitive = true })
                ?? new EventConfigDto();
        }
        catch
        {
            return new EventConfigDto();
        }
    }

    /// <summary>
    /// Merges non-null fields from the update DTO into the existing config.
    /// Only provided fields overwrite — others are left unchanged.
    /// </summary>
    private static void MergeConfig(EventConfigDto existing, EventConfigDto update)
    {
        if (update.AllowWalkUps.HasValue)      existing.AllowWalkUps      = update.AllowWalkUps;
        if (update.MaxTeams.HasValue)          existing.MaxTeams          = update.MaxTeams;
        if (update.TeeIntervalMinutes.HasValue) existing.TeeIntervalMinutes = update.TeeIntervalMinutes;
        if (update.FreeAgentEnabled.HasValue)  existing.FreeAgentEnabled  = update.FreeAgentEnabled;
        if (update.EntryFeeCents.HasValue)     existing.EntryFeeCents     = update.EntryFeeCents;
        if (update.ThemeOverride is not null)  existing.ThemeOverride     = update.ThemeOverride;
        if (update.OfflineMode.HasValue)       existing.OfflineMode       = update.OfflineMode;
        if (update.MaxHoleScore.HasValue)      existing.MaxHoleScore      = update.MaxHoleScore;
        if (update.BestBallRule.HasValue)      existing.BestBallRule      = update.BestBallRule;
    }

    /// <summary>
    /// Whether a sponsor appears on the public event page and scoreboard ticker.
    ///
    /// Opt-OUT, not opt-in: the admin sponsor form writes only holeNumbers into
    /// placements, so no sponsor created through the UI ever carries
    /// landingPage = true. Requiring it hid every sponsor on every event —
    /// people who paid for recognition got none. An explicit false is still
    /// honoured, for a sponsor an organizer deliberately keeps off the public
    /// pages (or a placement toggle we add later).
    /// </summary>
    private static bool IsLandingPageSponsor(string placementsJson)
    {
        try
        {
            var doc = JsonDocument.Parse(placementsJson);
            return !doc.RootElement.TryGetProperty("landingPage", out var v) ||
                   v.ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
                   v.GetBoolean();
        }
        catch { return true; }
    }

    /// <summary>
    /// Reads the holeNumbers array from a sponsor's placements JSONB.
    /// Mirrors MobileService.ExtractHoleNumbers so the public sponsor list
    /// matches the shape cached at /join. Returns empty on missing/bad JSON.
    /// </summary>
    private static List<int> ExtractHoleNumbers(string placementsJson)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(placementsJson)) return [];
            using var doc = JsonDocument.Parse(placementsJson);
            if (doc.RootElement.TryGetProperty("holeNumbers", out var arr) &&
                arr.ValueKind == JsonValueKind.Array)
            {
                return arr.EnumerateArray()
                    .Where(e => e.ValueKind == JsonValueKind.Number)
                    .Select(e => e.GetInt32())
                    .ToList();
            }
        }
        catch { /* malformed JSONB — treat as no hole numbers */ }
        return [];
    }

    /// <summary>Maps a loaded Event entity to the EventResponse DTO.</summary>
    /// <summary>
    /// Dashboard counts computed DB-side in one projected query — replaces the
    /// old pattern of Include()-ing Teams.Players and Scores (a cartesian JOIN
    /// with Course.Holes) just so the mapper could count them in memory.
    /// </summary>
    private Task<EventCountsDto> LoadCountsAsync(Guid eventId, CancellationToken ct) =>
        _db.Events
            .AsNoTracking()
            .Where(e => e.Id == eventId)
            .Select(e => new EventCountsDto
            {
                TeamsRegistered   = e.Teams.Count(),
                PlayersRegistered = e.Teams.SelectMany(t => t.Players).Count(),
                TeamsCheckedIn    = e.Teams.Count(t =>
                    t.CheckInStatus == Domain.Enums.CheckInStatus.CheckedIn ||
                    t.CheckInStatus == Domain.Enums.CheckInStatus.Complete),
                HolesScored       = e.Scores.Select(s => (int)s.HoleNumber).Distinct().Count(),
            })
            .FirstAsync(ct);

    private static EventResponse MapToEventResponse(Event evt, EventCountsDto counts, TestDataSummaryResponse? summary = null)
    {
        var config = DeserializeConfig(evt.ConfigJson);

        return new EventResponse
        {
            Id               = evt.Id,
            OrgId            = evt.OrgId,
            Name             = evt.Name,
            EventCode        = evt.EventCode,
            Format           = evt.Format.ToString(),
            StartType        = evt.StartType.ToString(),
            Holes            = evt.Holes,
            Status           = evt.Status.ToString(),
            StartAt          = evt.StartAt,
            Config           = config,
            LogoUrl          = evt.LogoUrl,
            ThemeJson        = evt.ThemeJson,
            MissionStatement = evt.MissionStatement,
            Is501c3          = evt.Is501c3,
            IsTestMode       = evt.IsTestMode,
            TestDataSummary  = summary ?? new TestDataSummaryResponse(),
            Course    = evt.Course is null ? null : new CourseResponse
            {
                Id      = evt.Course.Id,
                Name    = evt.Course.Name,
                Address = evt.Course.Address,
                City    = evt.Course.City,
                State   = evt.Course.State,
                Zip     = evt.Course.Zip,
                Holes   = evt.Course.Holes
                    .OrderBy(h => h.HoleNumber)
                    .Select(h => new HoleResponse
                    {
                        Id            = h.Id,
                        HoleNumber    = h.HoleNumber,
                        Par           = h.Par,
                        HandicapIndex = h.HandicapIndex,
                        YardageWhite  = h.YardageWhite,
                        YardageBlue   = h.YardageBlue,
                        YardageRed    = h.YardageRed,
                    }).ToList(),
            },
            Counts = counts,
        };
    }
}
