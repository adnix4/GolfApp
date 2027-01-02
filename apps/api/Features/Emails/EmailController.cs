using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Domain.Enums;

namespace GolfFundraiserPro.Api.Features.Emails;

/// <summary>The wording of the emails an organization's league golfers get.</summary>
[ApiController]
[Route("api/v1/email-templates")]
[Tags("Email Templates")]
[Authorize(Policy = "OrgAdmin")]
public class EmailController : ControllerBase
{
    private readonly EmailService _emailService;

    public EmailController(EmailService emailService)
    {
        _emailService = emailService;
    }

    /// <summary>Every email that can be edited, with the built-in wording where nothing was saved.</summary>
    [HttpGet]
    [ProducesResponseType(typeof(EmailTemplatesResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<EmailTemplatesResponse>> GetAll(CancellationToken ct) =>
        Ok(await _emailService.GetTemplatesAsync(GetOrgId(), ct));

    [HttpPut("{triggerType}")]
    [ProducesResponseType(typeof(EmailTemplateResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    public async Task<ActionResult<EmailTemplateResponse>> Save(
        [FromRoute] EmailTriggerType triggerType, [FromBody] SaveEmailTemplateRequest request, CancellationToken ct) =>
        Ok(await _emailService.SaveTemplateAsync(GetOrgId(), triggerType, request, ct));

    /// <summary>A draft as it would arrive, with sample details. Saves and sends nothing.</summary>
    [HttpPost("{triggerType}/preview")]
    [ProducesResponseType(typeof(EmailPreviewResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    public async Task<ActionResult<EmailPreviewResponse>> Preview(
        [FromRoute] EmailTriggerType triggerType, [FromBody] EmailDraftRequest request, CancellationToken ct) =>
        Ok(await _emailService.PreviewAsync(GetOrgId(), triggerType, request, ct));

    /// <summary>Sends the draft, with sample details, to one address. Saves nothing.</summary>
    [HttpPost("{triggerType}/test")]
    [ProducesResponseType(typeof(SendTestEmailResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    public async Task<ActionResult<SendTestEmailResponse>> SendTest(
        [FromRoute] EmailTriggerType triggerType, [FromBody] SendTestEmailRequest request, CancellationToken ct) =>
        Ok(await _emailService.SendTestAsync(GetOrgId(), triggerType, request, ct));

    private Guid GetOrgId()
    {
        var claim = User.FindFirst("orgId")?.Value;
        if (string.IsNullOrWhiteSpace(claim) || !Guid.TryParse(claim, out var orgId))
            throw new ForbiddenException("Your account is not associated with an organization.");
        return orgId;
    }
}
