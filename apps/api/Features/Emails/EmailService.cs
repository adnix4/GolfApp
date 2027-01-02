using Microsoft.EntityFrameworkCore;
using SendGrid;
using SendGrid.Helpers.Mail;
using GolfFundraiserPro.Api.Common;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;

namespace GolfFundraiserPro.Api.Features.Emails;

public class EmailService
{
    private readonly ApplicationDbContext _db;
    private readonly IConfiguration _config;
    private readonly ILogger<EmailService> _logger;

    public EmailService(
        ApplicationDbContext db,
        IConfiguration config,
        ILogger<EmailService> logger)
    {
        _db     = db;
        _config = config;
        _logger = logger;
    }

    /// <summary>
    /// Whether outbound email can actually be delivered.
    ///
    /// Bulk senders should check this before looping a roster: without it, a
    /// 144-player event fires 144 outbound TLS handshakes that every one of them
    /// fails, which costs far more than the email would have. Transactional
    /// one-offs (a verification code) can skip the check — there the attempt is
    /// worth making and the failure is worth logging.
    /// </summary>
    public virtual bool IsConfigured =>
        !string.IsNullOrWhiteSpace(_config["SENDGRID_API_KEY"]);

    // ── TEMPLATES (the admin's League Emails screen) ───────────────────────────

    public async Task<EmailTemplatesResponse> GetTemplatesAsync(Guid orgId, CancellationToken ct = default)
    {
        var stored = await _db.EmailTemplates.AsNoTracking().Where(t => t.OrgId == orgId).ToListAsync(ct);
        return new EmailTemplatesResponse
        {
            CanSend   = IsConfigured,
            Templates = EmailTemplates.All
                .Select(d => MapToResponse(d, stored.FirstOrDefault(t => t.TriggerType == d.Trigger))).ToList(),
        };
    }

    public async Task<EmailTemplateResponse> SaveTemplateAsync(
        Guid orgId, EmailTriggerType trigger, SaveEmailTemplateRequest request, CancellationToken ct = default)
    {
        var email = Editable(trigger);
        var (subject, message) = Checked(email, request);

        var template = await _db.EmailTemplates.FirstOrDefaultAsync(t => t.OrgId == orgId && t.TriggerType == trigger, ct);
        if (template is null)
        {
            template = new EmailTemplate { Id = Guid.NewGuid(), OrgId = orgId, TriggerType = trigger };
            _db.EmailTemplates.Add(template);
        }
        (template.Subject, template.Message, template.IsActive) = (subject, message, request.IsActive);
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation("Saved email template {TriggerType} for org {OrgId}", trigger, orgId);
        return MapToResponse(email, template);
    }

    public async Task<EmailPreviewResponse> PreviewAsync(
        Guid orgId, EmailTriggerType trigger, EmailDraftRequest request, CancellationToken ct = default)
    {
        var (subject, message, html) = await SampleAsync(orgId, trigger, request, ct);
        return new EmailPreviewResponse { Subject = subject, Html = html };
    }

    /// <summary>Sends the draft with sample details. A failure is an answer for the organizer, not an error.</summary>
    public async Task<SendTestEmailResponse> SendTestAsync(
        Guid orgId, EmailTriggerType trigger, SendTestEmailRequest request, CancellationToken ct = default)
    {
        var (subject, message, html) = await SampleAsync(orgId, trigger, request, ct);
        if (!IsConfigured)
            return new SendTestEmailResponse { Message = "Nothing was sent: email isn't switched on for this GFP server yet." };
        try
        {
            await SendRawAsync(request.ToEmail, request.ToEmail, $"[Test] {subject}", html, ct, message);
            return new SendTestEmailResponse { Success = true, Message = $"Test sent to {request.ToEmail}." };
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _logger.LogError(ex, "Test email failed for org {OrgId}, trigger {TriggerType}", orgId, trigger);
            return new SendTestEmailResponse { Message = "The test could not be sent. Check the address, then try again." };
        }
    }

    // ── SENDING FROM A TEMPLATE (called by background jobs) ────────────────────

    /// <summary>A template loaded once, ready to go to a whole roster.</summary>
    public sealed record PreparedEmail(string Subject, string Message, EmailBrand Brand);

    /// <summary>
    /// The organization's wording for this email, or the built-in wording when
    /// it has saved none. Null when there is nothing to send: the organization
    /// switched this email off, or this server can't send email at all.
    /// </summary>
    public async Task<PreparedEmail?> PrepareAsync(Guid orgId, EmailTriggerType trigger, CancellationToken ct = default)
    {
        var email = EmailTemplates.Find(trigger)
            ?? throw new ArgumentException($"{trigger} has no template.", nameof(trigger));
        if (!IsConfigured) return null;

        var template = await _db.EmailTemplates.AsNoTracking()
            .FirstOrDefaultAsync(t => t.OrgId == orgId && t.TriggerType == trigger, ct);
        if (template is { IsActive: false }) return null;

        return new PreparedEmail(
            template?.Subject ?? email.DefaultSubject, template?.Message ?? email.DefaultMessage, await BrandAsync(orgId, ct));
    }

