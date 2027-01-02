using FluentValidation;
using FluentValidation.Validators;

namespace GolfFundraiserPro.Api.Common.Validation;

/// <summary>
/// Shared limits for values callers send the API (TestingToDoList TT13).
/// Every request field has a limit; InputBoundsAuditTests fails the build when
/// one doesn't. Use these constants so the same kind of value has the same
/// limit everywhere.
/// </summary>
public static class InputLimits
{
    /// <summary>
    /// Largest amount the API accepts for any money field: $999,999.99, the
    /// most Stripe will take in one USD charge. A larger bid or price could be
    /// accepted and then never be chargeable.
    /// </summary>
    public const int MaxMoneyCents = 99_999_999;

    /// <summary>A golf course hole's yardage. The longest holes in play are ~950 yds.</summary>
    public const int MaxYardage = 1_000;

    /// <summary>
    /// Lowest bound a league flight may name (plus handicaps are negative).
    /// Golfer and member handicap indexes themselves are 0–54.
    /// </summary>
    public const decimal MinHandicapIndex = -10m;

    /// <summary>Opaque tokens (session, refresh, invite, reset, Stripe ids, push).</summary>
    public const int MaxTokenLength = 512;

    /// <summary>Emails per RFC 5321.</summary>
    public const int MaxEmailLength = 254;

    /// <summary>Passwords (RegisterRequestValidator sets the same 128).</summary>
    public const int MaxPasswordLength = 128;

    /// <summary>URLs (logos, photos).</summary>
    public const int MaxUrlLength = 2_048;

    /// <summary>Email HTML bodies built in the admin email builder.</summary>
    public const int MaxHtmlLength = 500_000;

    /// <summary>The plain-text message of a league email.</summary>
    public const int MaxEmailMessageLength = 5_000;

    /// <summary>Theme JSON blobs (colors and a few settings).</summary>
    public const int MaxThemeJsonLength = 10_000;

    /// <summary>Per-player shots JSON on a score: { "playerId": shots } for up to a few golfers.</summary>
    public const int MaxPlayerShotsJsonLength = 2_000;

    /// <summary>The mobile QR scorecard payload (base64 of every hole for one team).</summary>
    public const int MaxQrPayloadLength = 20_000;
}

/// <summary>
/// A validator that bounds a value in a way the input audit can see.
/// <c>Must(...)</c> can't be read back, so bounded checks that aren't a
/// range or a length use these instead.
/// </summary>
public interface IBoundingValidator;

/// <summary>The value must be one of a fixed set (e.g. holes: 9 or 18).</summary>
public sealed class OneOfValidator<T, TProperty>(IReadOnlyCollection<TProperty> allowed)
    : PropertyValidator<T, TProperty>, IBoundingValidator
{
    public override string Name => "OneOfValidator";
    public IReadOnlyCollection<TProperty> Allowed { get; } = allowed;

    public override bool IsValid(ValidationContext<T> context, TProperty value) =>
        value is null || Allowed.Contains(value);

    protected override string GetDefaultMessageTemplate(string errorCode) =>
        "{PropertyName} must be one of: " + string.Join(", ", Allowed) + ".";
}

public static class BoundingRuleExtensions
{
    public static IRuleBuilderOptions<T, TProperty> OneOf<T, TProperty>(
        this IRuleBuilder<T, TProperty> rule, params TProperty[] allowed) =>
        rule.SetValidator(new OneOfValidator<T, TProperty>(allowed));

    /// <summary>A list may hold at most <paramref name="max"/> entries (null passes).</summary>
    public static IRuleBuilderOptions<T, List<TElement>?> MaxCount<T, TElement>(
        this IRuleBuilder<T, List<TElement>?> rule, int max) =>
        rule.SetValidator(new ListMaxCount<T, TElement>(max));
}

/// <summary>MaxCount for a List&lt;T&gt; property.</summary>
public sealed class ListMaxCount<T, TElement>(int max)
    : PropertyValidator<T, List<TElement>?>, IBoundingValidator
{
    public override string Name => "MaxCountValidator";
    public int Max { get; } = max;

    public override bool IsValid(ValidationContext<T> context, List<TElement>? value)
    {
        context.MessageFormatter.AppendArgument("MaxCount", Max);
        return value is null || value.Count <= Max;
    }

    protected override string GetDefaultMessageTemplate(string errorCode) =>
        "{PropertyName} can have at most {MaxCount} entries.";
}

/// <summary>A 6-digit hex color, the only form the theme tokens take ("#31572c").</summary>
public static class HexColor
{
    public const string Pattern = "^#[0-9A-Fa-f]{6}$";
    public const string Message = "Colors must be 6-digit hex values, like #31572c.";
}
