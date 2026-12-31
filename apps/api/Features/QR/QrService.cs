using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.EntityFrameworkCore;
using QRCoder;
using GolfFundraiserPro.Api.Common;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Players;

namespace GolfFundraiserPro.Api.Features.QR;

public class QrService
{
    private readonly ApplicationDbContext _db;
    private readonly IConfiguration _config;
    private readonly PlayerService _playerService;
    private readonly ILogger<QrService> _logger;

    public QrService(
        ApplicationDbContext db,
        IConfiguration config,
        PlayerService playerService,
        ILogger<QrService> logger)
    {
        _db            = db;
        _config        = config;
        _playerService = playerService;
        _logger        = logger;
    }

    // ── GENERATE ───────────────────────────────────────────────────────────────

    public async Task<GenerateQrResultResponse> GenerateAsync(
        Guid orgId, Guid eventId,
        GenerateQrRequest request, CancellationToken ct = default)
    {
        var evt = await _db.Events
            .Include(e => e.Organization)
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        var baseUrl  = AccountLinks.WebBaseUrl(_config);
        var orgSlug  = evt.Organization.Slug;
        var eventCode = evt.EventCode;

        var typesToGenerate = request.Types
            ?? new List<QrType> { QrType.EventJoin, QrType.Leaderboard, QrType.Donation };

        var created = new List<QrCodeResponse>();

        foreach (var type in typesToGenerate.Distinct())
        {
            if (type == QrType.PlayerCheckin) continue; // handled separately below

            var token = BuildEventQrToken(type, eventCode);
            var svg   = GenerateSvg(BuildEventQrUrl(type, orgSlug, eventCode, baseUrl));

            // Remove any existing QR of the same type for this event (regenerate)
            var existing = await _db.QrCodes
                .Where(q => q.EventId == eventId && q.QrType == type)
                .ToListAsync(ct);
            _db.QrCodes.RemoveRange(existing);

            var qr = new QrCode
            {
                Id        = Guid.NewGuid(),
                EventId   = eventId,
                QrType    = type,
                Token     = token,
                SvgData   = svg,
                CreatedAt = DateTime.UtcNow,
            };

            _db.QrCodes.Add(qr);
            created.Add(MapToQrCodeResponse(qr, null, null));
        }

        // Per-player checkin QRs
        if (request.GenerateForAllPlayers ||
            (request.Types?.Contains(QrType.PlayerCheckin) == true))
        {
            var players = await _db.Players
                .Where(p => p.EventId == eventId)
                .ToListAsync(ct);

            foreach (var player in players)
            {
                var qr = await GeneratePlayerCheckinQrAsync(evt, player, ct);
                created.Add(MapToQrCodeResponse(
                    qr,
                    player.Id,
                    $"{player.FirstName} {player.LastName}"));
            }
        }

        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Generated {Count} QR codes for event {EventId}", created.Count, eventId);

        return new GenerateQrResultResponse { Created = created, Count = created.Count };
    }

    /// <summary>
    /// Generates or replaces the PlayerCheckin QR for a single player.
    /// Called from GenerateAsync when player check-in QRs are requested.
    /// </summary>
    public async Task<QrCode> GeneratePlayerCheckinQrAsync(
        Event evt, Domain.Entities.Player player, CancellationToken ct = default)
    {
        var token = BuildPlayerCheckinToken(player.Id, evt.Id);
        var url   = AccountLinks.WebBaseUrl(_config) +
                    $"/api/v1/pub/qr/scan?token={Uri.EscapeDataString(token)}";
        var svg   = GenerateSvg(url);

        // Remove any existing checkin QR for this player
        var existing = await _db.QrCodes
            .Where(q =>
                q.EventId == evt.Id &&
                q.QrType  == QrType.PlayerCheckin &&
                q.Token   == token)
            .ToListAsync(ct);
        _db.QrCodes.RemoveRange(existing);

        var qr = new QrCode
        {
            Id        = Guid.NewGuid(),
            EventId   = evt.Id,
            QrType    = QrType.PlayerCheckin,
            Token     = token,
            SvgData   = svg,
            CreatedAt = DateTime.UtcNow,
        };

        _db.QrCodes.Add(qr);
        return qr;
    }

