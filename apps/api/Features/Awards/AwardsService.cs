using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Scores;

namespace GolfFundraiserPro.Api.Features.Awards;

/// <summary>
/// Player awards for the admin Scoring → Awards page: merges the organizer's
/// settings (events.awards_config) with <see cref="AwardCatalog"/> and the
/// live rankings from <see cref="AwardCalculator"/>.
/// </summary>
public class AwardsService
{
    /// <summary>Ranks shown per award (more when golfers tie on the last one).</summary>
    public const int StandingsDepth = 3;

    private readonly ApplicationDbContext _db;

    public AwardsService(ApplicationDbContext db) => _db = db;

    /// <summary>What computing the awards needs from the event row.</summary>
    private sealed record EventRow(Guid Id, EventFormat Format, short Holes, Guid? CourseId, string? AwardsConfigJson, string? ConfigJson);

    public async Task<AwardsResponse> GetAsync(Guid orgId, Guid eventId, CancellationToken ct = default)
    {
        var evt = await _db.Events
            .AsNoTracking()
            .Where(e => e.Id == eventId && e.OrgId == orgId)
            .Select(e => new EventRow(e.Id, e.Format, e.Holes, e.CourseId, e.AwardsConfigJson, e.ConfigJson))
            .FirstOrDefaultAsync(ct)
            ?? throw new NotFoundException("Event", eventId);

        return await BuildAsync(evt, ct);
    }

    /// <summary>
    /// GET /pub/events/{code}/awards (AW1): the winners only, and only once the
    /// event is Completed. Before that the lists are empty — a mid-round leader
    /// is not a winner, and announcing one early would have to be taken back.
    /// Draft (test mode) and Cancelled events are not public: 404, as for the
    /// other /pub event endpoints.
    /// </summary>
    public async Task<PublicAwardsResponse> GetPublicAsync(string eventCode, CancellationToken ct = default)
    {
        var code = eventCode.ToUpperInvariant();
        var head = await _db.Events
            .AsNoTracking()
            .Where(e => e.EventCode == code)
            .Select(e => new { e.Id, e.Format, e.Holes, e.CourseId, e.AwardsConfigJson, e.ConfigJson, e.Status })
            .FirstOrDefaultAsync(ct);

        if (head is null || head.Status is EventStatus.Draft or EventStatus.Cancelled)
            throw new NotFoundException($"No event found with code '{eventCode}'.");
        if (head.Status != EventStatus.Completed)
            return new PublicAwardsResponse { Final = false };

        var full = await BuildAsync(
            new EventRow(head.Id, head.Format, head.Holes, head.CourseId, head.AwardsConfigJson, head.ConfigJson), ct);

        // Match play has no player awards, so there is nothing to announce.
        var awards = !full.Supported ? [] : full.Awards
            .Where(a => a.Enabled && a.Winner is not null)
            .Select(a => new PublicAwardWinnerDto
            {
                Key         = a.Key,
                Name        = a.Name,
                Description = a.Description,
                PlayerName  = a.Winner!.PlayerName,
                TeamName    = a.Winner.TeamName,
                Display     = a.Winner.Rank is null ? null : a.Winner.Display,
            })
            .ToList();

        var challengeRows = await _db.HoleChallenges
            .AsNoTracking()
            .Where(c => c.EventId == head.Id)
            .Select(c => new
            {
                c.Id, c.HoleNumber, c.ChallengeType, c.Description, c.PrizeDescription,
                SponsorName = c.SponsorName ?? (c.Sponsor != null ? c.Sponsor.Name : null),
                Winner = c.Results
                    .Where(r => r.IsWinner)
                    .OrderBy(r => r.RecordedAt)
                    .Select(r => new { TeamName = r.Team.Name, r.PlayerId, r.ResultValue, r.ResultNotes })
                    .FirstOrDefault(),
            })
            .ToListAsync(ct);

        var winnerIds = challengeRows
            .Where(c => c.Winner?.PlayerId != null)
            .Select(c => c.Winner!.PlayerId!.Value)
            .Distinct()
            .ToList();
        var names = winnerIds.Count == 0
            ? new Dictionary<Guid, string>()
            : (await _db.Players
                .AsNoTracking()
                .Where(p => winnerIds.Contains(p.Id))
                .Select(p => new { p.Id, p.FirstName, p.LastName })
                .ToListAsync(ct))
                .ToDictionary(p => p.Id, p => $"{p.FirstName} {p.LastName}".Trim());

        var challenges = challengeRows
            .Where(c => c.Winner is not null)
            .OrderBy(c => c.HoleNumber ?? 99)
            .Select(c => new PublicChallengeWinnerDto
            {
                Id               = c.Id,
                HoleNumber       = c.HoleNumber,
                ChallengeType    = c.ChallengeType.ToString(),
                Description      = c.Description,
                PrizeDescription = c.PrizeDescription,
                SponsorName      = c.SponsorName,
                TeamName         = c.Winner!.TeamName,
                PlayerName       = c.Winner.PlayerId is { } pid ? names.GetValueOrDefault(pid) : null,
                Value            = c.Winner.ResultValue,
                Notes            = c.Winner.ResultNotes,
            })
            .ToList();

        return new PublicAwardsResponse { Final = true, Awards = awards, Challenges = challenges };
    }

