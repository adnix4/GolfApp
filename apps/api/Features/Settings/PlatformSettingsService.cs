using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.EntityFrameworkCore;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;

namespace GolfFundraiserPro.Api.Features.Settings;

/// <summary>
/// Platform-wide settings the Super Admin edits (platform_settings). Today:
/// the defaults new events and leagues start with.
/// </summary>
public class PlatformSettingsService
{
    public const string DefaultsKey = "defaults";

    /// <summary>Same shape the API speaks: camelCase, enums as names, nulls left out.</summary>
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Converters = { new JsonStringEnumConverter() },
    };

    private readonly ApplicationDbContext _db;
    private readonly ILogger<PlatformSettingsService> _log;

    public PlatformSettingsService(ApplicationDbContext db, ILogger<PlatformSettingsService> log)
    {
        _db = db; _log = log;
    }

    /// <summary>
    /// The saved defaults, or the built-in ones (Scramble, shotgun, 18 holes,
    /// free; Stableford club league, cap 36, one flight, no dues) until the
    /// Super Admin saves some. An unreadable saved value falls back too.
    /// </summary>
    public async Task<PlatformDefaultsDto> GetDefaultsAsync(CancellationToken ct)
    {
        var row = await _db.PlatformSettings.AsNoTracking().FirstOrDefaultAsync(s => s.Key == DefaultsKey, ct);
        if (row is null) return new PlatformDefaultsDto();
        try
        {
            return JsonSerializer.Deserialize<PlatformDefaultsDto>(row.ValueJson, Json) ?? new PlatformDefaultsDto();
        }
        catch (JsonException ex)
        {
            _log.LogError(ex, "platform_settings '{Key}' is unreadable; using the built-in defaults", DefaultsKey);
            return new PlatformDefaultsDto();
        }
    }

    public async Task<PlatformDefaultsDto> SaveDefaultsAsync(PlatformDefaultsDto defaults, string userId, CancellationToken ct)
    {
        defaults.Event.Config.ThemeOverride = null;   // branding is per org / per event, never a platform default
        var json = JsonSerializer.Serialize(defaults, Json);

        var row = await _db.PlatformSettings.FirstOrDefaultAsync(s => s.Key == DefaultsKey, ct);
        if (row is null)
        {
            row = new PlatformSetting { Key = DefaultsKey };
            _db.PlatformSettings.Add(row);
        }
        row.ValueJson       = json;
        row.UpdatedAt       = DateTime.UtcNow;
        row.UpdatedByUserId = userId;
        await _db.SaveChangesAsync(ct);
        _log.LogInformation("Super Admin {UserId} saved the new event/league defaults", userId);
        return defaults;
    }
}
