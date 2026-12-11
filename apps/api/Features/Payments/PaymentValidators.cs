using FluentValidation;
using GolfFundraiserPro.Api.Common.Validation;

namespace GolfFundraiserPro.Api.Features.Payments;

// Stripe ids and golfer session tokens: present and of sane length (TT13).
// Their contents are checked against Stripe / the player row by the services.

public class SetupIntentRequestValidator : AbstractValidator<SetupIntentRequest>
{
    public SetupIntentRequestValidator()
    {
        RuleFor(x => x.PlayerId).NotEmpty();
        RuleFor(x => x.SessionToken).NotEmpty().MaximumLength(InputLimits.MaxTokenLength);
    }
}

public class ConfirmSetupRequestValidator : AbstractValidator<ConfirmSetupRequest>
{
    public ConfirmSetupRequestValidator()
    {
        RuleFor(x => x.PlayerId).NotEmpty();
        RuleFor(x => x.SetupIntentId).NotEmpty().MaximumLength(InputLimits.MaxTokenLength);
        RuleFor(x => x.SessionToken).NotEmpty().MaximumLength(InputLimits.MaxTokenLength);
    }
}

public class ConfirmEntryFeeRequestValidator : AbstractValidator<ConfirmEntryFeeRequest>
{
    public ConfirmEntryFeeRequestValidator() =>
        RuleFor(x => x.PaymentIntentId).NotEmpty().MaximumLength(InputLimits.MaxTokenLength);
}

public class ConfirmDonationRequestValidator : AbstractValidator<ConfirmDonationRequest>
{
    public ConfirmDonationRequestValidator() =>
        RuleFor(x => x.PaymentIntentId).NotEmpty().MaximumLength(InputLimits.MaxTokenLength);
}

public class StaffConfirmSetupRequestValidator : AbstractValidator<StaffConfirmSetupRequest>
{
    public StaffConfirmSetupRequestValidator() =>
        RuleFor(x => x.SetupIntentId).NotEmpty().MaximumLength(InputLimits.MaxTokenLength);
}
