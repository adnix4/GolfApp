using System.ComponentModel.DataAnnotations;
using FluentValidation;
using GolfFundraiserPro.Api.Common.Validation;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Events;
using GolfFundraiserPro.Api.Features.League;

namespace GolfFundraiserPro.Api.Features.Settings;

/// <summary>
/// What a new event or league starts with, set by the Super Admin on the
/// console's Settings page. The organizer's create form opens filled in with
/// these and can change any of them; the event config values are also laid
/// under whatever config the create request sends, so a client that doesn't
/// send them still gets them.
/// </summary>
public class PlatformDefaultsDto
{
    [Required]
    public EventDefaultsDto  Event  { get; set; } = new();

    [Required]
    public LeagueDefaultsDto League { get; set; } = new();
}

public class EventDefaultsDto
{
    [EnumDataType(typeof(EventFormat))]
    public EventFormat    Format    { get; set; } = EventFormat.Scramble;

    [EnumDataType(typeof(EventStartType))]
    public EventStartType StartType { get; set; } = EventStartType.Shotgun;

    /// <summary>9 or 18.</summary>
    [Range(9, 18)]
    public short          Holes     { get; set; } = 18;

    /// <summary>
    /// Event options: entry fee, scoring cap, best-ball rule, walk-ups, free
    /// agents, offline mode, team limit, tee interval. A theme override is
    /// never a platform default and is dropped on save.
    /// </summary>
    [Required]
    public EventConfigDto Config    { get; set; } = new();
}

public class LeagueDefaultsDto
{
    [EnumDataType(typeof(LeagueFormat))]
    public LeagueFormat   Format         { get; set; } = LeagueFormat.Stableford;

    [EnumDataType(typeof(HandicapSystem))]
    public HandicapSystem HandicapSystem { get; set; } = HandicapSystem.Club;

    [Range(0.0, 54.0)]
    public double         HandicapCap    { get; set; } = 36.0;

    [Range(1, LeagueLimits.MaxFlights)]
    public short          MaxFlights     { get; set; } = 1;

    [Range(0, InputLimits.MaxMoneyCents)]
    public int            DuesCents      { get; set; }
}

public class PlatformDefaultsDtoValidator : AbstractValidator<PlatformDefaultsDto>
{
    public PlatformDefaultsDtoValidator()
    {
        RuleFor(x => x.Event.Holes).OneOf((short)9, (short)18)
            .WithMessage("Holes must be either 9 or 18.");
        RuleFor(x => x.Event.Format).IsInEnum();
        RuleFor(x => x.Event.StartType).IsInEnum();
        RuleFor(x => x.League.Format).IsInEnum();
        RuleFor(x => x.League.HandicapSystem).IsInEnum();
    }
}