    // ── REGISTRATION QR PNG (public — embedded in the email ad) ────────────────

    /// <summary>
    /// Renders the event's registration QR as a PNG. The QR encodes the
    /// device-aware join page (/e/{orgSlug}/{eventCode}/join), which
    /// deep-links phones into the GFP Scorer app's join screen for this event
    /// and forwards desktop browsers to web registration.
    /// PNG rather than the stored SVG because email clients only reliably
    /// render plain raster images fetched over https (data: URIs and inline
    /// SVG are widely stripped).
    /// </summary>
    public async Task<byte[]> GetRegistrationQrPngAsync(
        string eventCode, CancellationToken ct = default)
    {
        var evt = await _db.Events
            .AsNoTracking()
            .Include(e => e.Organization)
            .FirstOrDefaultAsync(e => e.EventCode == eventCode.ToUpperInvariant(), ct)
            ?? throw new NotFoundException($"No event found with code '{eventCode}'.");

        var baseUrl = AccountLinks.WebBaseUrl(_config);
        var url     = $"{baseUrl}/e/{evt.Organization.Slug}/{evt.EventCode}/join";

        using var generator = new QRCodeGenerator();
        var data = generator.CreateQrCode(url, QRCodeGenerator.ECCLevel.M);
        // 10px per module ≈ 330px square — crisp when the email renders it at 180px.
        return new PngByteQRCode(data).GetGraphic(10);
    }

    // ── LIST ───────────────────────────────────────────────────────────────────

    public async Task<List<QrCodeResponse>> GetAllAsync(
        Guid orgId, Guid eventId, CancellationToken ct = default)
    {
        var eventExists = await _db.Events
            .AnyAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (!eventExists)
            throw new NotFoundException("Event", eventId);

        var qrCodes = await _db.QrCodes
            .Where(q => q.EventId == eventId)
            .OrderBy(q => q.QrType)
            .ToListAsync(ct);

        // Resolve player names for PlayerCheckin QRs
        var playerTokens = qrCodes
            .Where(q => q.QrType == QrType.PlayerCheckin)
            .Select(q => q.Token)
            .ToList();

        var playerIdByToken = new Dictionary<string, Guid>();
        foreach (var token in playerTokens)
        {
            var playerId = TryExtractPlayerIdFromToken(token);
            if (playerId is not null) playerIdByToken[token] = playerId.Value;
        }

        // One query for the whole roster: a lookup per check-in QR was a round
        // trip per golfer (144 for a full field).
        var playerIds = playerIdByToken.Values.Distinct().ToList();
        var namesById = await _db.Players
            .AsNoTracking()
            .Where(p => playerIds.Contains(p.Id))
            .Select(p => new { p.Id, p.FirstName, p.LastName })
            .ToDictionaryAsync(p => p.Id, p => $"{p.FirstName} {p.LastName}", ct);

        var playerNamesByToken = new Dictionary<string, (Guid id, string name)>();
        foreach (var (token, playerId) in playerIdByToken)
        {
            if (namesById.TryGetValue(playerId, out var name))
                playerNamesByToken[token] = (playerId, name);
        }

        return qrCodes.Select(q =>
        {
            Guid? pid   = null;
            string? pname = null;
            if (q.QrType == QrType.PlayerCheckin &&
                playerNamesByToken.TryGetValue(q.Token, out var info))
            {
                pid   = info.id;
                pname = info.name;
            }
            return MapToQrCodeResponse(q, pid, pname);
        }).ToList();
    }

    // ── SCAN (public endpoint) ─────────────────────────────────────────────────

    /// <summary>
    /// Validates a QR token and performs the appropriate action.
    /// Called when a QR code is physically scanned by the mobile app or browser.
    /// </summary>
    public async Task<QrScanResponse> ScanAsync(
        string token, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(token))
            throw new ValidationException("QR token is required.");

