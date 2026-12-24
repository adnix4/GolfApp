using System.ComponentModel.DataAnnotations;
using FluentValidation;
using GolfFundraiserPro.Api.Common.Validation;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.League;

namespace GolfFundraiserPro.Api.Features.SetupRequests;

// ── SETTINGS: THE OFFER ──────────────────────────────────────────────────────

/// <summary>
/// The Super Admin's "Have GFP set this up" offer (platform_settings
/// "setupService"). Organizers only see an offer that is on and priced.
/// </summary>
public class SetupServiceSettingsDto
{
    [Required] public SetupOfferDto Event  { get; set; } = new();
    [Required] public SetupOfferDto League { get; set; } = new();
}

public class SetupOfferDto
{
    public bool Enabled { get; set; }

    /// <summary>Price in cents; at least $1.00 when the offer is on.</summary>
    [Range(0, InputLimits.MaxMoneyCents)]
    public int PriceCents { get; set; }

    /// <summary>What's included, shown to the organizer above the form.</summary>
    [MaxLength(1000)]
    public string? Description { get; set; }
}

public class SetupServiceSettingsDtoValidator : AbstractValidator<SetupServiceSettingsDto>
{
    public SetupServiceSettingsDtoValidator()
    {
        RuleFor(x => x.Event.PriceCents).GreaterThanOrEqualTo(SetupRequestRules.MinPriceCents)
            .When(x => x.Event.Enabled)
            .WithMessage("Set a price of at least $1.00 to offer event setup.");
        RuleFor(x => x.League.PriceCents).GreaterThanOrEqualTo(SetupRequestRules.MinPriceCents)
            .When(x => x.League.Enabled)
            .WithMessage("Set a price of at least $1.00 to offer league setup.");
    }
}

/// <summary>What an organizer is offered (GET /api/v1/setup-requests/offer).</summary>
public record SetupOfferResponse
{
    public SetupOfferItem? Event  { get; init; }
    public SetupOfferItem? League { get; init; }
    /// <summary>False when card payment isn't set up: requests are still taken, paid by arrangement.</summary>
    public bool CardPaymentAvailable { get; init; }
}

public record SetupOfferItem(int PriceCents, string? Description);

public static class SetupRequestRules
{
    /// <summary>Stripe's smallest charge is $0.50; anything under a dollar is a typo.</summary>
    public const int MinPriceCents = 100;
}

// ── WHAT THE ORGANIZER ASKS FOR ──────────────────────────────────────────────

public class EventSetupDetails
{
    [Required, MaxLength(200)]
    public string EventName { get; set; } = string.Empty;

    public DateOnly? PreferredDate { get; set; }

    [EnumDataType(typeof(EventFormat))]
    public EventFormat? Format { get; set; }

    [MaxLength(200)] public string? CourseName     { get; set; }
    [MaxLength(300)] public string? CourseLocation { get; set; }

    [Range(1, Events.EventLimits.MaxTeams)]
    public int? ExpectedTeams { get; set; }

    /// <summary>Per golfer.</summary>
    [Range(0, InputLimits.MaxMoneyCents)]
    public int? EntryFeeCents { get; set; }

    /// <summary>Sponsors, auction, special holes, anything else.</summary>
    [MaxLength(2000)]
    public string? Notes { get; set; }
}

public class LeagueSetupDetails
{
    [Required, MaxLength(200)]
    public string LeagueName { get; set; } = string.Empty;

    [EnumDataType(typeof(LeagueFormat))]
    public LeagueFormat? Format { get; set; }

    [EnumDataType(typeof(HandicapSystem))]
    public HandicapSystem? HandicapSystem { get; set; }

    [Range(1, 500)]
    public int? ExpectedMembers { get; set; }

    [Range(1, LeagueLimits.MaxFlights)]
    public short? Flights { get; set; }

    public DateOnly? SeasonStart { get; set; }
    public DateOnly? SeasonEnd   { get; set; }

    [EnumDataType(typeof(DayOfWeek))]
    public DayOfWeek? RoundDay { get; set; }

    [Range(9, 18)]
    public short? Holes { get; set; }

    [Range(0, InputLimits.MaxMoneyCents)]
    public int? DuesCents { get; set; }

    [MaxLength(2000)]
    public string? Notes { get; set; }
}

/// <summary>POST /api/v1/setup-requests — the organizer asks (and then pays).</summary>
public record CreateSetupRequestRequest
{
    [EnumDataType(typeof(SetupRequestKind))]
    public SetupRequestKind Kind { get; init; }

    [MaxLength(40)]
    public string? ContactPhone { get; init; }

    public EventSetupDetails?  Event  { get; init; }
    public LeagueSetupDetails? League { get; init; }
}

