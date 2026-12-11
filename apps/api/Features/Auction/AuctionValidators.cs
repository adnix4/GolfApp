using FluentValidation;
using GolfFundraiserPro.Api.Common.Validation;

namespace GolfFundraiserPro.Api.Features.Auction;

// Auction request limits (TestingToDoList TT13). Before these, an item could be
// saved with a negative starting bid or a $0 / negative increment, and a bid or
// pledge of $0 (or less) was accepted on a donation item with no minimum. Every
// amount is capped at InputLimits.MaxMoneyCents, the most Stripe will charge.

internal static class AuctionRules
{
    public const int MaxPhotos = 10;
    public const int MaxDenominations = 12;
    public const int MaxExtensionMinutes = 240;
    public const int MaxDisplayOrder = 10_000;

    public static IRuleBuilderOptions<T, int> Cents<T>(this IRuleBuilder<T, int> rule, int min, string label) =>
        rule.InclusiveBetween(min, InputLimits.MaxMoneyCents)
            .WithMessage($"{label} must be between {Dollars(min)} and {Dollars(InputLimits.MaxMoneyCents)}.");

    public static IRuleBuilderOptions<T, int?> Cents<T>(this IRuleBuilder<T, int?> rule, int min, string label) =>
        rule.InclusiveBetween(min, InputLimits.MaxMoneyCents)
            .WithMessage($"{label} must be between {Dollars(min)} and {Dollars(InputLimits.MaxMoneyCents)}.");

    public static string Dollars(int cents) => (cents / 100m).ToString("$#,##0.00");
}

public class CreateAuctionItemRequestValidator : AbstractValidator<CreateAuctionItemRequest>
{
    public CreateAuctionItemRequestValidator()
    {
        RuleFor(x => x.Title).NotEmpty().MaximumLength(200);
        RuleFor(x => x.Description).MaximumLength(2000);
        RuleFor(x => x.AuctionType).NotEmpty().MaximumLength(50);
        RuleFor(x => x.PhotoUrls).MaxCount(AuctionRules.MaxPhotos);
        RuleForEach(x => x.PhotoUrls).NotEmpty().MaximumLength(InputLimits.MaxUrlLength);

        RuleFor(x => x.StartingBidCents).Cents(0, "Starting bid");
        RuleFor(x => x.BidIncrementCents).Cents(1, "Bid increment");
        RuleFor(x => x.BuyNowPriceCents).Cents(1, "Buy-now price");
        RuleFor(x => x.BuyNowPriceCents)
            .GreaterThan(x => x.StartingBidCents)
            .When(x => x.BuyNowPriceCents.HasValue)
            .WithMessage("Buy-now price must be more than the starting bid.");
        RuleFor(x => x.MinimumBidCents).Cents(1, "Minimum donation");
        RuleFor(x => x.FairMarketValueCents).Cents(0, "Fair market value");
        RuleFor(x => x.GoalCents).Cents(1, "Goal");
        RuleFor(x => x.MaxExtensionMin).InclusiveBetween(0, AuctionRules.MaxExtensionMinutes)
            .WithMessage($"Extension limit must be between 0 and {AuctionRules.MaxExtensionMinutes} minutes.");
        RuleFor(x => x.DisplayOrder).InclusiveBetween(0, AuctionRules.MaxDisplayOrder)
            .WithMessage($"Display order must be between 0 and {AuctionRules.MaxDisplayOrder}.");
        RuleFor(x => x.DonationDenominations).MaxCount(AuctionRules.MaxDenominations);
        RuleForEach(x => x.DonationDenominations).Cents(1, "Each donation amount");
    }
}

public class UpdateAuctionItemRequestValidator : AbstractValidator<UpdateAuctionItemRequest>
{
    public UpdateAuctionItemRequestValidator()
    {
        RuleFor(x => x.Title).NotEmpty().MaximumLength(200).When(x => x.Title is not null);
        RuleFor(x => x.Description).MaximumLength(2000);
        RuleFor(x => x.AuctionType).NotEmpty().MaximumLength(50).When(x => x.AuctionType is not null);
        RuleFor(x => x.PhotoUrls).MaxCount(AuctionRules.MaxPhotos);
        RuleForEach(x => x.PhotoUrls).NotEmpty().MaximumLength(InputLimits.MaxUrlLength);

        RuleFor(x => x.StartingBidCents).Cents(0, "Starting bid");
        RuleFor(x => x.BidIncrementCents).Cents(1, "Bid increment");
        RuleFor(x => x.BuyNowPriceCents).Cents(1, "Buy-now price");
        RuleFor(x => x.MinimumBidCents).Cents(1, "Minimum donation");
        RuleFor(x => x.FairMarketValueCents).Cents(0, "Fair market value");
        RuleFor(x => x.GoalCents).Cents(1, "Goal");
        RuleFor(x => x.MaxExtensionMin).InclusiveBetween(0, AuctionRules.MaxExtensionMinutes)
            .WithMessage($"Extension limit must be between 0 and {AuctionRules.MaxExtensionMinutes} minutes.");
        RuleFor(x => x.DisplayOrder).InclusiveBetween(0, AuctionRules.MaxDisplayOrder)
            .WithMessage($"Display order must be between 0 and {AuctionRules.MaxDisplayOrder}.");
        RuleFor(x => x.DonationDenominations).MaxCount(AuctionRules.MaxDenominations);
        RuleForEach(x => x.DonationDenominations).Cents(1, "Each donation amount");
    }
}

public class PlaceBidRequestValidator : AbstractValidator<PlaceBidRequest>
{
    public PlaceBidRequestValidator()
    {
        RuleFor(x => x.PlayerId).NotEmpty();
        RuleFor(x => x.AmountCents).Cents(1, "Bid");
        RuleFor(x => x.SessionToken).NotEmpty().MaximumLength(InputLimits.MaxTokenLength);
    }
}

public class PledgeRequestValidator : AbstractValidator<PledgeRequest>
{
    public PledgeRequestValidator()
    {
        RuleFor(x => x.PlayerId).NotEmpty();
        RuleFor(x => x.AmountCents).Cents(1, "Pledge");
        RuleFor(x => x.SessionToken).NotEmpty().MaximumLength(InputLimits.MaxTokenLength);
    }
}

public class AwardRequestValidator : AbstractValidator<AwardRequest>
{
    public AwardRequestValidator()
    {
        RuleFor(x => x.PlayerId).NotEmpty();
        RuleFor(x => x.AmountCents).Cents(1, "Winning amount");
    }
}

public class UpdateCalledAmountRequestValidator : AbstractValidator<UpdateCalledAmountRequest>
{
    public UpdateCalledAmountRequestValidator()
    {
        RuleFor(x => x.AmountCents).Cents(0, "Called amount");
    }
}
