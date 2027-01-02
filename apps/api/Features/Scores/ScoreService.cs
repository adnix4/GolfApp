using System.Text;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.RealTime;

namespace GolfFundraiserPro.Api.Features.Scores;

public class ScoreService
{
    private readonly ApplicationDbContext _db;
    private readonly IRealTimeService _realTime;
    private readonly ILogger<ScoreService> _logger;

    public ScoreService(ApplicationDbContext db, IRealTimeService realTime, ILogger<ScoreService> logger)
    {
        _db       = db;
        _realTime = realTime;
        _logger   = logger;
    }

    // ── SUBMIT ─────────────────────────────────────────────────────────────────

    /// <summary>
    /// Submits a score for a team/hole. Phase 1 = admin entry only (Source = AdminEntry).
    /// If a score already exists for the same team/hole:
    ///   • Same device → overwrite (admin correcting themselves)
    ///   • Different device + different value → mark IsConflicted = true
    ///   • Different device + same value → accept without conflict
    /// </summary>
    public async Task<ScoreResponse> SubmitAsync(
        Guid orgId, Guid eventId,
        SubmitScoreRequest request,
        CancellationToken ct = default)
    {
        // In turn with the team's phones, which may be syncing this hole (TG1).
        var (evt, team, score) = await _db.TakeTurnAsync(
            WriteTurn.TeamScores(request.TeamId),
            () => SaveScoreAsync(orgId, eventId, request, ct), ct);

        // Phase 3: push real-time update to all connected leaderboard clients.
        //
        // Only once the hole is finished (U1). Per-stroke admin entry saves on
        // every +/-, so publishing here would march the public leaderboard up
        // one stroke at a time — and fire a hole-in-one alert (plus a push) the
        // moment the first stroke made the team gross 1. Editing an
        // already-complete hole still publishes immediately, which is right.
        // SetHoleCompleteAsync is what broadcasts a hole the first time.
        if (!string.IsNullOrEmpty(evt.EventCode) && !score.IsConflicted && score.CompletedAt is not null)
        {
            await _realTime.PublishScoreAsync(
                evt.EventCode, eventId,
                score.TeamId, score.HoleNumber, score.GrossScore,
                team.Name, ct);
        }

        return MapToScoreResponse(score, team.Name);
    }

    /// <summary>The database half of <see cref="SubmitAsync"/>. Runs inside the team's turn.</summary>
    private async Task<(Event Event, Team Team, Score Score)> SaveScoreAsync(
        Guid orgId, Guid eventId, SubmitScoreRequest request, CancellationToken ct)
    {
        var evt = await _db.Events
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        if (evt.Status is not (EventStatus.Active or EventStatus.Scoring))
            throw new ValidationException(
                "Score entry is only available when the event is Active or Scoring.");

        if (request.HoleNumber < 1 || request.HoleNumber > evt.Holes)
            throw new ValidationException(
                $"Hole number must be between 1 and {evt.Holes} for this event.");

        var team = await _db.Teams
            .FirstOrDefaultAsync(t => t.Id == request.TeamId && t.EventId == eventId, ct);

        if (team is null)
            throw new NotFoundException("Team", request.TeamId);

        // The format decides what the golfers' strokes add up to (U8) — the
        // server recomputes rather than trusting the client's arithmetic.
        // Golfers may carry a phone's { drive, approach, putt } split or an
        // organizer-typed total; stored canonically, never as the raw string.
        // The event's options (U8): a per-hole cap and Best Ball's balls counted.
        var rules     = ScoringRules.For(evt.Format, evt.ConfigJson);
        var par       = HolePars.Of(await HolePars.LoadAsync(_db, evt.CourseId, ct), request.HoleNumber);
        var shotsJson = FormatScoring.NormalizeShotsJson(request.PlayerShotsJson, rules, par);
        var gross = FormatScoring.TeamHoleGross(
            rules, request.HoleNumber, par, FormatScoring.ParseShots(shotsJson), request.GrossScore);

        var existing = await _db.Scores
            .FirstOrDefaultAsync(s =>
                s.EventId    == eventId &&
                s.TeamId     == request.TeamId &&
                s.HoleNumber == request.HoleNumber, ct);

        Score score;

        if (existing is not null)
        {
            if (ScoreConflictRules.IsConflict(
                    existing.DeviceId, existing.GrossScore,
                    request.DeviceId,  gross))
            {
                existing.IsConflicted  = true;
                existing.ProposedScore = gross; // surfaced to the admin for approval
                _logger.LogWarning(
                    "Score conflict on event {EventId} team {TeamId} hole {Hole}: " +
                    "device {OldDevice}={Old} vs device {NewDevice}={New}",
                    eventId, request.TeamId, request.HoleNumber,
                    existing.DeviceId, existing.GrossScore,
                    request.DeviceId, gross);
            }
            else
            {
                existing.GrossScore      = gross;
                existing.Putts           = request.Putts;
                existing.PlayerShotsJson = shotsJson;
                existing.DeviceId        = request.DeviceId;
                existing.SubmittedAt     = DateTime.UtcNow;
                existing.IsConflicted    = false;
                existing.ProposedScore   = null;
            }

            score = existing;
        }
        else
        {
            score = new Score
            {
                Id              = Guid.NewGuid(),
                EventId         = eventId,
                TeamId          = request.TeamId,
                HoleNumber      = request.HoleNumber,
                GrossScore      = gross,
                Putts           = request.Putts,
                PlayerShotsJson = shotsJson,
                DeviceId        = request.DeviceId,
                SubmittedAt     = DateTime.UtcNow,
                Source          = ScoreSource.AdminEntry,
                IsConflicted    = false,
            };
            _db.Scores.Add(score);
        }

        await _db.SaveChangesAsync(ct);
        return (evt, team, score);
    }

