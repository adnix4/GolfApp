using FluentValidation;
using GolfFundraiserPro.Api.Common.Validation;

namespace GolfFundraiserPro.Api.Features.Notifications;

public class RegisterPushTokenRequestValidator : AbstractValidator<RegisterPushTokenRequest>
{
    public RegisterPushTokenRequestValidator()
    {
        RuleFor(x => x.Token).MaximumLength(InputLimits.MaxTokenLength);
        RuleFor(x => x.SessionToken).MaximumLength(InputLimits.MaxTokenLength);
    }
}
