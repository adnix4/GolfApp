// ─────────────────────────────────────────────────────────────────────────────
// Features/League/LeagueValidators.cs — FluentValidation Rules for League Requests
// ─────────────────────────────────────────────────────────────────────────────
//
// League members are identified the same way as tournament golfers (first,
// last, email), but a handicap index is REQUIRED here: net scoring, flights and
// the pairing engine all read it, and a blank used to bind to 0.0 (scratch).

using FluentValidation;
using GolfFundraiserPro.Api.Common.Validation;

namespace GolfFundraiserPro.Api.Features.League;

public class AddMemberRequestValidator : AbstractValidator<AddMemberRequest>
{
    public AddMemberRequestValidator()
    {
        RuleFor(x => x.FirstName).NotEmpty().MaximumLength(100).WithMessage("First name is required.");
        RuleFor(x => x.LastName).NotEmpty().MaximumLength(100).WithMessage("Last name is required.");
        RuleFor(x => x.Email)
            .NotEmpty().EmailAddress().MaximumLength(254)
            .WithMessage("A valid email address is required.");
        RuleFor(x => x.HandicapIndex)
            .NotNull().WithMessage("A handicap index is required for league play.")
            .InclusiveBetween(0.0, 54.0).WithMessage("Handicap index must be between 0 and 54.");
        RuleFor(x => x.Status).NotEmpty().MaximumLength(50);
    }
}

public class AddSubstituteRequestValidator : AbstractValidator<AddSubstituteRequest>
{
    public AddSubstituteRequestValidator()
    {
        RuleFor(x => x.AbsentMemberId).NotEmpty().WithMessage("The absent member is required.");
        RuleFor(x => x.FirstName).NotEmpty().MaximumLength(100).WithMessage("First name is required.");
        RuleFor(x => x.LastName).NotEmpty().MaximumLength(100).WithMessage("Last name is required.");
        RuleFor(x => x.Email)
            .NotEmpty().EmailAddress().MaximumLength(254)
            .WithMessage("A valid email address is required.");
        RuleFor(x => x.HandicapIndex)
            .NotNull().WithMessage("A handicap index is required for league play.")
            .InclusiveBetween(0.0, 54.0).WithMessage("Handicap index must be between 0 and 54.");
    }
}

/// <summary>League input limits (TestingToDoList TT13).</summary>
public static class LeagueLimits
{
    public const int MaxSkinsPotCents   = 100_000;  // $1,000 per hole per golfer
    public const int MaxFlights         = 10;
    public const int MaxRoundsPerSeason = 52;       // one a week for a year
    public const int MaxGrossPerHole    = 20;       // LeagueService.SubmitScoreAsync's ceiling
    public const int MaxGroups          = 100;
    public const int MaxGroupSize       = 5;
    public const int MaxNotesLength     = 1_000;

    public static readonly string[] StandingMethods = ["TotalNet", "AverageNet"];
}

public class CreateLeagueRequestValidator : AbstractValidator<CreateLeagueRequest>
{
    public CreateLeagueRequestValidator()
    {
        RuleFor(x => x.Name).NotEmpty().MaximumLength(200);
        RuleFor(x => x.Format).NotEmpty().MaximumLength(50);
        RuleFor(x => x.HandicapSystem).NotEmpty().MaximumLength(50);
        RuleFor(x => x.HandicapCap).InclusiveBetween(0.0, 54.0)
            .WithMessage("Handicap cap must be between 0 and 54.");
        RuleFor(x => x.MaxFlights).InclusiveBetween((short)1, (short)LeagueLimits.MaxFlights)
            .WithMessage($"Flights must be between 1 and {LeagueLimits.MaxFlights}.");
        RuleFor(x => x.DuesCents).InclusiveBetween(0, InputLimits.MaxMoneyCents)
            .WithMessage("Dues must be between $0.00 and $999,999.99.");
    }
}

public class UpdateLeagueRequestValidator : AbstractValidator<UpdateLeagueRequest>
{
    public UpdateLeagueRequestValidator()
    {
        RuleFor(x => x.Name).NotEmpty().MaximumLength(200).When(x => x.Name is not null);
        RuleFor(x => x.Format).NotEmpty().MaximumLength(50).When(x => x.Format is not null);
        RuleFor(x => x.HandicapSystem).NotEmpty().MaximumLength(50).When(x => x.HandicapSystem is not null);
        RuleFor(x => x.HandicapCap).InclusiveBetween(0.0, 54.0)
            .WithMessage("Handicap cap must be between 0 and 54.");
        RuleFor(x => x.MaxFlights).InclusiveBetween((short)1, (short)LeagueLimits.MaxFlights)
            .WithMessage($"Flights must be between 1 and {LeagueLimits.MaxFlights}.");
        RuleFor(x => x.DuesCents).InclusiveBetween(0, InputLimits.MaxMoneyCents)
            .WithMessage("Dues must be between $0.00 and $999,999.99.");
    }
}