    // ── LIST ───────────────────────────────────────────────────────────────────

    public async Task<List<ScoreResponse>> GetAllAsync(
        Guid orgId, Guid eventId, CancellationToken ct = default)
    {
        var eventExists = await _db.Events
            .AnyAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (!eventExists)
            throw new NotFoundException("Event", eventId);

        var scores = await _db.Scores
            .AsNoTracking()
            .Include(s => s.Team)
            .Where(s => s.EventId == eventId)
            .OrderBy(s => s.Team.Name)
            .ThenBy(s => s.HoleNumber)
            .ToListAsync(ct);

        return scores.Select(s => MapToScoreResponse(s, s.Team.Name)).ToList();
    }

    // ── SCORECARD ──────────────────────────────────────────────────────────────

    /// <summary>
    /// Returns all holes for the team — scored holes have a GrossScore, unscored are null.
    /// Par comes from the attached course, defaulting to 4 if no course is set.
    /// </summary>
    public async Task<ScorecardResponse> GetScorecardAsync(
        Guid orgId, Guid eventId, Guid teamId, CancellationToken ct = default)
    {
        var evt = await _db.Events
            .AsNoTracking()
            .Include(e => e.Course)
                .ThenInclude(c => c!.Holes.OrderBy(h => h.HoleNumber))
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        var team = await _db.Teams
            .AsNoTracking()
            .FirstOrDefaultAsync(t => t.Id == teamId && t.EventId == eventId, ct);

        if (team is null)
            throw new NotFoundException("Team", teamId);

        var teamScores = await _db.Scores
            .AsNoTracking()
            .Where(s => s.EventId == eventId && s.TeamId == teamId)
            .ToListAsync(ct);

        var parByHole = evt.Course?.Holes
            .ToDictionary(h => (int)h.HoleNumber, h => (int)h.Par)
            ?? Enumerable.Range(1, evt.Holes).ToDictionary(n => n, _ => 4);

        var scoreByHole = teamScores.ToDictionary(s => (int)s.HoleNumber);

        var holes = Enumerable.Range(1, evt.Holes).Select(n =>
        {
            scoreByHole.TryGetValue(n, out var s);
            return new ScorecardHoleEntry
            {
                HoleNumber      = (short)n,
                Par             = (short)parByHole.GetValueOrDefault(n, 4),
                GrossScore      = s?.GrossScore,
                Putts           = s?.Putts,
                PlayerShotsJson = s?.PlayerShotsJson,
                HasConflict     = s?.IsConflicted ?? false,
                ProposedScore   = s?.ProposedScore,
                CompletedAt     = s?.CompletedAt,
            };
        }).ToList();

        // Measured the way the format counts (U8): an aggregate Stroke/
        // Stableford row carries one par per golfer, and Stableford is points
        // per golfer — same rules as the leaderboard (LeaderboardCalculator).
        var grossTotal = teamScores.Sum(s => (int)s.GrossScore);
        var rules      = ScoringRules.For(evt.Format, evt.ConfigJson);
        var parTotal   = teamScores.Sum(s => FormatScoring.TeamHolePar(
            rules, s.HoleNumber, FormatScoring.ParseShots(s.PlayerShotsJson),
            parByHole.GetValueOrDefault(s.HoleNumber, 4)));
        var stableford = evt.Format == EventFormat.Stableford
            ? teamScores.Sum(s => FormatScoring.TeamStablefordPoints(
                FormatScoring.ParseShots(s.PlayerShotsJson),
                parByHole.GetValueOrDefault(s.HoleNumber, 4), s.GrossScore))
            : 0;

        return new ScorecardResponse
        {
            TeamId        = teamId,
            TeamName      = team.Name,
            Holes         = holes,
            GrossTotal    = grossTotal,
            ParTotal      = parTotal,
            ToPar         = grossTotal - parTotal,
            StablefordPoints = stableford,
            Format        = evt.Format.ToString(),
            HolesComplete = teamScores.Count,
            HasConflicts  = teamScores.Any(s => s.IsConflicted),
        };
    }