    private async Task<AwardsResponse> BuildAsync(EventRow evt, CancellationToken ct)
    {
        var eventId   = evt.Id;
        var stored    = ParseStored(evt.AwardsConfigJson);
        var offered   = AwardCatalog.ForEvent(evt.Format, evt.Holes);
        var supported = offered.Count > 0;

        var teams = await _db.Teams
            .AsNoTracking()
            .Where(t => t.EventId == eventId)
            .Select(t => new AwardCalculator.TeamRow(t.Id, t.Name, (int?)t.StartingHole))
            .ToListAsync(ct);

        var playerAnon = await _db.Players
            .AsNoTracking()
            .Where(p => p.EventId == eventId && p.TeamId != null)
            .Select(p => new { p.Id, p.FirstName, p.LastName, TeamId = p.TeamId!.Value })
            .ToListAsync(ct);
        var players = playerAnon
            .Select(p => new AwardCalculator.PlayerRow(p.Id, $"{p.FirstName} {p.LastName}".Trim(), p.TeamId))
            .ToList();

        var pars = new Dictionary<int, int>();
        if (evt.CourseId.HasValue)
        {
            pars = await _db.CourseHoles
                .AsNoTracking()
                .Where(h => h.CourseId == evt.CourseId.Value)
                .ToDictionaryAsync(h => (int)h.HoleNumber, h => (int)h.Par, ct);
        }

        AwardCalculator.Result? computed = null;
        if (supported)
        {
            // Same filter as the leaderboard (LeaderboardLoader): a conflicted
            // or half-entered hole is not a scored hole.
            var scoreAnon = await _db.Scores
                .AsNoTracking()
                .Where(s => s.EventId == eventId && !s.IsConflicted && s.CompletedAt != null)
                .Select(s => new { s.TeamId, s.HoleNumber, s.PlayerShotsJson })
                .ToListAsync(ct);
            var holes = scoreAnon
                .Select(s => new AwardCalculator.HoleRow(
                    s.TeamId, s.HoleNumber, FormatScoring.ParseShotDetail(s.PlayerShotsJson)))
                .ToList();

            computed = evt.Format == EventFormat.Scramble
                ? AwardCalculator.Compute(teams, players, holes, pars, evt.Holes)
                : OwnBallAwardCalculator.Compute(evt.Format, teams, players, holes, pars, evt.Holes,
                    ScoringRules.For(evt.Format, evt.ConfigJson));
        }

        var teamNames  = teams.ToDictionary(t => t.Id, t => t.Name);
        var playerById = players.ToDictionary(p => p.Id);

        var awards = offered.Select(def =>
        {
            stored.TryGetValue(def.Key, out var s);
            var ranking = computed?.Rankings.GetValueOrDefault(def.Key) ?? [];

            AwardEntryDto? winner = null;
            var chosen = false;
            if (s?.WinnerPlayerId is { } pick && playerById.TryGetValue(pick, out var picked))
            {
                // A picked golfer may have no ranking (e.g. 0 drives) — still
                // the organizer's call; show them without a value.
                var ranked = ranking.FirstOrDefault(e => e.PlayerId == pick);
                winner = ranked is not null
                    ? ToDto(ranked)
                    : new AwardEntryDto
                    {
                        PlayerId   = picked.Id,
                        PlayerName = picked.Name,
                        TeamId     = picked.TeamId,
                        TeamName   = teamNames.GetValueOrDefault(picked.TeamId, string.Empty),
                        Display    = "Picked by the organizer",
                    };
                chosen = true;
            }

            var leaders = ranking.Where(e => e.Rank == 1).ToList();
            if (winner is null && leaders.Count == 1) winner = ToDto(leaders[0]);

            return new AwardDto
            {
                Key          = def.Key,
                Name         = string.IsNullOrWhiteSpace(s?.Name) ? def.DefaultName : s.Name!,
                DefaultName  = def.DefaultName,
                Description  = def.Description,
                Enabled      = s?.Enabled ?? def.DefaultEnabled,
                Needs        = def.Requires switch
                {
                    AwardCatalog.Needs.ShotSplit => "shot_split",
                    AwardCatalog.Needs.Pars      => "pars",
                    _                            => "totals",
                },
                Standings    = ranking.Where(e => e.Rank <= StandingsDepth).Select(ToDto).ToList(),
                Winner       = winner,
                WinnerChosen = chosen,
                Tied         = !chosen && leaders.Count > 1,
            };
        }).ToList();

        var coverage = computed?.Coverage;
        return new AwardsResponse
        {
            EventId   = eventId,
            Format    = evt.Format.ToString(),
            Supported = supported,
            HasPars   = pars.Count > 0,
            Coverage  = new AwardsCoverageDto
            {
                TeamHolesScored             = coverage?.TeamHolesScored ?? 0,
                TeamHolesWithoutPlayerShots = coverage?.TeamHolesWithoutPlayerShots ?? 0,
                TeamHolesWithoutShotSplit   = coverage?.TeamHolesWithoutShotSplit ?? 0,
            },
            Awards = awards,
        };
    }

