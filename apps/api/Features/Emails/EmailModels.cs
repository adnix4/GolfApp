using System.ComponentModel.DataAnnotations;
using GolfFundraiserPro.Api.Common.Validation;

namespace GolfFundraiserPro.Api.Features.Emails;

// ── REQUEST MODELS ─────────────────────────────────────────────────────────────

/// <summary>
/// An email as the organizer wrote it: plain text, a blank line between
/// paragraphs, with {{TOKENS}} the sender fills in (see EmailTemplates).
/// </summary>
public record EmailDraftRequest
{
    [Required(ErrorMessage = "Write a subject."), MaxLength(200, ErrorMessage = "The subject can be up to 200 characters.")]
    public string Subject { get; init; } = string.Empty;

    [Required(ErrorMessage = "Write a message."), MaxLength(InputLimits.MaxEmailMessageLength, ErrorMessage = "The message is too long.")]
    public string Message { get; init; } = string.Empty;
}

public record SaveEmailTemplateRequest : EmailDraftRequest
{
    /// <summary>False: this email is not sent at all.</summary>
    public bool IsActive { get; init; } = true;
}

public record SendTestEmailRequest : EmailDraftRequest
{
    [Required(ErrorMessage = "Enter an email address."), EmailAddress(ErrorMessage = "Enter a valid email address."), MaxLength(InputLimits.MaxEmailLength)]
    public string ToEmail { get; init; } = string.Empty;
}

// ── RESPONSE MODELS ────────────────────────────────────────────────────────────

public record EmailTemplatesResponse
{
    /// <summary>False while this server has no email provider: nothing is sent, whatever the templates say.</summary>
    public bool CanSend { get; init; }
    public List<EmailTemplateResponse> Templates { get; init; } = [];
}

public record EmailTemplateResponse
{
    public string TriggerType    { get; init; } = string.Empty;
    public string Name           { get; init; } = string.Empty;
    public string SentWhen       { get; init; } = string.Empty;
    public string Subject        { get; init; } = string.Empty;
    public string Message        { get; init; } = string.Empty;
    public bool   IsActive       { get; init; }
    public string DefaultSubject { get; init; } = string.Empty;
    public string DefaultMessage { get; init; } = string.Empty;
    public IReadOnlyList<EmailToken> Tokens { get; init; } = [];
}

/// <summary>A draft with sample details filled in, exactly as it would be sent.</summary>
public record EmailPreviewResponse
{
    public string Subject { get; init; } = string.Empty;
    public string Html    { get; init; } = string.Empty;
}

public record SendTestEmailResponse
{
    public bool   Success { get; init; }
    public string Message { get; init; } = string.Empty;
}