    // ── HOLE COMPLETION ────────────────────────────────────────────────────────

    /// <summary>
    /// Marks a hole finished, or reopens it for editing.
    ///
    /// Separate from submitting a score because the two happen at different
    /// moments: the admin transcribing a paper card auto-saves each golfer's
    /// strokes as they type, then says "done" once. Reopening ("Edit Score")
    /// clears the mark without touching the score itself.
    /// </summary>
    public async Task<ScorecardHoleEntry> SetHoleCompleteAsync(
        Guid orgId, Guid eventId, Guid teamId, short holeNumber,
        bool complete, CancellationToken ct = default)
    {
        var evt = await _db.Events
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        if (holeNumber < 1 || holeNumber > evt.Holes)
            throw new ValidationException(
                $"Hole number must be between 1 and {evt.Holes} for this event.");

        var team = await _db.Teams
            .FirstOrDefaultAsync(t => t.Id == teamId && t.EventId == eventId, ct);

        if (team is null)
            throw new NotFoundException("Team", teamId);

        var score = await _db.Scores
            .FirstOrDefaultAsync(s =>
                s.EventId    == eventId &&
                s.TeamId     == teamId &&
                s.HoleNumber == holeNumber, ct);

        // Nothing to complete: a hole with no strokes recorded isn't finished,
        // it's empty. Reject rather than create a phantom zero-score row.
        if (score is null)
            throw new ValidationException(
                $"Hole {holeNumber} has no score yet — enter strokes before marking it complete.");

        score.CompletedAt = complete ? DateTime.UtcNow : null;
        await _db.SaveChangesAsync(ct);

        // Completion is what moves the public leaderboard (U1) — the per-stroke
        // saves that got the hole here deliberately stayed silent.
        if (!string.IsNullOrEmpty(evt.EventCode) && !score.IsConflicted)
        {
            if (complete)
            {
                // The only path that can raise a hole-in-one alert, so a genuine
                // ace fires exactly once: when the hole is declared finished.
                await _realTime.PublishScoreAsync(
                    evt.EventCode, eventId,
                    score.TeamId, score.HoleNumber, score.GrossScore,
                    team.Name, ct);
            }
            else
            {
                // Reopening drops the hole from standings, so the leaderboard
                // still has to be recomputed. An empty accepted-scores list
                // skips the hole-in-one loop and just requests the coalesced
                // refresh — "recalculate without this hole".
                await _realTime.PublishLeaderboardAsync(evt.EventCode, eventId, [], ct);
            }
        }

        var par = await _db.Events
            .Where(e => e.Id == eventId)
            .Select(e => e.Course!.Holes
                .Where(h => h.HoleNumber == holeNumber)
                .Select(h => (short?)h.Par)
                .FirstOrDefault())
            .FirstOrDefaultAsync(ct);

        return new ScorecardHoleEntry
        {
            HoleNumber      = score.HoleNumber,
            Par             = par ?? 4,
            GrossScore      = score.GrossScore,
            Putts           = score.Putts,
            PlayerShotsJson = score.PlayerShotsJson,
            HasConflict     = score.IsConflicted,
            ProposedScore   = score.ProposedScore,
            CompletedAt     = score.CompletedAt,
        };
    }