    /// <summary>
    /// Replaces the event's award settings for its format. Unknown or repeated
    /// keys, an award the event's format doesn't offer, an over-long name, or
    /// a winner who isn't a golfer on a team in this event are rejected;
    /// offered awards left out return to their defaults. Settings for awards
    /// of other formats are kept, so switching an event's format and back
    /// doesn't lose them.
    /// </summary>
    public async Task<AwardsResponse> SaveAsync(
        Guid orgId, Guid eventId, SaveAwardsRequest request, CancellationToken ct = default)
    {
        var evt = await _db.Events
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct)
            ?? throw new NotFoundException("Event", eventId);

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in request.Awards)
        {
            if (AwardCatalog.Find(item.Key) is not { } def)
                throw new ValidationException($"Unknown award '{item.Key}'.");
            if (!def.AppliesTo(evt.Format, evt.Holes))
                throw new ValidationException(
                    $"'{def.DefaultName}' isn't an award for this event's format.");
            if (!seen.Add(item.Key))
                throw new ValidationException($"Award '{item.Key}' is listed twice.");
            if ((item.Name?.Trim().Length ?? 0) > AwardCatalog.MaxNameLength)
                throw new ValidationException(
                    $"Award names must be {AwardCatalog.MaxNameLength} characters or fewer.");
        }

        var pickIds = request.Awards
            .Where(a => a.WinnerPlayerId.HasValue)
            .Select(a => a.WinnerPlayerId!.Value)
            .Distinct()
            .ToList();
        if (pickIds.Count > 0)
        {
            var found = await _db.Players
                .Where(p => p.EventId == eventId && p.TeamId != null && pickIds.Contains(p.Id))
                .CountAsync(ct);
            if (found != pickIds.Count)
                throw new ValidationException("An award winner must be a golfer on a team in this event.");
        }

        var stored = request.Awards
            .Select(a =>
            {
                var def  = AwardCatalog.Find(a.Key)!;
                var name = a.Name?.Trim();
                return new StoredAward
                {
                    Key            = a.Key,
                    Enabled        = a.Enabled,
                    Name           = string.IsNullOrEmpty(name) || name == def.DefaultName ? null : name,
                    WinnerPlayerId = a.WinnerPlayerId,
                };
            })
            .ToList();

        // Keep what was saved for awards this event doesn't offer now.
        stored.AddRange(ParseStored(evt.AwardsConfigJson).Values
            .Where(a => !AwardCatalog.Find(a.Key)!.AppliesTo(evt.Format, evt.Holes)));

        evt.AwardsConfigJson = JsonSerializer.Serialize(stored);
        await _db.SaveChangesAsync(ct);

        return await GetAsync(orgId, eventId, ct);
    }

    /// <summary>
    /// Stored settings by key. Malformed JSON or unknown keys are ignored —
    /// the catalog defaults apply, so a bad row can't break the page.
    /// </summary>
    internal static Dictionary<string, StoredAward> ParseStored(string? json)
    {
        var result = new Dictionary<string, StoredAward>(StringComparer.Ordinal);
        if (string.IsNullOrWhiteSpace(json)) return result;
        try
        {
            var list = JsonSerializer.Deserialize<List<StoredAward>>(json) ?? [];
            foreach (var a in list)
                if (AwardCatalog.Find(a.Key) is not null) result.TryAdd(a.Key, a);
        }
        catch (JsonException)
        {
            // Unreadable — defaults.
        }
        return result;
    }

    private static AwardEntryDto ToDto(AwardCalculator.Entry e) => new()
    {
        PlayerId   = e.PlayerId,
        PlayerName = e.PlayerName,
        TeamId     = e.TeamId,
        TeamName   = e.TeamName,
        Rank       = e.Rank,
        Value      = e.Value,
        Display    = e.Display,
    };
}
