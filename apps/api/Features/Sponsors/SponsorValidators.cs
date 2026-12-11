using FluentValidation;
using GolfFundraiserPro.Api.Common.Validation;

namespace GolfFundraiserPro.Api.Features.Sponsors;

public class CreateSponsorRequestValidator : AbstractValidator<CreateSponsorRequest>
{
    public CreateSponsorRequestValidator()
    {
        RuleFor(x => x.Name)
            .NotEmpty()
            .MaximumLength(200);

        // A logo is optional at create time: the admin's upload path saves the
        // sponsor first and POSTs the file to .../logo straight after, so the
        // request that creates it legitimately carries no URL. When a URL IS
        // given it may be an absolute http(s) URL (an external logo we will
        // re-host) or the root-relative /uploads/… form that upload and
        // re-hosting produce.
        RuleFor(x => x.LogoUrl)
            .MaximumLength(500)
            .Must(BeHttpOrRootRelative)
            .WithMessage("LogoUrl must be an absolute http(s) URL or a root-relative path.")
            .When(x => !string.IsNullOrWhiteSpace(x.LogoUrl));

        // http(s) only: "javascript:…" and "data:…" parse as absolute URIs too,
        // and a sponsor's website is shown to the public as a link.
        RuleFor(x => x.WebsiteUrl)
            .MaximumLength(500)
            .Must(BeHttpUrl)
            .WithMessage("Website must be a full http:// or https:// address.")
            .When(x => !string.IsNullOrWhiteSpace(x.WebsiteUrl));

        RuleFor(x => x.Tagline)
            .MaximumLength(200)
            .When(x => x.Tagline is not null);

        RuleFor(x => x.Placements).SetValidator(new SponsorPlacementsDtoValidator());
    }

    internal static bool BeHttpUrl(string? u) =>
        Uri.TryCreate(u, UriKind.Absolute, out var abs)
        && (abs.Scheme == Uri.UriSchemeHttp || abs.Scheme == Uri.UriSchemeHttps);

    // The leading-slash test must come first: .NET parses "//host/x" as an
    // absolute UNC file:// URI (and "/x" as file:///x on Linux), so an
    // absolute-URI check alone would let a protocol-relative URL — which a
    // browser loads from another host — through.
    internal static bool BeHttpOrRootRelative(string? u)
    {
        if (u is null) return false;
        if (u.StartsWith('/')) return !u.StartsWith("//") && !u.StartsWith("/\\");
        return Uri.TryCreate(u, UriKind.Absolute, out var abs)
            && (abs.Scheme == Uri.UriSchemeHttp || abs.Scheme == Uri.UriSchemeHttps);
    }
}

/// <summary>
/// PATCH sponsor — the same URL rules as create. Before TT13 an edit skipped
/// them, so a sponsor could be saved with any logo or website string.
/// </summary>
public class UpdateSponsorRequestValidator : AbstractValidator<UpdateSponsorRequest>
{
    public UpdateSponsorRequestValidator()
    {
        RuleFor(x => x.Name).NotEmpty().MaximumLength(200).When(x => x.Name is not null);

        RuleFor(x => x.LogoUrl)
            .MaximumLength(500)
            .Must(CreateSponsorRequestValidator.BeHttpOrRootRelative)
            .WithMessage("LogoUrl must be an absolute http(s) URL or a root-relative path.")
            .When(x => !string.IsNullOrWhiteSpace(x.LogoUrl));

        RuleFor(x => x.WebsiteUrl)
            .MaximumLength(500)
            .Must(CreateSponsorRequestValidator.BeHttpUrl)
            .WithMessage("Website must be a full http:// or https:// address.")
            .When(x => !string.IsNullOrWhiteSpace(x.WebsiteUrl));

        RuleFor(x => x.Placements!).SetValidator(new SponsorPlacementsDtoValidator())
            .When(x => x.Placements is not null);
    }
}

/// <summary>Hole placements: each a real hole, at most one entry per hole.</summary>
public class SponsorPlacementsDtoValidator : AbstractValidator<SponsorPlacementsDto>
{
    public SponsorPlacementsDtoValidator()
    {
        RuleFor(x => x.HoleNumbers).MaxCount(18);
        RuleForEach(x => x.HoleNumbers).InclusiveBetween(1, 18)
            .WithMessage("Sponsor hole numbers must be between 1 and 18.");
    }
}

public class CreateChallengeRequestValidator : AbstractValidator<CreateChallengeRequest>
{
    public CreateChallengeRequestValidator()
    {
        RuleFor(x => x.HoleNumber)
            .InclusiveBetween((short)1, (short)18)
            .When(x => x.HoleNumber.HasValue);

        RuleFor(x => x.Description)
            .NotEmpty()
            .MaximumLength(500);

        RuleFor(x => x.PrizeDescription)
            .MaximumLength(500)
            .When(x => x.PrizeDescription is not null);
    }
}

public class RecordDonationRequestValidator : AbstractValidator<RecordDonationRequest>
{
    public RecordDonationRequestValidator()
    {
        RuleFor(x => x.DonorName)
            .NotEmpty()
            .MaximumLength(200);

        RuleFor(x => x.DonorEmail)
            .NotEmpty()
            .EmailAddress()
            .MaximumLength(254);

        RuleFor(x => x.AmountCents)
            .GreaterThanOrEqualTo(100)
            .WithMessage("Donation amount must be at least $1.00 (100 cents).");
    }
}