    // ── UPDATE ─────────────────────────────────────────────────────────────────

    public async Task<ScoreResponse> UpdateAsync(
        Guid orgId, Guid eventId, Guid scoreId,
        UpdateScoreRequest request, CancellationToken ct = default)
    {
        var score = await _db.Scores
            .Include(s => s.Team)
            .FirstOrDefaultAsync(s => s.Id == scoreId && s.EventId == eventId, ct);

        if (score is null)
            throw new NotFoundException("Score", scoreId);

        var evt = await _db.Events
            .Where(e => e.Id == eventId && e.OrgId == orgId)
            .Select(e => new { e.Format, e.ConfigJson, e.CourseId })
            .FirstOrDefaultAsync(ct);

        if (evt is null)
            throw new ForbiddenException();

        var rules = ScoringRules.For(evt.Format, evt.ConfigJson);
        var par   = HolePars.Of(await HolePars.LoadAsync(_db, evt.CourseId, ct), score.HoleNumber);

        if (request.GrossScore.HasValue)       score.GrossScore      = request.GrossScore.Value;
        if (request.Putts.HasValue)            score.Putts           = request.Putts;
        if (request.PlayerShotsJson is not null)
            score.PlayerShotsJson = FormatScoring.NormalizeShotsJson(request.PlayerShotsJson, rules, par);

        // Same rule as SubmitAsync: a recorded breakdown decides the gross (U8).
        score.GrossScore = FormatScoring.TeamHoleGross(
            rules, score.HoleNumber, par, FormatScoring.ParseShots(score.PlayerShotsJson), score.GrossScore);

        // Admin correction is authoritative — clears any conflict and proposed value
        score.IsConflicted  = false;
        score.ProposedScore = null;

        await _db.SaveChangesAsync(ct);

        // Push the correction so the leaderboard and the team's device reflect it.
        await PublishScoreChangeAsync(score, ct);

        return MapToScoreResponse(score, score.Team.Name);
    }

    // ── RESOLVE CONFLICT ───────────────────────────────────────────────────────

    public async Task<ScoreResponse> ResolveConflictAsync(
        Guid orgId, Guid eventId, Guid scoreId,
        ResolveConflictRequest request, CancellationToken ct = default)
    {
        var score = await _db.Scores
            .Include(s => s.Team)
            .FirstOrDefaultAsync(s =>
                s.Id      == scoreId &&
                s.EventId == eventId &&
                s.IsConflicted, ct);

        if (score is null)
            throw new NotFoundException(
                "Conflicted score not found. It may already have been resolved.");

        var eventBelongs = await _db.Events
            .AnyAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (!eventBelongs)
            throw new ForbiddenException();

        score.GrossScore    = request.AcceptedScore;
        score.IsConflicted  = false;
        score.ProposedScore = null;
        score.SubmittedAt   = DateTime.UtcNow;

        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Resolved score conflict on event {EventId} team {TeamId} hole {Hole}: accepted {Score}",
            eventId, score.TeamId, score.HoleNumber, request.AcceptedScore);

        // Push the resolution so the leaderboard and the team's device reflect it.
        await PublishScoreChangeAsync(score, ct);