        // Try to classify the token by looking it up in the database first.
        // Rows generated before each type had its own token all hold the bare
        // event code, which means "join".
        var qrCode = await _db.QrCodes
            .Include(q => q.Event)
                .ThenInclude(e => e.Organization)
            .Where(q => q.Token == token)
            .OrderByDescending(q => q.QrType == QrType.EventJoin)
            .FirstOrDefaultAsync(ct);

        if (qrCode is null)
        {
            // Token not found — may be a PlayerCheckin token that wasn't stored
            // (e.g. emailed directly). Try HMAC validation.
            var checkinResult = await TryHandlePlayerCheckinAsync(token, ct);
            if (checkinResult is not null) return checkinResult;

            throw new ValidationException("This QR code is not recognised or has expired.");
        }

        if (qrCode.QrType == QrType.PlayerCheckin)
            return await HandlePlayerCheckinAsync(token, qrCode.Event, ct);

        var baseUrl = AccountLinks.WebBaseUrl(_config);
        return new QrScanResponse
        {
            Action      = "redirect",
            Success     = true,
            Message     = qrCode.QrType switch
            {
                QrType.EventJoin     => "Redirecting to event registration.",
                QrType.Leaderboard   => "Redirecting to leaderboard.",
                QrType.Donation      => "Redirecting to donation page.",
                QrType.HoleChallenge => "Redirecting to hole challenge.",
                QrType.AppDownload   => "Redirecting to app download.",
                _ => throw new ValidationException($"Unknown QR type: {qrCode.QrType}"),
            },
            RedirectUrl = BuildEventQrUrl(
                qrCode.QrType, qrCode.Event.Organization.Slug, qrCode.Event.EventCode, baseUrl),
            EventName   = qrCode.Event.Name,
        };
    }

    // ── PRIVATE HELPERS ────────────────────────────────────────────────────────

    private async Task<QrScanResponse> HandlePlayerCheckinAsync(
        string token, Event evt, CancellationToken ct)
    {
        var (playerId, eventId) = ParsePlayerCheckinToken(token);

        if (eventId != evt.Id)
            throw new ValidationException("This check-in QR is for a different event.");

        var player = await _db.Players
            .Include(p => p.Team)
            .FirstOrDefaultAsync(p => p.Id == playerId && p.EventId == eventId, ct);

        if (player is null)
            throw new NotFoundException("Player not found for this QR code.");

        var alreadyIn = player.CheckInStatus == Domain.Enums.CheckInStatus.CheckedIn;
        await _playerService.CheckInByPlayerIdAsync(playerId, eventId, ct);

        return new QrScanResponse
        {
            Action     = alreadyIn ? "already_in" : "checked_in",
            Success    = true,
            Message    = alreadyIn
                ? $"{player.FirstName} {player.LastName} is already checked in."
                : $"{player.FirstName} {player.LastName} checked in successfully!",
            PlayerId   = player.Id,
            PlayerName = $"{player.FirstName} {player.LastName}",
            TeamName   = player.Team?.Name,
            EventName  = evt.Name,
        };
    }

    /// <summary>
    /// Checks in from a validly signed token that has no stored row. Null when
    /// the token isn't ours or its golfer is gone. Only the parse is caught: a
    /// refused check-in ("only available while the event is Active or Scoring")
    /// must reach the caller, not turn into "not recognised".
    /// </summary>
    private async Task<QrScanResponse?> TryHandlePlayerCheckinAsync(
        string token, CancellationToken ct)
    {
        Guid playerId, eventId;
        try
        {
            (playerId, eventId) = ParsePlayerCheckinToken(token);
        }
        catch (ValidationException)
        {
            return null;
        }

        var evt = await _db.Players
            .Where(p => p.Id == playerId && p.EventId == eventId)
            .Select(p => p.Event)
            .FirstOrDefaultAsync(ct);

        return evt is null ? null : await HandlePlayerCheckinAsync(token, evt, ct);
    }

    /// <summary>
    /// Builds a signed HMAC PlayerCheckin token.
    /// Format: base64url(playerId ‖ eventId).base64url(HMAC-SHA256[..16]) —
    /// the two GUIDs as 32 raw bytes (43 chars) and a 128-bit truncated MAC
    /// (22 chars), 66 chars in all. QrCode.Token is varchar(128) and a short
    /// token keeps the printed QR sparse (D23).
    /// </summary>
    private string BuildPlayerCheckinToken(Guid playerId, Guid eventId) =>
        BuildPlayerCheckinToken(playerId, eventId, CheckinSecret());

    internal static string BuildPlayerCheckinToken(Guid playerId, Guid eventId, string secret)
    {
        var payBytes = new byte[32];
        playerId.TryWriteBytes(payBytes.AsSpan(0, 16));
        eventId.TryWriteBytes(payBytes.AsSpan(16, 16));

        return $"{WebEncoders.Base64UrlEncode(payBytes)}." +
               WebEncoders.Base64UrlEncode(CheckinMac(secret, payBytes));
    }

    private (Guid playerId, Guid eventId) ParsePlayerCheckinToken(string token) =>
        ParsePlayerCheckinToken(token, CheckinSecret());

    internal static (Guid playerId, Guid eventId) ParsePlayerCheckinToken(string token, string secret)
    {
        try
        {
            var parts = token.Split('.');
            if (parts.Length != 2)
                throw new ValidationException("Invalid check-in token.");

            var payBytes = WebEncoders.Base64UrlDecode(parts[0]);
            var sigBytes = WebEncoders.Base64UrlDecode(parts[1]);
            if (payBytes.Length != 32 || sigBytes.Length != CheckinMacBytes)
                throw new ValidationException("Invalid check-in token format.");

            if (!CryptographicOperations.FixedTimeEquals(CheckinMac(secret, payBytes), sigBytes))
                throw new ValidationException("Check-in token signature is invalid.");

            return (new Guid(payBytes.AsSpan(0, 16)), new Guid(payBytes.AsSpan(16, 16)));
        }
        catch (Exception ex) when (ex is not ValidationException)
        {
            throw new ValidationException("This check-in QR code is not valid.");
        }
    }

    private const int CheckinMacBytes = 16;

    private static byte[] CheckinMac(string secret, byte[] payBytes) =>
        HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), payBytes)[..CheckinMacBytes];

    private string CheckinSecret() =>
        _config["JWT_SECRET"] ?? throw new InvalidOperationException("JWT_SECRET not configured");

    private Guid? TryExtractPlayerIdFromToken(string token)
    {
        try
        {
            var (playerId, _) = ParsePlayerCheckinToken(token);
            return playerId;
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// The join QR's token is the bare event code; every other type adds its
    /// name, so a scan can tell a donation QR from a leaderboard one.
    /// </summary>
    private static string BuildEventQrToken(QrType type, string eventCode) =>
        type == QrType.EventJoin ? eventCode : $"{eventCode}-{type}";

    /// <summary>
    /// The page a QR opens. Each must be a real apps/web route: these get
    /// printed. Donations and hole contests live on the event page itself, and
    /// /join offers a phone the app or its store.
    /// </summary>
    private static string BuildEventQrUrl(
        QrType type, string orgSlug, string eventCode, string baseUrl)
    {
        var eventPage = $"{baseUrl}/e/{orgSlug}/{eventCode}";
        return type switch
        {
            QrType.Leaderboard => $"{eventPage}/scores",
            QrType.AppDownload => $"{eventPage}/join",
            _                  => eventPage,
        };
    }

    private static string GenerateSvg(string content)
    {
        using var generator = new QRCodeGenerator();
        var data = generator.CreateQrCode(content, QRCodeGenerator.ECCLevel.M);
        var svg  = new SvgQRCode(data);
        return svg.GetGraphic(5);
    }

    private static QrCodeResponse MapToQrCodeResponse(
        QrCode q, Guid? playerId, string? playerName) => new()
    {
        Id         = q.Id,
        EventId    = q.EventId,
        QrType     = q.QrType.ToString(),
        Token      = q.Token,
        SvgData    = q.SvgData,
        CreatedAt  = q.CreatedAt,
        PlayerId   = playerId,
        PlayerName = playerName,
    };
}
