using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;
using GolfFundraiserPro.Api.Common;
using GolfFundraiserPro.Api.Common.Middleware;

namespace GolfFundraiserPro.Api.Features.QR;

/// <summary>
/// The signed token in a golfer's check-in QR (problemList QR1). It only names
/// the golfer: nothing public acts on it, and a signed-in staff member does the
/// check-in by scanning it on the admin's Scan tab.
///
/// The QR holds the bare token, not a link, so a golfer who points their own
/// camera at it isn't sent anywhere and a link preview has nothing to fetch.
///
/// Format: base64url(playerId ‖ eventId).base64url(HMAC-SHA256[..16]) — the two
/// GUIDs as 32 raw bytes (43 chars) and a 128-bit truncated MAC (22 chars), 66
/// chars in all. QrCode.Token is varchar(128) and a short token keeps the
/// printed QR sparse (D23).
/// </summary>
public static class CheckInToken
{
    private const int MacBytes = 16;

    public static string For(IConfiguration config, Guid playerId, Guid eventId) =>
        Build(playerId, eventId, Secret(config));

    /// <summary>The same QR as an image, for emails (they can't show SVG or data: URIs).</summary>
    public static string ImageUrl(IConfiguration config, Guid playerId, Guid eventId) =>
        $"{AccountLinks.ApiBaseUrl(config)}/api/v1/pub/qr/check-in/{For(config, playerId, eventId)}.png";

    public static (Guid PlayerId, Guid EventId) Parse(IConfiguration config, string token) =>
        Parse(token, Secret(config));

    internal static string Build(Guid playerId, Guid eventId, string secret)
    {
        var payBytes = new byte[32];
        playerId.TryWriteBytes(payBytes.AsSpan(0, 16));
        eventId.TryWriteBytes(payBytes.AsSpan(16, 16));

        return $"{WebEncoders.Base64UrlEncode(payBytes)}." +
               WebEncoders.Base64UrlEncode(Mac(secret, payBytes));
    }

    /// <summary>Throws <see cref="ValidationException"/> for anything this API didn't sign.</summary>
    internal static (Guid PlayerId, Guid EventId) Parse(string token, string secret)
    {
        try
        {
            var parts = token.Split('.');
            if (parts.Length != 2)
                throw new ValidationException("Invalid check-in token.");

            var payBytes = WebEncoders.Base64UrlDecode(parts[0]);
            var sigBytes = WebEncoders.Base64UrlDecode(parts[1]);
            if (payBytes.Length != 32 || sigBytes.Length != MacBytes)
                throw new ValidationException("Invalid check-in token format.");

            if (!CryptographicOperations.FixedTimeEquals(Mac(secret, payBytes), sigBytes))
                throw new ValidationException("Check-in token signature is invalid.");

            return (new Guid(payBytes.AsSpan(0, 16)), new Guid(payBytes.AsSpan(16, 16)));
        }
        catch (Exception ex) when (ex is not ValidationException)
        {
            throw new ValidationException("This check-in QR code is not valid.");
        }
    }

    private static byte[] Mac(string secret, byte[] payBytes) =>
        HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), payBytes)[..MacBytes];

    private static string Secret(IConfiguration config) =>
        config["JWT_SECRET"] ?? throw new InvalidOperationException("JWT_SECRET not configured");
}