public class CreateSetupRequestRequestValidator : AbstractValidator<CreateSetupRequestRequest>
{
    public CreateSetupRequestRequestValidator()
    {
        RuleFor(x => x.Kind).IsInEnum();
        RuleFor(x => x.Event).NotNull().When(x => x.Kind == SetupRequestKind.Event)
            .WithMessage("Tell us about the event.");
        RuleFor(x => x.League).NotNull().When(x => x.Kind == SetupRequestKind.League)
            .WithMessage("Tell us about the league.");
        RuleFor(x => x.Event!.EventName).NotEmpty().When(x => x.Kind == SetupRequestKind.Event && x.Event is not null)
            .WithMessage("Event name is required.");
        RuleFor(x => x.League!.LeagueName).NotEmpty().When(x => x.Kind == SetupRequestKind.League && x.League is not null)
            .WithMessage("League name is required.");
        RuleFor(x => x.League!.Holes!.Value).OneOf((short)9, (short)18)
            .When(x => x.League?.Holes is not null).WithMessage("Holes must be either 9 or 18.");
        RuleFor(x => x.League!).Must(l => l.SeasonEnd is null || l.SeasonStart is null || l.SeasonEnd >= l.SeasonStart)
            .When(x => x.League is not null).WithMessage("The season can't end before it starts.");
    }
}

/// <summary>
/// POST /api/v1/super-admin/organizations/{orgId}/setup-requests — the Super
/// Admin enters a request for an organizer who called in.
/// </summary>
public record AdminCreateSetupRequestRequest
{
    [Required] public CreateSetupRequestRequest Request { get; init; } = new();

    [Required, MaxLength(200)]
    public string ContactName { get; init; } = string.Empty;

    [Required, MaxLength(256), EmailAddress]
    public string ContactEmail { get; init; } = string.Empty;

    /// <summary>Null = the organizer will pay by card; Offline or Waived = paid now.</summary>
    [EnumDataType(typeof(SetupPaymentMethod))]
    public SetupPaymentMethod? PaidVia { get; init; }

    /// <summary>Null = the current price.</summary>
    [Range(0, InputLimits.MaxMoneyCents)]
    public int? PriceCents { get; init; }

    [MaxLength(2000)]
    public string? Note { get; init; }
}

public class AdminCreateSetupRequestRequestValidator : AbstractValidator<AdminCreateSetupRequestRequest>
{
    public AdminCreateSetupRequestRequestValidator()
    {
        RuleFor(x => x.Request).SetValidator(new CreateSetupRequestRequestValidator());
        RuleFor(x => x.PaidVia).Must(v => v != SetupPaymentMethod.Card)
            .WithMessage("Card payments are made by the organizer.");
    }
}

/// <summary>POST …/setup-requests/{id}/mark-paid — check, cash, invoice, or no charge.</summary>
public record MarkSetupPaidRequest
{
    [EnumDataType(typeof(SetupPaymentMethod))]
    public SetupPaymentMethod Via { get; init; } = SetupPaymentMethod.Offline;

    [MaxLength(2000)]
    public string? Note { get; init; }
}

public class MarkSetupPaidRequestValidator : AbstractValidator<MarkSetupPaidRequest>
{
    public MarkSetupPaidRequestValidator()
    {
        RuleFor(x => x.Via).IsInEnum().Must(v => v != SetupPaymentMethod.Card)
            .WithMessage("Card payments are recorded when the organizer pays.");
    }
}

/// <summary>POST …/setup-requests/{id}/complete — what was built, and a note to the organizer.</summary>
public record CompleteSetupRequest
{
    public Guid? EventId  { get; init; }
    public Guid? LeagueId { get; init; }

    /// <summary>Added to the "ready" email.</summary>
    [MaxLength(2000)]
    public string? Message { get; init; }
}

/// <summary>POST …/setup-requests/{id}/cancel.</summary>
public record CancelSetupRequest
{
    [MaxLength(2000)]
    public string? Note { get; init; }
}

/// <summary>POST /api/v1/setup-requests/{id}/confirm-payment — the browser's word that Stripe took it.</summary>
public record ConfirmSetupPaymentRequest
{
    [Required, MaxLength(255)]
    public string PaymentIntentId { get; init; } = string.Empty;
}

// ── RESPONSES ────────────────────────────────────────────────────────────────

public record SetupRequestResponse
{
    public Guid      Id                { get; init; }
    public Guid      OrgId             { get; init; }
    public string    OrgName           { get; init; } = string.Empty;
    public string    Kind              { get; init; } = string.Empty;
    public string    Status            { get; init; } = string.Empty;
    /// <summary>The event or league name asked for.</summary>
    public string    Title             { get; init; } = string.Empty;
    public string    ContactName       { get; init; } = string.Empty;
    public string    ContactEmail      { get; init; } = string.Empty;
    public string?   ContactPhone      { get; init; }
    public EventSetupDetails?  Event   { get; init; }
    public LeagueSetupDetails? League  { get; init; }
    public int       PriceCents        { get; init; }
    public string?   PaidVia           { get; init; }
    public Guid?     EventId           { get; init; }
    public Guid?     LeagueId          { get; init; }
    /// <summary>Super Admin only; null in the organizer's view.</summary>
    public string?   AdminNotes        { get; init; }
    public DateTime  CreatedAt         { get; init; }
    public DateTime? PaidAt            { get; init; }
    public DateTime? StartedAt         { get; init; }
    public DateTime? CompletedAt       { get; init; }
    public DateTime? CancelledAt       { get; init; }
}

/// <summary>A new request, or a fresh card payment for one: the secret Stripe Elements needs.</summary>
public record SetupPaymentResponse
{
    public SetupRequestResponse Request { get; init; } = null!;
    /// <summary>Null when card payment isn't available (or nothing is owed).</summary>
    public string? ClientSecret { get; init; }
}
