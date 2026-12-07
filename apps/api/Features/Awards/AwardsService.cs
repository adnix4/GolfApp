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

    public async Task<AwardsResponse> GetAsync(Guid orgId, Guid eventId, CancellationToken ct = default)
    {
        var evt = await _db.Events
            .AsNoTracking()
            .Where(e => e.Id == eventId && e.OrgId == orgId)
            .Select(e => new { e.Id, e.Format, e.Holes, e.CourseId, e.AwardsConfigJson })
            .FirstOrDefaultAsync(ct)
            ?? throw new NotFoundException("Event", eventId);

        var stored    = ParseStored(evt.AwardsConfigJson);
        var supported = evt.Format == EventFormat.Scramble;

        var teams = await _db.Teams
            .AsNoTracking()
            .Where(t => t.EventId == eventId)
            .Select(t => new AwardCalculator.TeamRow(t.Id, t.Name))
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

            computed = AwardCalculator.Compute(teams, players, holes, pars, evt.Holes);
        }

        var teamNames  = teams.ToDictionary(t => t.Id, t => t.Name);
        var playerById = players.ToDictionary(p => p.Id);

        var awards = AwardCatalog.All.Select(def =>
        {
            stored.TryGetValue(def.Key, out var s);
            var ranking = computed?.Rankings[def.Key] ?? [];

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
    /// Replaces the event's award settings. Unknown or repeated keys, an
    /// over-long name, or a winner who isn't a golfer on a team in this
    /// event are rejected; awards left out return to their defaults.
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
            if (AwardCatalog.Find(item.Key) is null)
                throw new ValidationException($"Unknown award '{item.Key}'.");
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
