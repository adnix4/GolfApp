using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Stripe;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Emails;

namespace GolfFundraiserPro.Api.Features.Webhooks;

[ApiController]
[Route("api/v1/webhooks/stripe")]
[AllowAnonymous]
public class StripeWebhookController : ControllerBase
{
    private readonly ApplicationDbContext _db;
    private readonly IConfiguration _config;
    private readonly EmailService _email;
    private readonly Payments.PaymentsService _payments;
    private readonly IWebHostEnvironment _env;
    private readonly ILogger<StripeWebhookController> _logger;
    private readonly SetupRequests.SetupRequestService? _setupRequests;

    public StripeWebhookController(
        ApplicationDbContext db,
        IConfiguration config,
        EmailService email,
        Payments.PaymentsService payments,
        IWebHostEnvironment env,
        ILogger<StripeWebhookController> logger,
        SetupRequests.SetupRequestService? setupRequests = null)
    {
        _db       = db;
        _config   = config;
        _email    = email;
        _payments = payments;
        _env      = env;
        _logger   = logger;
        _setupRequests = setupRequests;
    }

    [HttpPost]
    [Consumes("application/json")]
    public async Task<IActionResult> HandleWebhook(CancellationToken ct)
    {
        var json = await new StreamReader(Request.Body).ReadToEndAsync(ct);

        var webhookSecret = _config["STRIPE_WEBHOOK_SECRET"];
        if (string.IsNullOrEmpty(webhookSecret))
        {
            // Fail CLOSED outside Development. Without the secret we cannot verify
            // the Stripe-Signature, so an anonymous caller could forge a
            // payment_intent.succeeded event and mark an AuctionWinner as paid.
            // Only Development is allowed to parse unsigned events (local testing).
            if (!_env.IsDevelopment())
            {
                _logger.LogError(
                    "STRIPE_WEBHOOK_SECRET is not configured — rejecting webhook in {Env}. "
                    + "Set the secret to enable signature verification.", _env.EnvironmentName);
                return StatusCode(StatusCodes.Status500InternalServerError, "Webhook secret not configured");
            }
            _logger.LogWarning(
                "STRIPE_WEBHOOK_SECRET not configured — skipping signature validation (Development only)");
        }

        // A9: Stripe.net NREs (→ 500) when asked to validate a missing header.
        // Real Stripe always sends Stripe-Signature; anything without it is junk
        // traffic on this anonymous endpoint — reject it like a bad signature.
        var signatureHeader = Request.Headers["Stripe-Signature"].ToString();
        if (!string.IsNullOrEmpty(webhookSecret) && string.IsNullOrEmpty(signatureHeader))
        {
            _logger.LogWarning("Stripe webhook rejected: missing Stripe-Signature header");
            return BadRequest("Missing Stripe signature");
        }

        Event stripeEvent;
        try
        {
            stripeEvent = string.IsNullOrEmpty(webhookSecret)
                ? EventUtility.ParseEvent(json)
                : EventUtility.ConstructEvent(json, signatureHeader, webhookSecret);
        }
        catch (StripeException ex)
        {
            _logger.LogWarning(ex, "Stripe webhook signature validation failed");
            return BadRequest("Invalid Stripe signature");
        }

        switch (stripeEvent.Type)
        {
            case Stripe.Events.PaymentIntentSucceeded:
                await HandlePaymentSucceededAsync(stripeEvent, ct);
                break;

            case Stripe.Events.PaymentIntentPaymentFailed:
                await HandlePaymentFailedAsync(stripeEvent, ct);
                break;

            case Stripe.Events.SetupIntentSucceeded:
                // Setup intents are confirmed synchronously in PaymentsService.ConfirmSetupAsync.
                // This webhook is a secondary acknowledgement — no action needed.
                _logger.LogInformation("SetupIntent succeeded: {Id}", stripeEvent.Id);
                break;

            default:
                _logger.LogDebug("Unhandled Stripe event type: {Type}", stripeEvent.Type);
                break;
        }

        return Ok();
    }

