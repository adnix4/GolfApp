using FluentValidation;
using GolfFundraiserPro.Api.Common.Validation;

namespace GolfFundraiserPro.Api.Features.QR;

/// <summary>Each requested QR type must be a real one (TestingToDoList TT13).</summary>
public class GenerateQrRequestValidator : AbstractValidator<GenerateQrRequest>
{
    public GenerateQrRequestValidator()
    {
        RuleFor(x => x.Types).MaxCount(Enum.GetValues<GolfFundraiserPro.Api.Domain.Enums.QrType>().Length);
        RuleForEach(x => x.Types).IsInEnum().WithMessage("Unknown QR code type.");
    }
}

public class CheckInLookupRequestValidator : AbstractValidator<CheckInLookupRequest>
{
    public CheckInLookupRequestValidator()
    {
        RuleFor(x => x.Token).NotEmpty().MaximumLength(InputLimits.MaxTokenLength);
    }
}
