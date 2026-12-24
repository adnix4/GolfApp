using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.EntityFrameworkCore;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;

namespace GolfFundraiserPro.Api.Features.Settings;

/// <summary>
/// Platform-wide settings the Super Admin edits (platform_settings). Today:
/// the defaults new events and leagues start with, and the paid setup
/// service offer.
/// </summary>
public class PlatformSettingsService
{
    public const string DefaultsKey     = "defaults";
    public const string SetupServiceKey = "setupService";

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
    public Task<PlatformDefaultsDto> GetDefaultsAsync(CancellationToken ct) =>
        ReadAsync<PlatformDefaultsDto>(DefaultsKey, ct);

    public async Task<PlatformDefaultsDto> SaveDefaultsAsync(PlatformDefaultsDto defaults, string userId, CancellationToken ct)
    {
        defaults.Event.Config.ThemeOverride = null;   // branding is per org / per event, never a platform default
        await WriteAsync(DefaultsKey, defaults, userId, ct);
        _log.LogInformation("Super Admin {UserId} saved the new event/league defaults", userId);
        return defaults;
    }

    /// <summary>The "Have GFP set this up" offer: off until the Super Admin turns it on with a price.</summary>
    public Task<SetupRequests.SetupServiceSettingsDto> GetSetupServiceAsync(CancellationToken ct) =>
        ReadAsync<SetupRequests.SetupServiceSettingsDto>(SetupServiceKey, ct);

    public async Task<SetupRequests.SetupServiceSettingsDto> SaveSetupServiceAsync(
        SetupRequests.SetupServiceSettingsDto settings, string userId, CancellationToken ct)
    {
        settings.Event.Description  = Trimmed(settings.Event.Description);
        settings.League.Description = Trimmed(settings.League.Description);
        await WriteAsync(SetupServiceKey, settings, userId, ct);
        _log.LogInformation("Super Admin {UserId} saved the setup service offer", userId);
        return settings;
    }

    private static string? Trimmed(string? s) => string.IsNullOrWhiteSpace(s) ? null : s.Trim();

    /// <summary>A saved value, or a new T (the built-in value) when none is saved or it can't be read.</summary>
    private async Task<T> ReadAsync<T>(string key, CancellationToken ct) where T : new()
    {
        var row = await _db.PlatformSettings.AsNoTracking().FirstOrDefaultAsync(s => s.Key == key, ct);
        if (row is null) return new T();
        try
        {
            return JsonSerializer.Deserialize<T>(row.ValueJson, Json) ?? new T();
        }
        catch (JsonException ex)
        {
            _log.LogError(ex, "platform_settings '{Key}' is unreadable; using the built-in value", key);
            return new T();
        }
    }

    private async Task WriteAsync<T>(string key, T value, string userId, CancellationToken ct)
    {
        var row = await _db.PlatformSettings.FirstOrDefaultAsync(s => s.Key == key, ct);
        if (row is null)
        {
            row = new PlatformSetting { Key = key };
            _db.PlatformSettings.Add(row);
        }
        row.ValueJson       = JsonSerializer.Serialize(value, Json);
        row.UpdatedAt       = DateTime.UtcNow;
        row.UpdatedByUserId = userId;
        await _db.SaveChangesAsync(ct);
    }
}
