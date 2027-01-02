using System.Net;
using System.Text.RegularExpressions;
using GolfFundraiserPro.Api.Features.Events.Branding;

namespace GolfFundraiserPro.Api.Features.Emails;

/// <summary>The sending organization, as an email shows it.</summary>
public sealed record EmailBrand(string OrgName, string? LogoUrl, string PrimaryColor);

/// <summary>
/// Turns a plain-text message into the HTML part of an email: the
/// organization's logo and color around the organizer's words. The message is
/// text, never markup, so neither a name nor the wording can break the page.
/// </summary>
public static partial class EmailLayout
{
    private static readonly BrandColorMath.Rgb White = new(255, 255, 255), Ink = new(17, 17, 17);

    public static string Render(EmailBrand brand, string message)
    {
        var band  = BrandColorMath.TryParse(brand.PrimaryColor) ?? Ink;
        var label = BrandColorMath.ContrastRatio(White, band) >= BrandColorMath.ContrastRatio(Ink, band) ? White : Ink;
        var logo  = string.IsNullOrWhiteSpace(brand.LogoUrl) ? "" :
            $"""<tr><td style="padding:20px 28px;text-align:center;"><img src="{Enc(brand.LogoUrl)}" alt="{Enc(brand.OrgName)}" height="64" style="height:64px;border:0;"></td></tr>""";
        var body = string.Concat(BlankLines().Split(message.Trim()).Select(p =>
            $"""<p style="margin:0 0 16px;">{Enc(p.Trim()).ReplaceLineEndings("<br>")}</p>"""));

        return $"""
            <!DOCTYPE html>
            <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
            <body style="margin:0;padding:16px;background:#eeeeee;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;margin:0 auto;background:#ffffff;font-family:Arial,Helvetica,sans-serif;">
            {logo}
            <tr><td style="padding:16px 28px;background:{band.ToHex()};color:{label.ToHex()};font-size:18px;font-weight:bold;text-align:center;">{Enc(brand.OrgName)}</td></tr>
            <tr><td style="padding:28px 28px 12px;color:#222222;font-size:16px;line-height:24px;">{body}</td></tr>
            <tr><td style="padding:16px 28px;background:#f5f5f5;color:#4b5563;font-size:12px;line-height:18px;text-align:center;">Sent by {Enc(brand.OrgName)} with Golf Fundraiser Pro</td></tr>
            </table>
            </body></html>
            """;
    }

    private static string Enc(string text) => WebUtility.HtmlEncode(text);

    [GeneratedRegex(@"(?:[ \t]*\r?\n){2,}")]
    private static partial Regex BlankLines();
}
