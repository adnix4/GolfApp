using FluentValidation;
using GolfFundraiserPro.Api.Common.Validation;

namespace GolfFundraiserPro.Api.Features.EmailBuilder;

public class ExportEmailRequestValidator : AbstractValidator<ExportEmailRequest>
{
    public ExportEmailRequestValidator() =>
        RuleFor(x => x.Html).NotEmpty().MaximumLength(InputLimits.MaxHtmlLength)
            .WithMessage("The email is too large to export.");
}

public class SendEmailRequestValidator : AbstractValidator<SendEmailRequest>
{
    public SendEmailRequestValidator()
    {
        RuleFor(x => x.ToAddress).NotEmpty().EmailAddress().MaximumLength(InputLimits.MaxEmailLength)
            .WithMessage("A valid recipient email address is required.");
        RuleFor(x => x.Subject).NotEmpty().MaximumLength(200)
            .WithMessage("Subject is required and must be under 200 characters.");
        RuleFor(x => x.Html).NotEmpty().MaximumLength(InputLimits.MaxHtmlLength)
            .WithMessage("The email is too large to send.");
    }
}
