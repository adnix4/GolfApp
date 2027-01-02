using System.Security.Cryptography;
using System.Text;
using StackExchange.Redis;

namespace GolfFundraiserPro.Api.Common;

/// <summary>
/// Caps how many emails an anonymous caller can cause to ONE address (EA7).
///
/// Public registration and /join both send mail to an address the caller types,
/// so a per-IP limit alone is not enough: a venue shares one IP and needs a high
/// one, and a flooder can use many. This counts by recipient instead.
///
/// Storage matches <see cref="JoinAttemptLimiter"/>: Redis when configured, else a
/// per-process window. A Redis outage allows the send; it must never keep a golfer
/// out of an event. Addresses are hashed, so no email sits in a key.
/// </summary>
public class EmailCapLimiter
{
    /// <summary>Join codes to one golfer per hour. A real golfer needs one or two.</summary>
    public const int JoinCodesPerHour = 10;

    /// <summary>"You're registered" emails to one address per day, over all events.</summary>
    public const int WelcomesPerDay = 5;

    private readonly IDatabase? _redis;
    private readonly ILogger<EmailCapLimiter> _log;

    private readonly Dictionary<string, (int Count, DateTime EndsAt)> _memory = new();
    private readonly object _lock = new();

    public EmailCapLimiter(IServiceProvider services, ILogger<EmailCapLimiter> log)
    {
        _log   = log;
        _redis = services.GetService<IConnectionMultiplexer>()?.GetDatabase();
    }

    /// <summary>Takes one send from the budget; false when it is already spent.</summary>
    public async Task<bool> TryTakeAsync(string purpose, string email, int max, TimeSpan window)
    {
        var key = KeyFor(purpose, email);

        if (_redis is not null)
        {
            try
            {
                var count = await _redis.StringIncrementAsync(key);
                // TTL on the first send, so the window doesn't slide with later ones.
                if (count == 1) await _redis.KeyExpireAsync(key, window);
                return count <= max;
            }
            catch (Exception ex)
            {
                _log.LogWarning(ex, "Email cap check failed for {Purpose}; allowing the send", purpose);
                return true;
            }
        }

        lock (_lock)
        {
            var now = DateTime.UtcNow;
            foreach (var old in _memory.Where(e => e.Value.EndsAt <= now).Select(e => e.Key).ToList())
                _memory.Remove(old);

            var entry = _memory.TryGetValue(key, out var found) ? found : (Count: 0, EndsAt: now + window);
            _memory[key] = (entry.Count + 1, entry.EndsAt);
            return entry.Count < max;
        }
    }

    /// <summary>
    /// Returns a send the email provider refused, so an outage doesn't use up a
    /// golfer's codes. Not for a timeout: that email may have gone out.
    /// </summary>
    public async Task GiveBackAsync(string purpose, string email)
    {
        var key = KeyFor(purpose, email);

        if (_redis is not null)
        {
            try
            {
                // At zero the key goes, so one that expired meanwhile isn't left behind without a TTL.
                if (await _redis.StringDecrementAsync(key) <= 0) await _redis.KeyDeleteAsync(key);
            }
            catch (Exception ex)
            {
                _log.LogWarning(ex, "Could not return an email send for {Purpose}", purpose);
            }
            return;
        }

        lock (_lock)
        {
            if (_memory.TryGetValue(key, out var e) && e.Count > 0) _memory[key] = (e.Count - 1, e.EndsAt);
        }
    }

    private static string KeyFor(string purpose, string email) =>
        $"email:cap:{purpose}:" +
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(email.Trim().ToLowerInvariant())));
}
