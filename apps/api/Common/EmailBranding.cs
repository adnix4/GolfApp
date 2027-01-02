using System.Text.Json;
using GolfFundraiserPro.Api.Features.Events.Branding;

namespace GolfFundraiserPro.Api.Common;

/// <summary>What an email needs from an organization's or event's branding.</summary>
public static class EmailBranding
{
    /// <summary>The apps' own default primary (ECO_GREEN_DEFAULT in packages/theme).</summary>
    public const string EcoGreen = "#31572c";

    /// <summary>The theme's primary color, or <paramref name="fallback"/> when there is no usable one.</summary>
    public static string PrimaryColor(string? themeJson, string fallback = EcoGreen)
    {
        if (string.IsNullOrEmpty(themeJson)) return fallback;
        try
        {
            using var doc = JsonDocument.Parse(themeJson);
            return doc.RootElement.TryGetProperty("primary", out var el)
                && BrandColorMath.TryParse(el.GetString()) is { } rgb ? rgb.ToHex() : fallback;
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException) { return fallback; }
    }

    /// <summary>
    /// Email HTML is rendered outside our site, so root-relative "/uploads/…"
    /// paths (Local file storage) must become absolute against the API host.
    /// Absolute URLs (blob storage, external logos) pass through untouched.
    /// </summary>
    public static string? ToAbsoluteUrl(string? url, string apiBase) =>
        !string.IsNullOrEmpty(url) && url.StartsWith('/') ? $"{apiBase}{url}" : url;
}
