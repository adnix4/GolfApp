using GolfFundraiserPro.Api.Common.Images;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Common.Storage;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.RealTime;

namespace GolfFundraiserPro.Api.Features.Sponsors;

public class SponsorService
{
    private readonly ApplicationDbContext _db;
    private readonly IFileStorage         _storage;
    private readonly ILogger<SponsorService> _logger;
    private readonly IRealTimeService     _realTime;

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
    };
    private const long MaxLogoBytes = 2 * 1024 * 1024;

    public SponsorService(
        ApplicationDbContext db, IFileStorage storage,
        ILogger<SponsorService> logger, IRealTimeService realTime,
        RemoteLogoFetcher? remoteLogos = null)
    {
        _db          = db;
        _storage     = storage;
        _logger      = logger;
        _realTime    = realTime;
        _remoteLogos = remoteLogos;
    }

    /// Optional so existing test constructions keep compiling; DI always supplies
    /// it, and when absent a pasted URL is simply stored as typed.
    private readonly RemoteLogoFetcher? _remoteLogos;

    /// <summary>
    /// Bumps the event's SponsorsVersion and broadcasts SponsorsChanged so
    /// connected scoreboards/scorers know their cached sponsor list is stale.
    /// Called after any sponsor create/update/delete/logo change, and after any
    /// hole-challenge create/update/delete: the version is the one signal a
    /// joined phone listens for, and its scorecard refetches challenges on it.
    /// Challenge winners and results do not bump it — the public challenge
    /// payload carries neither (winners are announced by /awards, AW1).
    /// </summary>
    private async Task BumpSponsorsVersionAsync(Guid eventId, CancellationToken ct)
    {
        var evt = await _db.Events.FirstOrDefaultAsync(e => e.Id == eventId, ct);
        if (evt is null) return;

        evt.SponsorsVersion++;
        await _db.SaveChangesAsync(ct);
        await _realTime.SendSponsorsChangedAsync(evt.EventCode, evt.SponsorsVersion, ct);
    }

    // ── SPONSORS ───────────────────────────────────────────────────────────────

    public async Task<SponsorResponse> CreateSponsorAsync(
        Guid orgId, Guid eventId,
        CreateSponsorRequest request, CancellationToken ct = default)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var sponsor = new Sponsor
        {
            Id                  = Guid.NewGuid(),
            EventId             = eventId,
            Name                = request.Name,
            LogoUrl             = request.LogoUrl ?? string.Empty,
            WebsiteUrl          = request.WebsiteUrl,
            Tagline             = request.Tagline,
            Tier                = request.Tier,
            DonationAmountCents = request.DonationAmountCents,
            PlacementsJson      = JsonSerializer.Serialize(request.Placements),
        };

        // A pasted URL is the one ingestion path that never touched our storage,
        // so it could still hand the scorer an SVG or ICO it cannot draw. Pull it
        // in and convert; on any failure the typed URL stands.
        var rehosted = _remoteLogos is null ? null : await _remoteLogos.TryRehostAsync(
            sponsor.LogoUrl, "sponsor-logos", $"{sponsor.Id}-{DateTime.UtcNow.Ticks}", ct);
        if (rehosted is not null) sponsor.LogoUrl = rehosted;

        _db.Sponsors.Add(sponsor);
        await _db.SaveChangesAsync(ct);
        await BumpSponsorsVersionAsync(eventId, ct);

        _logger.LogInformation(
            "Created sponsor '{Name}' ({Tier}) for event {EventId}",
            sponsor.Name, sponsor.Tier, eventId);

        return MapToSponsorResponse(sponsor);
    }

    public async Task<List<SponsorResponse>> GetAllSponsorsAsync(
        Guid orgId, Guid eventId, CancellationToken ct = default)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var sponsors = await _db.Sponsors
            .AsNoTracking()
            .Where(s => s.EventId == eventId)
            .OrderBy(s => s.Tier)
            .ThenBy(s => s.Name)
            .ToListAsync(ct);

        return sponsors.Select(MapToSponsorResponse).ToList();
    }

    public async Task<SponsorResponse> UpdateSponsorAsync(
        Guid orgId, Guid eventId, Guid sponsorId,
        UpdateSponsorRequest request, CancellationToken ct = default)
    {
        var sponsor = await GetSponsorAsync(orgId, eventId, sponsorId, ct);

        if (request.Name       is not null) sponsor.Name       = request.Name;
        if (request.LogoUrl    is not null)
        {
            sponsor.LogoUrl = request.LogoUrl;
            // Same re-host as on create — see the note there.
            var rehostedLogo = _remoteLogos is null ? null : await _remoteLogos.TryRehostAsync(
                sponsor.LogoUrl, "sponsor-logos", $"{sponsor.Id}-{DateTime.UtcNow.Ticks}", ct);
            if (rehostedLogo is not null) sponsor.LogoUrl = rehostedLogo;
        }
        if (request.WebsiteUrl is not null) sponsor.WebsiteUrl = request.WebsiteUrl;
        if (request.Tagline    is not null) sponsor.Tagline    = request.Tagline;
        if (request.Tier.HasValue)          sponsor.Tier       = request.Tier.Value;
        if (request.DonationAmountCents.HasValue) sponsor.DonationAmountCents = request.DonationAmountCents;
        if (request.Placements is not null) sponsor.PlacementsJson = JsonSerializer.Serialize(request.Placements);

        await _db.SaveChangesAsync(ct);
        await BumpSponsorsVersionAsync(eventId, ct);
        return MapToSponsorResponse(sponsor);
    }

    public async Task DeleteSponsorAsync(
        Guid orgId, Guid eventId, Guid sponsorId, CancellationToken ct = default)
    {
        var sponsor = await GetSponsorAsync(orgId, eventId, sponsorId, ct);
        _db.Sponsors.Remove(sponsor);
        await _db.SaveChangesAsync(ct);
        await BumpSponsorsVersionAsync(eventId, ct);
        _logger.LogInformation("Deleted sponsor {SponsorId} from event {EventId}", sponsorId, eventId);
    }

    public async Task<SponsorResponse> UploadSponsorLogoAsync(
        Guid orgId, Guid eventId, Guid sponsorId, IFormFile file, CancellationToken ct = default)
    {
        if (file.Length == 0)
            throw new ValidationException("Uploaded file is empty.");
        if (file.Length > MaxLogoBytes)
            throw new ValidationException("Logo must be 2 MB or smaller.");
        if (!ImageNormalizer.IsSupported(file.ContentType))
            throw new ValidationException("Logo must be PNG, JPEG, WebP, GIF, SVG, or ICO. PNG is recommended.");

        var sponsor = await GetSponsorAsync(orgId, eventId, sponsorId, ct);

        // Every stored logo is normalised to PNG: React Native's Image cannot
        // decode SVG or ICO, so those render as an empty frame on the scorer
        // while looking fine on web and admin. See Common/Images/ImageNormalizer.
        await using var source = file.OpenReadStream();
        await using var png    = await ImageNormalizer.ToPngAsync(source, file.ContentType, ct);
        // Versioned filename → unique URL per upload → immutable-cacheable.
        // The replaced file is deleted after the new one is saved and referenced.
        var filename = $"{sponsorId}-{DateTime.UtcNow.Ticks}{ImageNormalizer.PngExtension}";
        var url = await _storage.SaveAsync(
            "sponsor-logos", filename, png, ImageNormalizer.PngContentType, ct: ct);

        var previousUrl = sponsor.LogoUrl;
        sponsor.LogoUrl = url;
        await _db.SaveChangesAsync(ct);
        await _storage.DeleteAsync(previousUrl, ct);
        await BumpSponsorsVersionAsync(eventId, ct);

        _logger.LogInformation("Logo uploaded for sponsor {SponsorId}: {Url}", sponsorId, sponsor.LogoUrl);
        return MapToSponsorResponse(sponsor);
    }

    // ── HOLE CHALLENGES ────────────────────────────────────────────────────────

    public async Task<ChallengeResponse> CreateChallengeAsync(
        Guid orgId, Guid eventId,
        CreateChallengeRequest request, CancellationToken ct = default)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        if (request.SponsorId.HasValue)
        {
            var sponsorExists = await _db.Sponsors
                .AnyAsync(s => s.Id == request.SponsorId.Value && s.EventId == eventId, ct);
            if (!sponsorExists)
                throw new NotFoundException("Sponsor", request.SponsorId.Value);
        }

        var challenge = new HoleChallenge
        {
            Id               = Guid.NewGuid(),
            EventId          = eventId,
            HoleNumber       = request.HoleNumber,
            ChallengeType    = request.ChallengeType,
            Description      = request.Description,
            PrizeDescription = request.PrizeDescription,
            SponsorId        = request.SponsorId,
        };

        _db.HoleChallenges.Add(challenge);
        await _db.SaveChangesAsync(ct);
        await BumpSponsorsVersionAsync(eventId, ct);

        _logger.LogInformation(
            "Created {Type} challenge on hole {Hole} for event {EventId}",
            challenge.ChallengeType, challenge.HoleNumber?.ToString() ?? "all-day", eventId);

        return await LoadChallengeResponseAsync(challenge.Id, ct);
    }

    public async Task<List<ChallengeResponse>> GetAllChallengesAsync(
        Guid orgId, Guid eventId, CancellationToken ct = default)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var challenges = await _db.HoleChallenges
            .AsNoTracking()
            .Include(c => c.Sponsor)
            .Include(c => c.Results)
                .ThenInclude(r => r.Team)
            .Where(c => c.EventId == eventId)
            .OrderBy(c => c.HoleNumber)
            .ToListAsync(ct);

        var names = await LoadResultPlayerNamesAsync(challenges, ct);
        return challenges.Select(c => MapToChallengeResponse(c, names)).ToList();
    }

    public async Task<ChallengeResponse> UpdateChallengeAsync(
        Guid orgId, Guid eventId, Guid challengeId,
        UpdateChallengeRequest request, CancellationToken ct = default)
    {
        var challenge = await GetChallengeAsync(orgId, eventId, challengeId, ct);

        // As on create: a sponsor of this event, not any organization's (TG2).
        if (request.SponsorId.HasValue
            && !await _db.Sponsors.AnyAsync(s => s.Id == request.SponsorId.Value && s.EventId == eventId, ct))
            throw new NotFoundException("Sponsor", request.SponsorId.Value);

        if (request.HoleNumber.HasValue)          challenge.HoleNumber          = request.HoleNumber;
        if (request.ChallengeType.HasValue)       challenge.ChallengeType        = request.ChallengeType.Value;
        if (request.Description      is not null) challenge.Description          = request.Description;
        if (request.PrizeDescription is not null) challenge.PrizeDescription     = request.PrizeDescription;
        if (request.SponsorId.HasValue)           challenge.SponsorId            = request.SponsorId;
        if (request.DonationAmountCents.HasValue) challenge.DonationAmountCents  = request.DonationAmountCents;

        await _db.SaveChangesAsync(ct);
        await BumpSponsorsVersionAsync(eventId, ct);
        return await LoadChallengeResponseAsync(challenge.Id, ct);
    }

    public async Task DeleteChallengeAsync(
        Guid orgId, Guid eventId, Guid challengeId, CancellationToken ct = default)
    {
        var challenge = await GetChallengeAsync(orgId, eventId, challengeId, ct);
        _db.HoleChallenges.Remove(challenge);
        await _db.SaveChangesAsync(ct);
        await BumpSponsorsVersionAsync(eventId, ct);
        _logger.LogInformation("Deleted challenge {ChallengeId} from event {EventId}", challengeId, eventId);
    }

    public async Task<ChallengeResponse> UpsertChallengeByHoleAsync(
        Guid orgId, Guid eventId, short holeNumber,
        UpsertChallengeByHoleRequest request, CancellationToken ct = default)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        Guid? sponsorId = null;
        if (!string.IsNullOrWhiteSpace(request.SponsorName))
        {
            var sponsor = await _db.Sponsors
                .Where(s => s.EventId == eventId)
                .FirstOrDefaultAsync(
                    s => s.Name.ToLower() == request.SponsorName.ToLower(), ct);
            sponsorId = sponsor?.Id;
        }

        var existing = await _db.HoleChallenges
            .FirstOrDefaultAsync(c => c.EventId == eventId && c.HoleNumber == holeNumber, ct);

        var sponsorName    = NullIfBlank(request.SponsorName);
        var sponsorLogoUrl = NullIfBlank(request.SponsorLogoUrl);

        // A typed logo URL reaches the phone's scorecard through the public
        // challenges endpoint, and React Native's Image cannot draw SVG or ICO.
        // Pull it in and convert to PNG like a pasted sponsor logo (see
        // CreateSponsorAsync); on any failure, or when it is already one of
        // ours, the URL stands as typed.
        var rehosted = _remoteLogos is null ? null : await _remoteLogos.TryRehostAsync(
            sponsorLogoUrl, "sponsor-logos", $"challenge-{eventId}-{holeNumber}-{DateTime.UtcNow.Ticks}", ct);
        if (rehosted is not null) sponsorLogoUrl = rehosted;

        if (existing is not null)
        {
            existing.Description         = request.Description;
            if (request.ChallengeType is { } type)
                existing.ChallengeType   = type;
            existing.SponsorId           = sponsorId;
            existing.SponsorName         = sponsorName;
            existing.SponsorLogoUrl      = sponsorLogoUrl;
            existing.DonationAmountCents = request.DonationAmountCents;
            await _db.SaveChangesAsync(ct);
            await BumpSponsorsVersionAsync(eventId, ct);
            return await LoadChallengeResponseAsync(existing.Id, ct);
        }

        var challenge = new HoleChallenge
        {
            Id                  = Guid.NewGuid(),
            EventId             = eventId,
            HoleNumber          = holeNumber,
            ChallengeType       = request.ChallengeType ?? ChallengeType.ClosestToPin,
            Description         = request.Description,
            SponsorId           = sponsorId,
            SponsorName         = sponsorName,
            SponsorLogoUrl      = sponsorLogoUrl,
            DonationAmountCents = request.DonationAmountCents,
        };

        _db.HoleChallenges.Add(challenge);
        await _db.SaveChangesAsync(ct);
        await BumpSponsorsVersionAsync(eventId, ct);

        _logger.LogInformation(
            "Upserted challenge on hole {Hole} for event {EventId}", holeNumber, eventId);

        return await LoadChallengeResponseAsync(challenge.Id, ct);
    }

    public async Task DeleteChallengeByHoleAsync(
        Guid orgId, Guid eventId, short holeNumber, CancellationToken ct = default)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var challenge = await _db.HoleChallenges
            .FirstOrDefaultAsync(c => c.EventId == eventId && c.HoleNumber == holeNumber, ct);

        if (challenge is null)
            throw new NotFoundException($"No challenge found on hole {holeNumber} for this event.");

        _db.HoleChallenges.Remove(challenge);
        await _db.SaveChangesAsync(ct);
        await BumpSponsorsVersionAsync(eventId, ct);
        _logger.LogInformation(
            "Deleted challenge on hole {Hole} from event {EventId}", holeNumber, eventId);
    }

    // ── CHALLENGE RESULTS ──────────────────────────────────────────────────────

    public async Task<ChallengeResultResponse> RecordResultAsync(
        Guid orgId, Guid eventId, Guid challengeId,
        RecordChallengeResultRequest request, CancellationToken ct = default)
    {
        var challenge = await GetChallengeAsync(orgId, eventId, challengeId, ct);

        var team = await _db.Teams
            .FirstOrDefaultAsync(t => t.Id == request.TeamId && t.EventId == eventId, ct);

        if (team is null)
            throw new NotFoundException("Team", request.TeamId);

        var playerName = await RequirePlayerOnTeamAsync(eventId, request.TeamId, request.PlayerId, ct);

        var result = new ChallengeResult
        {
            Id          = Guid.NewGuid(),
            ChallengeId = challenge.Id,
            TeamId      = request.TeamId,
            PlayerId    = request.PlayerId,
            ResultValue = request.ResultValue,
            ResultNotes = request.ResultNotes,
            RecordedAt  = DateTime.UtcNow,
        };

        _db.ChallengeResults.Add(result);
        await _db.SaveChangesAsync(ct);

        return MapToChallengeResultResponse(result, team.Name, playerName);
    }

    /// <summary>
    /// Makes the given team (and optionally player) the challenge's winner.
    /// An existing winner row is overwritten in place rather than deleted and
    /// re-added, so the one-winner unique index is never briefly violated.
    /// </summary>
    public async Task<ChallengeResponse> SetWinnerAsync(
        Guid orgId, Guid eventId, Guid challengeId,
        SetChallengeWinnerRequest request, CancellationToken ct = default)
    {
        var challenge = await GetChallengeAsync(orgId, eventId, challengeId, ct);

        var teamExists = await _db.Teams.AnyAsync(t => t.Id == request.TeamId && t.EventId == eventId, ct);
        if (!teamExists)
            throw new NotFoundException("Team", request.TeamId);

        await RequirePlayerOnTeamAsync(eventId, request.TeamId, request.PlayerId, ct);

        var isTest = await _db.Events
            .Where(e => e.Id == eventId)
            .Select(e => e.IsTestMode)
            .FirstAsync(ct);

        var winner = await _db.ChallengeResults
            .FirstOrDefaultAsync(r => r.ChallengeId == challenge.Id && r.IsWinner, ct);
        if (winner is null)
        {
            winner = new ChallengeResult
            {
                Id          = Guid.NewGuid(),
                ChallengeId = challenge.Id,
                IsWinner    = true,
            };
            _db.ChallengeResults.Add(winner);
        }

        winner.TeamId      = request.TeamId;
        winner.PlayerId    = request.PlayerId;
        winner.ResultValue = request.ResultValue;
        winner.ResultNotes = string.IsNullOrWhiteSpace(request.ResultNotes) ? null : request.ResultNotes.Trim();
        winner.RecordedAt  = DateTime.UtcNow;
        winner.IsTest      = isTest;

        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Set winner of challenge {ChallengeId} in event {EventId} to team {TeamId}",
            challengeId, eventId, request.TeamId);

        return await LoadChallengeResponseAsync(challenge.Id, ct);
    }

    /// <summary>Removes the challenge's winner. Other recorded results are kept.</summary>
    public async Task<ChallengeResponse> ClearWinnerAsync(
        Guid orgId, Guid eventId, Guid challengeId, CancellationToken ct = default)
    {
        var challenge = await GetChallengeAsync(orgId, eventId, challengeId, ct);

        var winners = await _db.ChallengeResults
            .Where(r => r.ChallengeId == challenge.Id && r.IsWinner)
            .ToListAsync(ct);
        if (winners.Count > 0)
        {
            _db.ChallengeResults.RemoveRange(winners);
            await _db.SaveChangesAsync(ct);
        }

        return await LoadChallengeResponseAsync(challenge.Id, ct);
    }

    /// <summary>
    /// Null when no player was named. Otherwise the player's display name,
    /// after checking they are on that team in this event — a result must not
    /// credit a golfer from another team.
    /// </summary>
    private async Task<string?> RequirePlayerOnTeamAsync(
        Guid eventId, Guid teamId, Guid? playerId, CancellationToken ct)
    {
        if (!playerId.HasValue) return null;

        var player = await _db.Players
            .AsNoTracking()
            .Where(p => p.Id == playerId.Value && p.EventId == eventId)
            .Select(p => new { p.TeamId, p.FirstName, p.LastName })
            .FirstOrDefaultAsync(ct);

        if (player is null)
            throw new NotFoundException("Player", playerId.Value);
        if (player.TeamId != teamId)
            throw new ValidationException("That golfer is not on the selected team.");

        return $"{player.FirstName} {player.LastName}".Trim();
    }

    public async Task<List<ChallengeResultResponse>> GetResultsAsync(
        Guid orgId, Guid eventId, Guid challengeId, CancellationToken ct = default)
    {
        await GetChallengeAsync(orgId, eventId, challengeId, ct);

        var results = await _db.ChallengeResults
            .AsNoTracking()
            .Include(r => r.Team)
            .Where(r => r.ChallengeId == challengeId)
            .OrderBy(r => r.ResultValue)
            .ToListAsync(ct);

        var playerIds = results
            .Where(r => r.PlayerId.HasValue)
            .Select(r => r.PlayerId!.Value)
            .Distinct()
            .ToList();

        var playerNames = await _db.Players
            .AsNoTracking()
            .Where(p => playerIds.Contains(p.Id))
            .ToDictionaryAsync(p => p.Id, p => $"{p.FirstName} {p.LastName}", ct);

        return results.Select(r =>
        {
            playerNames.TryGetValue(r.PlayerId ?? Guid.Empty, out var name);
            return MapToChallengeResultResponse(r, r.Team.Name, name);
        }).ToList();
    }

    // ── DONATIONS ──────────────────────────────────────────────────────────────

    public async Task<DonationResponse> RecordDonationAsync(
        Guid orgId, Guid eventId,
        RecordDonationRequest request, CancellationToken ct = default)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var donation = new Donation
        {
            Id          = Guid.NewGuid(),
            EventId     = eventId,
            DonorName   = request.DonorName,
            DonorEmail  = request.DonorEmail.ToLowerInvariant(),
            AmountCents = request.AmountCents,
            ReceiptSent = false,
            CreatedAt   = DateTime.UtcNow,
        };

        _db.Donations.Add(donation);
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Recorded donation of {Amount} cents from '{Donor}' for event {EventId}",
            request.AmountCents, request.DonorName, eventId);

        return MapToDonationResponse(donation);
    }

    public async Task<List<DonationResponse>> GetAllDonationsAsync(
        Guid orgId, Guid eventId, CancellationToken ct = default)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var donations = await _db.Donations
            .AsNoTracking()
            .Where(d => d.EventId == eventId)
            .OrderByDescending(d => d.CreatedAt)
            .ToListAsync(ct);

        return donations.Select(MapToDonationResponse).ToList();
    }

    public async Task<DonationResponse> UpdateDonationAsync(
        Guid orgId, Guid eventId, Guid donationId,
        UpdateDonationRequest request, CancellationToken ct = default)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var donation = await _db.Donations
            .FirstOrDefaultAsync(d => d.Id == donationId && d.EventId == eventId, ct);

        if (donation is null)
            throw new NotFoundException("Donation", donationId);

        if (request.DonorName   is not null)  donation.DonorName   = request.DonorName;
        if (request.DonorEmail  is not null)  donation.DonorEmail  = request.DonorEmail.ToLowerInvariant();
        if (request.AmountCents.HasValue)      donation.AmountCents = request.AmountCents.Value;
        if (request.ReceiptSent.HasValue)      donation.ReceiptSent = request.ReceiptSent.Value;

        await _db.SaveChangesAsync(ct);
        return MapToDonationResponse(donation);
    }

    // ── PRIVATE HELPERS ────────────────────────────────────────────────────────

    private async Task VerifyEventOwnershipAsync(Guid orgId, Guid eventId, CancellationToken ct)
    {
        var exists = await _db.Events.AnyAsync(e => e.Id == eventId && e.OrgId == orgId, ct);
        if (!exists)
            throw new NotFoundException("Event", eventId);
    }

    private async Task<Sponsor> GetSponsorAsync(
        Guid orgId, Guid eventId, Guid sponsorId, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var sponsor = await _db.Sponsors
            .FirstOrDefaultAsync(s => s.Id == sponsorId && s.EventId == eventId, ct);

        if (sponsor is null)
            throw new NotFoundException("Sponsor", sponsorId);

        return sponsor;
    }

    private async Task<HoleChallenge> GetChallengeAsync(
        Guid orgId, Guid eventId, Guid challengeId, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var challenge = await _db.HoleChallenges
            .FirstOrDefaultAsync(c => c.Id == challengeId && c.EventId == eventId, ct);

        if (challenge is null)
            throw new NotFoundException("HoleChallenge", challengeId);

        return challenge;
    }

    private async Task<ChallengeResponse> LoadChallengeResponseAsync(
        Guid challengeId, CancellationToken ct)
    {
        var challenge = await _db.HoleChallenges
            .Include(c => c.Sponsor)
            .Include(c => c.Results).ThenInclude(r => r.Team)
            .FirstAsync(c => c.Id == challengeId, ct);

        var names = await LoadResultPlayerNamesAsync([challenge], ct);

        return MapToChallengeResponse(challenge, names);
    }

    private static string? NullIfBlank(string? value) =>
        string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    private static SponsorResponse MapToSponsorResponse(Sponsor s)
    {
        var placements = new SponsorPlacementsDto();
        try
        {
            if (!string.IsNullOrWhiteSpace(s.PlacementsJson))
                placements = JsonSerializer.Deserialize<SponsorPlacementsDto>(s.PlacementsJson, JsonOpts)
                             ?? new SponsorPlacementsDto();
        }
        catch { /* return empty placements on bad JSON */ }

        return new SponsorResponse
        {
            Id                  = s.Id,
            EventId             = s.EventId,
            Name                = s.Name,
            LogoUrl             = s.LogoUrl,
            WebsiteUrl          = s.WebsiteUrl,
            Tagline             = s.Tagline,
            Tier                = s.Tier.ToString(),
            DonationAmountCents = s.DonationAmountCents,
            Placements          = placements,
        };
    }

    /// <summary>Display names of every golfer named on these challenges' results (one query).</summary>
    private async Task<IReadOnlyDictionary<Guid, string>> LoadResultPlayerNamesAsync(
        IEnumerable<HoleChallenge> challenges, CancellationToken ct)
    {
        var ids = challenges
            .SelectMany(c => c.Results)
            .Where(r => r.PlayerId.HasValue)
            .Select(r => r.PlayerId!.Value)
            .Distinct()
            .ToList();
        if (ids.Count == 0) return new Dictionary<Guid, string>();

        return await _db.Players
            .AsNoTracking()
            .Where(p => ids.Contains(p.Id))
            .ToDictionaryAsync(p => p.Id, p => $"{p.FirstName} {p.LastName}".Trim(), ct);
    }

    private static ChallengeResponse MapToChallengeResponse(
        HoleChallenge c, IReadOnlyDictionary<Guid, string> playerNames)
    {
        ChallengeResultResponse Map(ChallengeResult r) => MapToChallengeResultResponse(
            r, r.Team.Name,
            r.PlayerId is { } pid && playerNames.TryGetValue(pid, out var n) ? n : null);

        var winner = c.Results.FirstOrDefault(r => r.IsWinner);
        return new ChallengeResponse
        {
            Id                  = c.Id,
            EventId             = c.EventId,
            HoleNumber          = c.HoleNumber,
            ChallengeType       = c.ChallengeType.ToString(),
            Description         = c.Description,
            PrizeDescription    = c.PrizeDescription,
            SponsorId           = c.SponsorId,
            SponsorName         = c.SponsorName ?? c.Sponsor?.Name,
            SponsorLogoUrl      = c.SponsorLogoUrl ?? c.Sponsor?.LogoUrl,
            DonationAmountCents = c.DonationAmountCents,
            Results             = c.Results.Select(Map).ToList(),
            Winner              = winner is null ? null : Map(winner),
        };
    }

    private static ChallengeResultResponse MapToChallengeResultResponse(
        ChallengeResult r, string teamName, string? playerName) => new()
    {
        Id          = r.Id,
        ChallengeId = r.ChallengeId,
        TeamId      = r.TeamId,
        TeamName    = teamName,
        PlayerId    = r.PlayerId,
        PlayerName  = playerName,
        ResultValue = r.ResultValue,
        ResultNotes = r.ResultNotes,
        RecordedAt  = r.RecordedAt,
        IsWinner    = r.IsWinner,
    };

    private static DonationResponse MapToDonationResponse(Donation d) => new()
    {
        Id          = d.Id,
        EventId     = d.EventId,
        DonorName   = d.DonorName,
        DonorEmail  = d.DonorEmail,
        AmountCents = d.AmountCents,
        ReceiptSent = d.ReceiptSent,
        CreatedAt   = d.CreatedAt,
    };
}