    /// <summary>Sends a prepared email to one person, with <paramref name="data"/> in place of its {{TOKENS}}.</summary>
    public async Task SendAsync(
        PreparedEmail email, string toEmail, string toName, Dictionary<string, string> data, CancellationToken ct = default)
    {
        var (subject, message, html) = Fill(email, data);
        await SendRawAsync(toEmail, toName, subject, html, ct, message);
    }

    /// <summary>
    /// Sends a transactional email with a hardcoded subject and HTML body.
    /// Used for outbid notices and auction receipts where no DB template exists.
    /// </summary>
    public virtual async Task SendTransactionalAsync(
        string toEmail,
        string toName,
        string subject,
        string htmlBody,
        CancellationToken ct = default)
    {
        await SendRawAsync(toEmail, toName, subject, htmlBody, ct);
    }

    // ── PRIVATE ────────────────────────────────────────────────────────────────

    private async Task SendRawAsync(
        string toEmail, string toName,
        string subject, string htmlBody,
        CancellationToken ct, string? plainText = null)
    {
        var apiKey = _config["SENDGRID_API_KEY"]
            ?? throw new InvalidOperationException("SENDGRID_API_KEY not configured.");

        var fromEmail = _config["SENDGRID_FROM_EMAIL"] ?? "noreply@golffundraiser.pro";
        var fromName  = _config["SENDGRID_FROM_NAME"]  ?? "Golf Fundraiser Pro";

        var client  = CreateClient(apiKey);
        var from    = new EmailAddress(fromEmail, fromName);
        var to      = new EmailAddress(toEmail, toName);
        var message = MailHelper.CreateSingleEmail(from, to, subject, plainText, htmlBody);

        var response = await client.SendEmailAsync(message, ct);

        if (!response.IsSuccessStatusCode)
        {
            var body = await response.Body.ReadAsStringAsync(ct);
            _logger.LogError(
                "SendGrid returned {Status} for email to {Email}: {Body}",
                (int)response.StatusCode, toEmail, body);
            throw new InvalidOperationException($"SendGrid error ({(int)response.StatusCode}): {body}");
        }

        _logger.LogInformation("Email '{Subject}' sent to {Email}", subject, toEmail);
    }

    /// <summary>The unit tests answer as SendGrid here.</summary>
    protected virtual ISendGridClient CreateClient(string apiKey) => new SendGridClient(apiKey);

    private async Task<EmailBrand> BrandAsync(Guid orgId, CancellationToken ct)
    {
        var org = await _db.Organizations.AsNoTracking().Where(o => o.Id == orgId)
            .Select(o => new { o.Name, o.LogoUrl, o.ThemeJson }).FirstOrDefaultAsync(ct)
            ?? throw new NotFoundException("Organization", orgId);
        return new EmailBrand(org.Name, EmailBranding.ToAbsoluteUrl(org.LogoUrl, AccountLinks.ApiBaseUrl(_config)),
            EmailBranding.PrimaryColor(org.ThemeJson));
    }

    private async Task<(string Subject, string Message, string Html)> SampleAsync(
        Guid orgId, EmailTriggerType trigger, EmailDraftRequest draft, CancellationToken ct)
    {
        var email = Editable(trigger);
        var (subject, message) = Checked(email, draft);
        return Fill(new PreparedEmail(subject, message, await BrandAsync(orgId, ct)),
            email.Tokens.ToDictionary(t => t.Name, t => t.Sample));
    }

    private static (string Subject, string Message, string Html) Fill(PreparedEmail email, Dictionary<string, string> data)
    {
        var all = new Dictionary<string, string>(data) { ["ORG_NAME"] = email.Brand.OrgName };
        var message = EmailTemplates.Fill(email.Message, all);
        return (EmailTemplates.Fill(email.Subject, all), message, EmailLayout.Render(email.Brand, message));
    }

    private static EmailDefinition Editable(EmailTriggerType trigger) =>
        EmailTemplates.Find(trigger) ?? throw new NotFoundException("This email's wording can't be changed.");

    private static (string Subject, string Message) Checked(EmailDefinition email, EmailDraftRequest draft)
    {
        var unknown = EmailTemplates.Unknown(email, draft.Subject, draft.Message);
        if (unknown.Count > 0)
            throw new ValidationException(
                $"{string.Join(" and ", unknown)} can't be filled in for this email, so golfers would see it as it is. " +
                "Remove it, or use one of the details listed.");
        // A subject is one line; a pasted line break makes SendGrid refuse the email.
        return (string.Join(' ', draft.Subject.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)),
            draft.Message.Trim().ReplaceLineEndings("\n"));
    }

    private static EmailTemplateResponse MapToResponse(EmailDefinition email, EmailTemplate? stored) => new()
    {
        TriggerType    = email.Trigger.ToString(),
        Name           = email.Name,
        SentWhen       = email.SentWhen,
        Subject        = stored?.Subject ?? email.DefaultSubject,
        Message        = stored?.Message ?? email.DefaultMessage,
        IsActive       = stored?.IsActive ?? true,
        DefaultSubject = email.DefaultSubject,
        DefaultMessage = email.DefaultMessage,
        Tokens         = email.Tokens,
    };
}