public class CreateSeasonRequestValidator : AbstractValidator<CreateSeasonRequest>
{
    public CreateSeasonRequestValidator()
    {
        RuleFor(x => x.Name).NotEmpty().MaximumLength(200);
        RuleFor(x => x.TotalRounds).InclusiveBetween((short)1, (short)LeagueLimits.MaxRoundsPerSeason)
            .WithMessage($"Total rounds must be between 1 and {LeagueLimits.MaxRoundsPerSeason}.");
        RuleFor(x => x.RoundsCounted).InclusiveBetween((short)0, (short)LeagueLimits.MaxRoundsPerSeason)
            .WithMessage("Rounds counted must be 0 (all) or a number of rounds.");
        RuleFor(x => x.RoundsCounted).LessThanOrEqualTo(x => x.TotalRounds)
            .WithMessage("Rounds counted can't be more than the season's total rounds.");
        RuleFor(x => x.StandingMethod).OneOf(LeagueLimits.StandingMethods)
            .WithMessage("Standing method must be TotalNet or AverageNet.");
        RuleFor(x => x.EndDate).GreaterThanOrEqualTo(x => x.StartDate)
            .WithMessage("Season end date can't be before its start date.");
    }
}

public class CreateFlightRequestValidator : AbstractValidator<CreateFlightRequest>
{
    public CreateFlightRequestValidator()
    {
        RuleFor(x => x.Name).NotEmpty().MaximumLength(100);
        // Flight bounds may go below 0 so a top flight can name plus handicaps.
        RuleFor(x => x.MinHandicap).InclusiveBetween((double)InputLimits.MinHandicapIndex, 54.0)
            .WithMessage("Minimum handicap must be between -10 and 54.");
        RuleFor(x => x.MaxHandicap).InclusiveBetween((double)InputLimits.MinHandicapIndex, 54.0)
            .WithMessage("Maximum handicap must be between -10 and 54.");
        RuleFor(x => x.MaxHandicap).GreaterThanOrEqualTo(x => x.MinHandicap)
            .When(x => x.MinHandicap.HasValue && x.MaxHandicap.HasValue)
            .WithMessage("Maximum handicap can't be below the minimum.");
    }
}

public class UpdateMemberRequestValidator : AbstractValidator<UpdateMemberRequest>
{
    public UpdateMemberRequestValidator()
    {
        RuleFor(x => x.HandicapIndex).InclusiveBetween(0.0, 54.0)
            .WithMessage("Handicap index must be between 0 and 54.");
        RuleFor(x => x.Status).NotEmpty().MaximumLength(50).When(x => x.Status is not null);
    }
}

public class OverrideHandicapRequestValidator : AbstractValidator<OverrideHandicapRequest>
{
    public OverrideHandicapRequestValidator()
    {
        RuleFor(x => x.NewIndex).InclusiveBetween(0.0, 54.0)
            .WithMessage("Handicap index must be between 0 and 54.");
        RuleFor(x => x.Reason).NotEmpty().MaximumLength(500);
    }
}

public class CreateRoundRequestValidator : AbstractValidator<CreateRoundRequest>
{
    public CreateRoundRequestValidator()
    {
        RuleFor(x => x.Notes).MaximumLength(LeagueLimits.MaxNotesLength);
    }
}

public class SavePairingsRequestValidator : AbstractValidator<SavePairingsRequest>
{
    public SavePairingsRequestValidator()
    {
        RuleFor(x => x.Groups).MaxCount(LeagueLimits.MaxGroups);
        RuleForEach(x => x.Groups).SetValidator(new PairingGroupInputValidator());
    }
}

public class PairingGroupInputValidator : AbstractValidator<PairingGroupInput>
{
    public PairingGroupInputValidator()
    {
        RuleFor(x => x.MemberIds).MaxCount(LeagueLimits.MaxGroupSize)
            .WithMessage($"A group can have at most {LeagueLimits.MaxGroupSize} golfers.");
        RuleFor(x => x.StartingHole).InclusiveBetween((short)1, (short)18)
            .WithMessage("Starting hole must be between 1 and 18.");
    }
}

public class SubmitLeagueScoreRequestValidator : AbstractValidator<SubmitLeagueScoreRequest>
{
    public SubmitLeagueScoreRequestValidator()
    {
        RuleFor(x => x.MemberId).NotEmpty();
        RuleFor(x => x.HoleNumber).InclusiveBetween((short)1, (short)18)
            .WithMessage("Hole number must be between 1 and 18.");
        RuleFor(x => x.GrossScore).InclusiveBetween((short)1, (short)LeagueLimits.MaxGrossPerHole)
            .WithMessage($"A hole score must be between 1 and {LeagueLimits.MaxGrossPerHole}.");
    }
}