        return MapToScoreResponse(score, score.Team.Name);
    }

    // ── QR COLLECT ────────────────────────────────────────────────────────────

    /// <summary>
    /// Admin submits a QR-scanned scorecard at the 18th green: the fallback when
    /// a team had no signal. Checks the payload's structure, then imports the
    /// hole scores.
    ///
    /// PAYLOAD FORMAT v1 (built by apps/mobile/src/lib/qrPayload.ts):
    ///   Base64 (UTF-8) of JSON { v, ec, tid, tn, did, ts, part?, total?, scores:[{h,g,p}] }
    ///   Each part of a two-part card imports on its own.
    ///
    /// NO SIGNATURE, by design (problemList D22). The old HMAC was keyed with
    /// public values (event code + team id), so it stopped nothing; the phone and
    /// this method computed it differently, so every real import was rejected.
    /// Golfers enter their own scores; the QR only has to carry them. A leftover
    /// "sig" field from an old payload is ignored. "did" is the phone's card ID
    /// (BatchSyncRequest.CardId), never its device ID. The shared fixture
    /// apps/api-tests/Fixtures/qr-payload-v1.txt keeps the two sides in step.
    /// </summary>
    public async Task<QrCollectResponse> QrCollectAsync(
        Guid orgId, Guid eventId,
        QrCollectRequest request,
        CancellationToken ct = default)
    {
        // ── 1. DECODE PAYLOAD ────────────────────────────────────────────────
        string json;
        try
        {
            var bytes = Convert.FromBase64String(request.Payload);
            json = Encoding.UTF8.GetString(bytes);
        }
        catch
        {
            throw new ValidationException("QR payload is not valid Base64.");
        }

        QrPayload payload;
        try
        {
            payload = JsonSerializer.Deserialize<QrPayload>(json,
                new JsonSerializerOptions { PropertyNameCaseInsensitive = true })
                ?? throw new Exception("null result");
        }
        catch
        {
            throw new ValidationException("QR payload JSON is malformed.");
        }

        if (payload.V != 1)
            throw new ValidationException($"Unsupported QR payload version {payload.V}.");

        // An unreadable team ID is reported by the import, after the event checks.
        var hasTeamId = Guid.TryParse(payload.Tid, out var teamId);
        var (evt, response) = await _db.TakeTurnAsync(
            WriteTurn.TeamScores(teamId),
            () => ImportCardAsync(orgId, eventId, payload, hasTeamId, teamId, ct), ct);

        // A connected board doesn't poll, so without this it never showed an
        // imported card. Conflicts count too: they take a hole off the board.
        // No accepted scores are passed, so the whole round arriving at once
        // can't raise hole-in-one alerts.
        if (response.ScoresImported + response.Conflicts > 0 && !string.IsNullOrEmpty(evt.EventCode))
            await _realTime.PublishLeaderboardAsync(evt.EventCode, eventId, [], ct);

        return response;
    }

    /// <summary>The database half of a card import. Runs inside the team's turn.</summary>
    private async Task<(Event Event, QrCollectResponse Response)> ImportCardAsync(
        Guid orgId, Guid eventId, QrPayload payload, bool hasTeamId, Guid teamId, CancellationToken ct)
    {
        // ── 2. VERIFY EVENT ──────────────────────────────────────────────────
        var evt = await _db.Events
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        if (!evt.EventCode.Equals(payload.Ec, StringComparison.OrdinalIgnoreCase))
            throw new ValidationException("QR code was generated for a different event.");

        if (evt.Status is not (EventStatus.Active or EventStatus.Scoring or EventStatus.Completed))
            throw new ValidationException("QR score collection is only available for Active, Scoring, or Completed events.");

        // ── 3. VERIFY TEAM ───────────────────────────────────────────────────
        if (!hasTeamId)
            throw new ValidationException("QR payload contains an invalid team ID.");

        var team = await _db.Teams
            .FirstOrDefaultAsync(t => t.Id == teamId && t.EventId == eventId, ct);

        if (team is null)
            throw new NotFoundException("Team", teamId);

        // ── 4. IMPORT SCORES ─────────────────────────────────────────────────
        var existing = await _db.Scores
            .Where(s => s.EventId == eventId && s.TeamId == teamId)
            .ToDictionaryAsync(s => (int)s.HoleNumber, ct);

        var imported  = 0;
        var conflicts = new List<QrCollectConflictDto>();

        foreach (var entry in payload.Scores ?? [])
        {
            if (entry.H < 1 || entry.H > evt.Holes || entry.G < 1 || entry.G > 20)
                continue;

            if (existing.TryGetValue(entry.H, out var current))
            {
                // A card that disagrees with the desk is a conflict like any
                // other: the recorded score stays authoritative, and the card's
                // number is kept as the proposal so the desk can approve it.
                // Without it the desk could only keep its own value, and after
                // the round closes (Completed blocks typed entry) the card's
                // number had no way in at all.
                //
                // A hole already conflicted with a proposal (a phone sync got
                // there first) keeps that one. A hole conflicted WITHOUT one —
                // flagged by a QR import before proposals were stored — takes
                // this card's number, so re-importing the card repairs it.
                if (current.GrossScore != entry.G &&
                    (!current.IsConflicted || current.ProposedScore is null))
                {
                    current.IsConflicted  = true;
                    current.ProposedScore = (short)entry.G;
                    conflicts.Add(new QrCollectConflictDto
                    {
                        HoleNumber    = (short)entry.H,
                        ExistingScore = current.GrossScore,
                        QrScore       = (short)entry.G,
                    });
                }
                else if (!current.IsConflicted)
                {
                    current.Putts    = entry.P.HasValue ? (short)entry.P.Value : current.Putts;
                    current.SyncedAt = DateTime.UtcNow;
                    current.Source   = ScoreSource.QrTransfer;
                    imported++;
                }
            }
            else
            {
                _db.Scores.Add(new Score
                {
                    Id           = Guid.NewGuid(),
                    EventId      = eventId,
                    TeamId       = teamId,
                    HoleNumber   = (short)entry.H,
                    GrossScore   = (short)entry.G,
                    Putts        = entry.P.HasValue ? (short)entry.P.Value : null,
                    DeviceId     = payload.Did ?? "qr-transfer",
                    SubmittedAt  = DateTime.UtcNow,
                    SyncedAt     = DateTime.UtcNow,
                    Source       = ScoreSource.QrTransfer,
                    IsConflicted = false,
                    // A hole the golfer finished on their phone and handed over
                    // by QR is complete by definition (U1) — same reasoning as
                    // MobileService's sync path.
                    CompletedAt  = DateTime.UtcNow,
                });
                imported++;
            }
        }

        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "QR collect for event {EventId} team '{TeamName}': {Imported} imported, {Conflicts} conflicts",
            eventId, team.Name, imported, conflicts.Count);

        return (evt, new QrCollectResponse
        {
            TeamId          = teamId,
            TeamName        = team.Name,
            ScoresImported  = imported,
            Conflicts       = conflicts.Count,
            ConflictDetails = conflicts,
        });
    }

    // ── PRIVATE ────────────────────────────────────────────────────────────────

    /// <summary>
    /// Broadcasts a ScoreUpdated for an admin correction/resolution so the live
    /// leaderboard and the team's mobile devices pick it up. Skips conflicted
    /// scores (they're excluded from standings until resolved) and holes that
    /// aren't finished yet (they're excluded too — see SubmitAsync).
    /// </summary>
    private async Task PublishScoreChangeAsync(Score score, CancellationToken ct)
    {
        if (score.IsConflicted || score.CompletedAt is null) return;

        var evt = await _db.Events
            .Where(e => e.Id == score.EventId)
            .Select(e => new { e.EventCode })
            .FirstOrDefaultAsync(ct);

        if (evt is null || string.IsNullOrEmpty(evt.EventCode)) return;

        await _realTime.PublishScoreAsync(
            evt.EventCode, score.EventId,
            score.TeamId, score.HoleNumber, score.GrossScore,
            score.Team.Name, ct);
    }

    private static ScoreResponse MapToScoreResponse(Score s, string teamName) => new()
    {
        Id            = s.Id,
        EventId       = s.EventId,
        TeamId        = s.TeamId,
        TeamName      = teamName,
        HoleNumber    = s.HoleNumber,
        GrossScore    = s.GrossScore,
        Putts         = s.Putts,
        SubmittedAt   = s.SubmittedAt,
        SyncedAt      = s.SyncedAt,
        Source        = s.Source.ToString(),
        IsConflicted  = s.IsConflicted,
        ProposedScore = s.ProposedScore,
    };

    // ── QR PAYLOAD PRIVATE TYPES ───────────────────────────────────────────────

    private sealed record QrPayload
    {
        [System.Text.Json.Serialization.JsonPropertyName("v")]      public int    V      { get; init; }
        [System.Text.Json.Serialization.JsonPropertyName("ec")]     public string Ec     { get; init; } = string.Empty;
        [System.Text.Json.Serialization.JsonPropertyName("tid")]    public string Tid    { get; init; } = string.Empty;
        [System.Text.Json.Serialization.JsonPropertyName("tn")]     public string? Tn    { get; init; }
        [System.Text.Json.Serialization.JsonPropertyName("did")]    public string? Did   { get; init; }
        [System.Text.Json.Serialization.JsonPropertyName("ts")]     public long   Ts     { get; init; }
        [System.Text.Json.Serialization.JsonPropertyName("scores")] public List<QrPayloadScore>? Scores { get; init; }
    }

    private sealed record QrPayloadScore
    {
        [System.Text.Json.Serialization.JsonPropertyName("h")] public int  H { get; init; }
        [System.Text.Json.Serialization.JsonPropertyName("g")] public int  G { get; init; }
        [System.Text.Json.Serialization.JsonPropertyName("p")] public int? P { get; init; }
    }
}
