using System.Security.Cryptography;
using System.Text;
using GolfFundraiserPro.Api.Common.Middleware;

namespace GolfFundraiserPro.Api.Features.Teams;

/// <summary>
/// Pure HMAC-SHA256 invite-token helper — no DI, no DB, fully unit-testable.
///
/// Format: base64url(teamId:expiresAtUnixSeconds:random).base64url(HMAC-SHA256)
///
/// The random part makes every link its own. Team links expire when the event
/// starts, so without it a "new" link was the old one again and a leaked link
/// could not be replaced. Links sent before it was added have two parts and
/// still work.
///
/// Tokens are self-verifying: the team ID and expiry are embedded in the
/// payload so no DB lookup is needed to validate them.
/// </summary>
public static class InviteTokenHelper
{
    /// <summary>
    /// Default lifetime when the caller has no better expiry. Team invites pass an
    /// explicit expiry instead (the event's start — see TeamService.InviteExpiry).
    /// </summary>
    public static readonly TimeSpan Lifetime = TimeSpan.FromHours(48);

    /// <summary>
    /// Generates a signed invite token that expires <see cref="Lifetime"/> from now.
    /// Pass <paramref name="now"/> in tests to fix the clock.
    /// </summary>
    public static (string Token, DateTime ExpiresAt) Generate(
        Guid teamId, string secret, DateTimeOffset? now = null)
        => Generate(teamId, secret, (now ?? DateTimeOffset.UtcNow).Add(Lifetime).UtcDateTime);

    /// <summary>Generates a signed invite token that expires at <paramref name="expiresAtUtc"/>.</summary>
    public static (string Token, DateTime ExpiresAt) Generate(
        Guid teamId, string secret, DateTime expiresAtUtc)
    {
        // Whole seconds: the payload carries Unix seconds, so the stored expiry
        // must match what Validate will read back out of the token.
        var expiresUnix = new DateTimeOffset(DateTime.SpecifyKind(expiresAtUtc, DateTimeKind.Utc)).ToUnixTimeSeconds();
        var expiresAt   = DateTimeOffset.FromUnixTimeSeconds(expiresUnix).UtcDateTime;
        var random      = Convert.ToHexString(RandomNumberGenerator.GetBytes(4));
        var payload     = $"{teamId}:{expiresUnix}:{random}";   // whole token: 119 of the column's 128

        var keyBytes   = Encoding.UTF8.GetBytes(secret);
        var payBytes   = Encoding.UTF8.GetBytes(payload);
        var hmacBytes  = HMACSHA256.HashData(keyBytes, payBytes);

        var payloadB64 = ToBase64Url(payBytes);
        var signature  = ToBase64Url(hmacBytes);

        return ($"{payloadB64}.{signature}", expiresAt);
    }

    /// <summary>
    /// Validates a token and returns the embedded team ID.
    /// Throws <see cref="ValidationException"/> on any failure.
    /// Pass <paramref name="now"/> in tests to fix the clock.
    /// </summary>
    public static Guid Validate(string token, string secret, DateTimeOffset? now = null)
    {
        try
        {
            var parts = token.Split('.');
            if (parts.Length != 2)
                throw new ValidationException("Invalid invite token format.");

            var payloadBytes = FromBase64Url(parts[0]);
            var payload      = Encoding.UTF8.GetString(payloadBytes);
            var payParts     = payload.Split(':');
            if (payParts.Length is not (2 or 3))
                throw new ValidationException("Invalid invite token format.");

            var teamId       = Guid.Parse(payParts[0]);
            var expiresUnix  = long.Parse(payParts[1]);
            var expiresAt    = DateTimeOffset.FromUnixTimeSeconds(expiresUnix);

            var atNow = now ?? DateTimeOffset.UtcNow;
            if (atNow > expiresAt)
                throw new ValidationException(
                    "This invite link has expired. Ask the team captain for a new one.");

            var keyBytes    = Encoding.UTF8.GetBytes(secret);
            var expected    = HMACSHA256.HashData(keyBytes, payloadBytes);
            var expectedB64 = ToBase64Url(expected);

            if (expectedB64 != parts[1])
                throw new ValidationException("This invite link is not valid.");

            return teamId;
        }
        catch (ValidationException) { throw; }
        catch { throw new ValidationException("Invalid invite token format."); }
    }

    private static string ToBase64Url(byte[] bytes)
        => Convert.ToBase64String(bytes)
               .Replace('+', '-').Replace('/', '_').TrimEnd('=');

    private static byte[] FromBase64Url(string s)
    {
        s = s.Replace('-', '+').Replace('_', '/');
        s = s.PadRight(s.Length + (4 - s.Length % 4) % 4, '=');
        return Convert.FromBase64String(s);
    }
}
