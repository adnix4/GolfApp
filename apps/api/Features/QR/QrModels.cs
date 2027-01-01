using System.ComponentModel.DataAnnotations;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Teams;

namespace GolfFundraiserPro.Api.Features.QR;

// ── REQUEST MODELS ─────────────────────────────────────────────────────────────

/// <summary>
/// POST /api/v1/events/{eventId}/qr/generate
/// Generates QR codes for an event. Specify which types to generate.
/// Omit types to generate the full standard set (EventJoin, Leaderboard, Donation).
/// Set generateForAllPlayers = true to also generate individual PlayerCheckin QRs.
/// </summary>
public record GenerateQrRequest
{
    /// <summary>
    /// QR types to generate. Null = generate EventJoin, Leaderboard, Donation.
    /// </summary>
    public List<QrType>? Types { get; init; }

    /// <summary>
    /// If true, generates one PlayerCheckin QR per registered player.
    /// Golfers already have theirs in the phone app and their emails; this is
    /// for printing them in bulk.
    /// </summary>
    public bool GenerateForAllPlayers { get; init; } = false;
}

// ── RESPONSE MODELS ────────────────────────────────────────────────────────────

public record QrCodeResponse
{
    public Guid     Id        { get; init; }
    public Guid     EventId   { get; init; }
    public string   QrType    { get; init; } = string.Empty;
    /// <summary>The scan token — event_code for join QRs, event_code-QrType for other event QRs, HMAC token for player QRs.</summary>
    public string   Token     { get; init; } = string.Empty;
    public string   SvgData   { get; init; } = string.Empty;
    public DateTime CreatedAt { get; init; }
    /// <summary>For PlayerCheckin QRs, the player this QR belongs to.</summary>
    public Guid?    PlayerId  { get; init; }
    public string?  PlayerName { get; init; }
}

public record GenerateQrResultResponse
{
    public List<QrCodeResponse> Created { get; init; } = new();
    public int Count { get; init; }
}

/// <summary>
/// Returned by GET /api/v1/pub/qr/scan?token={token}
/// Used by the mobile app or browser when a QR code is physically scanned.
/// </summary>
public record QrScanResponse
{
    /// <summary>
    /// What the client should do: "redirect" — navigate to RedirectUrl.
    /// Golfer check-in codes are refused here; staff scan those (QR1).
    /// </summary>
    public string  Action      { get; init; } = string.Empty;
    public bool    Success     { get; init; }
    public string  Message     { get; init; } = string.Empty;

    /// <summary>For redirect actions: the URL the client should navigate to.</summary>
    public string? RedirectUrl { get; init; }

    public string? EventName   { get; init; }
}

/// <summary>
/// POST /api/v1/events/{eventId}/qr/check-in-lookup
/// The text of a golfer's check-in QR, as scanned by staff. In the body, not
/// the URL, so it stays out of request logs.
/// </summary>
public record CheckInLookupRequest
{
    public string Token { get; init; } = string.Empty;
}

/// <summary>The golfer a check-in QR belongs to. Nobody has been checked in yet.</summary>
public record CheckInLookupResponse
{
    public PlayerResponse Player   { get; init; } = null!;
    /// <summary>Null for a guest or an unassigned free agent.</summary>
    public string?        TeamName { get; init; }
}