    private async Task HandlePaymentSucceededAsync(Event stripeEvent, CancellationToken ct)
    {
        var pi = stripeEvent.Data.Object as PaymentIntent;
        if (pi is null) return;

        // Entry-fee payments carry entry_fee/player_ids metadata (set in
        // PaymentsService.CreateEntryFeePaymentIntentAsync) — mark the golfers paid.
        if (pi.Metadata.TryGetValue("entry_fee", out var entryFeeFlag) && entryFeeFlag == "true")
        {
            await _payments.ApplyEntryFeePaymentAsync(pi, ct);
            return;
        }

        // Public donations carry donation/donation_id metadata (set in
        // PaymentsService.CreateDonationPaymentIntentAsync) — mark the row collected
        // so it counts toward the fundraising thermometer.
        if (pi.Metadata.TryGetValue("donation", out var donationFlag) && donationFlag == "true")
        {
            await _payments.ApplyDonationPaymentAsync(pi, ct);
            return;
        }

        // Paid setup service (SetupRequestService) — the webhook backs up the
        // organizer's own confirm call.
        if (pi.Metadata.TryGetValue("setup_request", out var setupFlag) && setupFlag == "true")
        {
            if (_setupRequests is not null) await _setupRequests.ApplyPaymentAsync(pi, ct);
            return;
        }

        if (!pi.Metadata.TryGetValue("winner_id", out var winnerIdStr)
            || !Guid.TryParse(winnerIdStr, out var winnerId))
        {
            _logger.LogInformation("payment_intent.succeeded without winner_id metadata: {Pi}", pi.Id);
            return;
        }

        var winner = await _db.AuctionWinners
            .Include(w => w.AuctionItem).ThenInclude(i => i.Event)
            .Include(w => w.Player)
            .FirstOrDefaultAsync(w => w.Id == winnerId, ct);
        if (winner is null) return;

        // Stripe delivers an event again until it hears back, and sometimes after.
        var receiptDue = !winner.ReceiptSent;

        winner.ChargeStatus          = ChargeStatus.Succeeded;
        winner.StripePaymentIntentId = pi.Id;
        winner.SettlementMethod    ??= SettlementMethod.Card;
        winner.ReceiptSent           = true;
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Auction winner {WinnerId} charged successfully (pi={Pi})", winnerId, pi.Id);

        if (receiptDue) await SendAuctionReceiptAsync(winner, ct);
    }

    private async Task HandlePaymentFailedAsync(Event stripeEvent, CancellationToken ct)
    {
        var pi = stripeEvent.Data.Object as PaymentIntent;
        if (pi is null) return;

        if (!pi.Metadata.TryGetValue("winner_id", out var winnerIdStr)
            || !Guid.TryParse(winnerIdStr, out var winnerId))
            return;

        var winner = await _db.AuctionWinners.FirstOrDefaultAsync(w => w.Id == winnerId, ct);
        if (winner is null) return;

        // News of an earlier attempt can arrive after the line was paid another
        // way. Marking it Failed would have the desk collect twice.
        if (Payments.PaymentsService.IsSettled(winner))
        {
            _logger.LogInformation("Late failure {Pi} ignored: winner {WinnerId} is settled", pi.Id, winnerId);
            return;
        }

        winner.ChargeStatus = ChargeStatus.Failed;
        await _db.SaveChangesAsync(ct);

        _logger.LogWarning(
            "Auction winner {WinnerId} charge FAILED (pi={Pi}). Manual resolution required.",
            winnerId, pi.Id);
    }

    private async Task SendAuctionReceiptAsync(
        Domain.Entities.AuctionWinner winner, CancellationToken ct)
    {
        try
        {
            var player = winner.Player;
            var item   = winner.AuctionItem;
            if (player is null || item is null) return;

            var amount    = $"${winner.AmountCents / 100.0:F2}";
            var fmv       = item.FairMarketValueCents > 0
                ? $"${item.FairMarketValueCents / 100.0:F2}"
                : "N/A";
            var deductible = winner.AmountCents > item.FairMarketValueCents
                ? $"${(winner.AmountCents - item.FairMarketValueCents) / 100.0:F2}"
                : "$0.00";

            var org = await _db.Organizations
                .FirstOrDefaultAsync(o => o.Id == winner.AuctionItem.Event.OrgId, ct);
            var is501c3 = org?.Is501c3 ?? false;

            var deductibilitySection = is501c3
                ? $"""
                   <p><strong>Tax Deductibility (501(c)(3)):</strong><br/>
                   Fair Market Value of item: {fmv}<br/>
                   Potentially deductible portion: {deductible}<br/>
                   <em>Please consult your tax advisor. No goods or services were provided in exchange
                   beyond the item received.</em></p>
                   """
                : string.Empty;

            var html = $"""
                <p>Hi {player.FirstName},</p>
                <p>Thank you for your winning bid! Here is your receipt:</p>
                <table style="border-collapse:collapse;width:100%;max-width:480px">
                  <tr><td style="padding:6px 12px;font-weight:600">Item</td><td style="padding:6px 12px">{item.Title}</td></tr>
                  <tr style="background:#f5f5f5"><td style="padding:6px 12px;font-weight:600">Amount Paid</td><td style="padding:6px 12px">{amount}</td></tr>
                  <tr><td style="padding:6px 12px;font-weight:600">Fair Market Value</td><td style="padding:6px 12px">{fmv}</td></tr>
                </table>
                {deductibilitySection}
                <p>Thank you for supporting our fundraiser!</p>
                """;

            await _email.SendTransactionalAsync(
                player.Email,
                $"{player.FirstName} {player.LastName}",
                $"Your auction receipt — {item.Title}",
                html,
                ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed to send auction receipt for winner {WinnerId}", winner.Id);
        }
    }
}
